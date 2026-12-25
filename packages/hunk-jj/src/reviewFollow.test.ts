import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionVcsHistoryCommit, ExtensionVcsShowInput } from "hunkdiff/extension";
import { JjVcsAdapter } from ".";
import { openJjHistory } from "./history";
import { getJjFollowSignature, jjFollowTitle, planJjRevisionShow } from "./reviewFollow";

const CHANGE = "muvuynsykmnopqrstuvwxyzklmnopqrs";
const jjTest = Bun.which("jj") ? test : test.skip;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const commitTest = (patch: Partial<ExtensionVcsHistoryCommit> = {}): ExtensionVcsHistoryCommit => ({
  revisionId: "a".repeat(40),
  displayId: "muvuynsy",
  parentRevisionIds: [],
  subject: "Subject",
  authorName: "Test",
  authoredAt: "2026-01-01T00:00:00Z",
  decorations: [],
  logicalId: CHANGE,
  isImmutable: false,
  isDivergent: false,
  ...patch,
});

const showTest = (ref: string): ExtensionVcsShowInput => ({
  kind: "show",
  ref,
  followsLogicalChange: true,
  options: {},
});

/** Make a repository with one described revision, an empty working copy, and helpers to read it. */
function createFollowTestRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-jj-follow-")));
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
  writeFileSync(join(repo, "first.txt"), "one\n");
  jj(["describe", "-m", "first"]);
  jj(["new", "-m", "second"]);
  const operations = () =>
    jj(["--ignore-working-copy", "op", "log", "--no-graph", "-T", 'id ++ "\\n"'])
      .split("\n")
      .filter(Boolean).length;
  const change = (revset: string) =>
    jj(["--ignore-working-copy", "log", "--no-graph", "-r", revset, "-T", "change_id"]);
  return { root, repo, jj, operations, change };
}

describe("planJjRevisionShow", () => {
  test("follows a change that can still be rewritten, and pins every other revision", () => {
    expect(planJjRevisionShow(commitTest())).toEqual({
      kind: "revision-show",
      revisionId: CHANGE,
      followsLogicalChange: true,
    });
    const pinned = { kind: "revision-show" as const, revisionId: "a".repeat(40) };
    for (const patch of [
      { isImmutable: true },
      { isImmutable: undefined },
      { isDivergent: true },
      { isDivergent: undefined },
      { logicalId: undefined },
      { logicalId: "muvuynsy" },
    ])
      expect(planJjRevisionShow(commitTest(patch)), JSON.stringify(patch)).toEqual(pinned);
  });

  test("a comparison with a chosen parent stays a range between two versions", async () => {
    const parent = "b".repeat(40);
    expect(
      await JjVcsAdapter.history!.planReview(
        commitTest({ parentRevisionIds: [parent] }),
        { cwd: "." },
        { parentRevisionId: parent },
      ),
    ).toEqual({
      kind: "revision-range",
      fromRevisionId: parent,
      toRevisionId: "a".repeat(40),
    });
  });
});

test("jjFollowTitle names the change and the working copy it is", () => {
  const workspace = (name: string) => ({
    kind: "ref" as const,
    label: `@${name}`,
    workspaceName: name,
  });
  const title = (decorations: ExtensionVcsHistoryCommit["decorations"]) =>
    jjFollowTitle("demo", CHANGE, commitTest({ decorations }));
  expect(title([])).toBe("demo show muvuynsy");
  expect(title([{ kind: "head", label: "@" }, workspace("default")])).toBe(
    "demo show muvuynsy (@)",
  );
  expect(title([workspace("agent")])).toBe("demo show muvuynsy (agent@)");
  expect(jjFollowTitle("demo", "a".repeat(40), commitTest())).toBe(`demo show ${"a".repeat(40)}`);
});

