import { describe, expect, test } from "bun:test";
import type {
  ExtensionVcsMutationBookmarkChange,
  ExtensionVcsMutationChange,
  ExtensionVcsMutationFacts,
  ExtensionVcsMutationProcessOutcome,
  ExtensionVcsMutationProjection,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationRevision,
  ExtensionVcsMutationRevisionRef,
  ExtensionVcsMutationVerdict,
} from "hunkdiff/extension";
import { isJjMutationRefusal, type JjChangedFile, type JjMutationPlan } from "./mutationKind";
import { JJ_MUTATION_KINDS } from "./mutationKinds";
import { splitKind } from "./mutationSplit";

type SplitRequest = Extract<ExtensionVcsMutationRequest, { kind: "split" }>;

const SOURCE_CHANGE = "sourcechangeid";
const PARENT: ExtensionVcsMutationRevisionRef = {
  revisionId: "p".repeat(40),
  logicalId: "parentchangeid",
};
const PLAN: JjMutationPlan = { args: [], preview: "facts-only", interactive: true };
const CLOSING_NOTE = "Check history before starting another mutation.";
const INTERRUPTED_NOTE = "The command was interrupted.";

test("registers Split with the provider", () => {
  expect(JJ_MUTATION_KINDS.split).toBe(splitKind);
});

/** Builds one observed revision with quiet defaults: the source, before the split. */
function createTestRevision(
  overrides: Partial<ExtensionVcsMutationRevision> = {},
): ExtensionVcsMutationRevision {
  return {
    revisionId: "a".repeat(40),
    logicalId: SOURCE_CHANGE,
    parents: [PARENT],
    description: "Mixed change",
    isEmpty: false,
    hasConflict: false,
    isDivergent: false,
    isWorkingCopy: false,
    isImmutable: false,
    isRoot: false,
    bookmarks: [],
    ...overrides,
  };
}

/** Builds the first part: the source's change id and parents, a new revision id. */
function createTestFirst(
  overrides: Partial<ExtensionVcsMutationRevision> = {},
): ExtensionVcsMutationRevision {
  return createTestRevision({ revisionId: "1".repeat(40), description: "First", ...overrides });
}

/** Builds the second part: a new change on top of the first part. */
function createTestSecond(
  first: ExtensionVcsMutationRevision,
  overrides: Partial<ExtensionVcsMutationRevision> = {},
): ExtensionVcsMutationRevision {
  return createTestRevision({
    revisionId: "2".repeat(40),
    logicalId: "secondchangeid",
    parents: [toTestRef(first)],
    description: "Second",
    ...overrides,
  });
}

/** Builds the reference a revision is named by. */
function toTestRef(revision: ExtensionVcsMutationRevision): ExtensionVcsMutationRevisionRef {
  return { revisionId: revision.revisionId, logicalId: revision.logicalId };
}

/** Builds the facts for one source revision. */
function createTestFacts(
  source: ExtensionVcsMutationRevision = createTestRevision(),
  files: ExtensionVcsMutationFacts["files"] = { kind: "clean" },
): ExtensionVcsMutationFacts {
  return { providerVersion: "0.46.0", operationId: "op0", revisions: [source], files };
}

/** Builds the request that names the source. */
function createTestRequest(source: ExtensionVcsMutationRevision): SplitRequest {
  return { kind: "split", source: toTestRef(source) };
}

/** Builds the change a completed split leaves: the source rewritten as first, and a new second. */
function createTestChange(
  source: ExtensionVcsMutationRevision,
  first: ExtensionVcsMutationRevision,
  second: ExtensionVcsMutationRevision,
  overrides: Partial<ExtensionVcsMutationChange> = {},
): ExtensionVcsMutationChange {
  return {
    operations: [
      { operationId: "op1", description: "split commit", isSnapshot: false, isOwn: true },
    ],
    revisions: [
      { logicalId: source.logicalId, before: [source], after: [first] },
      { logicalId: second.logicalId, before: [], after: [second] },
    ],
    bookmarks: [],
    ...overrides,
  };
}

/** Builds a change in which the command recorded nothing of its own but an optional snapshot. */
function createTestUnsplitChange(withOwnSnapshot = false): ExtensionVcsMutationChange {
  return {
    operations: withOwnSnapshot
      ? [
          {
            operationId: "op1",
            description: "snapshot working copy",
            isSnapshot: true,
            isOwn: true,
          },
        ]
      : [],
    revisions: [],
    bookmarks: [],
  };
}

/** Builds one descendant entry rewritten from the source onto `parent`. */
function createTestDescendant(
  source: ExtensionVcsMutationRevision,
  parent: ExtensionVcsMutationRevision,
  name: string,
) {
  const logicalId = `${name}changeid`;
  const before = createTestRevision({
    revisionId: `${name}-before`,
    logicalId,
    parents: [toTestRef(source)],
  });
  const after = createTestRevision({
    revisionId: `${name}-after`,
    logicalId,
    parents: [toTestRef(parent)],
  });
  return { logicalId, before: [before], after: [after] };
}

