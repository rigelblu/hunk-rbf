import { expect, test } from "bun:test";
import type {
  ExtensionVcsMutationChange,
  ExtensionVcsMutationFacts,
  ExtensionVcsMutationProcessOutcome,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationRevision,
} from "hunkdiff/extension";
import { rebaseKind } from "./mutationRebase";
import { isJjMutationRefusal } from "./mutationKind";

/** Hand-author exact versions and logical parents independently of the kind's implementation. */
function revisionTest(
  id: string,
  logicalId = id,
  parents: string[] = ["C"],
): ExtensionVcsMutationRevision {
  return {
    revisionId: id,
    logicalId,
    parents: parents.map((id) => ({ revisionId: id, logicalId: id })),
    description: id,
    isEmpty: false,
    hasConflict: false,
    isDivergent: false,
    isWorkingCopy: false,
    isImmutable: false,
    isRoot: false,
    bookmarks: [],
  };
}
const source = revisionTest("A");
const destination = revisionTest("B");
const facts: ExtensionVcsMutationFacts = {
  providerVersion: "test",
  operationId: "old",
  revisions: [source, destination],
  files: { kind: "clean" },
};
const process: ExtensionVcsMutationProcessOutcome = {
  started: true,
  exitCode: 0,
  signal: null,
  wasInterrupted: false,
  terminal: "captured",
  terminalRestored: true,
  text: "",
};
/** Build one explicit own operation, keeping effect entries test-authored. */
function changeTest(
  before: ExtensionVcsMutationRevision[],
  after: ExtensionVcsMutationRevision[],
  other: ExtensionVcsMutationChange["revisions"] = [],
): ExtensionVcsMutationChange {
  return {
    operations: [{ operationId: "own", description: "rebase", isOwn: true, isSnapshot: false }],
    revisions: [{ logicalId: before[0]?.logicalId, before, after }, ...other],
    bookmarks: [],
  };
}
/** Build a one-source request at the public provider seam. */
function requestTest(
  placement: "onto" | "after" | "before" = "onto",
): Extract<ExtensionVcsMutationRequest, { kind: "rebase" }> {
  return {
    kind: "rebase",
    sources: [{ revisionId: "A", logicalId: "A" }],
    destination: { revisionId: "B", logicalId: "B" },
    placement,
  };
}
/** Judge against an independently supplied actual change and preview. */
function judgeTest(
  change: ExtensionVcsMutationChange | null,
  options: {
    request?: ReturnType<typeof requestTest>;
    facts?: ExtensionVcsMutationFacts;
    process?: ExtensionVcsMutationProcessOutcome;
    preview?: ExtensionVcsMutationChange | null;
  } = {},
) {
  const request = options.request ?? requestTest();
  const observed = options.facts ?? facts;
  const plan = rebaseKind.plan({ request, facts: observed });
  if (isJjMutationRefusal(plan)) throw new Error(plan.refused);
  return rebaseKind.judge({
    request,
    facts: observed,
    plan,
    process: options.process ?? process,
    change,
    preview: options.preview ?? change,
  });
}

