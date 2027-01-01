import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionVcsMutationExecution,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationRevisionRef,
} from "hunkdiff/extension";
import { createJjMutationCapability } from "./mutationRunner";
import { countOf } from "./mutationWording";

const jjTest = Bun.which("jj") ? test : test.skip;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
/** Create sibling A/B revisions with distinct files and a separate working copy under explicit test config. */
function createNativeRebaseTestRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-rebase-native-")));
  roots.push(root);
  const config = join(root, "test.toml");
  writeFileSync(
    config,
    '[user]\nname = "Test"\nemail = "test@example.com"\n[signing]\nbehavior = "drop"\n[revset-aliases]\n"immutable_heads()" = "present(frozen)"\n',
  );
  const env = { ...process.env, JJ_CONFIG: config };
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
  const ref = (revset: string): ExtensionVcsMutationRevisionRef => {
    const [revisionId, logicalId] = jj(
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      revset,
      "-T",
      'commit_id ++ " " ++ change_id',
    )
      .trim()
      .split(" ");
    return { revisionId: revisionId!, logicalId: logicalId! };
  };
  writeFileSync(join(dir, "base.txt"), "base\n");
  jj("describe", "-m", "C");
  jj("status");
  const base = ref("@");
  jj("new", "-r", base.revisionId, "-m", "A");
  writeFileSync(join(dir, "a.txt"), "a\n");
  jj("status");
  const source = ref("@");
  jj("new", "-r", base.revisionId, "-m", "B");
  writeFileSync(join(dir, "b.txt"), "b\n");
  jj("status");
  const destination = ref("@");
  jj("new", "-r", base.revisionId, "-m", "W");
  const commands: string[][] = [];
  const execution: ExtensionVcsMutationExecution = {
    signal: new AbortController().signal,
    async run(invocation) {
      commands.push(invocation.args);
      const proc = Bun.spawnSync([invocation.executable, ...invocation.args], {
        cwd: invocation.cwd,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      return {
        started: true,
        exitCode: proc.exitCode,
        signal: proc.signalCode?.toString() ?? null,
        wasInterrupted: false,
        terminal: invocation.terminal,
        terminalRestored: true,
        text: proc.stderr.toString() + proc.stdout.toString(),
      };
    },
  };
  return {
    dir,
    env,
    jj,
    ref,
    source,
    destination,
    base,
    execution,
    commands,
    capability: createJjMutationCapability({ env }),
  };
}

jjTest("native already-in-place Rebase explains its no-op and records no operation", async () => {
  const f = createNativeRebaseTestRepo();
  const operation = () =>
    f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id").trim();
  const before = operation();
  const result = await f.capability.prepare(
    {
      kind: "rebase",
      sources: [f.source],
      destination: f.base,
      placement: "onto",
    },
    { cwd: f.dir },
  );
  expect(result.kind).toBe("refused");
  if (result.kind !== "refused") throw new Error(JSON.stringify(result));
  expect(result.reason).toBe("The revision is already in that position. Nothing would change.");
  expect(result.providerText).toContain("Nothing changed.");
  expect(operation()).toBe(before);
  expect(f.commands).toEqual([]);
});

for (const placement of ["onto", "after", "before"] as const)
  jjTest(
    `native one-source Rebase ${placement} previews without moving then applies and reads exact placement`,
    async () => {
      const f = createNativeRebaseTestRepo();
      const observedOp = f.jj(
        "--ignore-working-copy",
        "op",
        "log",
        "--no-graph",
        "-n",
        "1",
        "-T",
        "id",
      );
      const request: ExtensionVcsMutationRequest = {
        kind: "rebase",
        sources: [f.source],
        destination: f.destination,
        placement,
      };
      const preparation = await f.capability.prepare(request, { cwd: f.dir });
      expect(preparation.kind).toBe("ready");
      if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
      expect(f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id")).toBe(
        observedOp,
      );
      const result = await f.capability.apply(preparation.prepared.handleId, f.execution, {
        cwd: f.dir,
      });
      expect(result.kind).toBe("ran");
      if (result.kind !== "ran") throw new Error(JSON.stringify(result));
      expect(result.verdict.outcome).toBe("completed");
      expect(result.change.kind).toBe("read");
      expect(f.commands).toHaveLength(1);
      const target = placement === "before" ? f.destination.logicalId! : f.source.logicalId!;
      const parent = placement === "before" ? f.source.logicalId! : f.destination.logicalId!;
      expect(
        f.jj(
          "--ignore-working-copy",
          "log",
          "--no-graph",
          "-r",
          `parents(${target})`,
          "-T",
          "change_id",
        ),
      ).toContain(parent);
      await f.capability.dispose(preparation.prepared.handleId);
    },
    60_000,
  );

jjTest(
  "native Rebase excludes an unchosen divergent working-copy sibling's empty snapshot",
  async () => {
    const f = createNativeRebaseTestRepo();
    f.jj("edit", "-r", f.source.revisionId);
    const earlier = f
      .jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id")
      .trim();
    f.jj("describe", "-m", "A sibling");
    f.jj(
      "--ignore-working-copy",
      "--at-op",
      earlier,
      "describe",
      "-r",
      `commit_id(${f.source.revisionId})`,
      "-m",
      "A source",
    );
    f.jj("status");
    const source = f.ref('description(substring:"A source")');
    rmSync(join(f.dir, "a.txt"));
    const request: ExtensionVcsMutationRequest = {
      kind: "rebase",
      sources: [source],
      destination: f.destination,
      placement: "onto",
    };
    const preparation = await f.capability.prepare(request, { cwd: f.dir });
    expect(preparation.kind).toBe("ready");
    if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
    const result = await f.capability.apply(preparation.prepared.handleId, f.execution, {
      cwd: f.dir,
    });
    expect(result.kind).toBe("ran");
    if (result.kind !== "ran") throw new Error(JSON.stringify(result));
    expect(result.verdict.outcome).toBe("completed");
    expect(preparation.prepared.projection.notes.filter((line) => line.includes("empty"))).toEqual(
      [],
    );
    expect(result.verdict.notes.filter((line) => line.includes("empty"))).toEqual([]);
    expect(result.change.kind).toBe("read");
    if (result.change.kind !== "read") throw new Error(result.change.reason);
    expect(
      result.change.value.revisions.some((entry) =>
        entry.after.some((r) => r.isWorkingCopy && r.isEmpty),
      ),
    ).toBe(true);
    expect(
      f.jj(
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        `parents(commit_id(${result.verdict.selectAfter!.revisionId}))`,
        "-T",
        "change_id",
      ),
    ).toContain(f.destination.logicalId!);
    await f.capability.dispose(preparation.prepared.handleId);
  },
  60_000,
);
jjTest(
  "native Rebase respects immutable destination placement and refuses protected source",
  async () => {
    const f = createNativeRebaseTestRepo();
    f.jj("bookmark", "create", "frozen", "-r", f.destination.revisionId);
    const request: ExtensionVcsMutationRequest = {
      kind: "rebase",
      sources: [f.source],
      destination: f.destination,
      placement: "onto",
    };
    const onto = await f.capability.prepare(request, { cwd: f.dir });
    expect(onto.kind).toBe("ready");
    if (onto.kind === "ready") await f.capability.dispose(onto.prepared.handleId);
    const before = await f.capability.prepare({ ...request, placement: "before" }, { cwd: f.dir });
    expect(before.kind).toBe("refused");
    if (before.kind === "refused") expect(before.providerText).toContain("immutable");
    const protectedSource = await f.capability.prepare(
      { ...request, sources: [f.destination], destination: f.source },
      { cwd: f.dir },
    );
    expect(protectedSource.kind).toBe("refused");
  },
  60_000,
);
jjTest(
  "native already-positioned Rebase is a refusal with no Apply",
  async () => {
    const f = createNativeRebaseTestRepo();
    const preparation = await f.capability.prepare(
      {
        kind: "rebase",
        sources: [f.source],
        destination: f.base,
        placement: "onto",
      },
      { cwd: f.dir },
    );
    expect(preparation.kind).toBe("refused");
    expect(f.commands).toHaveLength(0);
  },
  60_000,
);

/** Apply one native fixture request and retain both the preview and actual verdict. */
async function runNativeRebaseTest(
  f: ReturnType<typeof createNativeRebaseTestRepo>,
  placement: "onto" | "before" | "after" = "onto",
) {
  const preparation = await f.capability.prepare(
    { kind: "rebase", sources: [f.source], destination: f.destination, placement },
    { cwd: f.dir },
  );
  if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
  const result = await f.capability.apply(preparation.prepared.handleId, f.execution, {
    cwd: f.dir,
  });
  if (result.kind !== "ran") throw new Error(JSON.stringify(result));
  expect(result.verdict.outcome).toBe("completed");
  return { prepared: preparation.prepared, result };
}

for (const shape of [
  { depth: 1, child: false, count: 1 },
  { depth: 1, child: true, count: 2 },
  { depth: 2, child: true, count: 3 },
])
  jjTest(
    `native After descendant at depth ${shape.depth} counts ${shape.count} other rewritten revisions`,
    async () => {
      const f = createNativeRebaseTestRepo();
      let parent = f.source;
      for (let depth = 1; depth <= shape.depth; depth++) {
        f.jj("new", "-r", parent.revisionId, "-m", `descendant-${depth}`);
        writeFileSync(join(f.dir, `descendant-${depth}.txt`), `${depth}\n`);
        f.jj("status");
        parent = f.ref("@");
      }
      f.destination = parent;
      if (shape.child) {
        f.jj("new", "-r", parent.revisionId, "-m", "tail");
        writeFileSync(join(f.dir, "tail.txt"), "tail\n");
        f.jj("status");
      }
      f.jj("new", "-r", f.base.revisionId, "-m", "parked");
      const { prepared, result } = await runNativeRebaseTest(f, "after");
      try {
        expect(result.change.kind).toBe("read");
        if (result.change.kind !== "read") throw new Error("Missing native readback");
        expect(
          result.change.value.revisions.filter((entry) => entry.logicalId !== f.source.logicalId),
        ).toHaveLength(shape.count);
        expect(
          f.jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            `parents(change_id(${f.source.logicalId}))`,
            "-T",
            "change_id",
          ),
        ).toBe(f.destination.logicalId!);
        const noun = `other revision${shape.count === 1 ? "" : "s"}`;
        expect(prepared.projection.notes).toContain(`${shape.count} ${noun} will be rebased.`);
        expect(result.verdict.notes).toContain(`${shape.count} ${noun} rebased.`);
      } finally {
        await f.capability.dispose(prepared.handleId);
      }
    },
    60_000,
  );