/** Builds one local bookmark that was on the source. */
function createTestBookmark(
  name: string,
  source: ExtensionVcsMutationRevision,
  after: readonly ExtensionVcsMutationRevision[],
  overrides: Partial<ExtensionVcsMutationBookmarkChange> = {},
): ExtensionVcsMutationBookmarkChange {
  return {
    name,
    before: [toTestRef(source)],
    after: after.map(toTestRef),
    isConflicted: false,
    followsRevision: false,
    ...overrides,
  };
}

/** Builds how the command ended after it had the terminal. */
function createTestProcess(
  overrides: Partial<ExtensionVcsMutationProcessOutcome> = {},
): ExtensionVcsMutationProcessOutcome {
  return {
    started: true,
    exitCode: 0,
    signal: null,
    wasInterrupted: false,
    terminal: "handed-over",
    terminalRestored: true,
    text: "",
    ...overrides,
  };
}

/** Words the confirm step for one source and fails the test on a refusal. */
function projectTest(
  source: ExtensionVcsMutationRevision,
  files: ExtensionVcsMutationFacts["files"] = { kind: "clean" },
): ExtensionVcsMutationProjection {
  const projection = splitKind.project({
    request: createTestRequest(source),
    facts: createTestFacts(source, files),
    plan: PLAN,
    dryRun: null,
  });
  if (isJjMutationRefusal(projection)) throw new Error(projection.refused);
  return projection;
}

/** Judges one read-back for the default source. */
function judgeTest(
  change: ExtensionVcsMutationChange | null,
  process: ExtensionVcsMutationProcessOutcome = createTestProcess(),
  source: ExtensionVcsMutationRevision = createTestRevision(),
) {
  return splitKind.judge({
    request: createTestRequest(source),
    facts: createTestFacts(source),
    plan: PLAN,
    process,
    preview: null,
    change,
  });
}

/** Judges a completed split whose only variation is its bookmarks, and returns the composed note. */
function judgeTestBookmarks(
  build: (parts: {
    source: ExtensionVcsMutationRevision;
    first: ExtensionVcsMutationRevision;
    second: ExtensionVcsMutationRevision;
  }) => ExtensionVcsMutationBookmarkChange[],
): string | undefined {
  const source = createTestRevision();
  const first = createTestFirst();
  const second = createTestSecond(first);
  const bookmarks = build({ source, first, second });
  return judgeTest(createTestChange(source, first, second, { bookmarks })).notes[1];
}

describe("a split by files is proven by the parts read back", () => {
  const source = createTestRevision({ description: "Mixed change\n" });
  const first = createTestFirst({ description: "Mixed change\n" });
  const second = createTestSecond(first, { description: "Mixed change\n" });
  const file = (path: string, isDeleted = false) => ({ path, isDeleted });
  const request: SplitRequest = {
    kind: "split",
    source: toTestRef(source),
    files: [{ path: "a" }, { path: "new", previousPath: "old" }],
  };
  /** Judge with these files in the first and second part, and these versions of them. */
  const judge = (
    firstFiles: JjChangedFile[] | null,
    secondFiles: JjChangedFile[] = [file("b")],
    parts = { first, second },
    change = createTestChange(source, parts.first, parts.second),
  ) =>
    splitKind.judge({
      request,
      facts: createTestFacts(source),
      plan: PLAN,
      process: createTestProcess(),
      preview: null,
      change,
      changedFiles:
        firstFiles &&
        new Map([
          [parts.first.revisionId, firstFiles],
          [parts.second.revisionId, secondFiles],
        ]),
    });
  const renamed = { ...file("new"), previousPath: "old" };

  test("the chosen files, a rename as JJ calls it now", () => {
    for (const files of [
      [file("a"), renamed],
      [file("a"), file("new"), file("old", true)],
    ])
      expect(judge(files).outcome).toBe("completed");
    const noNewline = { ...second, description: "Mixed change" };
    expect(judge([file("a"), renamed], [file("b")], { first, second: noNewline }).outcome).toBe(
      "completed",
    );
  });

  test.each<[string, () => ReturnType<typeof judge>]>([
    ["a missing file", () => judge([file("a")])],
    ["another file", () => judge([file("a"), renamed, file("b")])],
    ["half a rename", () => judge([file("a"), file("new")])],
    ["a chosen file deleted", () => judge([file("a", true), renamed])],
    ["nothing in the second part", () => judge([file("a"), renamed], [])],
    ["an empty first part", () => judge([])],
    [
      "another description on the first part",
      () => judge([file("a"), renamed], [file("b")], { first: createTestFirst(), second }),
    ],
    [
      "another description on the second part",
      () =>
        judge([file("a"), renamed], [file("b")], {
          first,
          second: { ...second, description: "Mixed\n" },
        }),
    ],
  ])("not with %s", (_, run) => {
    expect(run()).toMatchObject({
      outcome: "unexpected",
      headline: "Split result differs from what you chose",
      named: [],
    });
  });

  test("not without the files, and not with one part", () => {
    expect(judge(null)).toMatchObject({
      outcome: "unexpected",
      headline: "Split result could not be read back",
    });
    const change = createTestChange(source, first, second);
    change.revisions.pop();
    expect(judge([file("a"), renamed], [], undefined, change).outcome).toBe("unexpected");
    expect(judge([file("a"), renamed], [], undefined, createTestUnsplitChange()).outcome).toBe(
      "no-op",
    );
  });
});