jjTest("opens a hidden older version on itself, not on the version that replaced it", async () => {
  const { repo, jj } = createFollowTestRepo();
  const older = jj(["log", "--no-graph", "-r", "@", "-T", "commit_id"]);
  jj(["describe", "-m", "second, reworded"]);
  const newest = jj(["log", "--no-graph", "-r", "@", "-T", "commit_id"]);
  for (const graphStyle of ["default", "native"] as const) {
    const source = await openJjHistory(
      { kind: "expression", expression: `${older} | ${newest}` },
      { cwd: repo, graphStyle },
    );
    const { commits } = await source.read({ limit: 10 });
    await source.close();
    const find = (id: string) => commits.find((commit) => commit.revisionId === id)!;
    expect(find(older).isDivergent, graphStyle).toBeUndefined();
    expect(planJjRevisionShow(find(older))).toEqual({ kind: "revision-show", revisionId: older });
    expect(planJjRevisionShow(find(newest)).followsLogicalChange).toBe(true);
  }
});

describe("getJjFollowSignature", () => {
  jjTest(
    "records this workspace's working copy once per edit, and nothing without one",
    async () => {
      const { repo, operations, change } = createFollowTestRepo();
      const check = (ref: string) => getJjFollowSignature(showTest(ref), { cwd: repo });
      const current = change("@");
      const before = await check(current);
      const known = operations();
      expect(await check(current)).toBe(before);
      expect(operations()).toBe(known);

      writeFileSync(join(repo, "second.txt"), "edited\n");
      const edited = await check(current);
      expect(edited).not.toBe(before);
      expect(operations()).toBe(known + 1);
      expect(await check(current)).toBe(edited);
      expect(operations()).toBe(known + 1);
    },
  );

  jjTest("never records edits for a change that isn't a working copy", async () => {
    const { repo, operations, change } = createFollowTestRepo();
    const parent = change("@-");
    const before = await getJjFollowSignature(showTest(parent), { cwd: repo });
    const known = operations();
    writeFileSync(join(repo, "second.txt"), "edited\n");
    expect(await getJjFollowSignature(showTest(parent), { cwd: repo })).toBe(before);
    expect(operations()).toBe(known);
  });

  jjTest("records another workspace's working copy in that workspace's own folder", async () => {
    const { root, repo, jj, operations, change } = createFollowTestRepo();
    const agent = join(root, "agent");
    jj(["workspace", "add", "--name", "agent", agent]);
    const followed = change("agent@");
    const check = () => getJjFollowSignature(showTest(followed), { cwd: repo });
    const before = await check();
    const known = operations();
    writeFileSync(join(agent, "agent.txt"), "by the agent\n");
    writeFileSync(join(repo, "mine.txt"), "mine\n");
    const edited = await check();
    expect(edited).not.toBe(before);
    expect(operations()).toBe(known + 1);
    expect(jj(["--ignore-working-copy", "diff", "--name-only", "-r", followed])).toBe(
      "agent.txt\n",
    );
    expect(jj(["--ignore-working-copy", "diff", "--name-only", "-r", "@"])).toBe("");

    // Reloading for it leaves the edits in this workspace unrecorded, as they were.
    const loaded = await JjVcsAdapter.operations["revision-show"]!.load(showTest(followed), {
      cwd: repo,
    });
    expect(loaded.patchText).toContain("+by the agent");
    expect(operations()).toBe(known + 1);

    // Its folder is gone: the last recorded version is still readable.
    rmSync(agent, { recursive: true });
    expect(await check()).toBe(edited);
  });

  jjTest("keeps up with two workspaces on one change", async () => {
    const { root, repo, jj, change } = createFollowTestRepo();
    const [first, second] = ["agent1", "agent2"].map((name) => {
      jj(["workspace", "add", "--name", name, join(root, name)]);
      return join(root, name);
    }) as [string, string];
    const followed = change("agent1@");
    jj(["edit", followed], second);
    const check = () => getJjFollowSignature(showTest(followed), { cwd: repo });
    const before = await check();
    writeFileSync(join(first, "one.txt"), "by the first\n");
    const edited = await check();
    expect(edited).not.toBe(before);
    // Recording that left the second workspace stale. The first one still counts.
    expect(await check()).toBe(edited);
    writeFileSync(join(first, "one.txt"), "by the first, again\n");
    expect(await check()).not.toBe(edited);
  });

  jjTest("records nothing in a folder that now holds something else", async () => {
    const { root, repo, jj, operations, change } = createFollowTestRepo();
    const agent = join(root, "agent");
    jj(["workspace", "add", "--name", "agent", agent]);
    const followed = change("agent@");
    const check = () => getJjFollowSignature(showTest(followed), { cwd: repo });
    const before = await check();
    const recordedIn = (cwd: string) =>
      jj(["--ignore-working-copy", "diff", "--name-only"], cwd).trim();

    // Another workspace of this repository moved in.
    const moved = join(root, "agent2");
    jj(["workspace", "add", "--name", "agent2", moved]);
    rmSync(agent, { recursive: true });
    renameSync(moved, agent);
    writeFileSync(join(agent, "private.txt"), "not asked for\n");
    const known = operations();
    expect(await check()).toBe(before);
    expect(operations()).toBe(known);
    expect(recordedIn(agent)).toBe("");

    // Another repository did, and even holds a copy of this one's history.
    rmSync(agent, { recursive: true });
    cpSync(repo, agent, { recursive: true });
    writeFileSync(join(agent, "private.txt"), "not asked for\n");
    jj(["--ignore-working-copy", "edit", followed], agent);
    expect(await check()).toBe(before);
    expect(recordedIn(agent)).toBe("");
  });

  jjTest("reads the change, whatever a bookmark or a workspace is called", async () => {
    const { root, repo, jj, operations, change } = createFollowTestRepo();
    const agent = join(root, "agent");
    jj(["workspace", "add", "--name=-agent", agent]);
    const followed = change("working_copies() ~ @");
    jj(["bookmark", "create", followed, "-r", "@-"]);
    const commit = jj([
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      `change_id(${followed})`,
      "-T",
      "commit_id",
    ]);
    const check = () => getJjFollowSignature(showTest(followed), { cwd: repo });
    expect(await check()).toStartWith(`["${commit}"`);
    const known = operations();
    writeFileSync(join(agent, "agent.txt"), "by the agent\n");
    expect(await check()).not.toContain(commit);
    expect(operations()).toBe(known + 1);
  });

  jjTest("a change id typed at the command line records no other workspace", async () => {
    const { root, repo, jj, operations, change } = createFollowTestRepo();
    const agent = join(root, "agent");
    jj(["workspace", "add", "--name", "agent", agent]);
    writeFileSync(join(agent, "agent.txt"), "by the agent\n");
    const typed = { ...showTest(change("agent@")), followsLogicalChange: undefined };
    const known = operations();
    const { load, watchSignature } = JjVcsAdapter.operations["revision-show"]!;
    await load(typed, { cwd: repo });
    await watchSignature!(typed, { cwd: repo });
    expect(operations()).toBe(known);
  });

  jjTest("says in short why a change has no single version any more", async () => {
    const { repo, jj, change } = createFollowTestRepo();
    const followed = change("@-");
    const short = followed.slice(0, 8);
    const operation = jj(["--ignore-working-copy", "op", "log", "--no-graph", "-n1", "-T", "id"]);
    const check = () => getJjFollowSignature(showTest(followed), { cwd: repo });
    jj(["describe", "-r", followed, "-m", "one side"]);
    jj(["--at-op", operation, "describe", "-r", followed, "-m", "other side"]);
    await expect(check()).rejects.toThrow(`Change ${short} is divergent.`);
    jj(["abandon", `change_id(${followed})`]);
    await expect(check()).rejects.toThrow(`Change ${short} no longer exists.`);
    await expect(
      JjVcsAdapter.operations["revision-show"]!.load(showTest(followed), { cwd: repo }),
    ).rejects.toThrow(`Change ${short} no longer exists.`);
  });

  jjTest("gives jj's own first line for any other failure", async () => {
    const { repo } = createFollowTestRepo();
    const failing = showTest("not_a_function()");
    await expect(getJjFollowSignature(failing, { cwd: repo })).rejects.toThrow(
      "Failed to parse revset: Function `not_a_function` doesn't exist",
    );
  });
});
