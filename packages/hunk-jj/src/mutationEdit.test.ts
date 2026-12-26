import { describe, expect, test } from "bun:test";
import type {
  ExtensionVcsMutationChange,
  ExtensionVcsMutationFacts,
  ExtensionVcsMutationProcessOutcome,
  ExtensionVcsMutationRevision,
} from "hunkdiff/extension";
import { editKind } from "./mutationEdit";
import { isJjMutationRefusal } from "./mutationKind";
import { JJ_MUTATION_KINDS } from "./mutationKinds";

/** Build one observed revision with quiet defaults. */
function createTestRevision(
  overrides: Partial<ExtensionVcsMutationRevision> = {},
): ExtensionVcsMutationRevision {
  return {
    revisionId: "a".repeat(40),
    logicalId: "sourcechangeid",
    parents: [],
    description: "Source",
    isEmpty: false,
    hasConflict: false,
    isDivergent: false,
    isWorkingCopy: false,
    isImmutable: false,
    isRoot: false,
    bookmarks: [],
    workspaceNames: [],
    ...overrides,
  };
}

/** Observe one source, with or without unrecorded files. */
function createTestFacts(
  source: ExtensionVcsMutationRevision,
  isPending = false,
): ExtensionVcsMutationFacts {
  return {
    providerVersion: "test",
    operationId: "before",
    revisions: [source],
    files: isPending ? { kind: "pending", paths: ["p.txt"] } : { kind: "clean" },
  };
}

const EDIT_OPERATION = { operationId: "edit", description: "edit", isSnapshot: false, isOwn: true };
const SNAPSHOT_OPERATION = { ...EDIT_OPERATION, operationId: "snapshot", isSnapshot: true };
const PLAN = { args: [], preview: "dry-run" as const, interactive: false };
const DONE: ExtensionVcsMutationProcessOutcome = {
  started: true,
  exitCode: 0,
  signal: null,
  wasInterrupted: false,
  terminal: "captured",
  terminalRestored: true,
  text: "",
};

/** Build what was read back, with nothing rewritten unless a case says so. */
function createTestChange(
  overrides: Partial<ExtensionVcsMutationChange> = {},
): ExtensionVcsMutationChange {
  return { operations: [EDIT_OPERATION], revisions: [], bookmarks: [], ...overrides };
}

test("registers Edit with the provider", () => {
  expect(JJ_MUTATION_KINDS.edit).toBe(editKind);
});

describe("planning an edit", () => {
  const plan = (source: ExtensionVcsMutationRevision, isPending = false) =>
    editKind.plan({
      request: { kind: "edit", source: { revisionId: source.revisionId } },
      facts: createTestFacts(source, isPending),
    });

  test("runs jj edit on the exact revision", () => {
    expect(plan(createTestRevision())).toEqual({
      args: ["edit", { revision: { revisionId: "a".repeat(40) } }],
      preview: "dry-run",
      interactive: false,
    });
    // Without unrecorded files a divergent revision is safe to reach by its commit id.
    expect(isJjMutationRefusal(plan(createTestRevision({ isDivergent: true })))).toBe(false);
  });

  test.each([
    [{ isWorkingCopy: true, isImmutable: true }, "This is already your working copy."],
    [
      { isImmutable: true },
      "Can't change to an immutable revision. Press n for a new revision on top.",
    ],
    [{ isRoot: true }, "Can't change to an immutable revision. Press n for a new revision on top."],
    [
      { workspaceNames: ["agent"] },
      "This is workspace agent's working copy. Press n for a new revision on top.",
    ],
    [
      { workspaceNames: ["agent", "fix", "review"] },
      "This is the working copy of workspaces agent, fix and review. Press n for a new revision on top.",
    ],
  ])("refuses %j", (overrides, refused) => {
    expect(plan(createTestRevision(overrides))).toEqual({ refused });
  });

  test("refuses a divergent revision while files are unrecorded", () => {
    expect(plan(createTestRevision({ isDivergent: true }), true)).toEqual({
      refused:
        "This revision is divergent and your working copy has unrecorded file changes. Record them with a jj command, or resolve the divergence, then try again.",
    });
  });
});