jjTest(
  "native After a pending working-copy destination excludes its snapshot from the count",
  async () => {
    const f = createNativeRebaseTestRepo();
    f.jj("edit", "-r", f.destination.revisionId);
    writeFileSync(join(f.dir, "pending.txt"), "pending\n");
    const { prepared, result } = await runNativeRebaseTest(f, "after");
    try {
      expect(prepared.facts.files.kind).toBe("pending");
      expect(result.change.kind).toBe("read");
      if (result.change.kind !== "read") throw new Error("Missing native readback");
      expect(
        result.change.value.revisions.some((entry) => entry.logicalId === f.destination.logicalId),
      ).toBe(true);
      expect(prepared.projection.notes.some((line) => line.includes("other revision"))).toBe(false);
      expect(result.verdict.notes.some((line) => line.includes("other revision"))).toBe(false);
    } finally {
      await f.capability.dispose(prepared.handleId);
    }
  },
  60_000,
);

jjTest(
  "native newly empty source stays in history as previewed",
  async () => {
    const f = createNativeRebaseTestRepo();
    f.jj("edit", "-r", f.destination.revisionId);
    writeFileSync(join(f.dir, "a.txt"), "a\n");
    f.jj("status");
    f.destination = f.ref("@");
    f.jj("new", "-r", f.base.revisionId, "-m", "W");
    const { prepared, result } = await runNativeRebaseTest(f, "onto");
    expect(prepared.projection.notes.some((line) => line.includes("will become empty"))).toBe(true);
    expect(prepared.projection.warnings.some((line) => line.includes("will leave history"))).toBe(
      false,
    );
    expect(result.verdict.notes.some((line) => line.includes("became empty"))).toBe(true);
    expect(result.verdict.selectAfter?.logicalId).toBe(f.source.logicalId);
    // JJ's default keeps the emptied source: it is still in history, and empty.
    expect(
      f.jj(
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        `change_id(${f.source.logicalId})`,
        "-T",
        'if(empty, "empty", "nonempty")',
      ),
    ).toBe("empty");
  },
  60_000,
);
for (const placement of ["before", "after"] as const)
  jjTest(
    `native emptied source ${placement} stays in history and stays selected`,
    async () => {
      const f = createNativeRebaseTestRepo();
      f.jj("new", "-r", f.base.revisionId, "-m", "P");
      writeFileSync(join(f.dir, "a.txt"), "a\n");
      f.jj("status");
      const parent = f.ref("@");
      f.jj("rebase", "-r", f.destination.revisionId, "-o", parent.revisionId);
      f.destination = f.ref(f.destination.logicalId!);
      f.jj("new", "-r", f.base.revisionId, "-m", "W");
      const { prepared, result } = await runNativeRebaseTest(f, placement);
      expect(prepared.projection.notes.some((line) => line.includes("will become empty"))).toBe(
        true,
      );
      expect(result.verdict.headline).not.toContain("left history");
      expect(result.verdict.selectAfter?.logicalId).toBe(f.source.logicalId);
    },
    60_000,
  );
