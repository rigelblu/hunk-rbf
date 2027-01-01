import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionVcsMutationExecution,
  ExtensionVcsMutationRevisionRef,
} from "hunkdiff/extension";
import { createJjMutationCapability } from "./mutationRunner";

const jjTest = Bun.which("jj") ? test : test.skip;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
/** Create sibling A/B revisions with distinct files and a separate working copy under explicit test config. */
function createNativeSquashTestRepo(
  mode: "edit" | "abort" = "edit",
  sourceDescription = "A",
  destinationDescription = "B",
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-squash-native-")));
  roots.push(root);
  const config = join(root, "test.toml");
  const editor = join(root, "editor.cjs");
  const edited = join(root, "editor-called");
  writeFileSync(
    editor,
    `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(edited)}, 'called'); ${mode === "abort" ? "process.exit(1)" : "fs.writeFileSync(process.argv.at(-1), 'Chosen combined description\\n')"};`,
  );
  writeFileSync(
    config,
    '[user]\nname = "Test"\nemail = "test@example.com"\n[signing]\nbehavior = "drop"\n[revset-aliases]\n"immutable_heads()" = "present(frozen)"\n',
  );
  writeFileSync(config, "[ui]\neditor = " + JSON.stringify([process.execPath, editor]) + "\n", {
    flag: "a",
  });
  const env = {
    ...process.env,
    JJ_CONFIG: config,
    JJ_EDITOR: undefined,
    EDITOR: undefined,
    VISUAL: undefined,
  };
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
  jj("new", "-r", base.revisionId, "-m", sourceDescription);
  writeFileSync(join(dir, "a.txt"), "a\n");
  jj("status");
  const source = ref("@");
  jj("new", "-r", base.revisionId, "-m", destinationDescription);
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
    edited,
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

for (const mode of ["edit", "abort"] as const)
  jjTest(
    `native Squash ${mode} leaves final message to configured JJ editor`,
    async () => {
      const f = createNativeSquashTestRepo(mode);
      const before = f.jj(
        "--ignore-working-copy",
        "op",
        "log",
        "--no-graph",
        "-n",
        "1",
        "-T",
        "id",
      );
      const prepared = await f.capability.prepare(
        { kind: "squash", sources: [f.source], destination: f.destination },
        { cwd: f.dir },
      );
      expect(prepared.kind).toBe("ready");
      if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
      expect(existsSync(f.edited)).toBe(false);
      expect(prepared.prepared.isInteractive).toBe(true);
      expect(f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id")).toBe(
        before,
      );
      const result = await f.capability.apply(prepared.prepared.handleId, f.execution, {
        cwd: f.dir,
      });
      expect(existsSync(f.edited)).toBe(true);
      expect(f.commands).toHaveLength(1);
      expect(f.commands[0]!.some((arg) => arg.startsWith("--message"))).toBe(false);
      expect(result.kind).toBe("ran");
      if (result.kind !== "ran") throw new Error(JSON.stringify(result));
      expect(result.process.terminal).toBe("handed-over");
      expect(result.verdict.outcome).toBe(mode === "edit" ? "completed" : "failed");
      if (mode === "edit") {
        expect(
          f.jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            `change_id(${f.destination.logicalId})`,
            "-T",
            "description",
          ),
        ).toBe("Chosen combined description\n");
        expect(result.verdict.warnings).toEqual([]);
      } else
        expect(
          f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
        ).toBe(before);
    },
    60000,
  );

