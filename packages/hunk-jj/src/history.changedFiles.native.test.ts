import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import type { ExtensionVcsHistoryChangedFiles } from "hunkdiff/extension";
import { openJjHistory, readJjChangedFiles } from "./history";

const jjTest = Bun.which("jj") ? test : test.skip;
setDefaultTimeout(30_000);

const previousConfig = process.env.JJ_CONFIG;
let repo = "";

/** Run JJ in the throwaway repository. */
function jj(...args: string[]) {
  const child = Bun.spawnSync(["jj", ...args], { cwd: repo, env: { ...process.env } });
  if (child.exitCode) throw new Error(child.stderr.toString());
  return child.stdout.toString();
}

function write(file: string, text: string) {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
}

const idOf = (revset: string) =>
  jj("--ignore-working-copy", "log", "--no-graph", "-r", revset, "-T", "commit_id").trim();
const operation = () =>
  jj("--ignore-working-copy", "op", "log", "--no-graph", "-n1", "-T", "self.id()").trim();

/** Read the files of revisions the way history does, at the newest operation. */
async function filesOf(...revsets: string[]) {
  const ids = revsets.map(idOf);
  const answers = await readJjChangedFiles(ids, operation(), {
    cwd: repo,
    limitPerRevision: 100,
  });
  return ids.map((id) => answers.find((answer) => answer.revisionId === id)!);
}

/** Write an answer in the words of `jj diff --summary`. */
function asJjSummary({ files }: ExtensionVcsHistoryChangedFiles) {
  const letters = {
    new: "A",
    deleted: "D",
    change: "M",
    "rename-changed": "R",
    "rename-pure": "R",
  };
  return files.map(
    ({ changeType, path, previousPath }) =>
      `${letters[changeType]} ${previousPath ? `{${previousPath} => ${path}}` : path}`,
  );
}

/** JJ prints this for people, with the system's separator. Hunk's paths always use `/`. */
const jjSummary = (revset: string) =>
  jj("--ignore-working-copy", "diff", "-r", revset, "--summary")
    .replaceAll(sep, "/")
    .split("\n")
    .filter(Boolean);

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "hunk-jj-files-")));
  const config = join(repo, "..", `${repo.split(/[\\/]/).at(-1)}.toml`);
  writeFileSync(
    config,
    '[user]\nname = "Ada"\nemail = "ada@example.invalid"\n[signing]\nbehavior = "drop"\n[ui]\npaginate = "never"\n',
  );
  process.env.JJ_CONFIG = config;
  if (Bun.which("jj")) jj("git", "init", "--no-colocate", repo);
});

afterEach(() => {
  rmSync(process.env.JJ_CONFIG!, { force: true });
  if (previousConfig === undefined) delete process.env.JJ_CONFIG;
  else process.env.JJ_CONFIG = previousConfig;
  rmSync(repo, { recursive: true, force: true });
});

jjTest("names the files and their order as `jj diff --summary` does", async () => {
  write("changed.txt", "one\n");
  write("gone.txt", "gone\n");
  write("old-name.txt", "a line\nand another\nand a third\n");
  jj("describe", "-m", "first");
  jj("new", "-m", "every kind");
  write("changed.txt", "two\n");
  write("nested/it's new & Größe.txt", "new\n");
  rmSync(join(repo, "gone.txt"));
  rmSync(join(repo, "old-name.txt"));
  write("new-name.txt", "a line\nand another\nand a third\n");
  jj("new", "-m", "nothing");

  const [first, every, nothing, root] = await filesOf("@--", "@-", "@", "root()");
  expect(asJjSummary(every!)).toEqual(jjSummary("@-"));
  expect(asJjSummary(first!)).toEqual(jjSummary("@--"));
  expect(every!.files.map((file) => file.changeType).sort()).toEqual([
    "change",
    "deleted",
    "new",
    "rename-changed",
  ]);
  expect(every!.files.find((file) => file.previousPath)).toMatchObject({
    path: "new-name.txt",
    previousPath: "old-name.txt",
  });
  expect(nothing).toMatchObject({ total: 0, files: [], conflictTotal: 0 });
  expect(root).toMatchObject({ total: 0, files: [] });
});

jjTest("tells a conflict it changed from one it has from its parents", async () => {
  write("base.txt", "base\n");
  write("calm.txt", "calm\n");
  jj("describe", "-m", "base");
  jj("bookmark", "create", "base", "-r", "@");
  jj("new", "base", "-m", "left");
  write("base.txt", "left\n");
  jj("bookmark", "create", "left", "-r", "@");
  jj("new", "base", "-m", "right");
  write("base.txt", "right\n");
  jj("bookmark", "create", "right", "-r", "@");
  jj("new", "left", "right", "-m", "merge");
  write("merged.txt", "merged\n");
  jj("bookmark", "create", "merge", "-r", "@");
  jj("new", "-m", "empty on top");
  jj("bookmark", "create", "top", "-r", "@");
  // Rebased onto the other side, this one changes the conflicted file itself.
  jj("new", "left", "-m", "again");
  write("base.txt", "again\n");
  jj("rebase", "-r", "@", "-d", "right");

  const [merge, top, again] = await filesOf("merge", "top", "@");
  expect(merge).toMatchObject({
    total: 1,
    files: [{ path: "merged.txt", changeType: "new" }],
    conflictTotal: 0,
    inheritedConflicts: { total: 1, paths: ["base.txt"] },
  });
  expect(top).toMatchObject({
    total: 0,
    files: [],
    inheritedConflicts: { total: 1, paths: ["base.txt"] },
  });
  expect(again).toMatchObject({
    total: 1,
    files: [{ path: "base.txt", changeType: "change", hasConflict: true }],
    conflictTotal: 1,
  });
  expect(again!.inheritedConflicts).toBeUndefined();
});