jjTest(
  "native divergent empty source and nonempty sibling expose the exact retained-empty consequence",
  async () => {
    const f = createNativeRebaseTestRepo();
    f.jj("edit", "-r", f.destination.revisionId);
    writeFileSync(join(f.dir, "a.txt"), "a\n");
    f.jj("status");
    f.destination = f.ref("@");
    f.jj("edit", "-r", f.source.revisionId);
    const earlier = f
      .jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id")
      .trim();
    f.jj("describe", "-m", "A second version");
    f.jj(
      "--ignore-working-copy",
      "--at-op",
      earlier,
      "describe",
      "-r",
      `commit_id(${f.source.revisionId})`,
      "-m",
      "A first version",
    );
    f.jj("status");
    f.source = f.ref('description(substring:"first version")');
    f.jj("new", "-r", f.base.revisionId, "-m", "W");

    const { prepared, result } = await runNativeRebaseTest(f);
    expect(
      prepared.projection.notes.some(
        (line) => line.includes("A first version") && line.includes("empty"),
      ),
    ).toBe(true);
    expect(
      result.verdict.notes.some(
        (line) => line.includes("A first version") && line.includes("empty"),
      ),
    ).toBe(true);
  },
  60_000,
);

jjTest(
  "native destination emptied under Before notes it stays in history",
  async () => {
    const f = createNativeRebaseTestRepo();
    f.jj("edit", "-r", f.destination.revisionId);
    rmSync(join(f.dir, "b.txt"));
    writeFileSync(join(f.dir, "a.txt"), "a\n");
    f.jj("status");
    f.destination = f.ref("@");
    f.jj("new", "-r", f.base.revisionId, "-m", "W");
    const preparation = await f.capability.prepare(
      {
        kind: "rebase",
        sources: [f.source],
        destination: f.destination,
        placement: "before",
      },
      { cwd: f.dir },
    );
    expect(preparation.kind).toBe("ready");
    if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
    expect(
      preparation.prepared.projection.notes.some((n) =>
        n.includes("will become empty and will stay in history"),
      ),
    ).toBe(true);
  },
  60_000,
);

