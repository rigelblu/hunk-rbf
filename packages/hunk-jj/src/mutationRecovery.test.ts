import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  chmodSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import type { ExtensionVcsMutationCapability } from "hunkdiff/extension";
import { createJjRecoveryTestRepo } from "../../../test/helpers/jjRecoveryTestRepo";
import { createJjMutationCapability } from "./mutationRunner";
import { recoveryEffectKey, redoKind, undoKind } from "./mutationRecovery";

const nativeTest = Bun.which("jj") ? test : test.skip;
const repos: ReturnType<typeof createJjRecoveryTestRepo>[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});
/** Retain a disposable native fixture until the current test completes. */
function createTestRepo() {
  const repo = createJjRecoveryTestRepo();
  repos.push(repo);
  return repo;
}
/** Prepare a direction and fail with the full refusal when its native target was not attested. */
async function prepareTestRecovery(
  repo: ReturnType<typeof createTestRepo>,
  cap: ExtensionVcsMutationCapability,
  kind: "undo" | "redo",
) {
  const before = repo.operation();
  const prepared = await cap.prepare({ kind }, { cwd: repo.dir });
  expect(repo.operation()).toBe(before);
  if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
  expect(prepared.prepared.facts.revisions).toEqual([]);
  expect(prepared.prepared.previewText).toMatch(
    /Native target: [0-9a-f]{128}\nRestored state: [0-9a-f]{128}/,
  );
  return prepared.prepared;
}

nativeTest(
  "repeated native Undo/Redo previews preserve head and restore the exact recorded descriptions",
  async () => {
    const repo = createTestRepo();
    const cap = createJjMutationCapability({ env: repo.env });
    for (const [kind, expected] of [
      ["undo", "second"],
      ["undo", "first"],
      ["redo", "second"],
      ["redo", "third"],
    ] as const) {
      const p = await prepareTestRecovery(repo, cap, kind);
      const result = await cap.apply(p.handleId, repo.execution, { cwd: repo.dir });
      if (result.kind !== "ran") throw new Error(JSON.stringify(result));
      expect(result.verdict.outcome).toBe("completed");
      expect(repo.description()).toBe(expected);
      expect(result.change.kind).toBe("read");
      expect(await cap.apply(p.handleId, repo.execution, { cwd: repo.dir })).toMatchObject({
        kind: "not-run",
        reason: "stale-handle",
      });
    }
    expect(repo.calls).toHaveLength(4);
  },
  60_000,
);

for (const kind of ["undo", "redo"] as const)
  for (const file of ["edit", "add", "delete"] as const)
    nativeTest(
      `${kind} refuses pending ${file} without moving head, disk or losing a clean Redo opportunity`,
      async () => {
        const repo = createTestRepo();
        if (kind === "redo") repo.run(["undo"]);
        const cap = createJjMutationCapability({ env: repo.env });
        const path = join(repo.dir, file === "add" ? "added.txt" : "note.txt");
        if (file === "delete") unlinkSync(path);
        else writeFileSync(path, "pending\n");
        const head = repo.operation();
        const p = await cap.prepare({ kind }, { cwd: repo.dir });
        expect(p.kind).toBe("refused");
        if (p.kind === "refused") {
          expect(p.reason).toBe(`Error: Nothing to ${kind}`);
        }
        expect(repo.operation()).toBe(head);
        expect(repo.calls).toHaveLength(0);
        if (file !== "delete") expect(readFileSync(path, "utf8")).toBe("pending\n");
        if (file === "add") unlinkSync(path);
        else writeFileSync(path, "recorded\n");
        if (kind === "redo") {
          const ready = await prepareTestRecovery(repo, cap, kind);
          const result = await cap.apply(ready.handleId, repo.execution, { cwd: repo.dir });
          expect(result.kind === "ran" && result.verdict.outcome).toBe("completed");
          expect(repo.description()).toBe("third");
        }
      },
      60_000,
    );

