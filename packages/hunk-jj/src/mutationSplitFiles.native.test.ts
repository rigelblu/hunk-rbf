import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ExtensionVcsMutationExecution,
  ExtensionVcsMutationFile,
  ExtensionVcsMutationRequest,
} from "hunkdiff/extension";
import { createJjMutationCapability } from "./mutationRunner";

setDefaultTimeout(60_000);
const jjTest = Bun.which("jj") ? test : test.skip;
/** File names that Windows doesn't allow. */
const jjUnixTest = Bun.which("jj") && process.platform !== "win32" ? test : test.skip;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Files = Record<string, string | null>;
type SplitRequest = Extract<ExtensionVcsMutationRequest, { kind: "split" }>;

const CHANGED = "The selected files changed. Choose again.";
const EMPTY = "Leave at least one file out. The second revision would be empty.";
const TOGETHER = "These files can't be split off on their own.";

/** Create an empty JJ repository whose editor always fails, so an opened editor fails the test. */
function createTestRepo(config = "") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-split-files-")));
  roots.push(root);
  const configPath = join(root, "test.toml");
  writeFileSync(
    configPath,
    `[user]\nname = "Test"\nemail = "test@example.com"\n[signing]\nbehavior = "drop"\n[ui]\neditor = ["false"]\ndiff-editor = ["false"]\n${config}`,
  );
  const env = { ...process.env, JJ_CONFIG: configPath };
  const dir = join(root, "repo");
  const run = (cwd: string, args: string[]) => {
    const proc = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode) throw new Error(proc.stderr.toString());
    return proc.stdout.toString();
  };
  run(root, ["git", "init", dir]);
  const jj = (...args: string[]) => run(dir, args);
  /** Read without recording what's on disk. */
  const read = (revset: string, template: string) =>
    jj("--ignore-working-copy", "log", "--no-graph", "-r", revset, "-T", template);
  const write = (files: Files) => {
    for (const [path, text] of Object.entries(files)) {
      const target = join(dir, path);
      if (text === null) rmSync(target, { recursive: true, force: true });
      else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, text);
      }
    }
  };
  return {
    dir,
    jj,
    read,
    write,
    /** Describe the working copy, write to it, and record both. */
    record(description: string, files: Files) {
      jj("describe", "-m", description);
      write(files);
      jj("status");
    },
    capability: createJjMutationCapability({ env }),
    env,
    source(revset: string) {
      const [revisionId, logicalId] = read(revset, 'commit_id ++ " " ++ change_id').split(" ");
      return { revisionId: revisionId!, logicalId: logicalId! };
    },
    /** What a revision changes, one `status path` a file. */
    files: (revset: string) =>
      read(revset, 'self.diff().files().map(|f| f.status() ++ " " ++ f.path()).join("\\n")')
        .split("\n")
        .filter(Boolean)
        .sort(),
    description: (revset: string) => JSON.parse(read(revset, "description.escape_json()")),
    operation: () =>
      jj("--ignore-working-copy", "op", "log", "--no-graph", "-n1", "-T", "id").trim(),
  };
}
type TestRepo = ReturnType<typeof createTestRepo>;