jjTest(
  "native descendant emptied notes it stays in history",
  async () => {
    const f = createNativeRebaseTestRepo();
    f.jj("new", "-r", f.source.revisionId, "-m", "D");
    rmSync(join(f.dir, "a.txt"));
    f.jj("status");
    f.jj("new", "-r", f.base.revisionId, "-m", "W");
    const preparation = await f.capability.prepare(
      {
        kind: "rebase",
        sources: [f.source],
        destination: f.destination,
        placement: "onto",
      },
      { cwd: f.dir },
    );
    expect(preparation.kind).toBe("ready");
    if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
    expect(
      preparation.prepared.projection.notes.some((n) =>
        n.includes("will become empty and will stay in history"),
      ),
    ).toBe(true);
  },
  60_000,
);

jjTest(
  "native new source conflict is not masked by an already-conflicted divergent sibling",
  async () => {
    const f = createNativeRebaseTestRepo();
    f.jj("edit", "-r", f.destination.revisionId);
    writeFileSync(join(f.dir, "a.txt"), "b\n");
    f.jj("status");
    f.destination = f.ref("@");
    f.jj("new", "-r", f.base.revisionId, "-m", "W");
    const earlier = f
      .jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id")
      .trim();
    f.jj("rebase", "-r", f.source.revisionId, "-o", f.destination.revisionId);
    f.jj("describe", "-r", f.source.logicalId!, "-m", "A second version");
    f.jj(
      "--ignore-working-copy",
      "--at-op",
      earlier,
      "describe",
      "-r",
      `commit_id(${f.source.revisionId})`,
      "-m",
      "A first version",
    );
    f.jj("status");
    f.source = f.ref('description(substring:"first version")');
    const { prepared, result } = await runNativeRebaseTest(f);
    expect(
      prepared.projection.warnings.some(
        (line) => line.includes("A first version") && line.includes("conflicts"),
      ),
    ).toBe(true);
    expect(
      result.verdict.warnings.some(
        (line) => line.includes("A first version") && line.includes("conflicts"),
      ),
    ).toBe(true);
  },
  60_000,
);
jjTest(
  "native one divergent version onto its other version may leave history without --skip-emptied",
  async () => {
    const f = createNativeRebaseTestRepo();
    f.jj("edit", "-r", f.source.revisionId);
    const earlier = f
      .jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id")
      .trim();
    f.jj("describe", "-m", "A second version");
    f.jj(
      "--ignore-working-copy",
      "--at-op",
      earlier,
      "describe",
      "-r",
      `commit_id(${f.source.revisionId})`,
      "-m",
      "A first version",
    );
    f.jj("status");
    f.source = f.ref('description(substring:"first version")');
    f.destination = f.ref('description(substring:"second version")');
    f.jj("new", "-r", f.base.revisionId, "-m", "W");
    const { result } = await runNativeRebaseTest(f);
    expect(result.verdict.headline).toContain("left history as previewed");
  },
  60_000,
);