nativeTest(
  "changed native target with the same visible effect requires another confirmation",
  async () => {
    const repo = createTestRepo();
    const cap = createJjMutationCapability({ env: repo.env });
    const p = await prepareTestRecovery(repo, cap, "undo");
    const original = repo.operation();
    const parent = repo.run([
      "--ignore-working-copy",
      "op",
      "log",
      "--no-graph",
      "-n",
      "1",
      "-T",
      'parents.map(|p| p.id()).join(",")',
    ]);
    repo.run(["op", "restore", parent]);
    repo.run(["op", "restore", original]);
    const sameEffects = await prepareTestRecovery(repo, cap, "undo");
    expect(recoveryEffectKey(sameEffects.preview!)).toBe(recoveryEffectKey(p.preview!));
    expect(sameEffects.previewText).not.toBe(p.previewText);
    await cap.dispose(sameEffects.handleId);
    const result = await cap.apply(p.handleId, repo.execution, { cwd: repo.dir });
    expect(result).toMatchObject({
      kind: "not-run",
      reason: "changed",
      refreshed: { kind: "ready" },
    });
    expect(repo.calls).toHaveLength(0);
    expect(repo.description()).toBe("third");
  },
  60_000,
);

nativeTest(
  "files saved after confirmation refuse dispatch",
  async () => {
    const repo = createTestRepo();
    const cap = createJjMutationCapability({ env: repo.env });
    const p = await prepareTestRecovery(repo, cap, "undo");
    writeFileSync(join(repo.dir, "note.txt"), "saved later\n");
    const head = repo.operation();
    const result = await cap.apply(p.handleId, repo.execution, { cwd: repo.dir });
    expect(result).toMatchObject({
      kind: "not-run",
      reason: "changed",
      refreshed: { kind: "refused" },
    });
    expect(repo.calls).toHaveLength(0);
    expect(repo.operation()).toBe(head);
    expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("saved later\n");
  },
  60_000,
);

nativeTest(
  "clean file Undo/Redo updates disk while an unavailable Redo preserves head",
  async () => {
    const repo = createTestRepo();
    const cap = createJjMutationCapability({ env: repo.env });
    const head = repo.operation();
    expect((await cap.prepare({ kind: "redo" }, { cwd: repo.dir })).kind).toBe("refused");
    expect(repo.operation()).toBe(head);
    writeFileSync(join(repo.dir, "note.txt"), "next snapshot\n");
    repo.run(["status"]);
    // The restore, not the snapshot above, is what Undo targets; it changes the file on disk.
    repo.run(["restore", "note.txt"]);
    // The working copy's parent is the root commit, which has no note.txt, so the restore deletes it.
    const note = join(repo.dir, "note.txt");
    expect(existsSync(note)).toBe(false);
    const undo = await prepareTestRecovery(repo, cap, "undo");
    expect(existsSync(note)).toBe(false);
    expect((await cap.apply(undo.handleId, repo.execution, { cwd: repo.dir })).kind).toBe("ran");
    expect(readFileSync(note, "utf8")).toBe("next snapshot\n");
    const redo = await prepareTestRecovery(repo, cap, "redo");
    expect((await cap.apply(redo.handleId, repo.execution, { cwd: repo.dir })).kind).toBe("ran");
    expect(existsSync(note)).toBe(false);
  },
  60_000,
);

nativeTest(
  "recovery snapshot: Undo of a recorded working-copy snapshot refuses and leaves head and disk",
  async () => {
    const repo = createTestRepo();
    const cap = createJjMutationCapability({ env: repo.env });
    // Ready while the newest operation is a describe.
    await prepareTestRecovery(repo, cap, "undo");
    writeFileSync(join(repo.dir, "note.txt"), "next snapshot\n");
    repo.run(["status"]);
    const head = repo.operation();
    const p = await cap.prepare({ kind: "undo" }, { cwd: repo.dir });
    expect(p).toMatchObject({ kind: "refused", reason: "Error: Nothing to undo" });
    expect(repo.operation()).toBe(head);
    expect(repo.calls).toHaveLength(0);
    expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("next snapshot\n");
  },
  60_000,
);

