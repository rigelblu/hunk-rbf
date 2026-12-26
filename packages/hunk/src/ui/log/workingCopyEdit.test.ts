import { expect, test } from "bun:test";
import { createTestCleanEditResult } from "../../../../../test/helpers/mutation-result";
import type {
  ExtensionVcsHistoryCommit,
  ExtensionVcsMutationResult,
} from "../../extension-api/types";
import { editResultNotice, editTargetRefusal, isCleanEditResult } from "./workingCopyEdit";

type Ran = Extract<ExtensionVcsMutationResult, { kind: "ran" }>;
const CONFLICT = "This revision has conflicts, so your files contain conflict markers.";

/** Build one history row with quiet defaults. */
function createTestCommit(
  overrides: Partial<ExtensionVcsHistoryCommit> = {},
): ExtensionVcsHistoryCommit {
  return {
    revisionId: "a".repeat(40),
    displayId: "aaaaaaaa",
    subject: "Row",
    parentRevisionIds: [],
    authorName: "Test",
    authoredAt: "2026-12-26T00:00:00Z",
    decorations: [],
    ...overrides,
  };
}

/** Label a row as the working copy of these workspaces. */
const workspaces = (...names: string[]) => ({
  decorations: names.map((workspaceName) => ({
    kind: "ref" as const,
    label: `@${workspaceName}`,
    workspaceName,
  })),
});

test("a row says by itself why it can't become the working copy", () => {
  const current = { kind: "head" as const, label: "@" };
  expect(editTargetRefusal(null)).toBe("No revision is highlighted.");
  expect(editTargetRefusal(createTestCommit({ isImmutable: true }))).toBe(
    "Can't change to an immutable revision. Press n for a new revision on top.",
  );
  // The working copy says so first, whatever else is true of it.
  expect(
    editTargetRefusal(
      createTestCommit({
        isImmutable: true,
        decorations: [current, ...workspaces("default").decorations],
      }),
    ),
  ).toBe("This is already your working copy.");
  expect(editTargetRefusal(createTestCommit(workspaces("agent")))).toBe(
    "This is workspace agent's working copy. Press n for a new revision on top.",
  );
  expect(editTargetRefusal(createTestCommit(workspaces("review", "agent", "agent")))).toBe(
    "This is the working copy of workspaces agent and review. Press n for a new revision on top.",
  );
  expect(editTargetRefusal(createTestCommit(workspaces("c", "a\u001b[31m", "b")))).toBe(
    "This is the working copy of workspaces a, b and c. Press n for a new revision on top.",
  );
});

test("an ordinary row and Git's HEAD row are left to the provider", () => {
  expect(editTargetRefusal(createTestCommit())).toBeNull();
  expect(
    editTargetRefusal(
      createTestCommit({
        decorations: [
          { kind: "head", label: "HEAD" },
          { kind: "ref", label: "main" },
        ],
      }),
    ),
  ).toBeNull();
});

test("a verified edit returns to browsing, and its own conflict is only a notice", () => {
  const clean = createTestCleanEditResult();
  expect(isCleanEditResult(clean)).toBe(true);
  expect(editResultNotice(clean)).toBeNull();
  const conflicted: Ran = { ...clean, verdict: { ...clean.verdict, warnings: [CONFLICT] } };
  expect(isCleanEditResult(conflicted)).toBe(true);
  expect(editResultNotice(conflicted)).toBe(CONFLICT);
  const notes = [
    "JJ recorded your file changes in the revision you left.",
    "JJ discarded the revision you left, because it was empty and had no description.",
    "2 existing revisions rewritten.",
  ];
  expect(isCleanEditResult({ ...clean, verdict: { ...clean.verdict, notes } })).toBe(true);
});

test("anything else an edit did stays on screen", () => {
  const clean = createTestCleanEditResult();
  if (clean.change.kind !== "read") throw new Error("unreachable");
  const change = clean.change.value;
  const foreign = { operationId: "x", description: "new", isOwn: false, isSnapshot: false };
  const moved = {
    name: "work",
    before: [],
    after: [],
    followsRevision: false,
    isConflicted: false,
  };
  const cases: Array<[string, ExtensionVcsMutationResult | null]> = [
    ["no result", null],
    ["not run", { kind: "not-run", reason: "cancelled" }],
    [
      "a conflict elsewhere",
      {
        ...clean,
        verdict: {
          ...clean.verdict,
          warnings: [CONFLICT, "JJ left conflicts in 1 revision."],
        },
      },
    ],
    ["an unknown note", { ...clean, verdict: { ...clean.verdict, notes: ["Something else."] } }],
    ["a failure", { ...clean, verdict: { ...clean.verdict, outcome: "failed" } }],
    ["no revision to go to", { ...clean, verdict: { ...clean.verdict, selectAfter: undefined } }],
    [
      "an unknown headline",
      { ...clean, verdict: { ...clean.verdict, headline: "Something else." } },
    ],
    ["a command that never started", { ...clean, process: { ...clean.process, started: false } }],
    ["another exit code", { ...clean, process: { ...clean.process, exitCode: 1 } }],
    ["a signal", { ...clean, process: { ...clean.process, signal: "SIGTERM" } }],
    ["an interruption", { ...clean, process: { ...clean.process, wasInterrupted: true } }],
    ["a stale checkout", { ...clean, isWorkingCopyStale: true }],
    ["an unread change", { ...clean, change: { kind: "unread", reason: "no" } }],
    [
      "another writer",
      {
        ...clean,
        change: {
          kind: "read",
          value: { ...change, operations: [...change.operations, foreign] },
        },
      },
    ],
    [
      "a bookmark that moved away",
      { ...clean, change: { kind: "read", value: { ...change, bookmarks: [moved] } } },
    ],
    [
      "a terminal left broken",
      { ...clean, process: { ...clean.process, terminalRestored: false } },
    ],
  ];
  for (const [name, result] of cases)
    expect([name, isCleanEditResult(result)]).toEqual([name, false]);
});