for (const effect of ["conflicted", "empty"] as const)
  jjTest(
    `native multiple rewritten divergent descendants expose resulting ${effect} versions`,
    async () => {
      const f = createNativeRebaseTestRepo();
      f.jj("new", "-r", f.source.revisionId, "-m", "D");
      if (effect === "empty") rmSync(join(f.dir, "a.txt"));
      else writeFileSync(join(f.dir, "a.txt"), "d\n");
      f.jj("status");
      const child = f.ref("@");
      const earlier = f
        .jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id")
        .trim();
      f.jj("describe", "-m", "D second version");
      f.jj(
        "--ignore-working-copy",
        "--at-op",
        earlier,
        "describe",
        "-r",
        `commit_id(${child.revisionId})`,
        "-m",
        "D first version",
      );
      f.jj("status");
      f.jj("new", "-r", f.base.revisionId, "-m", "W");
      const { prepared, result } = await runNativeRebaseTest(f);
      const previewWords =
        effect === "conflicted" ? prepared.projection.warnings : prepared.projection.notes;
      const actualWords = effect === "conflicted" ? result.verdict.warnings : result.verdict.notes;
      expect(
        previewWords.some(
          (line) =>
            line.includes("2 resulting versions") &&
            line.includes(effect === "conflicted" ? "conflicts" : "empty"),
        ),
      ).toBe(true);
      expect(
        actualWords.some(
          (line) =>
            line.includes("2 resulting versions") &&
            line.includes(effect === "conflicted" ? "conflicts" : "empty"),
        ),
      ).toBe(true);
    },
    60_000,
  );