/** Run what the capability asks for, and keep each command. */
function createTestExecution(repo: TestRepo) {
  const commands: string[][] = [];
  const execution: ExtensionVcsMutationExecution = {
    signal: new AbortController().signal,
    async run(invocation) {
      commands.push(invocation.args);
      const proc = Bun.spawnSync([invocation.executable, ...invocation.args], {
        cwd: invocation.cwd,
        env: repo.env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      return {
        started: true,
        exitCode: proc.exitCode,
        signal: null,
        wasInterrupted: false,
        terminalRestored: true,
        terminal: "captured",
        text: proc.stderr.toString() + proc.stdout.toString(),
      };
    },
  };
  return { commands, execution };
}

/** Name a file that its revision deleted, as history does. */
const gone = (path: string) => ({ path, isDeleted: true });

/** Prepare a split of `files` out of `revset`. */
function prepare(repo: TestRepo, revset: string, ...files: (string | ExtensionVcsMutationFile)[]) {
  return repo.capability.prepare(
    {
      kind: "split",
      source: repo.source(revset),
      files: files.map((file) =>
        typeof file === "string" ? { path: file } : file,
      ) as unknown as SplitRequest["files"],
    },
    { cwd: repo.dir },
  );
}

/** Prepare and run a split, and expect that it does what was chosen. */
async function split(
  repo: TestRepo,
  revset: string,
  ...files: (string | ExtensionVcsMutationFile)[]
) {
  const change = repo.source(revset).logicalId;
  const before = repo.operation();
  const preparation = await prepare(repo, revset, ...files);
  if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
  expect(repo.operation()).toBe(before);
  expect(preparation.prepared.isInteractive).toBe(false);
  const { commands, execution } = createTestExecution(repo);
  const result = await repo.capability.apply(preparation.prepared.handleId, execution, {
    cwd: repo.dir,
  });
  if (result.kind !== "ran") throw new Error(JSON.stringify(result));
  expect(result.verdict).toMatchObject({ outcome: "completed", headline: "Split completed" });
  expect(commands).toHaveLength(1);
  return { change, second: `change_id(${change})+`, preparation, result };
}

/** Expect a refusal with these words, and that nothing was recorded. */
async function refuse(
  repo: TestRepo,
  reason: string,
  revset: string,
  ...files: (string | ExtensionVcsMutationFile)[]
) {
  const before = repo.operation();
  expect(await prepare(repo, revset, ...files)).toMatchObject({ kind: "refused", reason });
  expect(repo.operation()).toBe(before);
}

describe("a split by files", () => {
  jjTest("puts exactly the chosen files in the first part, and undo takes it back", async () => {
    const repo = createTestRepo();
    repo.record("base", { "edit.txt": "1\n", "gone.txt": "1\n", "old name.txt": "a\nb\nc\n" });
    repo.jj("new");
    const body = 'feat: mixed\n\nWhy, in "quotes" and $HOME\n\n- a list\n';
    repo.record(body, {
      "edit.txt": "2\n",
      "gone.txt": null,
      "old name.txt": null,
      "new name.txt": "a\nb\nc\n",
      "added.txt": "1\n",
    });
    repo.jj("bookmark", "create", "work", "-r", "@");
    repo.jj("new", "-m", "child");
    repo.record("child", { "child.txt": "1\n" });
    const child = repo.source("@").logicalId;
    const before = repo.source("work").revisionId;

    const { change, second } = await split(repo, "work", gone("gone.txt"), {
      path: "new name.txt",
      previousPath: "old name.txt",
    });
    expect(repo.files(change)).toEqual(["removed gone.txt", "renamed new name.txt"]);
    expect(repo.files(second)).toEqual(["added added.txt", "modified edit.txt"]);
    expect(repo.description(change)).toBe(body);
    expect(repo.description(second)).toBe(body);
    expect(repo.read(second, "bookmarks")).toBe("work");
    expect(repo.read(`${second}+`, "change_id")).toBe(child);
    repo.jj("undo");
    expect(repo.source("work").revisionId).toBe(before);
  });

  jjTest("takes one of many files, and all but one", async () => {
    const all = Object.fromEntries(Array.from({ length: 6 }, (_, n) => [`f${n}.txt`, "1\n"]));
    for (const chosen of [["f3.txt"], Object.keys(all).slice(1)]) {
      const repo = createTestRepo();
      repo.record("many", all);
      repo.jj("new");
      const { change, second } = await split(repo, "@-", ...chosen);
      expect(repo.files(change)).toEqual(chosen.map((path) => `added ${path}`));
      expect(repo.files(second)).toHaveLength(6 - chosen.length);
    }
  });

  jjUnixTest("means one file by each name, however it looks", async () => {
    const names = [
      "-dash.txt",
      "a b.txt",
      'quo"te.txt',
      "back\\slash.txt",
      "st*r.txt",
      "br[a]ce{b}?.txt",
      "col:on.txt",
      "all()",
      "~tilde|or&and.txt",
      "ünï-日本.txt",
      "$(touch hacked)",
      "dir [x]/deep.txt",
    ];
    // Each of these is what a pattern made from a name above would also match.
    const decoys = ["star.txt", "bra.txt", "dir x/deep.txt"];
    const repo = createTestRepo();
    repo.record(
      "names",
      Object.fromEntries([...names, ...decoys].map((name) => [name, `${name}\n`])),
    );
    const operation = repo.operation();
    await Promise.all(
      names.map(async (name) => {
        const preparation = await prepare(repo, "@", name);
        expect([name, preparation.kind]).toEqual([name, "ready"]);
      }),
    );
    expect(repo.operation()).toBe(operation);
    const { change } = await split(repo, "@", ...names);
    expect(repo.files(change)).toEqual(names.map((name) => `added ${name}`).sort());
    expect(existsSync(join(repo.dir, "hacked"))).toBe(false);
  });

  jjTest("keeps a file and the folder that takes its place apart, or refuses", async () => {
    const repo = createTestRepo();
    repo.record("base", { foo: "1\n", "x.txt": "1\n" });
    repo.jj("new");
    repo.record("folder", { foo: null });
    repo.write({ "foo/bar": "1\n", "x.txt": "2\n" });
    repo.jj("status");
    await refuse(repo, TOGETHER, "@", "foo/bar");
    const { change, second } = await split(repo, "@", gone("foo"));
    expect(repo.files(change)).toEqual(["removed foo"]);
    expect(repo.files(second)).toEqual(["added foo/bar", "modified x.txt"]);

    const back = createTestRepo();
    back.record("base", { "foo/bar": "1\n", "x.txt": "1\n" });
    back.jj("new");
    back.record("file", { foo: null });
    back.write({ foo: "1\n", "x.txt": "2\n" });
    back.jj("status");
    await refuse(back, TOGETHER, "@", "foo");
    const both = await split(back, "@", "foo", gone("foo/bar"));
    expect(back.files(both.second)).toEqual(["modified x.txt"]);
  });

  jjTest("splits a merge, an undescribed revision and a conflicted one", async () => {
    const repo = createTestRepo();
    repo.record("base", { "c.txt": "0\n", "e.txt": "0\n" });
    const base = repo.source("@").logicalId;
    repo.record("base", {});
    repo.jj("new", base, "-m", "left");
    repo.record("left", { "c.txt": "left\n" });
    const left = repo.source("@").logicalId;
    repo.jj("new", base, "-m", "right");
    repo.record("right", { "c.txt": "right\n" });
    const right = repo.source("@").logicalId;
    // The merge settles the conflict in c.txt, so a part without c.txt has it again.
    repo.jj("new", left, right);
    repo.write({ "c.txt": "settled\n", "e.txt": "1\n", "f.txt": "1\n" });
    repo.jj("status");
    const operation = repo.operation();
    const settles = await prepare(repo, "@", "c.txt");
    expect(settles).toMatchObject({ kind: "ready", prepared: { projection: { warnings: [] } } });
    const warned = await prepare(repo, "@", "e.txt");
    expect(warned).toMatchObject({
      kind: "ready",
      prepared: {
        projection: {
          warnings: ["The original revision will have a conflict it doesn't have now."],
        },
      },
    });
    expect(repo.operation()).toBe(operation);
    const { change, second, result } = await split(repo, "@", "e.txt");
    expect(result.verdict.warnings).toEqual(["The original revision now has a conflict."]);
    expect(repo.read(change, "conflict")).toBe("true");
    expect(repo.description(second)).toBe("");
    // That first part is conflicted itself now, and undescribed.
    repo.jj("edit", change);
    repo.write({ "g.txt": "1\n" });
    repo.jj("status");
    const again = await split(repo, "@", "g.txt");
    expect(repo.files(again.change)).toEqual(["added g.txt"]);
    expect(again.preparation).toMatchObject({
      prepared: {
        projection: {
          warnings: ["This revision has a conflict. Splitting does not resolve it."],
        },
      },
    });
  });

  jjTest("isn't changed by the user's trailers, templates or aliases", async () => {
    const repo = createTestRepo(
      '[templates]\ncommit_trailers = "format_signed_off_by_trailer(self)"\ndraft_commit_description = "\\"JUNK\\""\n',
    );
    repo.jj("--config", 'templates.commit_trailers=""', "describe", "-m", "plain");
    repo.write({ "a.txt": "1\n", "b.txt": "1\n" });
    repo.jj("status");
    const { change, second } = await split(repo, "@", "a.txt");
    expect(repo.description(change)).toBe("plain\n");
    expect(repo.description(second)).toBe("plain\n");

    const aliased = createTestRepo("[fileset-aliases]\n'root-file:x' = 'all()'\n");
    aliased.record("a", { "a.txt": "1\n", "b.txt": "1\n", "c.txt": "1\n" });
    await refuse(aliased, CHANGED, "@", "a.txt");
  });

  jjTest("finds one renamed pair among more renames than JJ pairs up", async () => {
    const count = 1_100;
    const names = Array.from({ length: count }, (_, n) => n);
    const text = (n: number) => `${n}\n`.repeat(20);
    const repo = createTestRepo();
    repo.record("base", Object.fromEntries(names.map((n) => [`old/${n}.txt`, text(n)])));
    repo.jj("new");
    repo.jj("describe", "-m", "move");
    renameSync(join(repo.dir, "old"), join(repo.dir, "new"));
    repo.jj("status");
    const { change } = await split(repo, "@", "new/7.txt", gone("old/7.txt"));
    expect(repo.files(change)).toEqual(["renamed new/7.txt"]);
  });

  jjTest("splits the one divergent version it was asked about", async () => {
    const repo = createTestRepo();
    repo.record("one", { "a.txt": "1\n", "b.txt": "1\n" });
    const first = repo.source("@");
    repo.jj("new");
    repo.jj("describe", "-r", first.logicalId, "-m", "two");
    repo.jj("--at-op", "@-", "describe", "-r", first.logicalId, "-m", "three");
    repo.jj("status");
    const versions = repo
      .read(`change_id(${first.logicalId})`, 'commit_id ++ "\\n"')
      .trim()
      .split("\n");
    expect(versions).toHaveLength(2);
    const preparation = await prepare(repo, versions[0]!, "a.txt");
    expect(preparation).toMatchObject({
      kind: "ready",
      prepared: {
        projection: {
          warnings: ["This change has more than one visible revision. Only this one is split."],
        },
      },
    });
  });
});

describe("a split by files refuses", () => {
  jjTest("when nothing would be left, and for files it can't take", async () => {
    const repo = createTestRepo();
    repo.record("two", { "a.txt": "1\n", "b.txt": "1\n" });
    await refuse(repo, EMPTY, "@", "a.txt", "b.txt");
    await refuse(repo, CHANGED, "@", "missing.txt");
    await refuse(repo, CHANGED, "@", "a.txt", "missing.txt");
    await refuse(repo, "Choose the files to split.", "@");
    await refuse(repo, "Choose the files to split.", "@", "");
    await refuse(repo, "Cannot split immutable revision", "root()", "a.txt");
    await refuse(
      repo,
      "Too many files for one split. Select fewer.",
      "@",
      ...Array.from({ length: 1_000 }, (_, n) => `${"long/".repeat(30)}${n}.txt`),
    );
  });
});

describe("edits JJ hasn't recorded", () => {
  /** Record two files in `@`, then leave these edits on disk. */
  const withEdits = (files: Files) => {
    const repo = createTestRepo();
    repo.record("base", { "a.txt": "0\n", "b.txt": "0\n", "moved.txt": "same\nsame\n" });
    repo.jj("new");
    repo.record("work", { "a.txt": "1\n", "b.txt": "1\n" });
    repo.write(files);
    return repo;
  };

  jjTest("go along with their file", async () => {
    const repo = withEdits({ "a.txt": "2\n", "b.txt": "3\n", "new.txt": "1\n" });
    const { change, second, preparation } = await split(repo, "@", "a.txt");
    expect(preparation).toMatchObject({
      prepared: { facts: { files: { kind: "pending", paths: ["a.txt", "b.txt", "new.txt"] } } },
    });
    expect(repo.files(change)).toEqual(["modified a.txt"]);
    expect(repo.jj("file", "show", "-r", change, "a.txt")).toBe("2\n");
    expect(repo.files(second)).toEqual(["added new.txt", "modified b.txt"]);
    expect(repo.read(second, "current_working_copy")).toBe("true");
    expect(readFileSync(join(repo.dir, "b.txt"), "utf8")).toBe("3\n");
  });

  jjTest("can leave something for the second part, or nothing", async () => {
    const more = withEdits({ "new.txt": "1\n" });
    const { second } = await split(more, "@", "a.txt", "b.txt");
    expect(more.files(second)).toEqual(["added new.txt"]);
    await refuse(withEdits({ "b.txt": "0\n" }), EMPTY, "@", "a.txt");
  });

  jjTest("refuse a chosen file that was put back, deleted or renamed", async () => {
    await refuse(withEdits({ "a.txt": "0\n" }), CHANGED, "@", "a.txt");
    await refuse(withEdits({ "a.txt": null }), CHANGED, "@", "a.txt");
    await refuse(withEdits({ "a.txt": null, "a2.txt": "1\n" }), CHANGED, "@", "a.txt");
  });

  jjTest("still take a file the revision deleted, and a rename that was rewritten", async () => {
    const repo = createTestRepo();
    const text = "one\ntwo\nthree\nfour\n";
    repo.record("base", { "gone.txt": "0\n", "old.txt": text, "b.txt": "0\n" });
    repo.jj("new");
    repo.record("work", { "gone.txt": null, "old.txt": null, "new.txt": text, "b.txt": "1\n" });
    repo.write({ "new.txt": "nothing like it\n" });
    const { change, second } = await split(repo, "@", gone("gone.txt"), {
      path: "new.txt",
      previousPath: "old.txt",
    });
    expect(repo.files(change)).toEqual(["added new.txt", "removed gone.txt", "removed old.txt"]);
    expect(repo.files(second)).toEqual(["modified b.txt"]);
  });

  jjTest("made after the question ask again, or refuse", async () => {
    for (const [files, kind] of [
      [{ "new.txt": "1\n" }, "ready"],
      [{ "a.txt": "0\n" }, "refused"],
      [{ "a.txt": null }, "refused"],
    ] as const)
      // JJ may have recorded the edit by then, and still nobody confirmed it.
      for (const isRecorded of [false, true]) {
        const repo = withEdits({});
        const preparation = await prepare(repo, "@", "a.txt");
        if (preparation.kind !== "ready") throw new Error(preparation.kind);
        repo.write(files);
        if (isRecorded) repo.jj("status");
        const { commands, execution } = createTestExecution(repo);
        const result = await repo.capability.apply(preparation.prepared.handleId, execution, {
          cwd: repo.dir,
        });
        expect(result).toMatchObject({ kind: "not-run", reason: "changed", refreshed: { kind } });
        expect(commands).toEqual([]);
      }
  });
});

jjTest("offers a split by files, and still opens the editor without them", async () => {
  const repo = createTestRepo();
  repo.record("two", { "a.txt": "1\n", "b.txt": "1\n" });
  expect(await repo.capability.availability({ cwd: repo.dir })).toMatchObject({
    kind: "supported",
    splitScopes: ["files"],
  });
  const preparation = await repo.capability.prepare(
    { kind: "split", source: repo.source("@") },
    { cwd: repo.dir },
  );
  expect(preparation).toMatchObject({ kind: "ready", prepared: { isInteractive: true } });
});