test("Rebase builds typed exact version args and leaves emptied sources to JJ's default", () => {
  for (const [placement, flag] of [
    ["onto", "-o"],
    ["after", "-A"],
    ["before", "-B"],
  ] as const) {
    const request = requestTest(placement);
    const plan = rebaseKind.plan({ request, facts });
    expect(plan).toEqual({
      args: [
        "rebase",
        "-r",
        { revision: request.sources[0] },
        flag,
        { revision: request.destination },
      ],
      preview: "dry-run",
      interactive: false,
    });
  }
  const protectedFacts = {
    ...facts,
    revisions: [
      { ...source, isImmutable: true, isRoot: true },
      { ...destination, isImmutable: true },
    ],
  };
  expect(
    isJjMutationRefusal(rebaseKind.plan({ request: requestTest(), facts: protectedFacts })),
  ).toBe(false);
});
test("Rebase refuses multiple sources and identical exact source/destination", () => {
  expect(
    isJjMutationRefusal(
      rebaseKind.plan({
        request: { ...requestTest(), sources: [{ revisionId: "A" }, { revisionId: "D" }] },
        facts,
      }),
    ),
  ).toBe(true);
  expect(
    isJjMutationRefusal(
      rebaseKind.plan({ request: requestTest(), facts: { ...facts, revisions: [source, source] } }),
    ),
  ).toBe(true);
});
test("Rebase refuses failed/unknown/no-op native previews and preserves their text", () => {
  const request = requestTest();
  const plan = rebaseKind.plan({ request, facts });
  if (isJjMutationRefusal(plan)) throw new Error();
  for (const dryRun of [
    { kind: "failed", exitCode: 1, text: "JJ protected revision" },
    { kind: "no-operation", text: "Nothing changed." },
    { kind: "no-operation", text: "Unexpected output" },
  ] as const) {
    const projection = rebaseKind.project({ request, facts, plan, dryRun });
    expect(isJjMutationRefusal(projection)).toBe(true);
    if (isJjMutationRefusal(projection)) expect(projection.providerText).toBe(dryRun.text);
  }
});
test("Rebase explains JJ's skipped-in-place no-op without accepting unrelated output", () => {
  const request = requestTest();
  const plan = rebaseKind.plan({ request, facts });
  if (isJjMutationRefusal(plan)) throw new Error();
  for (const [text, expected] of [
    ["Skipped rebase of 1 commits that were already in place.\nNothing changed.", true],
    ["Skipped rebase of 1 commits that were already in place.\r\nNothing changed.", true],
    ["Unknown diagnostic\nNothing changed.", false],
    // After and Before also count the neighbour that stays.
    ["Skipped rebase of 2 commits that were already in place.\nNothing changed.", true],
    // JJ says this first when files have changes it hasn't recorded.
    [
      "Snapshot operation left uncommitted because --no-integrate-operation was requested: 0a1b\nSkipped rebase of 1 commits that were already in place.\nNothing changed.",
      true,
    ],
    [
      "Skipped rebase of 1 commits that were already in place.\nNothing changed.\nUnknown diagnostic",
      false,
    ],
  ] as const) {
    const projection = rebaseKind.project({
      request,
      facts,
      plan,
      dryRun: { kind: "no-operation", text },
    });
    expect(isJjMutationRefusal(projection)).toBe(true);
    if (!isJjMutationRefusal(projection)) throw new Error();
    expect(projection.refused).toBe(
      expected
        ? "The revision is already in that position. Nothing would change."
        : "Hunk could not recognize the rebase preview.",
    );
    expect(projection.providerText).toBe(text);
  }
});
test("onto/after recognize moved source and select its exact resulting version", () => {
  const moved = revisionTest("A2", "A", ["B"]);
  const change = changeTest([source], [moved]);
  for (const placement of ["onto", "after"] as const) {
    const verdict = judgeTest(change, { request: requestTest(placement) });
    expect(verdict.outcome).toBe("completed");
    expect(verdict.selectAfter).toEqual({ revisionId: "A2", logicalId: "A" });
  }
});
test("Before recognizes rewritten destination parent placement and a stayed source", () => {
  const movedDestination = revisionTest("B2", "B", ["A"]);
  const change: ExtensionVcsMutationChange = {
    operations: [{ operationId: "own", description: "rebase", isOwn: true, isSnapshot: false }],
    revisions: [{ logicalId: "B", before: [destination], after: [movedDestination] }],
    bookmarks: [],
  };
  const verdict = judgeTest(change, { request: requestTest("before") });
  expect(verdict.outcome).toBe("completed");
  expect(verdict.selectAfter).toEqual({ revisionId: "A", logicalId: "A" });
  expect(verdict.notes).toContain("1 other revision rebased.");
});
test("missing source entry does not mean abandonment; bad placement is unexpected", () => {
  const unchanged: ExtensionVcsMutationChange = {
    operations: [{ operationId: "own", description: "rebase", isOwn: true, isSnapshot: false }],
    revisions: [],
    bookmarks: [],
  };
  expect(judgeTest(unchanged).outcome).toBe("unexpected");
  expect(judgeTest(unchanged).headline).not.toContain("left history");
});
test("actual judgment first matches unread, failed/signal, then no-own operation", () => {
  expect(judgeTest(null).outcome).toBe("unexpected");
  const change = changeTest([source], [revisionTest("A2", "A", ["B"])]);
  expect(judgeTest(change, { process: { ...process, exitCode: 1 } }).outcome).toBe("failed");
  expect(judgeTest(change, { process: { ...process, signal: "SIGTERM" } }).outcome).toBe("failed");
  change.operations[0]!.isOwn = false;
  const verdict = judgeTest(change);
  expect(verdict.outcome).toBe("no-op");
  expect(verdict.warnings[0]).toContain("does not recognize as its own");
  change.revisions = [];
  expect(judgeTest(change).headline).toContain("already in that position");
});
test("source abandonment completes only when previewed and selects the proper retained endpoint", () => {
  const left = changeTest([source], []);
  expect(
    judgeTest(left, { preview: changeTest([source], [revisionTest("A2", "A", ["B"])]) }).outcome,
  ).toBe("unexpected");
  expect(judgeTest(left).selectAfter).toEqual({ revisionId: "B", logicalId: "B" });
  expect(judgeTest(left, { request: requestTest("before") }).selectAfter).toEqual({
    revisionId: "C",
    logicalId: "C",
  });
});
test("divergent sibling identity is retained without selecting an arbitrary new version", () => {
  const sibling = revisionTest("sibling", "A", ["C"]);
  const moved = revisionTest("A2", "A", ["B"]);
  expect(judgeTest(changeTest([source, sibling], [sibling, moved])).selectAfter).toEqual({
    revisionId: "A2",
    logicalId: "A",
  });
  expect(
    judgeTest(
      changeTest(
        [source, sibling],
        [revisionTest("A2", "A", ["B"]), revisionTest("A3", "A", ["B"]), sibling],
      ),
    ).outcome,
  ).toBe("unexpected");
});
test("a sibling working-copy snapshot is not mistaken for the moved source", () => {
  const sibling = { ...revisionTest("sibling", "A"), isWorkingCopy: true, description: "sibling" };
  const recorded = { ...sibling, revisionId: "recorded" };
  const moved = revisionTest("A2", "A", ["B"]);
  expect(judgeTest(changeTest([source, sibling], [recorded, moved])).selectAfter).toEqual({
    revisionId: "A2",
    logicalId: "A",
  });
});
test("semantic effects name newly conflicted/empty/abandoned revisions and bookmark moves", () => {
  const moved = revisionTest("A2", "A", ["B"]);
  const child = revisionTest("D", "D", ["A"]);
  const after = { ...revisionTest("D2", "D", ["A"]), isEmpty: true, hasConflict: true };
  const change = changeTest(
    [source],
    [moved],
    [{ logicalId: "D", before: [child], after: [after] }],
  );
  change.bookmarks.push({
    name: "topic",
    before: [{ revisionId: "A", logicalId: "A" }],
    after: [{ revisionId: "B", logicalId: "B" }],
    followsRevision: false,
    isConflicted: true,
  });
  const verdict = judgeTest(change);
  expect(verdict.notes).toContain("1 other revision rebased.");
  expect(verdict.notes.some((line) => line.includes("empty and stays"))).toBe(true);
  expect(verdict.warnings.some((line) => line.includes("conflicts"))).toBe(true);
  expect(verdict.warnings.some((line) => line.includes("Git cannot hold it"))).toBe(true);
});