nativeTest(
  "recovery snapshot: after edits and jj describe, Undo undoes the describe, then refuses the snapshot",
  async () => {
    const repo = createTestRepo();
    const cap = createJjMutationCapability({ env: repo.env });
    writeFileSync(join(repo.dir, "note.txt"), "next snapshot\n");
    repo.run(["describe", "-m", "fourth"]);
    const first = await prepareTestRecovery(repo, cap, "undo");
    const result = await cap.apply(first.handleId, repo.execution, { cwd: repo.dir });
    expect(result.kind === "ran" && result.verdict.outcome).toBe("completed");
    expect(repo.description()).toBe("third");
    expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("next snapshot\n");
    const head = repo.operation();
    const callsBefore = repo.calls.length;
    const second = await cap.prepare({ kind: "undo" }, { cwd: repo.dir });
    expect(second).toMatchObject({ kind: "refused", reason: "Error: Nothing to undo" });
    expect(repo.operation()).toBe(head);
    expect(repo.calls).toHaveLength(callsBefore);
    expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("next snapshot\n");
  },
  60_000,
);

nativeTest(
  "recovery snapshot: a later snapshot refuses even with an earlier one below a describe",
  async () => {
    const repo = createTestRepo();
    const cap = createJjMutationCapability({ env: repo.env });
    writeFileSync(join(repo.dir, "note.txt"), "one\n");
    repo.run(["status"]);
    repo.run(["describe", "-m", "fourth"]);
    writeFileSync(join(repo.dir, "note.txt"), "two\n");
    repo.run(["status"]);
    const head = repo.operation();
    expect(await cap.prepare({ kind: "undo" }, { cwd: repo.dir })).toMatchObject({
      kind: "refused",
      reason: "Error: Nothing to undo",
    });
    expect(repo.operation()).toBe(head);
    expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("two\n");
  },
  60_000,
);

nativeTest(
  "recovery snapshot: two snapshots in a row refuse",
  async () => {
    const repo = createTestRepo();
    const cap = createJjMutationCapability({ env: repo.env });
    writeFileSync(join(repo.dir, "note.txt"), "one\n");
    repo.run(["status"]);
    writeFileSync(join(repo.dir, "note.txt"), "two\n");
    repo.run(["status"]);
    const head = repo.operation();
    expect(await cap.prepare({ kind: "undo" }, { cwd: repo.dir })).toMatchObject({
      kind: "refused",
      reason: "Error: Nothing to undo",
    });
    expect(repo.operation()).toBe(head);
    expect(repo.calls).toHaveLength(0);
    expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("two\n");
  },
  60_000,
);

nativeTest(
  "snapshot during preparation stops Undo as not run, and the next try refuses",
  async () => {
    const repo = createTestRepo();
    const cap = createJjMutationCapability({ env: repo.env });
    const p = await prepareTestRecovery(repo, cap, "undo");
    writeFileSync(join(repo.dir, "note.txt"), "landed later\n");
    repo.run(["status"]);
    const head = repo.operation();
    const result = await cap.apply(p.handleId, repo.execution, { cwd: repo.dir });
    expect(result).toMatchObject({
      kind: "not-run",
      reason: "changed",
      refreshed: { kind: "refused", reason: "Error: Nothing to undo" },
    });
    expect(repo.calls).toHaveLength(0);
    expect(repo.operation()).toBe(head);
    expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("landed later\n");
  },
  60_000,
);