for (const location of ["source", "child"] as const)
  for (const pending of ["modified", "added", "deleted"] as const)
    jjTest(
      `native plural Squash preserves ${pending} pending files at the ${location}`,
      async () => {
        const f = createNativeSquashTestRepo();
        f.jj("new", "-r", f.source.revisionId, "-m", "Gap");
        writeFileSync(join(f.dir, "gap.txt"), "gap\n");
        f.jj("new", "-m", "C source");
        writeFileSync(join(f.dir, "c.txt"), "c\n");
        f.jj("status");
        const sourceC = f.ref("@");
        f.jj("new", "-m", "Child");
        writeFileSync(join(f.dir, "child.txt"), "child\n");
        f.jj("status");
        if (location === "source") f.jj("edit", "-r", sourceC.revisionId);
        const path =
          pending === "added" ? "pending.txt" : location === "source" ? "c.txt" : "child.txt";
        if (pending === "deleted") rmSync(join(f.dir, path));
        else writeFileSync(join(f.dir, path), "pending value\n");
        const before = f.jj(
          "--ignore-working-copy",
          "op",
          "log",
          "--no-graph",
          "-n",
          "1",
          "-T",
          "id",
        );
        const prepared = await f.capability.prepare(
          {
            kind: "squash",
            sources: [sourceC, f.source],
            destination: f.destination,
          },
          { cwd: f.dir },
        );
        if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
        expect(prepared.prepared.facts.files).toEqual({ kind: "pending", paths: [path] });
        expect(
          f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
        ).toBe(before);
        expect(existsSync(join(f.dir, path))).toBe(pending !== "deleted");
        const result = await f.capability.apply(prepared.prepared.handleId, f.execution, {
          cwd: f.dir,
        });
        expect(f.commands).toHaveLength(1);
        expect(result).toMatchObject({ kind: "ran", verdict: { outcome: "completed" } });
        const into = `change_id(${f.destination.logicalId})`;
        const files = f.jj("--ignore-working-copy", "file", "list", "-r", into).trim().split("\n");
        expect(files).not.toContain("gap.txt");
        expect(files).not.toContain("child.txt");
        expect(files).toContain("a.txt");
        if (location === "source") {
          expect(files.includes(path)).toBe(pending !== "deleted");
          if (pending !== "deleted")
            expect(f.jj("--ignore-working-copy", "file", "show", "-r", into, path)).toBe(
              "pending value\n",
            );
        } else {
          expect(f.jj("--ignore-working-copy", "file", "show", "-r", into, "c.txt")).toBe("c\n");
          expect(files).not.toContain("pending.txt");
          expect(existsSync(join(f.dir, path))).toBe(pending !== "deleted");
          if (pending !== "deleted")
            expect(readFileSync(join(f.dir, path), "utf8")).toBe("pending value\n");
        }
      },
      60_000,
    );
for (const pair of [
  ["", "B"],
  ["A", ""],
  ["", ""],
])
  jjTest(
    `native Squash descriptions ${JSON.stringify(pair)} follow JJ without an editor`,
    async () => {
      const f = createNativeSquashTestRepo("edit", pair[0], pair[1]);
      const prepared = await f.capability.prepare(
        { kind: "squash", sources: [f.source], destination: f.destination },
        { cwd: f.dir },
      );
      expect(prepared.kind).toBe("ready");
      if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
      const result = await f.capability.apply(prepared.prepared.handleId, f.execution, {
        cwd: f.dir,
      });
      expect(result).toMatchObject({ kind: "ran", verdict: { outcome: "completed" } });
      expect(existsSync(f.edited)).toBe(false);
    },
    60000,
  );

for (const topology of ["parent", "descendant", "merge", "empty"] as const)
  jjTest(
    `native Squash reads actual ${topology} source effects`,
    async () => {
      const f = createNativeSquashTestRepo();
      let source = f.source;
      let destination = f.destination;
      if (topology === "parent") {
        f.jj("new", "-r", destination.revisionId, "-m", "Parent source");
        writeFileSync(join(f.dir, "parent.txt"), "parent\n");
        f.jj("status");
        source = f.ref("@");
      } else if (topology === "descendant") {
        f.jj("new", "-r", source.revisionId, "-m", "Between");
        writeFileSync(join(f.dir, "between.txt"), "between\n");
        f.jj("new", "-m", "Descendant destination");
        writeFileSync(join(f.dir, "descendant.txt"), "descendant\n");
        f.jj("status");
        destination = f.ref("@");
      } else if (topology === "merge") {
        f.jj("new", source.revisionId, destination.revisionId, "-m", "Merge source");
        writeFileSync(join(f.dir, "merge.txt"), "merge\n");
        f.jj("status");
        source = f.ref("@");
      } else {
        f.jj("new", "-r", f.base.revisionId, "-m", "Empty source");
        source = f.ref("@");
      }
      f.jj("new", "-r", f.base.revisionId, "-m", "W");
      const preparation = await f.capability.prepare(
        { kind: "squash", sources: [source], destination },
        { cwd: f.dir },
      );
      if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
      const result = await f.capability.apply(preparation.prepared.handleId, f.execution, {
        cwd: f.dir,
      });
      expect(f.commands).toHaveLength(1);
      expect(result).toMatchObject({
        kind: "ran",
        change: { kind: "read" },
        verdict: { outcome: "completed" },
      });
      const files = f
        .jj("--ignore-working-copy", "file", "list", "-r", `change_id(${destination.logicalId})`)
        .trim()
        .split("\n");
      expect(files).toContain("base.txt");
      expect(files).toContain(
        topology === "parent"
          ? "parent.txt"
          : topology === "merge"
            ? "merge.txt"
            : topology === "descendant"
              ? "descendant.txt"
              : "b.txt",
      );
      if (result.kind !== "ran" || result.change.kind !== "read") throw new Error("Unread result");
      expect(
        result.change.value.revisions.find((change) =>
          change.before.some((before) => before.revisionId === source.revisionId),
        )?.after,
      ).toEqual([]);
    },
    60_000,
  );