describe("splitKind.plan", () => {
  test("plans one interactive split of the source, previewed from facts only", () => {
    const source = createTestRevision();
    const request = createTestRequest(source);
    expect(splitKind.kind).toBe("split");
    expect(splitKind.revisions(request)).toEqual([request.source]);
    expect(splitKind.plan({ request, facts: createTestFacts(source) })).toEqual({
      args: ["split", "-r", { revision: request.source }],
      preview: "facts-only",
      interactive: true,
    });
  });

  test("refuses a root source and an immutable source in the flow's words", () => {
    for (const source of [
      createTestRevision({ isRoot: true }),
      createTestRevision({ isImmutable: true }),
    ]) {
      expect(
        splitKind.plan({ request: createTestRequest(source), facts: createTestFacts(source) }),
      ).toEqual({ refused: "Cannot split immutable revision" });
    }
  });

  test("refuses when the facts hold no source", () => {
    const facts = { ...createTestFacts(), revisions: [] };
    const plan = splitKind.plan({ request: createTestRequest(createTestRevision()), facts });
    expect(isJjMutationRefusal(plan)).toBe(true);
  });
});

describe("splitKind.project", () => {
  test("words an ordinary source with four notes and no warning", () => {
    const source = createTestRevision();
    expect(projectTest(source)).toEqual({
      headline: "Split revision",
      notes: [
        "Creates an original first part and a new second part.",
        "Choose first-part content in your JJ editor.",
        "JJ also opens an editor for the descriptions.",
        "Descendants move onto the second part.",
      ],
      warnings: [],
      named: [{ label: "Source", revision: toTestRef(source) }],
    });
  });

  test("adds the working-copy note last", () => {
    const projection = projectTest(createTestRevision({ isWorkingCopy: true }));
    expect(projection.notes).toHaveLength(5);
    expect(projection.notes[4]).toBe("The working copy becomes the second part.");
    expect(projection.warnings).toEqual([]);
  });

  test("warns about a divergent source and a conflicted source, one warning each", () => {
    expect(projectTest(createTestRevision({ isDivergent: true })).warnings).toEqual([
      "This change has more than one visible revision. Only this one is split.",
    ]);
    expect(projectTest(createTestRevision({ hasConflict: true })).warnings).toEqual([
      "This revision has a conflict. Splitting does not resolve it.",
    ]);
  });

  test("warns about an empty source and drops the note about choosing content", () => {
    const projection = projectTest(createTestRevision({ isEmpty: true }));
    expect(projection.warnings).toEqual([
      "This revision has no changes. Both parts will be empty, and JJ opens no diff editor.",
    ]);
    expect(projection.notes).toEqual([
      "Creates an original first part and a new second part.",
      "JJ also opens an editor for the descriptions.",
      "Descendants move onto the second part.",
    ]);
  });

  test("treats an empty working-copy source with pending files as having content", () => {
    const projection = projectTest(createTestRevision({ isEmpty: true, isWorkingCopy: true }), {
      kind: "pending",
      paths: ["a.txt"],
    });
    expect(projection.warnings).toEqual([]);
    expect(projection.notes).toContain("Choose first-part content in your JJ editor.");
    expect(projection.notes).toHaveLength(5);
  });

  test("says nothing about bookmarks, whose destination a JJ setting decides", () => {
    const source = createTestRevision({ bookmarks: [{ name: "feature" }] });
    const projection = projectTest(source);
    expect([...projection.notes, ...projection.warnings].join(" ")).not.toMatch(/bookmark/i);
  });
});

