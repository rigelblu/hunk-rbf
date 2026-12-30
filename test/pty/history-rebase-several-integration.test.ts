import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  const hunkConfig = join(root, "config", "hunk", "config.toml");
  mkdirSync(dirname(hunkConfig), { recursive: true });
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
    /** Commit `name` on the named parents with a file of its own, and leave `@` where it is. */
    add: (name: string, ...parents: string[]) => {
      jj("new", ...parents.map(one), "-m", name);
      write(`${name}.txt`, `${name}\n`);
      jj("edit", one("wip"));
    },
    /** Open history, on the default view or on a revset. */
    open: (cols = 100, rows = 44, revset?: string) => {
      const view = revset ? `history_revset = '${revset}'\n` : "";
      writeFileSync(hunkConfig, `history_view = "jj"\n${view}`);
      return harness.launchHunk({
        args: ["log", "--vcs", "jj", "--no-extensions", "--color", "never"],
        cwd: repo,
        env,
        cols,
        rows,
      });
    },
  };
}

/** Close a result, and wait: a terminal reads Esc and a letter sent together as Alt with it. */
async function closeResult(session: Session) {
  await session.press("escape");
  await harness.waitForSnapshot(session, (text) => !/Esc (Dismiss|Close)/.test(text), 10_000);
}

type Repo = ReturnType<typeof createSeveralTestRepo>;

/**
 * Wait for the clock's next second. A commit's time has whole seconds, and JJ refuses a rebase that
 * makes the same commit as an earlier one: "Newly-created commit … already exists".
 */
async function nextSecond() {
  const second = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) === second) await Bun.sleep(20);
}

/** Click a revision's title row, which highlights it. */
const highlight = (session: Session, name: string) =>
  session.click(new RegExp(`(?<=[│╯~] {2,})${name}(?= *$)`, "m"));

/** Mark each named revision, which leaves the last one highlighted. */
async function mark(session: Session, names: string[]) {
  await session.waitForText(/target/, { timeout: 15_000 });
  for (const [index, name] of names.entries()) {
    await highlight(session, name);
    session.writeRaw("m");
    await session.waitForText(new RegExp(`${index + 1} selected`), { timeout: 5_000 });
  }
}

/** Mark the named revisions, press R and go to the destination. */
async function openRebase(session: Session, names: string[], destination: string) {
  await mark(session, names);
  session.writeRaw("R");
  await session.waitForText(new RegExp(`Rebase · ${names.length} revision`), { timeout: 10_000 });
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
    expect(preview).toContain("3 revisions above stay behind.");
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
      await nextSecond();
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
    const opened = await session.waitForText(/Rebase · 3 revisions/, { timeout: 10_000 });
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
    const refused = await session.waitForText(/selected range changed|Rebase · \d+ revision/, {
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
    await session.waitForText(/Rebase · 2 revisions/, { timeout: 10_000 });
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
          await session.waitForText(/Rebase · 1 revision/, { timeout: 10_000 });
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
    await session.waitForText(/Rebase · 25 revisions/, { timeout: 10_000 });
    session.writeRaw("G");
    const text = await session.waitForText(/Enter Rebase/, { timeout: 30_000 });
    // The caption wraps beside the graph.
    expect(text).toMatch(/rebase 25[\s│…]+revisions onto/);
    expect(text).toContain("Esc Cancel");
  });
});

const REFUSED_DESTINATION = "This revision moves too. Pick another one as the destination.";

/** Press R and `s` on what is marked, and wait until the dock says so. */
async function openStack(session: Session) {
  session.writeRaw("R");
  await session.waitForText(/s With descendants/, { timeout: 10_000 });
  session.writeRaw("s");
  await session.waitForText(/s \[With descendants\]/, { timeout: 10_000 });
}

/** Choose the place for a stack and wait for a preview of that placement. */
async function placeStack(session: Session, destination: string, key: "o" | "A" | "B" = "o") {
  await highlight(session, destination);
  session.writeRaw(key);
  const placement = { o: "onto", A: "after", B: "before" }[key];
  return harness.waitForSnapshot(
    session,
    (text) => text.includes(`<< ${placement} >>`) && text.includes("Enter Rebase"),
    20_000,
  );
}

/** Undo the last move and wait until the graph is back. */
async function undo(session: Session, repo: Repo, start: Record<string, string>) {
  await closeResult(session);
  session.writeRaw("u");
  await session.waitForText(/Enter Undo/, { timeout: 15_000 });
  await session.press("enter");
  await harness.waitForSnapshot(
    session,
    () => JSON.stringify(repo.parents()) === JSON.stringify(start),
    15_000,
  );
  await session.waitForText(/m Select/, { timeout: 15_000 });
}