for (const fault of ["exit", "interrupt", "unreadable-target", "other-writer"] as const)
  nativeTest(
    `readback retains effects after ${fault} and never invents completion`,
    async () => {
      const repo = createTestRepo();
      const cap = createJjMutationCapability({ env: repo.env });
      const p = await prepareTestRecovery(repo, cap, "undo");
      const result = await cap.apply(
        p.handleId,
        {
          signal: repo.execution.signal,
          async run(invocation) {
            const process = await repo.execution.run(invocation);
            if (fault === "other-writer") repo.run(["describe", "-m", "another writer"]);
            return {
              ...process,
              ...(fault === "exit" ? { exitCode: 1 } : {}),
              ...(fault === "interrupt" ? { wasInterrupted: true } : {}),
              ...(fault === "unreadable-target"
                ? { text: "Native target output unavailable" }
                : {}),
            };
          },
        },
        { cwd: repo.dir },
      );
      if (result.kind !== "ran" || result.change.kind !== "read")
        throw new Error(JSON.stringify(result));
      expect(result.change.value.operations.some((op) => op.isOwn)).toBe(true);
      expect(result.verdict.outcome).toBe(
        fault === "exit" || fault === "interrupt" ? "failed" : "unexpected",
      );
      expect(repo.description()).toBe(fault === "other-writer" ? "another writer" : "second");
      expect(repo.calls).toHaveLength(1);
    },
    60_000,
  );

const wrappedNativeTest = Bun.which("jj") && process.platform !== "win32" ? test : test.skip;
for (const fault of [
  "duplicate",
  "unknown-id",
  "pending-unreadable",
  "snapshot-flag-not-boolean",
] as const)
  wrappedNativeTest(
    `preparation refuses ${fault} evidence and preserves the current operation`,
    async () => {
      const repo = createTestRepo();
      const wrapper = join(repo.root, "jj-wrapper");
      // Executable shebang wrappers are Unix-only; the native tests above run on every JJ platform.
      writeFileSync(
        wrapper,
        `#!${process.execPath}\nconst args = process.argv.slice(2);\nconst fault = ${JSON.stringify(fault)};\nif (fault === "pending-unreadable" && args.includes("status")) { process.stderr.write("Unreadable pending file inventory\\n"); process.exit(1); }\nconst p = Bun.spawnSync([${JSON.stringify(Bun.which("jj"))}, ...args], {env:process.env,stdout:"pipe",stderr:"pipe",stdin:"ignore"});\nlet text=p.stderr.toString();\nif (args.includes("--no-integrate-operation") && args.includes("undo")) {\n if(fault==="duplicate") text += text.split("\\n").filter(line=>line.startsWith("Undid operation:")).join("\\n")+"\\n";\n if(fault==="unknown-id") text=text.replace(/(Undid operation: )[0-9a-f]+/,"$1deadbeefdead");\n}\nlet out=p.stdout.toString();\nif (fault==="snapshot-flag-not-boolean" && args.includes("--at-op") && args[args.indexOf("-n")+1]==="1") out=out.replace(/"s":(true|false)/,'"s":"no"');\nprocess.stdout.write(out);process.stderr.write(text);process.exit(p.exitCode);\n`,
      );
      chmodSync(wrapper, 0o755);
      const cap = createJjMutationCapability({ env: repo.env, jjExecutable: wrapper });
      const head = repo.operation();
      const result = await cap.prepare({ kind: "undo" }, { cwd: repo.dir });
      expect(result.kind).toBe("refused");
      if (fault === "snapshot-flag-not-boolean" && result.kind === "refused")
        expect(result.reason).toContain("JJ's recovery operation could not be verified.");
      expect(repo.operation()).toBe(head);
      expect(repo.calls).toHaveLength(0);
      expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("recorded\n");
    },
    60_000,
  );

nativeTest(
  "captured recovery attestation works with the user's quiet output preference",
  async () => {
    const repo = createTestRepo();
    writeFileSync(join(repo.root, "config.toml"), "\n[ui]\nquiet=true\n", { flag: "a" });
    const cap = createJjMutationCapability({ env: repo.env });
    const p = await prepareTestRecovery(repo, cap, "undo");
    const result = await cap.apply(p.handleId, repo.execution, { cwd: repo.dir });
    expect(result.kind === "ran" && result.verdict.outcome).toBe("completed");
    expect(repo.description()).toBe("second");
  },
  60_000,
);