describe("splitKind.judge, completed", () => {
  test("names both parts, counts one rebased descendant and selects the first part", () => {
    const source = createTestRevision();
    const first = createTestFirst();
    const second = createTestSecond(first);
    const change = createTestChange(source, first, second);
    change.revisions.push(createTestDescendant(source, second, "child"));
    expect(judgeTest(change)).toEqual({
      outcome: "completed",
      headline: "Split completed",
      notes: ["Second is a child of first.", "1 descendant rebased; no bookmarks changed."],
      warnings: [],
      named: [
        { label: "First part", revision: toTestRef(first) },
        { label: "Second part", revision: toTestRef(second) },
      ],
      selectAfter: toTestRef(first),
    });
  });

  test("counts two children, and a grandchild that reaches the second part through one", () => {
    const source = createTestRevision();
    const first = createTestFirst();
    const second = createTestSecond(first);
    const change = createTestChange(source, first, second);
    const left = createTestDescendant(source, second, "left");
    const right = createTestDescendant(source, second, "right");
    const grandchild = createTestDescendant(source, left.after[0]!, "grand");
    change.revisions.push(left, right, grandchild);
    expect(judgeTest(change).notes[1]).toBe("3 descendants rebased; no bookmarks changed.");
  });

  test("does not count a rewritten revision that does not sit above the second part", () => {
    const source = createTestRevision();
    const first = createTestFirst();
    const second = createTestSecond(first);
    const change = createTestChange(source, first, second);
    const elsewhere = createTestRevision({ revisionId: "elsewhere", logicalId: "elsewhereid" });
    change.revisions.push(createTestDescendant(source, elsewhere, "aside"));
    expect(judgeTest(change).notes[1]).toBe("No descendants rebased; no bookmarks changed.");
  });

  test("says the working copy is now the second part", () => {
    const source = createTestRevision({ isWorkingCopy: true });
    const first = createTestFirst();
    const second = createTestSecond(first, { isWorkingCopy: true });
    expect(judgeTest(createTestChange(source, first, second), undefined, source).notes).toEqual([
      "Second is a child of first.",
      "No descendants rebased; no bookmarks changed.",
      "The working copy is now the second part.",
    ]);
  });

  test("keeps an empty part and warns which one it is", () => {
    const source = createTestRevision();
    for (const [firstEmpty, secondEmpty, warning] of [
      [true, false, "No content was selected for the first part."],
      [false, true, "All content was selected for the first part."],
      [true, true, "The source revision was empty."],
    ] as const) {
      const first = createTestFirst({ isEmpty: firstEmpty });
      const second = createTestSecond(first, { isEmpty: secondEmpty });
      const verdict = judgeTest(createTestChange(source, first, second));
      expect(verdict.outcome).toBe("completed");
      expect(verdict.warnings).toEqual([warning]);
      expect(verdict.notes[2]).toBe("Both revisions were kept.");
      expect(verdict.selectAfter).toEqual(toTestRef(first));
    }
  });

  test("words one bookmark that moved, stayed, is conflicted or changed some other way", () => {
    expect(
      judgeTestBookmarks(({ source, second }) => [createTestBookmark("feature", source, [second])]),
    ).toBe("No descendants rebased; bookmark feature moved to the second part.");
    expect(
      judgeTestBookmarks(({ source, first }) => [createTestBookmark("feature", source, [first])]),
    ).toBe("No descendants rebased; bookmark feature stayed on the first part.");
    expect(
      judgeTestBookmarks(({ source, first, second }) => [
        createTestBookmark("feature", source, [first, second], { isConflicted: true }),
      ]),
    ).toBe("No descendants rebased; bookmark feature is conflicted.");
    expect(judgeTestBookmarks(({ source }) => [createTestBookmark("feature", source, [])])).toBe(
      "No descendants rebased; bookmark feature changed.",
    );
  });

  test("words several bookmarks in one group, and several groups in a fixed order", () => {
    expect(
      judgeTestBookmarks(({ source, second }) => [
        createTestBookmark("feature", source, [second]),
        createTestBookmark("main", source, [second]),
      ]),
    ).toBe("No descendants rebased; bookmarks feature and main moved to the second part.");
    expect(
      judgeTestBookmarks(({ source, second }) => [
        createTestBookmark("a", source, [second]),
        createTestBookmark("b", source, [second]),
        createTestBookmark("c", source, [second]),
      ]),
    ).toBe("No descendants rebased; bookmarks a, b and c moved to the second part.");
    expect(
      judgeTestBookmarks(({ source, first, second }) => [
        createTestBookmark("feature", source, [first, second], { isConflicted: true }),
        createTestBookmark("main", source, [first, second], { isConflicted: true }),
      ]),
    ).toBe("No descendants rebased; bookmarks feature and main are conflicted.");
    expect(
      judgeTestBookmarks(({ source, first, second }) => [
        createTestBookmark("main", source, [first, second], { isConflicted: true }),
        createTestBookmark("feature", source, [second]),
      ]),
    ).toBe(
      "No descendants rebased; bookmark feature moved to the second part, bookmark main is conflicted.",
    );
  });

  test("leaves out a remote bookmark and one that only followed a rebased descendant", () => {
    expect(
      judgeTestBookmarks(({ source, second }) => [
        createTestBookmark("feature", source, [second], { remote: "origin" }),
        {
          name: "onchild",
          before: [{ revisionId: "child-before" }],
          after: [{ revisionId: "child-after" }],
          isConflicted: false,
          followsRevision: true,
        },
      ]),
    ).toBe("No descendants rebased; no bookmarks changed.");
  });

  test("calls a bookmark off the source that did not just follow its revision changed", () => {
    expect(
      judgeTestBookmarks(() => [
        {
          name: "other",
          before: [{ revisionId: "elsewhere-before" }],
          after: [{ revisionId: "elsewhere-after" }],
          isConflicted: false,
          followsRevision: false,
        },
      ]),
    ).toBe("No descendants rebased; bookmark other changed.");
  });

  test("matches the first part's parent by change id after a snapshot rewrote the parent", () => {
    const source = createTestRevision();
    const rewrittenParent = { revisionId: "q".repeat(40), logicalId: PARENT.logicalId };
    const first = createTestFirst({ parents: [rewrittenParent] });
    const second = createTestSecond(first);
    const change = createTestChange(source, first, second);
    change.operations.unshift({
      operationId: "op0b",
      description: "snapshot working copy",
      isSnapshot: true,
      isOwn: true,
    });
    const verdict = judgeTest(change);
    expect(verdict.outcome).toBe("completed");
    // The snapshot is the flow's line to report, so the verdict says nothing about it.
    expect([...verdict.notes, ...verdict.warnings].join(" ")).not.toMatch(/snapshot|pending/i);
  });

  test("completes for a merge source, a conflicted source and blanked descriptions", () => {
    const other = { revisionId: "o".repeat(40), logicalId: "otherparentid" };
    const merge = createTestRevision({ parents: [PARENT, other] });
    const mergeFirst = createTestFirst({ parents: [other, PARENT] });
    expect(
      judgeTest(createTestChange(merge, mergeFirst, createTestSecond(mergeFirst)), undefined, merge)
        .outcome,
    ).toBe("completed");

    const conflicted = createTestRevision({ hasConflict: true });
    const conflictedFirst = createTestFirst({ hasConflict: true, description: "" });
    const conflictedSecond = createTestSecond(conflictedFirst, {
      hasConflict: true,
      description: "",
    });
    expect(
      judgeTest(
        createTestChange(conflicted, conflictedFirst, conflictedSecond),
        undefined,
        conflicted,
      ).outcome,
    ).toBe("completed");
  });

  test("completes for an already-divergent source, whose other version stays", () => {
    const source = createTestRevision({ isDivergent: true });
    const other = createTestRevision({ revisionId: "d".repeat(40), isDivergent: true });
    const first = createTestFirst({ isDivergent: true });
    const second = createTestSecond(first);
    const change = createTestChange(source, first, second);
    change.revisions[0] = {
      logicalId: SOURCE_CHANGE,
      before: [source, other],
      after: [other, first],
    };
    const verdict = judgeTest(change, undefined, source);
    expect(verdict.outcome).toBe("completed");
    expect(verdict.selectAfter).toEqual(toTestRef(first));
  });

  test("warns when JJ exits non-zero after it recorded the split", () => {
    const source = createTestRevision();
    const first = createTestFirst();
    const verdict = judgeTest(
      createTestChange(source, first, createTestSecond(first)),
      createTestProcess({ exitCode: 1 }),
    );
    expect(verdict.outcome).toBe("completed");
    expect(verdict.warnings).toEqual(["JJ did not exit cleanly after it recorded the split."]);
    expect(verdict.notes).not.toContain(INTERRUPTED_NOTE);
  });

  test("adds the interrupted note for a signal, with the warning, and for an interrupt that exits 0, without it", () => {
    const source = createTestRevision();
    const first = createTestFirst();
    const change = createTestChange(source, first, createTestSecond(first));
    const signalled = judgeTest(change, createTestProcess({ exitCode: null, signal: "SIGTERM" }));
    expect(signalled.outcome).toBe("completed");
    expect(signalled.warnings).toEqual(["JJ did not exit cleanly after it recorded the split."]);
    expect(signalled.notes.at(-1)).toBe(INTERRUPTED_NOTE);

    const interrupted = judgeTest(change, createTestProcess({ wasInterrupted: true }));
    expect(interrupted.outcome).toBe("completed");
    expect(interrupted.warnings).toEqual([]);
    expect(interrupted.notes.at(-1)).toBe(INTERRUPTED_NOTE);
  });

  test("orders the notes and the warnings when everything applies at once", () => {
    const source = createTestRevision({ isWorkingCopy: true });
    const first = createTestFirst();
    const second = createTestSecond(first, { isWorkingCopy: true, isEmpty: true });
    const verdict = judgeTest(
      createTestChange(source, first, second),
      createTestProcess({ exitCode: null, signal: "SIGINT" }),
      source,
    );
    expect(verdict.notes).toEqual([
      "Second is a child of first.",
      "No descendants rebased; no bookmarks changed.",
      "The working copy is now the second part.",
      "Both revisions were kept.",
      INTERRUPTED_NOTE,
    ]);
    expect(verdict.warnings).toEqual([
      "All content was selected for the first part.",
      "JJ did not exit cleanly after it recorded the split.",
    ]);
  });
});

