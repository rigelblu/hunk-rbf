import { expect, test } from "bun:test";
import type {
  ExtensionVcsMutationChange,
  ExtensionVcsMutationRevision,
  ExtensionVcsMutationRequest,
} from "hunkdiff/extension";
import { createKind } from "./mutationCreate";

/** Build independent observed graph facts for actual-result recognition. */
function createTestCreationRevision(
  revisionId: string,
  parents: string[] = [],
  working = false,
): ExtensionVcsMutationRevision {
  return {
    revisionId,
    logicalId: revisionId.toLowerCase(),
    parents: parents.map((revisionId) => ({ revisionId })),
    description: revisionId,
    isEmpty: true,
    hasConflict: false,
    isDivergent: false,
    isWorkingCopy: working,
    isImmutable: false,
    isRoot: false,
    bookmarks: [],
  };
}
/** Judge readback at the pure boundary without a preview-derived created identity. */
function judgeTestCreation(
  change: ExtensionVcsMutationChange,
  mode: "on-top" | "between" = "on-top",
  interrupted = false,
) {
  const a = createTestCreationRevision("A");
  const request: Extract<ExtensionVcsMutationRequest, { kind: "create" }> =
    mode === "on-top"
      ? { kind: "create", mode, parents: [a] }
      : { kind: "create", mode, after: [a], before: [] };
  return createKind.judge({
    request,
    facts: {
      providerVersion: "test",
      operationId: "before",
      revisions: [a],
      files: { kind: "clean" },
    },
    plan: { args: [], preview: "dry-run", interactive: false },
    process: {
      started: true,
      exitCode: 0,
      signal: null,
      wasInterrupted: interrupted,
      terminal: "captured",
      terminalRestored: true,
      text: "",
    },
    preview: null,
    change,
  });
}
/** Supply one own creation whose observed identity is deliberately unrelated to a preview. */
function createTestReadback(): ExtensionVcsMutationChange {
  return {
    operations: [{ operationId: "own", description: "new", isOwn: true, isSnapshot: false }],
    revisions: [
      { logicalId: "new", before: [], after: [createTestCreationRevision("ACTUAL", ["A"], true)] },
    ],
    bookmarks: [],
  };
}
test("actual creation selects its observed identity and refuses ambiguous or foreign readback", () => {
  const actual = createTestReadback();
  expect(judgeTestCreation(actual).selectAfter?.revisionId).toBe("ACTUAL");
  const second = createTestReadback();
  second.revisions.push({ before: [], after: [createTestCreationRevision("OTHER")] });
  expect(judgeTestCreation(second).outcome).toBe("unexpected");
  expect(judgeTestCreation(second).selectAfter).toBeUndefined();
  const foreign = createTestReadback();
  foreign.operations.push({
    operationId: "foreign",
    description: "new",
    isOwn: false,
    isSnapshot: false,
  });
  expect(judgeTestCreation(foreign).outcome).toBe("unexpected");
  expect(judgeTestCreation(foreign).selectAfter).toBeUndefined();
  expect(judgeTestCreation({ ...actual, operations: [] }).outcome).toBe("unexpected");
  expect(judgeTestCreation(actual, "on-top", true).outcome).toBe("failed");
});
test("creation names divergence only when it is new", () => {
  const change = createTestReadback();
  const [old, next] = [createTestCreationRevision("OLD"), createTestCreationRevision("NEXT")];
  const divergent = { ...next, isDivergent: true };
  change.revisions.push({ logicalId: "b", before: [old], after: [divergent] });
  expect(judgeTestCreation(change).warnings).toEqual(["JJ left 1 revision divergent."]);
  change.revisions[1] = {
    logicalId: "b",
    before: [{ ...old, isDivergent: true }],
    after: [divergent],
  };
  expect(judgeTestCreation(change).warnings).toEqual([]);
});

test("actual insertion cannot claim completion when it changes the logical working copy", () => {
  const actual = createTestReadback();
  actual.revisions[0]!.after[0]!.isWorkingCopy = false;
  actual.revisions.push({
    logicalId: "work",
    before: [createTestCreationRevision("W", ["A"], true)],
    after: [createTestCreationRevision("W2", ["ACTUAL"], false)],
  });
  expect(judgeTestCreation(actual, "between").outcome).toBe("unexpected");
  expect(judgeTestCreation(actual, "between").selectAfter).toBeUndefined();
});