jjTest("names at most the limit and counts every file, conflicts included", async () => {
  const names = Array.from({ length: 9 }, (_, index) => `f${index}.txt`);
  for (const name of names) write(name, "base\n");
  jj("describe", "-m", "base");
  jj("bookmark", "create", "base", "-r", "@");
  jj("new", "base", "-m", "left");
  for (const name of names) write(name, "left\n");
  jj("bookmark", "create", "left", "-r", "@");
  jj("new", "base", "-m", "right");
  for (const name of names.slice(3)) write(name, "right\n");
  jj("rebase", "-r", "@", "-d", "left");
  jj("new", "-m", "on top");
  // Settles two of the six conflicts from below, the first in the order JJ names them.
  write("f3.txt", "settled\n");
  write("f4.txt", "settled\n");
  const ids = [idOf("@-"), idOf("@")];
  jj("status");
  ids[1] = idOf("@");
  const [below, top] = await readJjChangedFiles(ids, operation(), {
    cwd: repo,
    limitPerRevision: 2,
  }).then((answers) => ids.map((id) => answers.find((answer) => answer.revisionId === id)!));
  expect(below).toMatchObject({ total: 6, conflictTotal: 6 });
  expect(below!.files.map((file) => file.path)).toEqual(["f3.txt", "f4.txt"]);
  expect(top).toMatchObject({
    total: 2,
    conflictTotal: 0,
    inheritedConflicts: { total: 4, paths: ["f5.txt", "f6.txt"] },
  });
});

jjTest(
  "answers after the last page, records nothing and leaves out what it can't find",
  async () => {
    write("saved.txt", "saved\n");
    jj("describe", "-m", "work");
    const source = await openJjHistory({ all: true }, { cwd: repo });
    const page = await source.read({ limit: 50 });
    expect(page.done).toBe(true);
    await source.close();
    const before = operation();
    write("unsaved.txt", "not recorded yet\n");

    const work = page.commits.find((commit) => commit.subject === "work")!.revisionId;
    const answers = await source.readChangedFiles!(["f".repeat(40), "main | all()", work], {
      limitPerRevision: 10,
    });
    expect(answers).toEqual([
      {
        revisionId: work,
        total: 1,
        files: [{ path: "saved.txt", changeType: "new" }],
        conflictTotal: 0,
      },
    ]);
    expect(operation()).toBe(before);
    await expect(
      source.readChangedFiles!([work], { limitPerRevision: 10, signal: AbortSignal.abort() }),
    ).rejects.toThrow();
  },
);

jjTest("names inherited conflicts beside one it changed itself", async () => {
  const names = ["a.txt", "b.txt", "c.txt", "d.txt"];
  for (const name of names) write(name, "base\n");
  jj("describe", "-m", "base");
  jj("bookmark", "create", "base", "-r", "@");
  for (const side of ["left", "right"]) {
    jj("new", "base", "-m", side);
    for (const name of names) write(name, `${side}\n`);
    jj("bookmark", "create", side, "-r", "@");
  }
  jj("rebase", "-r", "right", "-d", "left");
  jj("new", "right", "-m", "third");
  // Changes one side of a conflict, so the file is changed and still conflicted.
  const conflict = readFileSync(join(repo, "a.txt"), "utf8");
  write("a.txt", conflict.replace(/^right$/m, "third"));
  jj("status");
  const [third] = await readJjChangedFiles([idOf("@")], operation(), {
    cwd: repo,
    limitPerRevision: 2,
  });
  expect(third).toMatchObject({
    total: 1,
    files: [{ path: "a.txt", hasConflict: true }],
    conflictTotal: 1,
    inheritedConflicts: { total: 3, paths: ["b.txt", "c.txt"] },
  });
});

jjTest("doesn't merge operations that wait beside each other", async () => {
  write("saved.txt", "saved\n");
  jj("describe", "-m", "work");
  const source = await openJjHistory({ all: true }, { cwd: repo });
  const { commits } = await source.read({ limit: 50 });
  await source.close();
  const captured = operation();
  jj("new", "-m", "one side");
  jj("--ignore-working-copy", "--at-op", captured, "new", "-m", "other side");
  const heads = () => readdirSync(join(repo, ".jj", "repo", "op_heads", "heads")).sort();
  const before = heads();
  expect(before).toHaveLength(2);
  const work = commits.find((commit) => commit.subject === "work")!.revisionId;
  expect(await source.readChangedFiles!([work], { limitPerRevision: 5 })).toHaveLength(1);
  // Any JJ command without the captured operation would have made one of the two.
  expect(heads()).toEqual(before);
});