describe("splitKind.judge, not split", () => {
  test("reports a failed editor or a rejected description file as failed, naming nothing", () => {
    expect(judgeTest(createTestUnsplitChange(), createTestProcess({ exitCode: 1 }))).toEqual({
      outcome: "failed",
      headline: "Split did not complete",
      notes: ["The revision was not split."],
      warnings: [],
      named: [],
    });
  });

  test("says nothing about a snapshot JJ took before it failed", () => {
    const verdict = judgeTest(createTestUnsplitChange(true), createTestProcess({ exitCode: 1 }));
    expect(verdict.outcome).toBe("failed");
    expect(verdict.notes).toEqual(["The revision was not split."]);
  });

  test("adds the interrupted note to a failed split that was signalled or interrupted", () => {
    for (const process of [
      createTestProcess({ exitCode: null, signal: "SIGINT" }),
      createTestProcess({ exitCode: 1, wasInterrupted: true }),
    ]) {
      const verdict = judgeTest(createTestUnsplitChange(), process);
      expect(verdict.outcome).toBe("failed");
      expect(verdict.notes).toEqual(["The revision was not split.", INTERRUPTED_NOTE]);
      expect(verdict.selectAfter).toBeUndefined();
    }
  });

  test("reports exit 0 with no split recorded as a no-op", () => {
    expect(judgeTest(createTestUnsplitChange())).toEqual({
      outcome: "no-op",
      headline: "Split changed nothing",
      notes: ["JJ reported success, and no split was recorded."],
      warnings: [],
      named: [],
    });
    expect(judgeTest(createTestUnsplitChange(true)).outcome).toBe("no-op");
  });

  test("adds the interrupted note to a no-op that was interrupted", () => {
    const verdict = judgeTest(
      createTestUnsplitChange(),
      createTestProcess({ wasInterrupted: true }),
    );
    expect(verdict.outcome).toBe("no-op");
    expect(verdict.notes).toEqual([
      "JJ reported success, and no split was recorded.",
      INTERRUPTED_NOTE,
    ]);
  });
});

