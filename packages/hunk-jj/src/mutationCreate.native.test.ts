import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type {
  ExtensionVcsMutationExecution,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationRevisionRef,
} from "hunkdiff/extension";
import { createJjMutationCapability } from "./mutationRunner";

const roots: string[] = [];
const jjTest = Bun.which("jj") ? test : test.skip;
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Drive the real provider against a fresh A -> B -> W repository. */
function createNativeCreationTestRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-create-")));
  roots.push(root);
  const config = join(root, "jj.toml");
  writeFileSync(
    config,
    '[user]\nname="Creation Test"\nemail="creation@example.invalid"\n[signing]\nbehavior="drop"\n',
  );
  const env = { ...process.env, JJ_CONFIG: config };
  const repo = join(root, "repo");
  const run = (cwd: string, args: string[]) => {
    const p = Bun.spawnSync(["jj", "--no-pager", "--color=never", ...args], { cwd, env });
    if (p.exitCode) throw new Error(p.stderr.toString());
    return p.stdout.toString().trim();
  };
  run(root, ["git", "init", repo]);
  const jj = (...args: string[]) => run(repo, args);
  writeFileSync(join(repo, "a.txt"), "A\n");
  jj("describe", "-m", "A");
  jj("bookmark", "create", "a");
  jj("new", "a", "-m", "B");
  writeFileSync(join(repo, "b.txt"), "B\n");
  jj("bookmark", "create", "b");
  jj("new", "b", "-m", "W");
  writeFileSync(join(repo, "w.txt"), "W\n");
  jj("bookmark", "create", "work");
  jj("status");
  const ref = (rev: string): ExtensionVcsMutationRevisionRef => {
    const [revisionId, logicalId] = jj(
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      rev,
      "-T",
      'commit_id ++ " " ++ change_id',
    ).split(" ");
    return { revisionId: revisionId!, logicalId: logicalId! };
  };
  const operation = () =>
    jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id");
  const parents = (rev: string) =>
    jj(
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      rev,
      "-T",
      'parents.map(|p| p.change_id()).join(",")',
    )
      .split(",")
      .sort();
  const commands: string[][] = [];
  const execution: ExtensionVcsMutationExecution = {
    signal: new AbortController().signal,
    async run(invocation) {
      expect(invocation.cwd).toBe(repo);
      commands.push(invocation.args);
      const p = Bun.spawnSync([invocation.executable, ...invocation.args], { cwd: repo, env });
      return {
        started: true,
        exitCode: p.exitCode,
        signal: null,
        wasInterrupted: false,
        terminal: invocation.terminal,
        terminalRestored: true,
        text: p.stdout.toString() + p.stderr.toString(),
      };
    },
  };
  const capability = createJjMutationCapability({ env });
  const context = { cwd: repo };
  const apply = async (request: ExtensionVcsMutationRequest) => {
    const before = operation();
    const ran = commands.length;
    const preparation = await capability.prepare(request, context);
    expect(preparation.kind).toBe("ready");
    expect(operation()).toBe(before);
    if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
    const result = await capability.apply(preparation.prepared.handleId, execution, context);
    expect(commands).toHaveLength(ran + 1);
    expect(result.kind).toBe("ran");
    if (result.kind !== "ran") throw new Error(JSON.stringify(result));
    expect(result.verdict.outcome).toBe("completed");
    expect(result.verdict.selectAfter?.revisionId).toBeTruthy();
    return { preparation, result };
  };
  return { repo, jj, ref, parents, operation, commands, capability, context, apply, execution };
}

