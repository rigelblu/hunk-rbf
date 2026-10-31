import { expect, test } from "bun:test";
import type { ExtensionVcsMutationRevision, ExtensionVcsMutationChange } from "hunkdiff/extension";
import { describeKind } from "./mutationDescribe";

/** Supplies complete native judgment facts without borrowing the author's comparison helper. */
function createTestJudgment() {
  const before: ExtensionVcsMutationRevision = {
    revisionId: "a".repeat(40),
    logicalId: "z".repeat(32),
    parents: [],
    description: "before\n",
    isEmpty: false,
    hasConflict: false,
    isDivergent: false,
    isWorkingCopy: true,
    isImmutable: false,
    isRoot: false,
    bookmarks: [],
  };
  const after = { ...before, revisionId: "b".repeat(40), description: "after\n" };
  const change: ExtensionVcsMutationChange = {
    operations: [
      { operationId: "E", description: "describe commit", isSnapshot: false, isOwn: true },
    ],
    revisions: [{ logicalId: before.logicalId, before: [before], after: [after] }],
    bookmarks: [],
  };
  return {
    request: {
      kind: "describe" as const,
      source: { revisionId: before.revisionId, logicalId: before.logicalId },
      originalObservationId: "O",
      description: "after\n",
    },
    facts: {
      providerVersion: "0.46.0",
      operationId: "B",
      revisions: [before],
      files: { kind: "clean" as const },
    },
    plan: { args: [], preview: "dry-run" as const, interactive: false },
    process: {
      started: true,
      exitCode: 0,
      signal: null,
      wasInterrupted: false,
      terminal: "captured" as const,
      terminalRestored: true,
      text: "",
      stdin: {
        encoding: "utf-8" as const,
        expectedBytes: 6,
        writtenBytes: 6,
        write: "complete" as const,
        close: "closed" as const,
        wasInterrupted: false,
      },
    },
    preview: structuredClone(change),
    change,
    describeEvidence: {
      description: {
        kind: "read" as const,
        operationId: "E",
        revision: after,
        comparison: "exact" as const,
      },
      content: "matches" as const,
      branches: {
        expected: new Map([[after.revisionId, before.revisionId]]),
        actual: new Map([[after.revisionId, before.revisionId]]),
      },
      consistent: true,
      isWorkingCopyUnchanged: true,
    },
  };
}

test("Describe requires confirmed bookmark consequences despite matching text and content", () => {
  const input = createTestJudgment();
  expect(describeKind.judge(input).outcome).toBe("completed");
  input.change.bookmarks.push({
    name: "unexpected",
    before: [],
    after: [input.describeEvidence.description.revision],
    isConflicted: false,
    followsRevision: false,
  });
  expect(describeKind.judge(input).outcome).toBe("unexpected");
});

test("Describe requires exact operation and lineage consequences, including owned snapshots", () => {
  const input = createTestJudgment();
  input.change.operations.unshift({
    operationId: "snapshot",
    description: "snapshot",
    isSnapshot: true,
    isOwn: true,
  });
  expect(describeKind.judge(input).outcome).toBe("unexpected");
  input.preview.operations = structuredClone(input.change.operations);
  expect(describeKind.judge(input).outcome).toBe("completed");
  input.change.revisions[0]!.after[0]!.parents.push({
    revisionId: "p".repeat(40),
    logicalId: "y".repeat(32),
  });
  expect(describeKind.judge(input).outcome).toBe("unexpected");
});

test("Describe never treats input failure as no-op or completed even when native text matches", () => {
  const input = createTestJudgment();
  input.process.stdin = { ...input.process.stdin, writtenBytes: 2, write: "partial" as never };
  expect(describeKind.judge(input).outcome).toBe("failed");
});

test("Describe requires an uninterrupted input receipt independently from process interruption", () => {
  const input = createTestJudgment();
  input.process.stdin.wasInterrupted = true;
  expect(describeKind.judge(input).outcome).toBe("failed");
});

test("Describe calls a command that stopped before it wrote anything failed, so it can be retried", () => {
  const input = createTestJudgment();
  const [original] = input.facts.revisions;
  // The old text is still there, and it differs from what was confirmed.
  input.change = { operations: [], revisions: [], bookmarks: [] };
  input.describeEvidence = {
    description: { kind: "read", operationId: "B", revision: original!, comparison: "different" },
    content: "different",
    consistent: true,
    isWorkingCopyUnchanged: true,
  } as never;
  input.process.exitCode = 1;
  expect(describeKind.judge(input)).toMatchObject({
    outcome: "failed",
    headline: "The description command did not finish cleanly. The description is unchanged.",
  });
  input.process.exitCode = 0;
  input.process.wasInterrupted = true;
  expect(describeKind.judge(input).outcome).toBe("failed");
  // A clean exit that saved nothing, or another operation in between, is no known unchanged result.
  input.process.wasInterrupted = false;
  expect(describeKind.judge(input).outcome).toBe("unexpected");
  input.process.exitCode = 1;
  input.describeEvidence.description.operationId = "other";
  expect(describeKind.judge(input).outcome).toBe("unexpected");
});

test("captured Describe rejects editor-authored readback despite matching native effects", () => {
  const input = createTestJudgment();
  input.describeEvidence.description.comparison = "editor-authored" as never;
  expect(describeKind.judge(input).outcome).toBe("unexpected");
});