describe("splitKind.judge, unexpected", () => {
  test("says the result could not be read back when the change is null, whatever the exit", () => {
    for (const process of [createTestProcess(), createTestProcess({ exitCode: 1 })]) {
      expect(judgeTest(null, process)).toEqual({
        outcome: "unexpected",
        headline: "Split result could not be read back",
        notes: [CLOSING_NOTE],
        warnings: [],
        named: [],
      });
    }
  });

  test("refuses to call it completed when the source's change gained a visible revision", () => {
    const source = createTestRevision();
    const reworded = createTestRevision({ revisionId: "r".repeat(40), isDivergent: true });
    const first = createTestFirst({ isDivergent: true });
    const second = createTestSecond(first);
    const change = createTestChange(source, first, second);
    change.revisions[0] = {
      logicalId: SOURCE_CHANGE,
      before: [reworded],
      after: [reworded, first],
    };
    expect(judgeTest(change)).toEqual({
      outcome: "unexpected",
      headline: "Split result unknown",
      notes: [
        "The revision changed while the split was starting. Its change now has more than one visible revision.",
        CLOSING_NOTE,
      ],
      warnings: [],
      named: [],
    });
  });

  test("says the two parts are not found when no first part has the source's parents", () => {
    const source = createTestRevision();
    const first = createTestFirst({ parents: [{ revisionId: "x".repeat(40), logicalId: "xid" }] });
    const verdict = judgeTest(createTestChange(source, first, createTestSecond(first)));
    expect(verdict).toEqual({
      outcome: "unexpected",
      headline: "Split result unknown",
      notes: ["The repository does not show two parts for this revision.", CLOSING_NOTE],
      warnings: [],
      named: [],
    });
  });

  test("says the two parts are not found with two candidates for the second part, or none", () => {
    const source = createTestRevision();
    const first = createTestFirst();
    const second = createTestSecond(first);
    const twin = createTestSecond(first, { revisionId: "3".repeat(40), logicalId: "twinid" });
    const twoSeconds = createTestChange(source, first, second);
    twoSeconds.revisions.push({ logicalId: twin.logicalId, before: [], after: [twin] });
    expect(judgeTest(twoSeconds).notes[0]).toBe(
      "The repository does not show two parts for this revision.",
    );

    const noSecond = createTestChange(source, first, second);
    noSecond.revisions.pop();
    expect(judgeTest(noSecond).outcome).toBe("unexpected");
  });

  test("says the two parts are not found when the change has no entry for the source", () => {
    const source = createTestRevision();
    const first = createTestFirst();
    const change = createTestChange(source, first, createTestSecond(first));
    change.revisions.shift();
    const verdict = judgeTest(change);
    expect(verdict.outcome).toBe("unexpected");
    expect(verdict.headline).toBe("Split result unknown");
  });
});