jjTest(
  "creates a child of the exact chosen parent and checks it out once",
  async () => {
    const f = createNativeCreationTestRepo();
    const a = f.ref("a"),
      b = f.ref("b"),
      oldWork = f.ref("@");
    writeFileSync(join(f.repo, "dirty.txt"), "keep prior work\n");
    const { preparation, result } = await f.apply({ kind: "create", mode: "on-top", parents: [a] });
    const created = result.verdict.selectAfter!;
    expect(f.ref("@").revisionId).toBe(created.revisionId);
    expect(f.parents(created.revisionId)).toEqual([a.logicalId!]);
    expect(f.ref("b")).toEqual(b);
    expect(f.ref("work").logicalId).toBe(oldWork.logicalId);
    expect(f.jj("file", "show", "-r", "work", "root:dirty.txt")).toBe("keep prior work");
    expect(existsSync(join(f.repo, "dirty.txt"))).toBe(false);
    const previewCreated = preparation.prepared.preview?.revisions
      .filter((r) => r.before.length === 0)
      .flatMap((r) => r.after);
    expect(previewCreated?.some((r) => r.revisionId === created.revisionId)).toBe(false);
  },
  60000,
);

jjTest(
  "inserts between exact roles and keeps the logical working copy",
  async () => {
    const f = createNativeCreationTestRepo();
    const a = f.ref("a"),
      b = f.ref("b"),
      w = f.ref("@");
    const { result } = await f.apply({ kind: "create", mode: "between", after: [a], before: [b] });
    const created = result.verdict.selectAfter!;
    expect(f.ref("@").logicalId).toBe(w.logicalId);
    expect(f.parents("b")).toEqual([created.logicalId!]);
    expect(f.parents(created.revisionId)).toEqual([a.logicalId!]);
    expect(f.ref("b").revisionId).not.toBe(b.revisionId);
  },
  60000,
);

jjTest(
  "refuses overlapping roles without integrating an operation",
  async () => {
    const f = createNativeCreationTestRepo();
    const a = f.ref("a"),
      op = f.operation();
    const p = await f.capability.prepare(
      { kind: "create", mode: "between", after: [a], before: [a] },
      f.context,
    );
    expect(p.kind).toBe("refused");
    expect(f.operation()).toBe(op);
    expect(f.commands).toHaveLength(0);
  },
  60000,
);

jjTest(
  "requires a new confirmation when a chosen parent changes",
  async () => {
    const f = createNativeCreationTestRepo();
    const a = f.ref("a");
    const p = await f.capability.prepare(
      { kind: "create", mode: "on-top", parents: [a] },
      f.context,
    );
    expect(p.kind).toBe("ready");
    if (p.kind !== "ready") return;
    f.jj("describe", "-r", "a", "-m", "rewritten");
    const result = await f.capability.apply(p.prepared.handleId, f.execution, f.context);
    expect(result.kind).toBe("not-run");
    expect(f.commands).toHaveLength(0);
  },
  60000,
);

jjTest(
  "creates from the immutable root without treating a parent as a mutation source",
  async () => {
    const f = createNativeCreationTestRepo();
    const { result } = await f.apply({
      kind: "create",
      mode: "on-top",
      parents: [f.ref("root()")],
    });
    expect(f.parents(result.verdict.selectAfter!.revisionId)).toEqual([f.ref("root()").logicalId!]);
  },
  60000,
);
jjTest(
  "creates a multi-parent merge and surfaces native conflicts",
  async () => {
    const f = createNativeCreationTestRepo();
    f.jj("new", "root()", "-m", "X");
    writeFileSync(join(f.repo, "a.txt"), "different\n");
    f.jj("bookmark", "create", "x");
    f.jj("edit", "work");
    const a = f.ref("a"),
      x = f.ref("x");
    const { preparation, result } = await f.apply({
      kind: "create",
      mode: "on-top",
      parents: [a, x],
    });
    expect(f.parents("@")).toEqual([a.logicalId!, x.logicalId!].sort());
    expect(preparation.prepared.projection.warnings.join(" ")).toContain("conflict");
    expect(result.verdict.warnings.join(" ")).toContain("conflict");
  },
  60000,
);
jjTest(
  "accepts either boundary alone and preserves the logical working copy",
  async () => {
    for (const side of ["after", "before"] as const) {
      const f = createNativeCreationTestRepo(),
        w = f.ref("@");
      const { result } = await f.apply({
        kind: "create",
        mode: "between",
        after: side === "after" ? [f.ref("a")] : [],
        before: side === "before" ? [f.ref("b")] : [],
      });
      expect(f.ref("@").logicalId).toBe(w.logicalId);
      expect(
        side === "after" ? f.parents(result.verdict.selectAfter!.revisionId) : f.parents("b"),
      ).toContain(
        side === "after" ? f.ref("a").logicalId! : result.verdict.selectAfter!.logicalId!,
      );
    }
  },
  60000,
);

