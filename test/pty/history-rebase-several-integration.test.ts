import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session } from "tuistory";
import { createPtyHarness } from "./harness";

const harness = createPtyHarness();
const roots: string[] = [];
const jjTest = Bun.which("jj") ? test : test.skip;
setDefaultTimeout(60_000);
afterEach(() => {
  harness.cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Make `base`, a stack of named revisions on it, `target` beside them, and `wip` on the stack. */
function createSeveralTestRepo(stack = ["A", "B", "C", "D", "E"], immutable = "none()") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-rebase-several-")));
  roots.push(root);
  const repo = join(root, "repo");
  const config = join(root, "jj.toml");
  const settings = `[user]\nname = "Several"\nemail = "several@example.com"\n[signing]\nbehavior = "drop"\n[revset-aliases]\n"immutable_heads()" = '${immutable}'\n`;
  writeFileSync(config, settings);
  mkdirSync(join(root, "config", "hunk"), { recursive: true });
  writeFileSync(join(root, "config", "hunk", "config.toml"), 'history_view = "jj"\n');
  const env = { JJ_CONFIG: config, XDG_CONFIG_HOME: join(root, "config") };
  const jj = (...args: string[]) => {
    const result = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
      cwd: args[1] === "init" ? root : repo,
      env: { ...process.env, ...env },
      stdin: "ignore",
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  const write = (path: string, text: string) => writeFileSync(join(repo, path), text);
  const one = (name: string) => `subject(exact:"${name}")`;
  jj("git", "init", repo);
  for (const name of ["base", ...stack]) {
    write(`${name}.txt`, `${name}\n`);
    jj("commit", "-m", name);
  }
  jj("new", one("base"), "-m", "target");
  write("target.txt", "target\n");
  jj("new", one(stack.at(-1)!), "-m", "wip");
  write("wip.txt", "wip\n");
  jj("status");
  return {
    jj,
    write,
    one,
    /** Make every jj command fail, as a config being edited does, or repair it. */
    breakConfig: (isBroken: boolean) =>
      writeFileSync(config, isBroken ? `${settings}[broken` : settings),
    /** Read each named revision's parents, as `B <- target`. */
    parents: () =>
      Object.fromEntries(
        jj(
          "--ignore-working-copy",
          "log",
          "--no-graph",
          "-r",
          "all() ~ root()",
          "-T",
          'description.first_line() ++ "=" ++ parents.map(|p| p.description().first_line()).join(",") ++ "\\n"',
        )
          .trim()
          .split("\n")
          .map((line) => line.split("=") as [string, string]),
      ),
    operation: () =>
      jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id").trim(),
    changeId: (name: string) =>
      jj("--ignore-working-copy", "log", "--no-graph", "-r", one(name), "-T", "change_id.short(8)"),
    open: (cols = 100, rows = 44) =>
      harness.launchHunk({
        args: ["log", "--vcs", "jj", "--no-extensions", "--color", "never"],
        cwd: repo,
        env,
        cols,
        rows,
      }),
  };
}

/** Close a result, and wait: a terminal reads Esc and a letter sent together as Alt with it. */
async function closeResult(session: Session) {
  await session.press("escape");
  await harness.waitForSnapshot(session, (text) => !/Esc (Dismiss|Close)/.test(text), 10_000);
}

type Repo = ReturnType<typeof createSeveralTestRepo>;

/** Click a revision's title row, which highlights it. */
const highlight = (session: Session, name: string) =>
  session.click(new RegExp(`(?<=[│╯~] {2,})${name}(?= *$)`, "m"));

/** Mark the named revisions, press R and go to the destination. */
async function openRebase(session: Session, names: string[], destination: string) {
  await session.waitForText(/wip/, { timeout: 15_000 });
  for (const [index, name] of names.entries()) {
    await highlight(session, name);
    session.writeRaw("m");
    await session.waitForText(new RegExp(`${index + 1} selected`), { timeout: 5_000 });
  }
  session.writeRaw("R");
  await session.waitForText(new RegExp(`Rebase · ${names.length} sources`), { timeout: 10_000 });
  await highlight(session, destination);
  await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
}

/** Press Enter and wait until the graph has the wanted parents. */
async function applyRebase(session: Session, repo: Repo, wanted: Record<string, string>) {
  await session.press("enter");
  await session.waitForText(/revisions rebased\.|Moved \d+ revisions/, { timeout: 25_000 });
  expect(repo.parents()).toMatchObject(wanted);
}

describe("hk-88.1 Rebase of several revisions", () => {
  jjTest("moves two marked revisions, closes the gap, and one Undo takes it back", async () => {
    const repo = createSeveralTestRepo();
    const start = repo.parents();
    const session = await repo.open();
    await openRebase(session, ["B", "D"], "target");
    const preview = await session.text();
    expect(preview.match(/<< move >>/g)).toHaveLength(2);
    expect(preview).toContain(
      `<< onto >> rebase revisions ${repo.changeId("D")} ${repo.changeId("B")} onto ${repo.changeId("target")}`,
    );
    expect(preview).toContain("3 other revisions will be rebased.");
    await applyRebase(session, repo, { B: "target", D: "B", C: "A", E: "C", wip: "E" });
    const done = await session.waitForText(/2 revisions rebased\./, { timeout: 5_000 });
    expect(done).toContain("No explicit selection");
    await closeResult(session);
    session.writeRaw("u");
    await session.waitForText(/Enter Undo/, { timeout: 15_000 });
    await session.press("enter");
    await harness.waitForSnapshot(session, () => repo.parents().D === "C", 15_000);
    expect(repo.parents()).toEqual(start);
  });

  jjTest("puts the group after and before a revision of its own stack", async () => {
    const repo = createSeveralTestRepo();
    const start = repo.operation();
    for (const [destination, key, wanted] of [
      ["C", "a", { B: "C", D: "B", E: "D", C: "A" }],
      ["A", "b", { B: "base", D: "B", A: "D", C: "A", E: "C" }],
    ] as const) {
      repo.jj("--ignore-working-copy", "op", "restore", start);
      const session = await repo.open();
      await openRebase(session, ["B", "D"], destination);
      session.writeRaw(key.toUpperCase());
      await session.waitForText(key === "a" ? /<< after >>/ : /<< before >>/, { timeout: 10_000 });
      await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
      await applyRebase(session, repo, wanted);
      session.close();
    }
  });

  jjTest("takes a range whole, and refuses marks beside it", async () => {
    const repo = createSeveralTestRepo();
    const session = await repo.open();
    await session.waitForText(/wip/, { timeout: 15_000 });
    await highlight(session, "D");
    for (const count of [2, 3]) {
      session.writeRaw("J");
      await session.waitForText(new RegExp(`Review range: ${count}`), { timeout: 5_000 });
    }
    session.writeRaw("R");
    const opened = await session.waitForText(/Rebase · 3 sources/, { timeout: 10_000 });
    expect(opened.match(/<< move >>/g)).toHaveLength(3);
    expect(opened).toContain("This revision moves too. Pick another one as the destination.");
    await highlight(session, "target");
    await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
    await applyRebase(session, repo, { B: "target", C: "B", D: "C", E: "A" });
    const done = await session.waitForText(/3 revisions rebased\./, { timeout: 5_000 });
    expect(done).not.toContain("Review range: ");
    await closeResult(session);

    const before = repo.operation();
    await highlight(session, "E");
    session.writeRaw("m");
    await session.waitForText(/1 selected/, { timeout: 5_000 });
    await highlight(session, "D");
    session.writeRaw("J");
    await session.waitForText(/Review range: 2/, { timeout: 5_000 });
    session.writeRaw("R");
    await session.waitForText(/Clear the marks with M or the range with Esc first\./, {
      timeout: 10_000,
    });
    expect(repo.operation()).toBe(before);
  });

  jjTest("moves nothing when a refresh takes a revision out of the range", async () => {
    const repo = createSeveralTestRepo();
    const session = await repo.open();
    await session.waitForText(/wip/, { timeout: 15_000 });
    await highlight(session, "D");
    session.writeRaw("\x1b[1;2B\x1b[1;2B");
    await session.waitForText(/Review range: 3/, { timeout: 5_000 });
    repo.jj("--ignore-working-copy", "abandon", repo.one("C"));
    const before = repo.operation();
    // Ctrl+R and R in one burst: the range was made on rows that the refresh replaces.
    session.writeRaw("\x12R");
    const refused = await session.waitForText(/selected range changed|Rebase · \d+ source/, {
      timeout: 15_000,
    });
    expect(refused).toContain("The selected range changed while history refreshed.");
    expect(refused).not.toContain("<< move >>");
    expect(repo.operation()).toBe(before);
  });

  jjTest("moves nothing when one of them is immutable, and names it", async () => {
    const repo = createSeveralTestRepo(undefined, 'subject(exact:"A")');
    const session = await repo.open();
    await session.waitForText(/wip/, { timeout: 15_000 });
    const before = repo.operation();
    for (const [index, name] of ["A", "D"].entries()) {
      await highlight(session, name);
      session.writeRaw("m");
      await session.waitForText(new RegExp(`${index + 1} selected`), { timeout: 5_000 });
    }
    session.writeRaw("R");
    const refused = await session.waitForText(/is immutable\. Nothing was moved\./, {
      timeout: 10_000,
    });
    expect(refused).toContain(`Revision ${repo.changeId("A")} is immutable.`);
    expect(refused).not.toContain("Enter Rebase");
    expect(repo.operation()).toBe(before);
  });

  jjTest("knows JJ's words when all of them are in place", async () => {
    const repo = createSeveralTestRepo(["A", "B"]);
    // Nothing above the two, so nothing at all would change.
    repo.jj("new", repo.one("base"));
    repo.jj("abandon", repo.one("wip"));
    const session = await repo.open();
    await session.waitForText(/target/, { timeout: 15_000 });
    for (const [index, name] of ["A", "B"].entries()) {
      await highlight(session, name);
      session.writeRaw("m");
      await session.waitForText(new RegExp(`${index + 1} selected`), { timeout: 5_000 });
    }
    session.writeRaw("R");
    await session.waitForText(/Rebase · 2 sources/, { timeout: 10_000 });
    await highlight(session, "base");
    const text = await session.waitForText(/already in that position/, { timeout: 20_000 });
    expect(text).toContain("The revisions are already in that position. Nothing would change.");
    expect(text).not.toContain("Enter Rebase");
  });

  jjTest("asks again for a change around them, and refuses one to them", async () => {
    const repo = createSeveralTestRepo();
    const session = await repo.open();
    await openRebase(session, ["B", "D"], "target");
    repo.jj("describe", "-r", repo.one("E"), "-m", "E changed");
    await session.press("enter");
    await session.waitForText(/changed/i, { timeout: 20_000 });
    await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
    expect(repo.parents()).toMatchObject({ B: "A", D: "C" });
    repo.jj("describe", "-r", repo.one("D"), "-m", "D changed");
    await session.press("enter");
    await session.waitForText(/A chosen revision changed after history was loaded\./, {
      timeout: 20_000,
    });
    expect(repo.parents()).toMatchObject({ B: "A", "D changed": "C" });
  });

  for (const names of [["wip"], ["B", "wip"]])
    jjTest(
      `goes on with Enter after another command recorded the edits of ${names.join(" and ")}`,
      async () => {
        const repo = createSeveralTestRepo();
        repo.write("unsaved.txt", "an edit no command has seen\n");
        const session = await repo.open();
        if (names.length > 1) await openRebase(session, names, "target");
        else {
          await session.waitForText(/wip/, { timeout: 15_000 });
          await highlight(session, "wip");
          session.writeRaw("R");
          await session.waitForText(/Rebase · 1 source/, { timeout: 10_000 });
          await highlight(session, "target");
          await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
        }
        repo.jj("status");
        await session.press("enter");
        const again = await session.waitForText(/then press Enter again\./, { timeout: 20_000 });
        expect(again).toContain("Enter Rebase");
        expect(repo.parents()).toMatchObject({ wip: "E", B: "A" });
        await session.press("enter");
        await harness.waitForSnapshot(session, () => repo.parents().wip !== "E", 20_000);
        expect(repo.parents()).toMatchObject(
          names.length > 1 ? { B: "target", wip: "B", E: "D", C: "A" } : { wip: "target" },
        );
        const done = await session.waitForText(/No explicit selection|Rebase · Result/, {
          timeout: 10_000,
        });
        expect(done).not.toContain("not in the position");
      },
    );

  jjTest("still offers Retry for a destination that another command recorded", async () => {
    const repo = createSeveralTestRepo();
    repo.write("unsaved.txt", "an edit no command has seen\n");
    const session = await repo.open();
    await openRebase(session, ["B", "D"], "wip");
    repo.jj("status");
    await session.press("enter");
    await session.waitForText(/then press Enter again\./, { timeout: 20_000 });
    repo.breakConfig(true);
    session.writeRaw("A");
    await session.waitForText(/Enter Retry/, { timeout: 20_000 });
    repo.breakConfig(false);
    await session.press("enter");
    await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
    expect(repo.parents()).toMatchObject({ B: "A", D: "C" });
  });

  jjTest("says what else happens to each, and ends on the one it opened on", async () => {
    const repo = createSeveralTestRepo();
    // B becomes empty on target, and D conflicts there.
    repo.jj("edit", repo.one("target"));
    repo.write("B.txt", "B\n");
    repo.write("D.txt", "another\n");
    repo.jj("edit", repo.one("wip"));
    const session = await repo.open();
    await openRebase(session, ["B", "D", "wip"], "target");
    const preview = (await session.text()).replace(/\s+/g, " ");
    expect(preview).toMatch(/"D" will have conflicts\./);
    expect(preview).toMatch(/"B" will become empty and will stay in history\./);
    await session.press("enter");
    const done = await session.waitForText(/Moved 3 revisions onto/, { timeout: 25_000 });
    expect(done).toContain("Esc Close");
    expect(repo.parents()).toMatchObject({ B: "target", D: "B", wip: "D", C: "A", E: "C" });
    await closeResult(session);
    // `wip` was highlighted at R, and it moved.
    session.writeRaw("m");
    const marked = await session.waitForText(/1 selected/, { timeout: 5_000 });
    expect(marked).toMatch(/Selected \w{8} ⧉ .*\n.*│ +(?:\(conflict\) )?wip/);
  });

  jjTest("counts 25 in a narrow window and keeps the keys in view", async () => {
    const names = Array.from({ length: 25 }, (_, index) => `n${index + 1}`);
    const repo = createSeveralTestRepo(names);
    const session = await repo.open(33, 24);
    await session.waitForText(/wip/, { timeout: 15_000 });
    await session.press("down");
    session.writeRaw("v");
    for (let index = 1; index < names.length; index += 1) session.writeRaw("j");
    await harness.waitForSnapshot(session, (text) => /n25|n1\b/.test(text), 10_000);
    session.writeRaw("R");
    await session.waitForText(/Rebase · 25 sources/, { timeout: 10_000 });
    session.writeRaw("G");
    const text = await session.waitForText(/Enter Rebase/, { timeout: 30_000 });
    // The caption wraps beside the graph.
    expect(text).toMatch(/rebase 25[\s│…]+revisions onto/);
    expect(text).toContain("Esc Cancel");
  });
});