describe("splitKind.judge and JJ's text", () => {
  test("gives the same verdict whatever JJ printed", () => {
    const source = createTestRevision();
    const first = createTestFirst();
    const change = createTestChange(source, first, createTestSecond(first));
    const silent = judgeTest(change, createTestProcess({ text: "" }));
    const contradicting = judgeTest(
      change,
      createTestProcess({ text: "Error: nothing was split\nSelected changes : zzz (divergent)" }),
    );
    expect(contradicting).toEqual(silent);
    expect(silent.outcome).toBe("completed");
  });
});

/** Builds the default source with its two parts and the change a completed split leaves. */
function createTestSplit() {
  const source = createTestRevision();
  const first = createTestFirst();
  const second = createTestSecond(first);
  return { source, first, second, change: createTestChange(source, first, second) };
}

const TWO_PARTS_NOT_FOUND: ExtensionVcsMutationVerdict = {
  outcome: "unexpected",
  headline: "Split result unknown",
  notes: ["The repository does not show two parts for this revision.", CLOSING_NOTE],
  warnings: [],
  named: [],
};

describe("splitKind, rules a wrong implementation would get past", () => {
  test("refuses in one sentence when the facts hold no source, in plan and in project", () => {
    const facts = { ...createTestFacts(), revisions: [] };
    const request = createTestRequest(createTestRevision());
    const refusal = { refused: "Hunk could not read this revision." };
    expect(splitKind.plan({ request, facts })).toEqual(refusal);
    expect(splitKind.project({ request, facts, plan: PLAN, dryRun: null })).toEqual(refusal);
  });

  test("orders the confirmation's warnings: empty, divergent, conflicted", () => {
    const source = createTestRevision({ isEmpty: true, isDivergent: true, hasConflict: true });
    expect(projectTest(source).warnings).toEqual([
      "This revision has no changes. Both parts will be empty, and JJ opens no diff editor.",
      "This change has more than one visible revision. Only this one is split.",
      "This revision has a conflict. Splitting does not resolve it.",
    ]);
  });

  test("keeps the empty warning for a source that is not the working copy, whatever files are pending", () => {
    const projection = projectTest(createTestRevision({ isEmpty: true }), {
      kind: "pending",
      paths: ["a.txt"],
    });
    expect(projection.warnings).toHaveLength(1);
    expect(projection.notes).not.toContain("Choose first-part content in your JJ editor.");
  });

  test("lists the bookmark groups as moved, stayed, conflicted, changed, whatever order they arrive in", () => {
    expect(
      judgeTestBookmarks(({ source, first, second }) => [
        createTestBookmark("gone", source, []),
        createTestBookmark("torn", source, [first, second], { isConflicted: true }),
        createTestBookmark("kept", source, [first]),
        createTestBookmark("went", source, [second]),
      ]),
    ).toBe(
      "No descendants rebased; bookmark went moved to the second part, bookmark kept stayed on the first part, bookmark torn is conflicted, bookmark gone changed.",
    );
  });

  test("treats a bookmark that already had two targets as not on the source", () => {
    expect(
      judgeTestBookmarks(({ source, second }) => [
        {
          name: "torn",
          before: [toTestRef(source), { revisionId: "elsewhere" }],
          after: [toTestRef(second)],
          isConflicted: false,
          followsRevision: false,
        },
      ]),
    ).toBe("No descendants rebased; bookmark torn changed.");
  });

  test("does not count a revision created on the second part as a rebased descendant", () => {
    const { second, change } = createTestSplit();
    const created = createTestRevision({
      revisionId: "created",
      logicalId: "createdid",
      parents: [toTestRef(second)],
    });
    change.revisions.push({ logicalId: created.logicalId, before: [], after: [created] });
    expect(judgeTest(change).notes[1]).toBe("No descendants rebased; no bookmarks changed.");
  });

  test("returns the whole two-parts-not-found verdict for each way the parts can be missing", () => {
    const twoSeconds = createTestSplit();
    const twin = createTestSecond(twoSeconds.first, {
      revisionId: "3".repeat(40),
      logicalId: "twinid",
    });
    twoSeconds.change.revisions.push({ logicalId: twin.logicalId, before: [], after: [twin] });
    expect(judgeTest(twoSeconds.change)).toEqual(TWO_PARTS_NOT_FOUND);

    const noSecond = createTestSplit();
    noSecond.change.revisions.pop();
    expect(judgeTest(noSecond.change)).toEqual(TWO_PARTS_NOT_FOUND);

    const noSourceEntry = createTestSplit();
    noSourceEntry.change.revisions.shift();
    expect(judgeTest(noSourceEntry.change)).toEqual(TWO_PARTS_NOT_FOUND);
  });

  test("rejects a first part with an extra parent, and one that matches the same parent twice", () => {
    const source = createTestRevision();
    const extra = createTestFirst({
      parents: [PARENT, { revisionId: "x".repeat(40), logicalId: "xid" }],
    });
    expect(judgeTest(createTestChange(source, extra, createTestSecond(extra)))).toEqual(
      TWO_PARTS_NOT_FOUND,
    );

    // Two versions of one change as parents must each find their own match.
    const twice = createTestRevision({
      parents: [PARENT, { revisionId: "q".repeat(40), logicalId: PARENT.logicalId }],
    });
    const wrong = createTestFirst({
      parents: [PARENT, { revisionId: "y".repeat(40), logicalId: "yid" }],
    });
    expect(
      judgeTest(createTestChange(twice, wrong, createTestSecond(wrong)), undefined, twice),
    ).toEqual(TWO_PARTS_NOT_FOUND);
  });

  test("needs every parent of a merge source, not just the first", () => {
    const other = { revisionId: "o".repeat(40), logicalId: "otherparentid" };
    const merge = createTestRevision({ parents: [PARENT, other] });
    const wrong = createTestFirst({
      parents: [PARENT, { revisionId: "z".repeat(40), logicalId: "zid" }],
    });
    expect(
      judgeTest(createTestChange(merge, wrong, createTestSecond(wrong)), undefined, merge),
    ).toEqual(TWO_PARTS_NOT_FOUND);
  });

  test("completes when a snapshot rewrote the other version of a divergent source", () => {
    const source = createTestRevision({ isDivergent: true });
    const other = createTestRevision({ revisionId: "d".repeat(40), isDivergent: true });
    const otherSnapshotted = createTestRevision({ revisionId: "e".repeat(40), isDivergent: true });
    const first = createTestFirst({ isDivergent: true });
    const second = createTestSecond(first);
    const change = createTestChange(source, first, second);
    change.revisions[0] = {
      logicalId: SOURCE_CHANGE,
      before: [source, other],
      after: [otherSnapshotted, first],
    };
    const verdict = judgeTest(change, undefined, source);
    expect(verdict.outcome).toBe("completed");
    expect(verdict.named[0]).toEqual({ label: "First part", revision: toTestRef(first) });
  });

  test("calls it unexpected when a stale id leaves the source's change with one version more", () => {
    const source = createTestRevision();
    const current = createTestRevision({ revisionId: "c".repeat(40) });
    const first = createTestFirst({ isDivergent: true });
    const change = createTestChange(source, first, createTestSecond(first));
    change.revisions[0] = { logicalId: SOURCE_CHANGE, before: [current], after: [current, first] };
    const verdict = judgeTest(change);
    expect(verdict.outcome).toBe("unexpected");
    expect(verdict.notes).toHaveLength(2);
    expect(verdict.notes[1]).toBe(CLOSING_NOTE);
  });

  test("adds no interrupted note to an unexpected verdict", () => {
    const signalled = createTestProcess({ exitCode: null, signal: "SIGINT" });
    expect(judgeTest(null, signalled).notes).toEqual([CLOSING_NOTE]);

    const noSecond = createTestSplit();
    noSecond.change.revisions.pop();
    expect(judgeTest(noSecond.change, signalled)).toEqual(TWO_PARTS_NOT_FOUND);

    const gained = createTestSplit();
    const current = createTestRevision({ revisionId: "c".repeat(40) });
    gained.change.revisions[0] = {
      logicalId: SOURCE_CHANGE,
      before: [current],
      after: [current, gained.first],
    };
    expect(judgeTest(gained.change, signalled).notes).not.toContain(INTERRUPTED_NOTE);
  });

  test("judges a source with no change id by its revision id", () => {
    const source = createTestRevision({ logicalId: undefined });
    const first = createTestFirst({ logicalId: undefined });
    const second = createTestSecond(first);
    const change = createTestChange(source, first, second);
    const verdict = judgeTest(change, undefined, source);
    expect(verdict.outcome).toBe("completed");
    expect(verdict.selectAfter).toEqual({ revisionId: first.revisionId, logicalId: undefined });

    // A parent with no change id is compared by revision id.
    const bare = createTestRevision({ parents: [{ revisionId: PARENT.revisionId }] });
    const moved = createTestFirst({ parents: [{ revisionId: "m".repeat(40) }] });
    expect(
      judgeTest(createTestChange(bare, moved, createTestSecond(moved)), undefined, bare),
    ).toEqual(TWO_PARTS_NOT_FOUND);
  });
});