jjTest(
  "plural Squash requires renewed readiness when selected working files change",
  async () => {
    const f = createNativeSquashTestRepo();
    f.jj("new", "-r", f.base.revisionId, "-m", "C source");
    writeFileSync(join(f.dir, "c.txt"), "c\n");
    f.jj("status");
    const sourceC = f.ref("@");
    f.jj("edit", "-r", f.source.revisionId);
    writeFileSync(join(f.dir, "a.txt"), "first save\n");
    const preparation = await f.capability.prepare(
      { kind: "squash", sources: [sourceC, f.source], destination: f.destination },
      { cwd: f.dir },
    );
    if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
    writeFileSync(join(f.dir, "a.txt"), "second save\n");
    const result = await f.capability.apply(preparation.prepared.handleId, f.execution, {
      cwd: f.dir,
    });
    expect(result).toMatchObject({
      kind: "not-run",
      reason: "changed",
      refreshed: { kind: "ready" },
    });
    expect(f.commands).toEqual([]);
    expect(readFileSync(join(f.dir, "a.txt"), "utf8")).toBe("second save\n");
  },
  60_000,
);

jjTest(
  "provider admission detaches and deeply freezes source and destination aliases before awaiting",
  async () => {
    const f = createNativeSquashTestRepo();
    const original = { ...f.source };
    const source = { ...f.source };
    const destination = { ...f.destination };
    const sources: [ExtensionVcsMutationRevisionRef, ...ExtensionVcsMutationRevisionRef[]] = [
      source,
    ];
    const pending = f.capability.prepare({ kind: "squash", sources, destination }, { cwd: f.dir });
    source.revisionId = f.destination.revisionId;
    destination.revisionId = f.source.revisionId;
    sources.push({ ...f.base });
    const preparation = await pending;
    expect(preparation.kind).toBe("ready");
    if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
    const request = preparation.prepared.request;
    if (request.kind !== "squash") throw new Error("Expected Squash");
    expect(request.sources).toEqual([original]);
    expect(request.destination).toEqual(f.destination);
    for (const value of [request, request.sources, ...request.sources, request.destination])
      expect(Object.isFrozen(value)).toBe(true);
    expect(Reflect.set(request.sources[0], "revisionId", f.base.revisionId)).toBe(false);
    const result = await f.capability.apply(preparation.prepared.handleId, f.execution, {
      cwd: f.dir,
    });
    expect(result.kind).toBe("ran");
    expect(f.commands).toHaveLength(1);
  },
);

