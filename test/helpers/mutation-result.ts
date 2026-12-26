/** Supply complete successful readback at the provider boundary for host interaction tests. */
import type {
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationResult,
} from "../../packages/hunk/src/extension-api/types";

/** Record the exact captured sources and rewritten destination without running a mutation. */
export function createTestCleanSquashResult(
  prepared: ExtensionVcsMutationPrepared,
): Extract<ExtensionVcsMutationResult, { kind: "ran" }> {
  if (prepared.request.kind !== "squash") throw new Error("Expected squash");
  const request = prepared.request;
  const destination = prepared.facts.revisions.find(
    (r) => r.revisionId === request.destination.revisionId,
  );
  if (!destination) throw new Error("Missing destination facts");
  return {
    kind: "ran",
    process: {
      started: true,
      exitCode: 0,
      signal: null,
      wasInterrupted: false,
      terminal: "captured",
      terminalRestored: true,
      text: "",
    },
    change: {
      kind: "read",
      value: {
        operations: [
          { operationId: "exact-operation", description: "squash", isOwn: true, isSnapshot: false },
        ],
        revisions: [
          ...request.sources
            .filter((source) => source.revisionId !== destination.revisionId)
            .map((source) => {
              const before = prepared.facts.revisions.find(
                (r) => r.revisionId === source.revisionId,
              );
              if (!before) throw new Error("Missing source facts");
              return { logicalId: before.logicalId, before: [before], after: [] };
            }),
          {
            logicalId: destination.logicalId,
            before: [destination],
            after: [{ ...destination, revisionId: "rewritten-destination" }],
          },
        ],
        bookmarks: [],
      },
    },
    verdict: {
      outcome: "completed",
      headline: "Provider actual success",
      notes: [],
      warnings: [],
      named: [],
    },
    isWorkingCopyStale: false,
  };
}

/** Supply a provider-attested child creation for inline host outcome and recovery tests. */
export function createTestCleanCreationResult(
  prepared: ExtensionVcsMutationPrepared,
): Extract<ExtensionVcsMutationResult, { kind: "ran" }> {
  if (prepared.request.kind !== "create") throw new Error("Expected creation");
  const created = {
    ...prepared.facts.revisions[0]!,
    revisionId: "created-exact",
    logicalId: "createdlogical",
    description: "",
    isEmpty: true,
    isWorkingCopy: prepared.request.mode === "on-top",
  };
  return {
    kind: "ran",
    process: {
      started: true,
      exitCode: 0,
      signal: null,
      wasInterrupted: false,
      terminal: "captured",
      terminalRestored: true,
      text: "",
    },
    change: {
      kind: "read",
      value: {
        operations: [
          { operationId: "create-operation", description: "new", isOwn: true, isSnapshot: false },
        ],
        revisions: [{ logicalId: created.logicalId, before: [], after: [created] }],
        bookmarks: [],
      },
    },
    verdict: {
      outcome: "completed",
      headline: "Created revision createdl (no description).",
      notes: [
        prepared.request.mode === "on-top"
          ? "Started editing the new revision."
          : "Kept your current logical working copy.",
      ],
      warnings: [],
      named: [{ label: "New revision", revision: created }],
      selectAfter: created,
    },
    isWorkingCopyStale: false,
  };
}

/** Build verified Edit evidence: one operation that moved the working copy and rewrote nothing. */
export function createTestCleanEditResult(
  selectAfter: { revisionId: string; logicalId?: string } = { revisionId: "edited" },
): Extract<ExtensionVcsMutationResult, { kind: "ran" }> {
  return {
    kind: "ran",
    process: {
      started: true,
      exitCode: 0,
      signal: null,
      wasInterrupted: false,
      terminal: "captured",
      terminalRestored: true,
      text: "",
    },
    change: {
      kind: "read",
      value: {
        operations: [
          { operationId: "edit-operation", description: "edit", isOwn: true, isSnapshot: false },
        ],
        revisions: [],
        bookmarks: [],
      },
    },
    verdict: {
      outcome: "completed",
      headline: 'Working copy changed to edited "Row".',
      notes: [],
      warnings: [],
      named: [{ label: "Working copy", revision: selectAfter }],
      selectAfter,
    },
    isWorkingCopyStale: false,
  };
}