jjTest(
  "inserts before plural siblings and retains their actual rewritten parentage",
  async () => {
    const f = createNativeCreationTestRepo();
    f.jj("new", "a", "-m", "X");
    f.jj("bookmark", "create", "x");
    f.jj("edit", "work");
    const a = f.ref("a"),
      b = f.ref("b"),
      x = f.ref("x"),
      w = f.ref("@");
    const { result } = await f.apply({
      kind: "create",
      mode: "between",
      after: [a],
      before: [b, x],
    });
    expect(f.parents("b")).toEqual([result.verdict.selectAfter!.logicalId!]);
    expect(f.parents("x")).toEqual([result.verdict.selectAfter!.logicalId!]);
    expect(f.ref("@").logicalId).toBe(w.logicalId);
  },
  60000,
);
jjTest(
  "warns about a conflict it makes, and not about one that was already there",
  async () => {
    const f = createNativeCreationTestRepo();
    f.jj("new", "a", "-m", "X");
    writeFileSync(join(f.repo, "b.txt"), "X\n");
    f.jj("bookmark", "create", "x");
    f.jj("edit", "work");
    const merge = await f.apply({
      kind: "create",
      mode: "on-top",
      parents: [f.ref("b"), f.ref("x")],
    });
    expect(merge.result.verdict.warnings).toEqual(["JJ left conflicts in 1 revision."]);
    const conflicted = f.ref("@");
    const child = await f.apply({ kind: "create", mode: "on-top", parents: [conflicted] });
    expect(child.preparation.prepared.projection.warnings).toEqual([]);
    expect(child.result.verdict.warnings).toEqual([]);
    const above = await f.apply({
      kind: "create",
      mode: "between",
      after: [f.ref("a")],
      before: [f.ref("b")],
    });
    expect(above.result.verdict.notes).toContain("4 existing revisions rewritten.");
    expect(above.result.verdict.warnings).toEqual([]);
  },
  60000,
);
jjTest(
  "warns about a merge's own conflict when one parent already has another",
  async () => {
    const f = createNativeCreationTestRepo();
    f.jj("new", "a", "-m", "X");
    writeFileSync(join(f.repo, "b.txt"), "X\n");
    f.jj("new", "b", "@", "-m", "conflicted in b.txt");
    writeFileSync(join(f.repo, "c.txt"), "one\n");
    f.jj("bookmark", "create", "conflicted");
    f.jj("new", "a", "-m", "Y");
    writeFileSync(join(f.repo, "c.txt"), "two\n");
    f.jj("bookmark", "create", "y");
    f.jj("edit", "work");
    const { preparation, result } = await f.apply({
      kind: "create",
      mode: "on-top",
      parents: [f.ref("conflicted"), f.ref("y")],
    });
    expect(f.jj("resolve", "--list", "-r", "@")).toContain("c.txt");
    expect(preparation.prepared.projection.warnings).toEqual([
      "JJ will leave conflicts in 1 revision.",
    ]);
    expect(result.verdict.warnings).toEqual(["JJ left conflicts in 1 revision."]);
  },
  60000,
);
jjTest(
  "refuses a cycle and immutable before target without integrating any operation",
  async () => {
    const f = createNativeCreationTestRepo();
    for (const request of [
      { kind: "create", mode: "between", after: [f.ref("b")], before: [f.ref("a")] },
      { kind: "create", mode: "between", after: [], before: [f.ref("root()")] },
    ] as const) {
      const op = f.operation();
      const result = await f.capability.prepare(request, f.context);
      expect(result.kind).toBe("refused");
      expect(f.operation()).toBe(op);
      expect(f.commands).toHaveLength(0);
    }
  },
  60000,
);