for (const pending of [false, true])
  for (const placement of ["onto", "after", "before"] as const)
    jjTest(
      `native Rebase ${placement} the place it already has says so, pending=${pending}`,
      async () => {
        const f = createNativeRebaseTestRepo();
        for (const name of ["below", "moved", "above"]) f.jj("new", "-m", name);
        // Onto moves the last one, so nothing follows. After also counts the revision above.
        const [source, destination] =
          placement === "onto" ? ["@", "@-"] : placement === "after" ? ["@-", "@--"] : ["@-", "@"];
        const request = {
          kind: "rebase" as const,
          sources: [f.ref(source!)] as const,
          destination: f.ref(destination!),
          placement,
        };
        if (pending) writeFileSync(join(f.dir, "pending"), "not recorded yet\n");
        const result = await f.capability.prepare(request, { cwd: f.dir });
        if (result.kind !== "refused") throw new Error("The Rebase was offered");
        expect(result.reason).toBe(
          "The revision is already in that position. Nothing would change.",
        );
      },
      60_000,
    );

jjTest(
  "native Rebase asks again when one that is in place already changes before Enter",
  async () => {
    const f = createNativeRebaseTestRepo();
    f.jj("new", "-r", f.source.revisionId, "-m", "on top");
    f.jj("new", "-r", f.base.revisionId, "-m", "parked");
    const preparation = await f.capability.prepare(
      {
        kind: "rebase",
        sources: [f.source],
        destination: f.destination,
        placement: "before",
        scope: "descendants",
      },
      { cwd: f.dir },
    );
    if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
    const { facts, preview } = preparation.prepared;
    const onTop = f.ref('subject(exact:"on top")');
    expect(facts.moved!.map(({ revisionId }) => revisionId)).toEqual([
      onTop.revisionId,
      f.source.revisionId,
    ]);
    expect(preview!.revisions.map(({ logicalId }) => logicalId)).toEqual([f.destination.logicalId]);
    f.jj("--ignore-working-copy", "describe", "-r", onTop.revisionId, "-m", "changed on top");
    const result = await f.capability.apply(preparation.prepared.handleId, f.execution, {
      cwd: f.dir,
    });
    expect(result).toMatchObject({
      kind: "not-run",
      reason: "changed",
      refreshed: { kind: "ready" },
    });
    expect(f.commands).toEqual([]);
  },
  60_000,
);

/** Repeatable numbers from 0 up to `below`, so that a failing case can be run again by its seed. */
function createTestRandom(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return Math.floor((state / 0x7fffffff) * below) % below;
  };
}