/** Leave `wip` out of the graph, with an empty working copy on `base` in its place. */
function withoutWip(repo: Repo) {
  repo.jj("new", repo.one("base"));
  repo.jj("abandon", repo.one("wip"));
}

describe("hk-88.3 Rebase with everything on top", () => {
  for (const opened of ["C", "E"])
    jjTest(`moves the stack on C from ${opened}, ends on it, and one Undo is enough`, async () => {
      const repo = createSeveralTestRepo();
      const start = repo.parents();
      const session = await repo.open();
      await mark(session, ["C"]);
      if (opened !== "C") await highlight(session, opened);
      await openStack(session);
      const preview = await placeStack(session, "target");
      expect(preview.match(/<< move >>/g)).toHaveLength(4);
      expect(preview).toContain("Rebase · 4 revisions, with descendants");
      expect(preview).toContain(
        `<< onto >> rebase revisions ${repo.changeId("C")} with descendants onto ${repo.changeId("target")}`,
      );
      expect(preview).not.toMatch(/behind|will no longer merge|not in this view/);
      await applyRebase(session, repo, { C: "target", D: "C", E: "D", wip: "E", B: "A" });
      await session.waitForText(/4 revisions rebased\./, { timeout: 5_000 });
      await closeResult(session);
      session.writeRaw("m");
      const marked = await session.waitForText(/1 selected/, { timeout: 5_000 });
      expect(marked).toMatch(new RegExp(`Selected ${repo.changeId(opened)} ⧉`));
      session.writeRaw("M");
      await session.waitForText(/No explicit selection/, { timeout: 5_000 });
      await undo(session, repo, start);
    });

  jjTest("keeps two marked in one stack together", async () => {
    const repo = createSeveralTestRepo();
    const session = await repo.open();
    await mark(session, ["B", "D"]);
    await openStack(session);
    const preview = await placeStack(session, "target");
    expect(preview).toContain(`rebase revisions ${repo.changeId("B")} with descendants onto`);
    expect(preview.match(/<< move >>/g)).toHaveLength(5);
    await applyRebase(session, repo, { B: "target", C: "B", D: "C", E: "D", wip: "E" });
    await session.waitForText(/5 revisions rebased\./, { timeout: 5_000 });
  });

  jjTest("puts the stack after and before a revision under it", async () => {
    const repo = createSeveralTestRepo();
    const start = repo.parents();
    const session = await repo.open();
    for (const [destination, key] of [
      ["A", "A"],
      ["B", "B"],
    ] as const) {
      await mark(session, ["D"]);
      await openStack(session);
      const preview = await placeStack(session, destination, key);
      expect(preview).toContain("2 other revisions will be rebased.");
      await applyRebase(session, repo, { D: "A", E: "D", wip: "E", B: "wip", C: "B" });
      await session.waitForText(/3 revisions rebased\./, { timeout: 5_000 });
      await undo(session, repo, start);
    }
  });

  jjTest("keeps a merge's other parent, and says when JJ has to drop it", async () => {
    const repo = createSeveralTestRepo();
    repo.add("M", "C", "target");
    const start = repo.parents();
    const session = await repo.open();
    await mark(session, ["C"]);
    await openStack(session);
    expect(await placeStack(session, "base")).not.toContain("no longer merge");
    await applyRebase(session, repo, { C: "base", M: "C,target" });
    await session.waitForText(/5 revisions rebased\./, { timeout: 5_000 });
    await undo(session, repo, start);

    await mark(session, ["C"]);
    await openStack(session);
    const names = `${repo.changeId("M")} "M" X ${repo.changeId("target")} "target".`;
    expect(await placeStack(session, "target", "B")).toContain(
      `Warning: ${names.replace("X", "will no longer merge")}`,
    );
    await applyRebase(session, repo, { C: "base", M: "C" });
    expect(repo.parents().target!.split(",").sort()).toEqual(["M", "wip"]);
    const done = await session.waitForText(/Moved 5 revisions before/, { timeout: 5_000 });
    expect(done).toContain(names.replace("X", "no longer merges"));
    expect(done).not.toContain("Error:");
  });

  jjTest("counts what the view leaves out, and moves it", async () => {
    const repo = createSeveralTestRepo();
    const session = await repo.open(100, 44, `all() ~ ${repo.one("D")}`);
    await mark(session, ["C"]);
    await openStack(session);
    const preview = await placeStack(session, "target");
    expect(preview.match(/<< move >>/g)).toHaveLength(3);
    expect(preview).toContain("Rebase · 4 revisions, with descendants");
    expect(preview).toContain("4 revisions will move, 1 of them not in this view.");
    await applyRebase(session, repo, { C: "target", D: "C", E: "D", wip: "E" });
  });

  for (const marked of [["C"], ["C", "Y"]])
    jjTest(`refuses a destination in the stack of ${marked.join(" and ")}`, async () => {
      const repo = createSeveralTestRepo();
      repo.add("Y", "target");
      const session = await repo.open(100, 44, `all() ~ ${repo.one("D")}`);
      await mark(session, marked);
      const before = repo.operation();
      await openStack(session);
      /** Try every placement on the current destination; none may offer Enter. */
      const refusesAll = async () => {
        for (const [key, placement] of [
          ["A", "after"],
          ["B", "before"],
          ["o", "onto"],
        ] as const) {
          session.writeRaw(key);
          const text = await harness.waitForSnapshot(
            session,
            (text) =>
              text.includes(`[${placement[0]!.toUpperCase()}${placement.slice(1)}]`) &&
              text.includes(REFUSED_DESTINATION),
            20_000,
          );
          expect(text).not.toContain("Enter Rebase");
        }
      };
      // JJ hasn't listed the stack yet, so only the check itself can refuse the hidden one.
      session.writeRaw("F");
      await session.waitForText(/Bookmark, tag or revision ID/, { timeout: 10_000 });
      await session.type(repo.changeId("D"));
      await session.press("enter");
      await session.waitForText(/Enter Choose/, { timeout: 15_000 });
      await session.press("enter");
      await session.waitForText(/Destination \(not in view\)|moves too/, { timeout: 15_000 });
      await refusesAll();
      await highlight(session, "E");
      await refusesAll();
      expect(repo.operation()).toBe(before);
    });

  jjTest("asks again when another program puts one more on top", async () => {
    const repo = createSeveralTestRepo();
    const session = await repo.open();
    await mark(session, ["C"]);
    await openStack(session);
    await placeStack(session, "target");
    repo.jj("new", repo.one("E"), "-m", "late");
    await session.press("enter");
    const again = await session.waitForText(/then press Enter again\./, { timeout: 20_000 });
    expect(again).toContain("Rebase · 5 revisions, with descendants");
    expect(again).toContain("Enter Rebase");
    expect(repo.parents()).toMatchObject({ C: "B", late: "E" });
    await applyRebase(session, repo, { C: "target", E: "D", late: "E", wip: "E" });
    await session.waitForText(/Moved 5 revisions onto/, { timeout: 5_000 });
  });

  jjTest("says what stays behind without s, and starts every Rebase without it", async () => {
    const repo = createSeveralTestRepo();
    const start = repo.parents();
    const session = await repo.open();
    await openRebase(session, ["D"], "target");
    const onto = await session.waitForText(/2 revisions above stay behind\./, { timeout: 20_000 });
    expect(onto).toMatch(/Rebase · 1 revision *$/m);
    expect(onto).not.toContain("Scope");
    session.writeRaw("A");
    await session.waitForText(/2 other revisions will be rebased\./, { timeout: 20_000 });
    /** Open Rebase again and check that nothing of the last one is left. */
    const opensPlain = async () => {
      session.writeRaw("R");
      const text = await session.waitForText(/s With descendants/, { timeout: 10_000 });
      expect(text.match(/<< move >>/g)).toHaveLength(1);
      expect(text).toMatch(/Rebase · 1 revision *$/m);
    };
    session.writeRaw("s");
    await session.waitForText(/s \[With descendants\]/, { timeout: 10_000 });
    await session.press("escape");
    await session.waitForText(/1 selected/, { timeout: 10_000 });
    await opensPlain();
    session.writeRaw("s");
    await session.waitForText(/s \[With descendants\]/, { timeout: 10_000 });
    await placeStack(session, "target");
    await applyRebase(session, repo, { D: "target", E: "D", wip: "E" });
    await undo(session, repo, start);
    await opensPlain();
  });

  jjTest("counts the ones that are in place already", async () => {
    const repo = createSeveralTestRepo(["A", "B", "C"]);
    withoutWip(repo);
    const session = await repo.open();
    await mark(session, ["A"]);
    await openStack(session);
    expect(await placeStack(session, "target", "B")).toContain(
      "Rebase · 3 revisions, with descendants",
    );
    await applyRebase(session, repo, { A: "base", B: "A", C: "B", target: "C" });
    await session.waitForText(/3 revisions rebased\./, { timeout: 5_000 });
  });

  for (const hidden of [[], ["D", "E"]])
    jjTest(`counts a stack in place with ${hidden.length} of it hidden`, async () => {
      const repo = createSeveralTestRepo();
      repo.add("Y", "target");
      const session = await repo.open(
        100,
        44,
        ["all()", ...hidden.map((name) => repo.one(name))].join(" ~ "),
      );
      await mark(session, ["C", "Y"]);
      await openStack(session);
      const preview = await placeStack(session, "B");
      expect(preview).toContain("Rebase · 5 revisions, with descendants");
      expect(preview.match(/<< move >>/g)).toHaveLength(5 - hidden.length);
      expect(preview.includes("5 revisions will move, 2 of them not in this view.")).toBe(
        hidden.length > 0,
      );
      await applyRebase(session, repo, { C: "B", D: "C", E: "D", wip: "E", Y: "B" });
      await session.waitForText(/5 revisions rebased\./, { timeout: 5_000 });
    });

  for (const [other, destination, key, isRefused] of [
    ["D", "target", "o", true],
    ["base", "target", "o", false],
    ["target", "target", "B", true],
  ] as const)
    jjTest(`with E on D and a second E on ${other}, ${key} ${destination}`, async () => {
      const repo = createSeveralTestRepo();
      withoutWip(repo);
      // Two writers from one operation, each with its own version of E.
      const start = repo.operation();
      repo.jj("describe", "-r", repo.one("E"), "-m", "E one");
      const late = ["--ignore-working-copy", "--at-op", start];
      if (other === "D") repo.jj(...late, "describe", "-r", repo.one("E"), "-m", "E two");
      else repo.jj(...late, "rebase", "-s", repo.one("E"), "-o", repo.one(other));
      repo.jj("status");
      const before = repo.operation();
      const session = await repo.open();
      await mark(session, ["C"]);
      await openStack(session);
      if (!isRefused) {
        await placeStack(session, destination);
        await applyRebase(session, repo, { C: "target", D: "C", "E one": "D", E: "base" });
        return;
      }
      await highlight(session, destination);
      session.writeRaw(key);
      const refused = await session.waitForText(/A revision on top is divergent/, {
        timeout: 20_000,
      });
      expect(refused.replace(/\s+/g, " ")).toContain(
        "A revision on top is divergent, and Hunk can't tell its versions apart in the preview. Nothing was moved.",
      );
      expect(refused).not.toContain("Enter Rebase");
      expect(repo.operation()).toBe(before);
    });

  jjTest("asks for a refresh when a divergent row on top got a new version", async () => {
    const repo = createSeveralTestRepo();
    withoutWip(repo);
    const start = repo.operation();
    repo.jj("describe", "-r", repo.one("E"), "-m", "E one");
    const late = ["--ignore-working-copy", "--at-op", start];
    repo.jj(...late, "rebase", "-s", repo.one("E"), "-o", repo.one("base"));
    repo.jj("edit", repo.one("C"));
    repo.write("unsaved.txt", "an edit no command has seen\n");
    const session = await repo.open();
    await mark(session, ["C"]);
    await openStack(session);
    expect((await placeStack(session, "target")).match(/<< move >>/g)).toHaveLength(3);
    // Recording the edits of C gives D and `E one` new versions too.
    repo.jj("status");
    await session.press("enter");
    const refused = await session.waitForText(/then press Enter again|changed after history/, {
      timeout: 20_000,
    });
    expect(refused).toContain(
      "A revision on top changed after history was loaded. Refresh history, then try again.",
    );
    expect(refused).not.toContain("Enter Rebase");
    expect(refused.match(/<< move >>/g)).toHaveLength(3);
    expect(repo.parents()).toMatchObject({ C: "B", D: "C", "E one": "D" });
  });

  jjTest("keeps the keys in view in a narrow window, and s works by click", async () => {
    const names = Array.from({ length: 24 }, (_, index) => `n${index + 1}`);
    const repo = createSeveralTestRepo(names);
    const session = await repo.open(33, 24, `all() ~ ${repo.one("base")} ~ root()`);
    await session.waitForText(/wip/, { timeout: 15_000 });
    session.writeRaw("G");
    await highlight(session, "n1");
    session.writeRaw("R");
    await session.waitForText(/Rebase · 1 revision *$/m, { timeout: 10_000 });
    session.writeRaw("s");
    await session.waitForText(/\[With descendants\]/, { timeout: 10_000 });
    session.writeRaw("g");
    await session.click("With descendants");
    await harness.waitForSnapshot(session, (text) => !text.includes("[With descendants]"), 10_000);
    await session.click("With descendants");
    await session.waitForText(/\[With descendants\]/, { timeout: 10_000 });
    session.writeRaw("G");
    const text = await session.waitForText(/Enter Rebase/, { timeout: 30_000 });
    expect(text).toContain("Rebase · 25 revisions");
    expect(text).toContain("Esc Cancel");
  });
});