for (const phase of ["preview", "result"] as const) {
  for (const placement of ["after", "before"] as const) {
    test(`${placement} skipped source excludes snapshot-only destination descendants in ${phase}`, () => {
      const wcDestination = { ...destination, isWorkingCopy: true };
      const change = changeTest(
        [source],
        [],
        [
          {
            logicalId: "B",
            before: [wcDestination],
            after: [{ ...wcDestination, revisionId: "B2", isEmpty: true }],
          },
          {
            logicalId: "X",
            before: [revisionTest("X", "X", ["B"])],
            after: [{ ...revisionTest("X2", "X", ["B2"]), hasConflict: true }],
          },
          {
            logicalId: "D",
            before: [revisionTest("D", "D", ["A"])],
            after: [{ ...revisionTest("D2", "D"), hasConflict: true }],
          },
        ],
      );
      const observed = { ...facts, revisions: [source, wcDestination] };
      const request = requestTest(placement);
      const plan = { args: [], preview: "dry-run" as const, interactive: false };
      const output =
        phase === "preview"
          ? rebaseKind.project({
              request,
              facts: observed,
              plan,
              dryRun: { kind: "change", change, text: "Abandoned an emptied source." },
            })
          : rebaseKind.judge({ request, facts: observed, plan, process, change, preview: change });
      if (isJjMutationRefusal(output)) throw new Error(output.refused);
      expect(output.notes).toEqual([
        `1 other revision ${phase === "preview" ? "will be rebased" : "rebased"}.`,
      ]);
      expect(
        output.warnings.some((line) => line.includes('D "D2"') && line.includes("conflicts")),
      ).toBe(true);
      expect(output.warnings.some((line) => /[BX] "/.test(line))).toBe(false);
    });
  }
  for (const role of ["source", "descendant", "unrecognized descendant"] as const) {
    test(`${role} excludes its divergent snapshot sibling and that sibling's children in ${phase}`, () => {
      const original =
        role === "source" ? { ...source, isDivergent: true } : revisionTest("D", "D", ["A"]);
      const sibling = {
        ...revisionTest("S", original.logicalId),
        isDivergent: true,
        isWorkingCopy: true,
      };
      const snapshot = { ...sibling, revisionId: "S2", isEmpty: true };
      const moved = role === "source" ? revisionTest("A2", "A", ["B"]) : revisionTest("D2", "D");
      const entry = {
        logicalId: original.logicalId,
        before: [original, sibling],
        after: [
          snapshot,
          moved,
          ...(role === "unrecognized descendant" ? [revisionTest("D3", "D")] : []),
        ],
      };
      const unrelatedChild = {
        logicalId: "X",
        before: [revisionTest("X", "X", ["S"])],
        after: [{ ...revisionTest("X2", "X", ["S2"]), hasConflict: true }],
      };
      const change =
        role === "source"
          ? { ...changeTest([], []), revisions: [entry, unrelatedChild] }
          : changeTest([source], [revisionTest("A2", "A", ["B"])], [entry, unrelatedChild]);
      const observed = {
        ...facts,
        revisions: [role === "source" ? original : source, destination],
      };
      const request = requestTest();
      const plan = { args: [], preview: "dry-run" as const, interactive: false };
      const output =
        phase === "preview"
          ? rebaseKind.project({
              request,
              facts: observed,
              plan,
              dryRun: { kind: "change", change, text: "Rebased revisions." },
            })
          : rebaseKind.judge({ request, facts: observed, plan, process, change, preview: change });
      if (isJjMutationRefusal(output)) throw new Error(output.refused);
      expect(output.notes.filter((line) => line.includes("empty"))).toEqual([]);
      expect(output.warnings).toEqual(
        role === "unrecognized descendant"
          ? [`D "D2" ${phase === "preview" ? "will have" : "has"} additional visible versions.`]
          : [],
      );
      expect(output.notes.filter((line) => /other revision/.test(line))).toEqual(
        role === "source"
          ? []
          : [`1 other revision ${phase === "preview" ? "will be rebased" : "rebased"}.`],
      );
    });
  }
  for (const placement of ["onto", "after", "before"] as const) {
    test(`${placement} excludes unrelated snapshot effects but retains moved-child warnings in ${phase}`, () => {
      const child = revisionTest("D", "D", ["A"]);
      const workingCopy = { ...revisionTest("W"), isWorkingCopy: true };
      const workingChild = revisionTest("X", "X", ["W"]);
      const change = changeTest(
        [source],
        [revisionTest("A2", "A", placement === "before" ? ["C"] : ["B"])],
        [
          {
            logicalId: "D",
            before: [child],
            after: [{ ...revisionTest("D2", "D"), hasConflict: true, isEmpty: true }],
          },
          {
            logicalId: "W",
            before: [workingCopy],
            after: [{ ...revisionTest("W2", "W"), isWorkingCopy: true, isEmpty: true }],
          },
          {
            logicalId: "X",
            before: [workingChild],
            after: [{ ...revisionTest("X2", "X", ["W2"]), hasConflict: true }],
          },
          ...(placement === "before"
            ? [
                {
                  logicalId: "B",
                  before: [destination],
                  after: [
                    { ...revisionTest("B2", "B"), parents: [{ revisionId: "A2", logicalId: "A" }] },
                  ],
                },
              ]
            : []),
        ],
      );
      const request = requestTest(placement);
      const output =
        phase === "preview"
          ? rebaseKind.project({
              request,
              facts,
              dryRun: { kind: "change", change, text: "Rebased revisions." },
              plan: { args: [], preview: "dry-run", interactive: false },
            })
          : rebaseKind.judge({
              request,
              facts,
              process,
              change,
              preview: change,
              plan: { args: [], preview: "dry-run", interactive: false },
            });
      if (isJjMutationRefusal(output)) throw new Error(output.refused);
      expect(output.warnings).toEqual([
        `D "D2" ${phase === "preview" ? "will have" : "now has"} conflicts.`,
      ]);
      expect(output.notes.some((line) => line.includes('D "D2"') && line.includes("empty"))).toBe(
        true,
      );
      expect([...output.notes, ...output.warnings].some((line) => /[WX] "/.test(line))).toBe(false);
      expect(change.revisions).toHaveLength(placement === "before" ? 5 : 4);
    });
  }
  for (const placement of ["onto", "after"] as const) {
    test(`${placement} does not attribute a snapshot-only destination's empty state in ${phase}`, () => {
      const change = changeTest(
        [source],
        [revisionTest("A2", "A", ["B"])],
        [
          {
            logicalId: "B",
            before: [destination],
            after: [{ ...revisionTest("B2", "B"), isWorkingCopy: true, isEmpty: true }],
          },
        ],
      );
      const request = requestTest(placement);
      const output =
        phase === "preview"
          ? rebaseKind.project({
              request,
              facts,
              dryRun: { kind: "change", change, text: "Rebased revisions." },
              plan: { args: [], preview: "dry-run", interactive: false },
            })
          : rebaseKind.judge({
              request,
              facts,
              process,
              change,
              preview: change,
              plan: { args: [], preview: "dry-run", interactive: false },
            });
      if (isJjMutationRefusal(output)) throw new Error(output.refused);
      expect(output.notes).toEqual([]);
      expect(output.warnings).toEqual([]);
    });
  }
}

/** Read count notes from either consumer of the shared effect wording. */
function rebaseCountNotesTest(
  change: ExtensionVcsMutationChange,
  placement: "onto" | "after" | "before",
  observed: ExtensionVcsMutationFacts,
  phase: "preview" | "result",
) {
  const request = requestTest(placement);
  if (phase === "result") {
    const verdict = judgeTest(change, { request, facts: observed });
    expect(verdict.outcome).toBe("completed");
    return verdict.notes.filter((line) => /other revisions? (will be )?rebased\./.test(line));
  }
  const plan = rebaseKind.plan({ request, facts: observed });
  if (isJjMutationRefusal(plan)) throw new Error(plan.refused);
  const projection = rebaseKind.project({
    request,
    facts: observed,
    plan,
    dryRun: { kind: "change", text: "", change },
  });
  if (isJjMutationRefusal(projection)) throw new Error(projection.refused);
  return projection.notes.filter((line) => /other revisions? (will be )?rebased\./.test(line));
}

for (const phase of ["preview", "result"] as const) {
  for (const shape of [
    { name: "own child", nodes: [{ id: "B", parent: "A" }] },
    {
      name: "own child with a child",
      nodes: [
        { id: "B", parent: "A" },
        { id: "D", parent: "B" },
      ],
    },
    {
      name: "deeper descendant with a child",
      nodes: [
        { id: "D", parent: "A" },
        { id: "B", parent: "D" },
        { id: "E", parent: "B" },
      ],
    },
  ]) {
    test(`After ${shape.name} counts every other rewritten revision in ${phase}`, () => {
      const nodes = shape.nodes.map(({ id, parent }) => revisionTest(id, id, [parent]));
      const target = nodes.find((revision) => revision.revisionId === "B")!;
      const change = changeTest(
        [source],
        [revisionTest("A2", "A", ["B"])],
        nodes.toReversed().map((before) => ({
          logicalId: before.logicalId,
          before: [before],
          after: [
            revisionTest(
              `${before.revisionId}2`,
              before.logicalId,
              before.parents.map(({ revisionId }) =>
                revisionId === "A" ? "C" : revisionId === "B" ? "A" : revisionId,
              ),
            ),
          ],
        })),
      );
      const count = nodes.length;
      expect(
        rebaseCountNotesTest(change, "after", { ...facts, revisions: [source, target] }, phase),
      ).toEqual([
        `${count} other revision${count === 1 ? "" : "s"} ${phase === "preview" ? "will be rebased" : "rebased"}.`,
      ]);
    });
  }

  for (const placement of ["onto", "after"] as const) {
    test(`${placement} excludes snapshot-only destination and unrelated entries in ${phase}`, () => {
      const change = changeTest(
        [source],
        [revisionTest("A2", "A", ["B"])],
        [
          {
            logicalId: "B",
            before: [destination],
            after: [revisionTest("B2", "B")],
          },
          {
            logicalId: "W",
            before: [revisionTest("W", "W")],
            after: [revisionTest("W2", "W")],
          },
        ],
      );
      expect(rebaseCountNotesTest(change, placement, facts, phase)).toEqual([]);
    });
  }

  test(`After a divergent sibling never counts the source's own entry in ${phase}`, () => {
    const sibling = revisionTest("B", "A");
    const change = changeTest([source, sibling], [sibling]);
    expect(
      rebaseCountNotesTest(change, "after", { ...facts, revisions: [source, sibling] }, phase),
    ).toEqual([]);
  });
}