describe("judging an edit", () => {
  const source = createTestRevision();
  /** Judge one read-back, and project the same one as a preview. */
  const read = ({
    change = createTestChange(),
    workingCopy = { ...source, isWorkingCopy: true },
    process = DONE,
    facts = createTestFacts(source),
  }: {
    change?: ExtensionVcsMutationChange | null;
    workingCopy?: ExtensionVcsMutationRevision | null;
    process?: ExtensionVcsMutationProcessOutcome;
    facts?: ExtensionVcsMutationFacts;
  } = {}) => {
    const request = { kind: "edit" as const, source: { revisionId: source.revisionId } };
    return {
      verdict: editKind.judge({
        request,
        facts,
        plan: PLAN,
        process,
        preview: null,
        change,
        workingCopy,
      }),
      projection: change
        ? editKind.project({
            request,
            facts,
            plan: PLAN,
            dryRun: { kind: "change", change, workingCopy, text: "" },
          })
        : null,
    };
  };

  test("completes when the revision is the working copy, though nothing was rewritten", () => {
    const { verdict, projection } = read();
    expect(verdict).toMatchObject({
      outcome: "completed",
      headline: 'Working copy changed to sourcech "Source".',
      notes: [],
      warnings: [],
      selectAfter: { revisionId: source.revisionId, logicalId: "sourcechangeid" },
    });
    expect(projection).toMatchObject({
      headline: "Make this revision your working copy",
      notes: [],
      warnings: [],
    });
  });

  test("follows a source that recording the files rebased, unless it is divergent", () => {
    const rebased = createTestRevision({ revisionId: "b".repeat(40), isWorkingCopy: true });
    const change = createTestChange({
      operations: [SNAPSHOT_OPERATION, EDIT_OPERATION],
      revisions: [{ logicalId: "sourcechangeid", before: [source], after: [rebased] }],
    });
    const facts = createTestFacts(source, true);
    expect(read({ change, workingCopy: rebased, facts }).verdict).toMatchObject({
      outcome: "completed",
      notes: ["JJ recorded your file changes in the revision you left."],
      selectAfter: { revisionId: rebased.revisionId },
    });
    expect(
      read({
        change,
        workingCopy: rebased,
        facts: createTestFacts({ ...source, isDivergent: true }),
      }).verdict.outcome,
    ).toBe("unexpected");
  });

  test("names the files that JJ left alone, as many as there are", () => {
    const text =
      "Warning: 2 of those updates were skipped because there were conflicting changes in the working copy.\n" +
      "Hint: Inspect the changes compared to the intended target with `jj diff --from ee79791e381f`.\n" +
      "Discard the conflicting changes with `jj restore --from ee79791e381f`.";
    expect(read({ process: { ...DONE, text } }).verdict).toMatchObject({
      outcome: "completed",
      warnings: [
        "JJ left 2 files on disk as they were, because they weren't recorded. The next jj command puts them into this revision.",
      ],
      notes: ["To take this revision's version instead, run: jj restore --from ee79791e381f"],
    });
  });

  test("doesn't follow a source that became several, or whose place another change took", () => {
    const rebased = createTestRevision({ revisionId: "b".repeat(40), isWorkingCopy: true });
    const other = createTestRevision({ ...rebased, logicalId: "other" });
    for (const { after, workingCopy } of [
      {
        after: [rebased, createTestRevision({ revisionId: "c".repeat(40) })],
        workingCopy: rebased,
      },
      { after: [other], workingCopy: other },
    ])
      expect(
        read({
          change: createTestChange({
            revisions: [{ logicalId: "sourcechangeid", before: [source], after }],
          }),
          workingCopy,
        }).verdict.outcome,
      ).toBe("unexpected");
  });

  test("tells that an empty revision was discarded, and what else changed", () => {
    const left = createTestRevision({ logicalId: "left", isWorkingCopy: true, isEmpty: true });
    const other = createTestRevision({ logicalId: "other", revisionId: "c".repeat(40) });
    const { verdict, projection } = read({
      change: createTestChange({
        revisions: [
          { logicalId: "left", before: [left], after: [] },
          {
            logicalId: "other",
            before: [other],
            after: [{ ...other, revisionId: "d".repeat(40), hasConflict: true }],
          },
        ],
      }),
    });
    expect(verdict.notes).toEqual([
      "JJ discarded the revision you left, because it was empty and had no description.",
      "1 existing revision rewritten.",
    ]);
    expect(verdict.warnings).toEqual(["JJ left conflicts in 1 revision."]);
    expect(projection).toMatchObject({ warnings: ["JJ will leave conflicts in 1 revision."] });
  });

  test("warns about the edited revision's own conflict, before and after", () => {
    const { verdict, projection } = read({
      workingCopy: { ...source, isWorkingCopy: true, hasConflict: true },
    });
    expect(verdict.warnings).toEqual([
      "This revision has conflicts, so your files contain conflict markers.",
    ]);
    expect(projection).toMatchObject({
      warnings: ["This revision has conflicts, so your files will contain conflict markers."],
    });
  });

  test("never calls an edit done that it can't confirm", () => {
    const unconfirmed =
      "Hunk could not confirm that this revision became your working copy. Review history.";
    const elsewhere = createTestRevision({ logicalId: "x", revisionId: "e".repeat(40) });
    const foreign = { ...EDIT_OPERATION, operationId: "foreign", isOwn: false };
    for (const state of [
      { change: null },
      { workingCopy: null },
      { workingCopy: elsewhere },
      { change: createTestChange({ operations: [] }) },
      { change: createTestChange({ operations: [EDIT_OPERATION, foreign] }) },
    ])
      expect(read(state).verdict).toMatchObject({ outcome: "unexpected", headline: unconfirmed });
    expect(read({ workingCopy: elsewhere }).projection).toEqual({
      refused: "Hunk could not confirm that this revision becomes your working copy.",
    });
    for (const process of [
      { ...DONE, exitCode: 1 },
      { ...DONE, wasInterrupted: true },
    ])
      expect(read({ process }).verdict).toMatchObject({
        outcome: "failed",
        headline: "The edit command did not finish successfully. Review the actual effects.",
      });
  });
});
