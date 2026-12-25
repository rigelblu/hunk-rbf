import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitVcsAdapter } from "../../packages/hunk-git/src";
import { createWatchObserver } from "../../packages/hunk/src/core/watch/observer";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const createTempDir = (prefix: string) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(root);
  return root;
};

/** Run Git as nobody in particular, so a test needs no configured identity. */
function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, stdin: "ignore" },
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

for (const place of ["a checkout", "a linked worktree", "a bare repository"] as const)
  test(`hears every ref change and no index write in ${place}`, async () => {
    const main = createTempDir("hunk-git-history-targets-");
    git(main, "init", "-b", "main");
    writeFileSync(join(main, "file.txt"), "first\n");
    git(main, "add", "file.txt");
    git(main, "commit", "-m", "first");
    let cwd = main;
    if (place !== "a checkout") {
      cwd = createTempDir("hunk-git-history-targets-other-");
      rmSync(cwd, { recursive: true });
      if (place === "a linked worktree") git(main, "worktree", "add", "-b", "linked", cwd);
      else git(main, "clone", "--bare", main, cwd);
    }
    const plan = GitVcsAdapter.history!.watchPlan!({}, { cwd });
    expect(plan.coverage).toBe("hybrid");
    let events = 0;
    const observer = createWatchObserver(plan, {
      onEvent: () => {
        events += 1;
      },
      onError: (error) => {
        throw error;
      },
    });
    await observer.ready;
    /** Run one step, and tell whether an event came. */
    const hears = async (step: () => unknown, waitMs = 3_000) => {
      await Bun.sleep(100);
      events = 0;
      step();
      const deadline = Date.now() + waitMs;
      while (events === 0 && Date.now() < deadline) await Bun.sleep(20);
      return events > 0;
    };
    try {
      const steps: Array<[string, () => unknown]> = [
        ["branch", () => git(cwd, "branch", "feature")],
        ["tag", () => git(cwd, "tag", "v1")],
        ["remote ref", () => git(cwd, "update-ref", "refs/remotes/origin/main", "HEAD")],
        ["packed refs", () => git(cwd, "pack-refs", "--all")],
        ["switch", () => git(cwd, "symbolic-ref", "HEAD", "refs/heads/feature")],
      ];
      if (place !== "a bare repository") {
        steps.push(["commit", () => git(cwd, "commit", "--allow-empty", "-m", "second")]);
        writeFileSync(join(cwd, "file.txt"), "changed\n");
        expect(await hears(() => git(cwd, "add", "file.txt"), 600), "index write").toBe(false);
      }
      for (const [name, step] of steps) expect(await hears(step), name).toBe(true);
    } finally {
      await observer.close();
    }
  }, 30_000);