wrappedNativeTest(
  "unreadable post-run working copy retains an attention warning",
  async () => {
    const repo = createTestRepo();
    const wrapper = join(repo.root, "jj-after-wrapper");
    const marker = join(repo.root, "applied");
    writeFileSync(
      wrapper,
      `#!${process.execPath}\nimport {existsSync} from "node:fs";\nconst args=process.argv.slice(2);\nif(args.includes("status")&&existsSync(${JSON.stringify(marker)})){process.stderr.write("Unreadable pending inventory\\n");process.exit(1); }\nconst p=Bun.spawnSync([${JSON.stringify(Bun.which("jj"))},...args],{env:process.env,stdout:"pipe",stderr:"pipe",stdin:"ignore"});process.stdout.write(p.stdout);process.stderr.write(p.stderr);process.exit(p.exitCode);\n`,
    );
    chmodSync(wrapper, 0o755);
    const cap = createJjMutationCapability({ env: repo.env, jjExecutable: wrapper });
    const p = await prepareTestRecovery(repo, cap, "undo");
    const result = await cap.apply(
      p.handleId,
      {
        signal: repo.execution.signal,
        async run(invocation) {
          const result = await repo.execution.run(invocation);
          writeFileSync(marker, "applied");
          return result;
        },
      },
      { cwd: repo.dir },
    );
    if (result.kind !== "ran") throw new Error(JSON.stringify(result));
    expect(result.verdict.outcome).toBe("completed");
    expect(result.verdict.warnings).toContain(
      "Hunk couldn’t check whether the working copy is current.",
    );
    expect(repo.description()).toBe("second");
    expect(repo.calls).toHaveLength(1);
  },
  60_000,
);

for (const kind of ["undo", "redo"] as const)
  nativeTest(
    `${kind} refuses divergent operation heads without integrating either head`,
    async () => {
      const repo = createTestRepo();
      const base = repo.operation();
      repo.run(["--ignore-working-copy", "--at-op", base, "describe", "-m", "left"]);
      repo.run(["--ignore-working-copy", "--at-op", base, "describe", "-m", "right"]);
      // Inspect the store in the test only: ordinary native observation would merge the fixture.
      const heads = () => readdirSync(join(repo.dir, ".jj", "repo", "op_heads", "heads")).sort();
      const before = heads();
      expect(before).toHaveLength(2);
      const cap = createJjMutationCapability({ env: repo.env });
      const result = await cap.prepare({ kind }, { cwd: repo.dir });
      expect(result.kind).toBe("refused");
      expect(heads()).toEqual(before);
      expect(repo.calls).toHaveLength(0);
      expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("recorded\n");
    },
    60_000,
  );

nativeTest(
  "divergent heads after confirmation refuse apply without integrating",
  async () => {
    const repo = createTestRepo();
    const cap = createJjMutationCapability({ env: repo.env });
    const p = await prepareTestRecovery(repo, cap, "undo");
    const base = repo.operation();
    repo.run(["--ignore-working-copy", "--at-op", base, "describe", "-m", "left"]);
    repo.run(["--ignore-working-copy", "--at-op", base, "describe", "-m", "right"]);
    const heads = () => readdirSync(join(repo.dir, ".jj", "repo", "op_heads", "heads")).sort();
    const before = heads();
    expect(before).toHaveLength(2);
    const result = await cap.apply(p.handleId, repo.execution, { cwd: repo.dir });
    expect(result).toMatchObject({
      kind: "not-run",
      reason: "changed",
      refreshed: { kind: "refused" },
    });
    expect(heads()).toEqual(before);
    expect(repo.calls).toHaveLength(0);
  },
  60_000,
);

