import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createJjEditTestRepo, EDIT_TEST_ROWS } from "../helpers/jjEditTestRepo";
import { createPtyHarness } from "./harness";

const jjTest = Bun.which("jj") && process.platform !== "win32" ? test : test.skip;
const harness = createPtyHarness();
const roots: Array<() => void> = [];
setDefaultTimeout(90_000);
afterEach(async () => {
  await harness.cleanup();
  for (const remove of roots.splice(0)) remove();
});

const EDIT_KEY = "e";
/** Open the fixture's history. `slow` holds the edit that counts, not its dry run. */
async function openEditTest({ keybindings = "", slow = false } = {}) {
  const repo = createJjEditTestRepo();
  roots.push(repo.dispose);
  mkdirSync(join(repo.env.XDG_CONFIG_HOME, "hunk"), { recursive: true });
  writeFileSync(
    join(repo.env.XDG_CONFIG_HOME, "hunk", "config.toml"),
    `history_view = "jj"\n${keybindings}`,
  );
  const bin = join(repo.root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "jj"),
    `#!/bin/sh\ncase " $* " in *" --no-integrate-operation "*) ;; *" edit "*) ${slow ? "sleep 2" : ":"} ;; esac\nexec ${JSON.stringify(Bun.which("jj"))} "$@"\n`,
    { mode: 0o755 },
  );
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
    cwd: repo.dir,
    env: { ...repo.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
    cols: 100,
    rows: 34,
  });
  await session.waitForText(EDIT_TEST_ROWS.parse, { timeout: 20_000 });
  return { repo, session };
}

/** Name the row the `@` glyph stands on, by the line under it. */
function currentRow(text: string) {
  const lines = text.split("\n");
  return lines[lines.findIndex((line) => /^ +(│ )*@ /.test(line)) + 1] ?? "";
}

/** Count the edits JJ made current. */
const editsOf = (repo: ReturnType<typeof createJjEditTestRepo>) =>
  repo.operations().filter((operation) => operation.startsWith("edit commit")).length;

jjTest("e makes the highlighted revision my working copy, quietly, and u undoes it", async () => {
  const { repo, session } = await openEditTest();
  const files = repo.files();
  await session.click(EDIT_TEST_ROWS.validate);
  await session.press(EDIT_KEY);
  const edited = await harness.waitForSnapshot(
    session,
    (text) => currentRow(text).includes(EDIT_TEST_ROWS.validate) && text.includes("m Select"),
    20_000,
  );
  expect(edited).not.toContain("History refreshed.");
  expect(edited).not.toContain("no description set");
  expect(repo.template("@", "description.first_line()")).toBe(EDIT_TEST_ROWS.validate);
  expect(Object.keys(repo.files())).toEqual(repo.tracked("@"));
  expect(editsOf(repo)).toBe(1);

  session.writeRaw("u");
  await session.waitForText(/Enter Undo/, { timeout: 20_000 });
  await session.press("enter");
  await harness.waitForSnapshot(
    session,
    (text) => currentRow(text).includes("no description set"),
    20_000,
  );
  expect(repo.files()).toEqual(files);
});

jjTest("a row that can't be my working copy says why, and nothing moves", async () => {
  const { repo, session } = await openEditTest();
  const operations = repo.operations();
  for (const [row, notice] of [
    ["no description set", "This is already your working copy."],
    [
      "docs: start the readme",
      "Can't change to an immutable revision. Press n for a new revision on top.",
    ],
    [
      EDIT_TEST_ROWS.agent,
      "This is workspace agent's working copy. Press n for a new revision on top.",
    ],
  ] as const) {
    await session.click(row);
    await session.press(EDIT_KEY);
    await session.waitForText(notice, { timeout: 10_000 });
  }
  expect(repo.operations()).toEqual(operations);
  expect(repo.run(repo.agentDir, ["status"])).toContain(EDIT_TEST_ROWS.agent);
});