/** How many random groups to move each way. Raise it by hand after a change to the check. */
const RANDOM_MOVES = 16;
for (const scope of [undefined, "descendants"] as const)
  jjTest(
    `native Rebase of several revisions ${scope ? "with descendants " : ""}agrees with JJ on random graphs`,
    async () => {
      let moved = 0;
      let refusals = 0;
      for (let seed = 1; moved < RANDOM_MOVES; seed += 1) {
        const random = createTestRandom(seed);
        const f = createNativeRebaseTestRepo();
        const names = Array.from({ length: 9 }, (_, index) => `r${index}`);
        for (const [index, name] of names.entries()) {
          const parents = new Set(index ? [names[random(index)]!] : ["base"]);
          if (index > 1 && random(3) === 0) parents.add(names[random(index)]!);
          const revisions = [...parents].map((parent) =>
            parent === "base" ? f.base.revisionId : `subject(exact:"${parent}")`,
          );
          f.jj("new", ...revisions, "-m", name);
          writeFileSync(join(f.dir, `${name}.txt`), `${name}\n`);
        }
        f.jj("status");
        /** Read each named revision's ids and its parents' names, topmost first. */
        const read = (revset = 'subject(regex:"^r[0-9]$")') =>
          new Map(
            f
              .jj(
                "--ignore-working-copy",
                "log",
                "--no-graph",
                "-r",
                revset,
                "-T",
                'description.first_line() ++ " " ++ commit_id ++ " " ++ change_id ++ " " ++ parents.map(|p| p.description().first_line()).join(",") ++ "\\n"',
              )
              .trim()
              .split("\n")
              .map((line) => {
                const [name, revisionId, logicalId, parents] = line.split(" ");
                return [
                  name!,
                  { revisionId: revisionId!, logicalId: logicalId!, parents: parents!.split(",") },
                ] as const;
              }),
          );
        // Each move starts from the graph that the last one left.
        for (let turn = 0; turn < 8 && moved < RANDOM_MOVES; turn += 1) {
          const before = read();
          let target = names[random(names.length)]!;
          const chosen = [...before.keys()].filter((name) => name !== target && random(3) === 0);
          if (chosen.length < 2) continue;
          const placement = (["onto", "after", "before"] as const)[random(3)]!;
          const stack = scope
            ? [
                ...read(
                  `descendants(${chosen.map((name) => before.get(name)!.revisionId).join("|")})`,
                ).keys(),
              ]
            : chosen;
          // Most destinations are in the stack, and checking that refusal takes as long as a move.
          if (stack.includes(target) && ++refusals > 3) {
            const outside = names.filter((name) => !stack.includes(name));
            if (!outside.length) continue;
            target = outside[random(outside.length)]!;
          }
          const label = `seed ${seed}, turn ${turn}: ${chosen.join(" ")} ${placement} ${target}`;
          const refOf = (name: string) => {
            const { revisionId, logicalId } = before.get(name)!;
            return { revisionId, logicalId };
          };
          const preparation = await f.capability.prepare(
            {
              kind: "rebase",
              sources: chosen.map(refOf) as [ExtensionVcsMutationRevisionRef],
              destination: refOf(target),
              placement,
              ...(scope ? { scope } : {}),
            },
            { cwd: f.dir },
          );
          if (preparation.kind === "refused") {
            // Two equal moves within one second would give one commit id twice, which JJ rejects.
            if (preparation.providerText?.includes("already exists")) continue;
            expect(preparation.reason, label).toBe(
              stack.includes(target)
                ? "This revision moves too. Pick another one as the destination."
                : "The revisions are already in that position. Nothing would change.",
            );
            continue;
          }
          if (preparation.kind !== "ready")
            throw new Error(`${label}: ${JSON.stringify(preparation)}`);
          const { facts, projection } = preparation.prepared;
          expect(
            facts.moved?.map(({ description }) => description.trim()),
            label,
          ).toEqual(scope && stack);
          const result = await f.capability.apply(preparation.prepared.handleId, f.execution, {
            cwd: f.dir,
          });
          if (result.kind !== "ran") throw new Error(`${label}: ${JSON.stringify(result)}`);
          expect(result.verdict, label).toMatchObject({
            outcome: "completed",
            headline: expect.stringContaining(`Moved ${stack.length} revisions ${placement}`),
            selectAfter: { logicalId: before.get(stack[0]!)!.logicalId },
          });
          // JJ's own ids say which others were rewritten; the preview must have counted those.
          const after = read();
          const others = names.filter(
            (name) =>
              !stack.includes(name) && before.get(name)!.revisionId !== after.get(name)!.revisionId,
          ).length;
          expect(
            projection.notes.filter((note) => /other revision| behind\./.test(note)),
            label,
          ).toEqual(
            !others
              ? []
              : placement === "onto"
                ? [
                    `${countOf(others, "revision")} above ${others === 1 ? "stays" : "stay"} behind.`,
                  ]
                : [`${countOf(others, "other revision")} will be rebased.`],
          );
          if (scope) {
            // The stack keeps its shape. Only its lowest ones sit on the destination instead.
            const lost: string[] = [];
            for (const name of stack) {
              const inside = before.get(name)!.parents.filter((parent) => stack.includes(parent));
              expect(after.get(name)!.parents, `${label}: ${name}`).toEqual(
                expect.arrayContaining(inside.length || placement === "before" ? inside : [target]),
              );
              if (inside.length)
                for (const parent of before.get(name)!.parents)
                  if (!after.get(name)!.parents.includes(parent)) lost.push(`${name} ${parent}`);
            }
            const tops = stack.filter(
              (name) => !stack.some((other) => before.get(other)!.parents.includes(name)),
            );
            if (placement === "before")
              expect(after.get(target)!.parents, label).toEqual(expect.arrayContaining(tops));
            const warned = projection.warnings.flatMap(
              (line) =>
                /"(r\d)" will no longer merge \w+ "(r\d)"\.$/.exec(line)?.slice(1).join(" ") ?? [],
            );
            expect(warned.sort(), label).toEqual(lost.sort());
          }
          await f.capability.dispose(preparation.prepared.handleId);
          moved += 1;
        }
      }
    },
    120_000,
  );