for (const mode of ["edit", "abort"] as const)
  jjTest(
    `native plural Squash ${mode} keeps an unselected gap outside one whole-set command`,
    async () => {
      const f = createNativeSquashTestRepo(mode);
      f.jj("new", "-r", f.source.revisionId, "-m", "Gap");
      writeFileSync(join(f.dir, "gap.txt"), "gap\n");
      f.jj("status");
      const gap = f.ref("@");
      f.jj("new", "-m", "C source");
      writeFileSync(join(f.dir, "c.txt"), "c\n");
      f.jj("status");
      const sourceC = f.ref("@");
      f.jj("new", "-m", "Child");
      writeFileSync(join(f.dir, "child.txt"), "child\n");
      f.jj("status");
      const child = f.ref("@");
      const preparation = await f.capability.prepare(
        { kind: "squash", sources: [sourceC, f.source], destination: f.destination },
        { cwd: f.dir },
      );
      expect(preparation.kind).toBe("ready");
      if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
      expect(preparation.prepared.facts.revisions.map((r) => r.revisionId)).toEqual([
        sourceC.revisionId,
        f.source.revisionId,
        f.destination.revisionId,
      ]);
      expect(existsSync(f.edited)).toBe(false);
      const result = await f.capability.apply(preparation.prepared.handleId, f.execution, {
        cwd: f.dir,
      });
      expect(f.commands).toHaveLength(1);
      expect(f.commands[0]!.filter((arg) => arg === "--from")).toHaveLength(2);
      expect(f.commands[0]!.filter((arg) => arg === "--into")).toHaveLength(1);
      expect(f.commands[0]!.some((arg) => /--message|--editor/.test(arg))).toBe(false);
      if (result.kind !== "ran" || result.change.kind !== "read")
        throw new Error(JSON.stringify(result));
      expect(result.verdict.outcome).toBe(mode === "edit" ? "completed" : "failed");
      if (mode === "edit") {
        for (const original of [sourceC, f.source])
          expect(
            result.change.value.revisions.find((e) =>
              e.before.some((r) => r.revisionId === original.revisionId),
            )?.after,
          ).toEqual([]);
        for (const survivor of [gap, child])
          expect(
            result.change.value.revisions.find((e) =>
              e.before.some((r) => r.revisionId === survivor.revisionId),
            )?.after,
          ).toHaveLength(1);
        const into = `change_id(${f.destination.logicalId})`;
        expect(
          f.jj("--ignore-working-copy", "file", "list", "-r", into).trim().split("\n").sort(),
        ).toEqual(["a.txt", "b.txt", "base.txt", "c.txt"]);
        expect(
          f.jj("--ignore-working-copy", "log", "--no-graph", "-r", into, "-T", "description"),
        ).toBe("Chosen combined description\n");
      } else {
        expect(
          f
            .jj(
              "--ignore-working-copy",
              "log",
              "--no-graph",
              "-r",
              `commit_id(${sourceC.revisionId}) | commit_id(${f.source.revisionId})`,
              "-T",
              'commit_id ++ "\n"',
            )
            .trim()
            .split("\n")
            .sort(),
        ).toEqual([sourceC.revisionId, f.source.revisionId].sort());
      }
    },
    60_000,
  );

/** Splits one revision into two versions of the same change, both on the parent it had. */
function divergeTestRevision(
  f: ReturnType<typeof createNativeSquashTestRepo>,
  revision: ExtensionVcsMutationRevisionRef,
) {
  const operation = f
    .jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id")
    .trim();
  f.jj("describe", "-r", revision.revisionId, "-m", "Chosen version");
  f.jj("--at-op", operation, "describe", "-r", revision.revisionId, "-m", "Other version");
  const versionOf = (subject: string) =>
    f.ref(`change_id(${revision.logicalId}) & subject(exact:${JSON.stringify(subject)})`);
  return { chosen: versionOf("Chosen version"), other: versionOf("Other version") };
}

for (const place of [
  "shared-parent",
  "source-child",
  "source-merge",
  "root-source-merge",
  "dirty-working-copy",
] as const)
  jjTest(
    `native Squash follows another version that JJ only rebases: ${place}`,
    async () => {
      const f = createNativeSquashTestRepo();
      const addOn = (parents: string[], name: string) => {
        f.jj("new", ...parents, "-m", name);
        writeFileSync(join(f.dir, `${name}.txt`), `${name}\n`);
        f.jj("status");
        return f.ref("@");
      };
      let source = f.source;
      let destination = f.base;
      let other: ExtensionVcsMutationRevisionRef;
      if (place === "shared-parent") {
        const versions = divergeTestRevision(f, f.source);
        source = versions.chosen;
        other = versions.other;
      } else if (place === "dirty-working-copy") {
        const below = addOn([f.base.revisionId], "Below");
        const versions = divergeTestRevision(f, addOn([below.revisionId], "Above"));
        f.jj("rebase", "-r", versions.chosen.revisionId, "-d", f.base.revisionId);
        source = f.ref(`change_id(${versions.chosen.logicalId}) & subject("Chosen version")`);
        other = versions.other;
        destination = f.destination;
        f.jj("edit", below.revisionId);
        writeFileSync(join(f.dir, "Below.txt"), "not recorded yet\n");
      } else {
        if (place === "root-source-merge") source = addOn(["root()"], "On root");
        const above = addOn(
          place === "source-child"
            ? [source.revisionId]
            : [f.destination.revisionId, source.revisionId],
          "Above",
        );
        f.jj("new", f.base.revisionId);
        const versions = divergeTestRevision(f, above);
        f.jj("rebase", "-r", versions.chosen.revisionId, "-d", f.base.revisionId);
        destination = f.ref(`change_id(${versions.chosen.logicalId}) & subject("Chosen version")`);
        other = versions.other;
      }
      const prepared = await f.capability.prepare(
        { kind: "squash", sources: [source], destination },
        { cwd: f.dir },
      );
      if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
      expect(prepared.prepared.projection.warnings).toEqual([]);
      const result = await f.capability.apply(prepared.prepared.handleId, f.execution, {
        cwd: f.dir,
      });
      if (result.kind !== "ran" || result.change.kind !== "read")
        throw new Error(JSON.stringify(result));
      expect(result.verdict).toMatchObject({ outcome: "completed", warnings: [] });
      const rewritten = result.verdict.selectAfter!;
      expect(rewritten.logicalId).toBe(destination.logicalId);
      const left = f.ref(`change_id(${other.logicalId}) & subject("Other version")`);
      expect(left.revisionId).not.toBe(other.revisionId);
      expect(rewritten.revisionId).not.toBe(left.revisionId);
      expect(f.jj("log", "--no-graph", "-r", rewritten.revisionId, "-T", "description")).toBe(
        "Chosen combined description\n",
      );
    },
    60_000,
  );