jjTest("a conflicted revision is edited, and says its files have conflict markers", async () => {
  const { repo, session } = await openEditTest();
  await session.click(EDIT_TEST_ROWS.conflicted);
  await session.press(EDIT_KEY);
  const text = await session.waitForText(
    "This revision has conflicts, so your files contain conflict markers.",
    { timeout: 20_000 },
  );
  expect(currentRow(text)).toContain(EDIT_TEST_ROWS.conflicted);
  expect(text).not.toContain("Esc Close");
  expect(repo.files()["shared.ts"]).toContain("<<<<<<<");
});

jjTest("a second e while JJ works runs nothing", async () => {
  const { repo, session } = await openEditTest({ slow: true });
  await session.click(EDIT_TEST_ROWS.validate);
  await session.press(EDIT_KEY);
  await session.waitForText("Changing working copy…", { timeout: 20_000 });
  await session.waitForText("Ctrl+C Interrupt", { timeout: 20_000 });
  await session.press(EDIT_KEY);
  await harness.waitForSnapshot(
    session,
    (text) => currentRow(text).includes(EDIT_TEST_ROWS.validate) && text.includes("m Select"),
    20_000,
  );
  expect(editsOf(repo)).toBe(1);
});

jjTest("the Commit menu edits too, and the key can be another one or none", async () => {
  const first = await openEditTest({
    keybindings: '[keybindings]\n"hunk.history.changeWorkingCopy" = "w"\n',
  });
  await first.session.click(EDIT_TEST_ROWS.validate);
  await first.session.press(EDIT_KEY);
  await first.session.press("?");
  await first.session.waitForText("Controls help", { timeout: 10_000 });
  await first.session.press("pagedown");
  await first.session.waitForText(/w +change working copy/, { timeout: 10_000 });
  await first.session.press("escape");
  expect(editsOf(first.repo)).toBe(0);
  await first.session.press("w");
  await harness.waitForSnapshot(
    first.session,
    (text) => currentRow(text).includes(EDIT_TEST_ROWS.validate),
    20_000,
  );
  expect(editsOf(first.repo)).toBe(1);

  const { repo, session } = await openEditTest({
    keybindings: '[keybindings]\n"hunk.history.changeWorkingCopy" = false\n',
  });
  await session.click(EDIT_TEST_ROWS.validate);
  await harness.pressAndWaitForText(session, "f10", /Refresh history/, { timeout: 10_000 });
  await session.click(/(?:^| )Commit(?: |$)/);
  const menu = await session.waitForText("New between…", { timeout: 10_000 });
  expect(menu.indexOf("Change working copy")).toBeGreaterThan(
    menu.indexOf("Edit full description…"),
  );
  expect(menu.indexOf("Change working copy")).toBeLessThan(menu.indexOf("New revision"));
  await session.click("Change working copy");
  await harness.waitForSnapshot(
    session,
    (text) => currentRow(text).includes(EDIT_TEST_ROWS.validate),
    20_000,
  );
  expect(editsOf(repo)).toBe(1);
});

test("Git history answers that it has no such action", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hunk-edit-git-")));
  roots.push(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const child = Bun.spawnSync(
      ["git", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args],
      { cwd: dir },
    );
    if (child.exitCode) throw new Error(child.stderr.toString());
    return child.stdout.toString();
  };
  git("init");
  for (const subject of ["older commit", "newest commit"]) {
    writeFileSync(join(dir, "file.txt"), `${subject}\n`);
    git("add", ".");
    git("commit", "-m", subject);
  }
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "git", "--color", "never", "--no-extensions"],
    cwd: dir,
    env: { HUNK_MCP_DISABLE: "1" },
    cols: 100,
    rows: 30,
  });
  await session.waitForText("older commit", { timeout: 20_000 });
  for (const subject of ["newest commit", "older commit"]) {
    await session.click(subject);
    await session.press(EDIT_KEY);
    const text = await session.waitForText("This provider does not offer this action.", {
      timeout: 10_000,
    });
    expect(text).toContain("Esc Close");
    await session.press("escape");
    await harness.waitForSnapshot(session, (next) => !next.includes("Esc Close"), 10_000);
  }
  expect(git("status", "--porcelain")).toBe("");
});