/** Exercise production projection with hand-authored versions, including equal-subject divergence. */
function projectRecoveryTestVersions(before: string[], after: string[]) {
  const revision = (description: string, index: number) => ({
    revisionId: (index + 1).toString(16).padEnd(40, "0"),
    logicalId: "q".repeat(32),
    description,
    parents: [],
    isEmpty: false,
    hasConflict: false,
    isDivergent: false,
    isWorkingCopy: true,
    isImmutable: false,
    isRoot: false,
    bookmarks: [],
  });
  const projection = undoKind.project({
    request: { kind: "undo" },
    facts: {
      providerVersion: "test",
      operationId: "f".repeat(128),
      revisions: [],
      files: { kind: "clean" },
    },
    plan: { args: ["undo"], preview: "dry-run", interactive: false },
    dryRun: {
      kind: "change",
      text: "",
      recovery: {
        targetOperationId: "a".repeat(128),
        restoredOperationId: "b".repeat(128),
        targetDescription: "describe commit",
        targetIsSnapshot: false,
      },
      change: {
        operations: [],
        bookmarks: [],
        revisions: [
          {
            logicalId: "q".repeat(32),
            before: before.map(revision),
            after: after.map((d, i) => revision(d, i + before.length)),
          },
        ],
      },
    },
  });
  if ("refused" in projection) throw new Error(projection.refused);
  return projection;
}

test("recovery projection names singleton subject transitions, absent sides and empty descriptions", () => {
  expect(projectRecoveryTestVersions(["third"], ["second"]).notes).toContain(
    'Revision qqqqqqqq: "third" → "second"',
  );
  expect(projectRecoveryTestVersions([], [""]).notes).toContain(
    'Revision qqqqqqqq: (not in history) → "(no description)"',
  );
  expect(projectRecoveryTestVersions(["removed"], []).notes).toContain(
    'Revision qqqqqqqq: "removed" → (not in history)',
  );
});

test("recovery subject summaries preserve every divergent version even when subjects match", () => {
  const notes = projectRecoveryTestVersions(["same", "same"], ["same"]).notes.join("\n");
  expect(notes).toContain('[10000000 "same", 20000000 "same"] → [30000000 "same"]');
});

test("recovery summaries use first lines and encode terminal controls as inert text", () => {
  const notes = projectRecoveryTestVersions(
    ["third\nfull body"],
    ["second\u001b[31m\nfull after"],
  ).notes.join("\n");
  expect(notes).not.toContain("full body");
  expect(notes).not.toContain("\u001b");
  expect(notes).toContain("\\u001b[31m");
});

/** Project a hand-authored dry run whose recovery proof carries the given snapshot flag. */
function projectRecoveryTestSnapshot(kind: "undo" | "redo", snapshot: boolean) {
  const input = {
    facts: {
      providerVersion: "test",
      operationId: "f".repeat(128),
      revisions: [],
      files: { kind: "clean" as const },
    },
    plan: { args: [kind], preview: "dry-run" as const, interactive: false },
    dryRun: {
      kind: "change" as const,
      text: "",
      recovery: {
        targetOperationId: "a".repeat(128),
        restoredOperationId: "b".repeat(128),
        targetDescription: "snapshot working copy",
        targetIsSnapshot: snapshot,
      },
      change: { operations: [], bookmarks: [], revisions: [] },
    },
  };
  return kind === "undo"
    ? undoKind.project({ ...input, request: { kind: "undo" } })
    : redoKind.project({ ...input, request: { kind: "redo" } });
}

test("recovery snapshot: project refuses an Undo whose target is a snapshot, and only that", () => {
  expect(projectRecoveryTestSnapshot("undo", true)).toEqual({
    refused: "Error: Nothing to undo",
  });
  expect(projectRecoveryTestSnapshot("undo", false)).toMatchObject({
    headline: expect.stringContaining("Undo aaaaaaaaaaaa"),
  });
  expect(projectRecoveryTestSnapshot("redo", false)).toMatchObject({
    headline: expect.stringContaining("Redo aaaaaaaaaaaa"),
  });
  // Redo never refuses on the flag, even if a proof carried it.
  expect(projectRecoveryTestSnapshot("redo", true)).toMatchObject({
    headline: expect.stringContaining("Redo aaaaaaaaaaaa"),
  });
});