jjTest(
  "a changed native preview recaptures a deeply frozen Squash request",
  async () => {
    const f = createNativeSquashTestRepo();
    const initial = await f.capability.prepare(
      { kind: "squash", sources: [f.source], destination: f.destination },
      { cwd: f.dir },
    );
    if (initial.kind !== "ready") throw new Error(JSON.stringify(initial));
    f.jj("bookmark", "create", "source-bookmark", "-r", f.source.revisionId);
    const changed = await f.capability.apply(initial.prepared.handleId, f.execution, {
      cwd: f.dir,
    });
    expect(changed.kind).toBe("not-run");
    if (
      changed.kind !== "not-run" ||
      changed.reason !== "changed" ||
      changed.refreshed.kind !== "ready"
    )
      throw new Error(JSON.stringify(changed));
    const request = changed.refreshed.prepared.request;
    if (request.kind !== "squash") throw new Error("Expected Squash");
    for (const value of [request, request.sources, ...request.sources, request.destination])
      expect(Object.isFrozen(value)).toBe(true);
    expect(Reflect.set(request.sources, "0", f.base)).toBe(false);
    expect(f.commands).toHaveLength(0);
    await f.capability.dispose(changed.refreshed.prepared.handleId);
  },
  60_000,
);

jjTest(
  "native Squash of every divergent source version has no false survivor promise",
  async () => {
    const f = createNativeSquashTestRepo();
    const operation = f
      .jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id")
      .trim();
    f.jj("--at-op", operation, "describe", "-r", f.source.revisionId, "-m", "A left");
    f.jj("--at-op", operation, "describe", "-r", f.source.revisionId, "-m", "A right");
    f.jj("status");
    const versions = f
      .jj(
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        `change_id(${f.source.logicalId})`,
        "-T",
        'commit_id ++ " " ++ change_id ++ "\n"',
      )
      .trim()
      .split("\n")
      .map((line) => {
        const [revisionId, logicalId] = line.split(" ");
        return { revisionId: revisionId!, logicalId: logicalId! };
      });
    expect(versions).toHaveLength(2);
    const preparation = await f.capability.prepare(
      { kind: "squash", sources: [versions[0]!, versions[1]!], destination: f.destination },
      { cwd: f.dir },
    );
    if (preparation.kind !== "ready") throw new Error(JSON.stringify(preparation));
    expect(preparation.prepared.projection.notes.join("\n")).not.toMatch(
      /Another version|Other versions/,
    );
    const result = await f.capability.apply(preparation.prepared.handleId, f.execution, {
      cwd: f.dir,
    });
    if (result.kind !== "ran" || result.change.kind !== "read")
      throw new Error(JSON.stringify(result));
    expect(result.verdict.outcome).toBe("completed");
    const group = result.change.value.revisions.find(
      (entry) => entry.logicalId === f.source.logicalId,
    )!;
    expect(group.before.map((version) => version.revisionId).sort()).toEqual(
      versions.map((version) => version.revisionId).sort(),
    );
    expect(group.after).toEqual([]);
    expect(f.commands).toHaveLength(1);
  },
  30_000,
);
