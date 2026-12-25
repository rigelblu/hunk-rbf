import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJjVcsAdapter } from ".";
import { recordJjWorkingCopy } from "./history";

const jjTest = Bun.which("jj") ? test : test.skip;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Make a repository with a second workspace, and a way to list what `@` holds as recorded. */
function createRecordTestRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-jj-record-")));
  roots.push(root);
  const repo = join(root, "repo");
  const jj = (args: string[], cwd = repo) => {
    const result = Bun.spawnSync(
      ["jj", "--config", 'user.name="Test"', "--config", "user.email=test@example.com", ...args],
      { cwd, stdin: "ignore" },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  jj(["git", "init", repo], root);
  jj(["describe", "-m", "work"]);
  return {
    root,
    repo,
    jj,
    recorded: () =>
      jj(["--ignore-working-copy", "diff", "-r", "@", "--name-only"]).split("\n").filter(Boolean),
    operations: () =>
      jj(["--ignore-working-copy", "op", "log", "--no-graph", "-T", 'id ++ "\\n"'])
        .split("\n")
        .filter(Boolean).length,
  };
}

jjTest("records the edits once, and opening or watching history never does", async () => {
  const { repo, recorded, operations } = createRecordTestRepo();
  writeFileSync(join(repo, "edited.txt"), "new\n");
  const { history } = createJjVcsAdapter();
  const before = operations();
  const source = await history.open({ all: true }, { cwd: repo });
  await source.read({ limit: 10 });
  await source.close();
  await history.watchSignature({ all: true }, { cwd: repo });
  expect(recorded()).toEqual([]);
  expect(operations()).toBe(before);

  await history.recordWorkingCopy({ cwd: repo });
  expect(recorded()).toEqual(["edited.txt"]);
  await history.recordWorkingCopy({ cwd: repo });
  expect(operations()).toBe(before + 1);
});

jjTest("gives JJ's reason when the working copy is stale", async () => {
  const { root, repo, jj } = createRecordTestRepo();
  const other = join(root, "other");
  jj(["workspace", "add", "--name", "other", other]);
  jj(["describe", "-r", "other@", "-m", "rewritten from outside"]);
  writeFileSync(join(repo, "base.txt"), "x\n");
  jj(["rebase", "-r", "other@", "-d", "@"]);
  await expect(recordJjWorkingCopy({ cwd: other })).rejects.toThrow(/^The working copy is stale/);
});
