import { createTestCleanSquashResult } from "../../../../../test/helpers/mutation-result";
import { splitKind } from "../../../../hunk-jj/src/mutationSplit";
import type {
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationRevision,
} from "../../extension-api/types";
import { expect, test } from "bun:test";
import type { ExtensionVcsMutationResult } from "../../extension-api/types";
import {
  HISTORY_REFRESH_FAILURE,
  abandonConsequenceLines,
  abandonStaleRefusalText,
  cleanAbandonResultNotice,
  cleanSplitResultNotice,
  cleanSquashResultNotice,
  creationOutcomeLines,
  mutationConfirmationLines,
  mutationEffectKey,
  mutationOutcomeLines,
  mutationResultLines,
  splitOutcomeLines,
  squashOutcomePresentation,
} from "./mutationPresentation";

test("Abandon stale copy omits only the known native operation reference and docs footer", () => {
  const error = "Error: The working copy is stale";
  const hint = "Hint: Run `jj workspace update-stale` to update it.";
  const footer =
    "See https://docs.jj-vcs.dev/latest/working-copy/#stale-working-copy for more information.";
  for (const operation of ["612c1824c5ea", "ABCDEF1234567890"]) {
    expect(
      abandonStaleRefusalText(
        `\x1b[31m${error} (not updated since operation ${operation}).\x1b[0m\r\n${hint}\r\n${footer}`,
      ),
    ).toBe(`${error}.\n${hint}`);
  }
  const warning = "Warning: another diagnostic (not updated since operation abc123).";
  const otherLink = "See https://example.com/diagnostic for more information.";
  expect(
    abandonStaleRefusalText(
      [
        warning,
        `${error} (not updated since operation abc123).`,
        hint,
        warning,
        otherLink,
        footer,
      ].join("\n"),
    ),
  ).toBe([warning, `${error}.`, hint, warning, otherLink].join("\n"));
  expect(abandonStaleRefusalText("Provider refused this stale working copy.")).toBe(
    "Provider refused this stale working copy.",
  );
});

/** Supply actual provider facts without running a command or inferring its verdict. */
function createTestMutationResult(): Extract<ExtensionVcsMutationResult, { kind: "ran" }> {
  return {
    kind: "ran",
    process: {
      started: true,
      exitCode: 0,
      signal: null,
      wasInterrupted: false,
      terminal: "captured",
      terminalRestored: true,
      text: "diagnostic\x1b[31m text",
    },
    change: {
      kind: "read",
      value: {
        revisions: [],
        bookmarks: [],
        operations: [
          {
            operationId: "actual-operation",
            description: "squash",
            isOwn: true,
            isSnapshot: false,
          },
        ],
      },
    },
    verdict: {
      outcome: "completed",
      headline: "Squashed exact source",
      warnings: ["Read this warning"],
      notes: ["Provider consequence"],
      named: [{ label: "Destination", revision: { revisionId: "destination" } }],
    },
    isWorkingCopyStale: false,
  };
}

test("inline outcome preserves qualifiers without revision or operation reports", () => {
  const result = createTestMutationResult();
  const text = mutationOutcomeLines(result).join("\n");
  expect(text).toContain("Squashed exact source");
  expect(text).toContain("Read this warning");
  expect(text).toContain("Provider consequence");
  expect(text).not.toMatch(/Destination:|Operation |jj op revert|Provider output:|diagnostic text/);
});
for (const outcome of ["failed", "unexpected"] as const)
  test(`${outcome} exposes sanitized native errors directly`, () => {
    const result = createTestMutationResult();
    result.verdict.outcome = outcome;
    const text = mutationOutcomeLines(result).join("\n");
    expect(text).toContain("diagnostic text");
    expect(text).not.toMatch(/\x1b|Provider output:|jj op revert/);
  });
test("inline unread and start-failed errors preserve known effects without report state", () => {
  const result = createTestMutationResult();
  result.change = { kind: "unread", reason: "readback unavailable" };
  expect(mutationOutcomeLines(result)).toContain("readback unavailable");
  expect(mutationOutcomeLines(result)).toContain("Squashed exact source");
  expect(
    mutationOutcomeLines({ kind: "not-run", reason: "start-failed", text: "spawn failure" }),
  ).toContain("spawn failure");
  expect(mutationOutcomeLines(null)).toEqual([]);
});
test("inline diagnostics deduplicate complete messages without losing repeated native lines", () => {
  const result = createTestMutationResult();
  result.verdict.outcome = "failed";
  result.process.text = "repeated stack frame\nrepeated stack frame";
  const lines = mutationOutcomeLines(result, [result.process.text, "refresh diagnostic"]);
  expect(lines.filter((line) => line === "repeated stack frame")).toHaveLength(2);
  expect(lines.filter((line) => line === "refresh diagnostic")).toHaveLength(1);
});
/** Retain a real Rebase owner for the shared Details contract. */
function createTestRebasePrepared(): ExtensionVcsMutationPrepared {
  const { prepared } = createTestNoticeReceipt();
  if (prepared.request.kind !== "squash") throw Error("Expected fixture");
  return {
    ...prepared,
    request: {
      kind: "rebase",
      sources: prepared.request.sources,
      destination: prepared.request.destination,
      placement: "onto",
    },
  };
}

function testRevision(
  id: string,
  overrides: Partial<ExtensionVcsMutationRevision> = {},
): ExtensionVcsMutationRevision {
  return {
    revisionId: id,
    logicalId: id + "logical",
    parents: [],
    description: id,
    bookmarks: [],
    isEmpty: false,
    hasConflict: false,
    isDivergent: false,
    isWorkingCopy: false,
    isImmutable: false,
    isRoot: false,
    ...overrides,
  };
}

/** Make a plural-capable provider specimen, without changing the bundled JJ provider's arity. */
function createTestNoticeReceipt(count = 1, includeInto = false) {
  const revision = (id: string) => testRevision(id);
  const sources = Array.from({ length: count }, (_, i) => revision(`source${i}`));
  const destination = revision("destination");
  const prepared: ExtensionVcsMutationPrepared = {
    handleId: "test",
    request: {
      kind: "squash",
      sources: [...sources, ...(includeInto ? [destination] : [])] as [
        ExtensionVcsMutationRevision,
        ...ExtensionVcsMutationRevision[],
      ],
      destination,
    },
    facts: {
      providerVersion: "test",
      operationId: "before",
      files: { kind: "clean" },
      revisions: [...sources, destination],
    },
    projection: { headline: "Preview", warnings: [], notes: [], named: [] },
    isInteractive: false,
  };
  return { prepared, result: createTestCleanSquashResult(prepared) };
}

/** Keep actual Split endpoints distinct from stale preparation and divergent siblings. */
function createTestSplitPresentation() {
  const { prepared, result } = createTestNoticeReceipt();
  const source = { ...prepared.facts.revisions[0]!, description: "Stale source description" };
  prepared.request = { kind: "split", source };
  prepared.isInteractive = true;
  prepared.facts = { ...prepared.facts, revisions: [source] };
  prepared.projection = {
    headline: "Split this revision",
    warnings: [],
    notes: [],
    named: [{ label: "Source", revision: source }],
  };
  const first = {
    ...source,
    revisionId: "exact-first",
    description: "Actual first\nSecond line",
    isEmpty: true,
  };
  const second = {
    ...source,
    revisionId: "exact-second",
    logicalId: "second-logical",
    description: "Actual second",
    parents: [first],
  };
  result.verdict = {
    outcome: "completed",
    headline: "Revision split",
    notes: [],
    warnings: [],
    named: [
      { label: "First part", revision: first },
      { label: "Second part", revision: second },
    ],
  };
  result.change = {
    kind: "read",
    value: {
      revisions: [
        {
          logicalId: source.logicalId,
          before: [source],
          after: [first, { ...source, revisionId: "divergent", description: "Other version" }],
        },
        { logicalId: second.logicalId, before: [], after: [second] },
      ],
      bookmarks: [],
      operations: [
        { operationId: "snapshot", description: "snapshot", isOwn: true, isSnapshot: true },
        { operationId: "split-op", description: "split", isOwn: true, isSnapshot: false },
      ],
    },
  };
  result.process.terminal = "handed-over";
  result.process.text = "Command output was shown in the terminal and was not captured.";
  return { prepared, result };
}

test("Split preflight leads with the empty warning while pending working-copy content keeps the editor path", () => {
  const { prepared } = createTestSplitPresentation();
  if (prepared.request.kind !== "split") throw new Error("Expected Split request");
  const source = { ...prepared.facts.revisions[0]!, isEmpty: true, isWorkingCopy: true };
  const emptyWarning =
    "This revision has no changes. Both parts will be empty, and JJ opens no diff editor.";
  const contentEditor = "Choose first-part content in your JJ editor.";
  for (const pending of [false, true]) {
    prepared.facts = {
      ...prepared.facts,
      revisions: [source],
      files: pending ? { kind: "pending", paths: ["a.txt"] } : { kind: "clean" },
    };
    const projection = splitKind.project({
      request: prepared.request,
      facts: prepared.facts,
      plan: { args: [], preview: "facts-only", interactive: true },
      dryRun: null,
    });
    if ("refused" in projection) throw new Error(projection.refused);
    prepared.projection = projection;
    const lines = mutationConfirmationLines(prepared);
    if (pending) {
      expect(lines[0]).toBe("Creates an original first part and a new second part.");
      expect(lines).toContain(contentEditor);
      expect(lines).not.toContain(emptyWarning);
      expect(lines.slice(-2)).toEqual(["Pending changes:", "a.txt"]);
    } else {
      expect(lines[0]).toBe(emptyWarning);
      expect(lines[1]).toBe("Creates an original first part and a new second part.");
      expect(lines).not.toContain(contentEditor);
    }
  }
});

test("Split omits endpoint inventories while preserving native empties and diagnostics", () => {
  const { prepared, result } = createTestSplitPresentation();
  result.verdict.warnings = ["No content was selected for the first part."];
  result.verdict.notes = [
    "Second is a child of first.",
    "1 descendant rebased; no bookmarks changed.",
    "Both revisions were kept.",
  ];
  result.process.exitCode = 7;
  const lines = mutationResultLines(result, prepared, true);
  expect(lines[0]).toBe("1 revision was split, but JJ reported an error.");
  expect(lines).toContain("No content was selected for the first part.");
  expect(lines).toContain("Both revisions were kept.");
  expect(lines).toContain("Command output was shown in the terminal and was not captured.");
  expect(lines.join("\n")).not.toMatch(
    /First part:|Second part:|Before |After |Change |Bookmark |Operation |revert|descendant rebased/,
  );
  expect(mutationConfirmationLines(prepared).join("\n")).not.toContain("combined description");
});

test("Split attributes foreign snapshots without exposing stale endpoints", () => {
  const { prepared, result } = createTestSplitPresentation();
  if (result.change.kind !== "read") throw new Error("Expected readback");
  result.change.value.operations[0]!.isOwn = false;
  const lines = mutationResultLines(result, prepared, true);
  expect(lines).toContain("Another writer recorded changes while this action ran.");
  expect(lines.join("\n")).not.toContain("Stale source description");
});
for (const count of [1, 4])
  test(`clean notice counts ${count} effective sources, excludes Into and descendants`, () => {
    const { prepared, result } = createTestNoticeReceipt(count, true);
    if (result.change.kind !== "read") throw new Error("Expected readback");
    const destination = result.change.value.revisions.at(-1)!;
    result.change.value.revisions.push({
      ...destination,
      before: [{ ...destination.before[0]!, revisionId: "descendant" }],
    });
    result.verdict.notes.push("1 other revision rebased.");
    const actual = JSON.stringify(result);
    expect(cleanSquashResultNotice(result, prepared)).toBe(
      count === 1 ? "1 revision was squashed." : count + " revisions were squashed.",
    );
    expect(JSON.stringify(result)).toBe(actual);
    expect(mutationResultLines(result, prepared, true)).toContain("1 other revision rebased.");
    // A provider-supported retained empty source still counts as a transfer source.
    const source = result.change.value.revisions[0]!;
    source.after = [{ ...source.before[0]!, revisionId: "retained-empty", isEmpty: true }];
    expect(cleanSquashResultNotice(result, prepared)).not.toBeNull();
  });
const attentionCases: Record<string, (f: ReturnType<typeof createTestNoticeReceipt>) => void> = {
  failed: (f) => {
    f.result.verdict.outcome = "failed";
  },
  noop: (f) => {
    f.result.verdict.outcome = "no-op";
  },
  unexpected: (f) => {
    f.result.verdict.outcome = "unexpected";
  },
  unread: (f) => {
    f.result.change = { kind: "unread", reason: "unavailable" };
  },
  stale: (f) => {
    f.result.isWorkingCopyStale = true;
  },
  warning: (f) => {
    f.result.verdict.warnings.push("Conflict");
  },
  note: (f) => {
    f.result.verdict.notes.push("Read this consequence");
  },
  previewWarning: (f) => {
    f.prepared.projection.warnings.push("Attention");
  },
  processFailure: (f) => {
    f.result.process.exitCode = 1;
  },
  unstarted: (f) => {
    f.result.process.started = false;
  },
  interrupted: (f) => {
    f.result.process.wasInterrupted = true;
  },
  signal: (f) => {
    f.result.process.signal = "SIGINT";
  },
  restoreFailure: (f) => {
    f.result.process.terminalRestored = false;
  },
  writer: (f) => {
    if (f.result.change.kind === "read")
      f.result.change.value.operations.push({
        operationId: "other",
        isOwn: false,
        isSnapshot: false,
        description: "other writer",
      });
  },
  noOperation: (f) => {
    if (f.result.change.kind === "read") f.result.change.value.operations = [];
  },
  conflict: (f) => {
    if (f.result.change.kind === "read")
      f.result.change.value.revisions.at(-1)!.after[0]!.hasConflict = true;
  },
  divergent: (f) => {
    if (f.result.change.kind === "read")
      f.result.change.value.revisions.at(-1)!.after[0]!.isDivergent = true;
  },
  missingSource: (f) => {
    if (f.result.change.kind === "read") f.result.change.value.revisions.shift();
  },
  missingDestination: (f) => {
    if (f.result.change.kind === "read") f.result.change.value.revisions.pop();
  },
  ambiguousDestination: (f) => {
    if (f.result.change.kind === "read") {
      const entry = f.result.change.value.revisions.at(-1)!;
      entry.after.push(entry.after[0]!);
    }
  },
  unchangedSource: (f) => {
    if (f.result.change.kind === "read") {
      const entry = f.result.change.value.revisions[0]!;
      entry.after = [entry.before[0]!];
    }
  },
  unchangedDestination: (f) => {
    if (f.result.change.kind === "read") {
      const entry = f.result.change.value.revisions.at(-1)!;
      entry.after = [entry.before[0]!];
    }
  },
  ambiguousSource: (f) => {
    if (f.result.change.kind === "read")
      f.result.change.value.revisions.push(f.result.change.value.revisions[0]!);
  },
  changedPreview: (f) => {
    f.prepared.preview = { operations: [], revisions: [], bookmarks: [] };
  },
};
for (const [name, change] of Object.entries(attentionCases))
  test(`notice keeps ${name} outcome in attention`, () => {
    const f = createTestNoticeReceipt();
    f.result.verdict.notes.push("1 other revision rebased.");
    change(f);
    expect(cleanSquashResultNotice(f.result, f.prepared)).toBeNull();
  });
test("Squash and Abandon cannot produce a report even through the generic full formatter", () => {
  const { result, prepared } = createTestNoticeReceipt();
  if (prepared.request.kind !== "squash") throw Error("Expected fixture");
  result.verdict.outcome = "failed";
  result.process.text = "actual native failure";
  for (const request of [
    prepared.request,
    { kind: "abandon" as const, sources: prepared.request.sources },
  ]) {
    const text = mutationResultLines(result, { ...prepared, request }, true).join("\n");
    expect(text).toContain("actual native failure");
    expect(text).not.toMatch(
      /Source:|Destination before:|Operation |Command exit:|Full description:|jj op revert|Revert this/,
    );
  }
  expect(mutationResultLines(result, null, true).join("\n")).not.toContain("Operation ");
});

for (const note of ["2 other revisions rebased.", "12 other revisions rebased."])
  test("routine descendant completion stays compact: " + note, () => {
    const { result, prepared } = createTestNoticeReceipt();
    result.verdict.notes.push(note);
    expect(cleanSquashResultNotice(result, prepared)).toBe("1 revision was squashed.");
    expect(mutationResultLines(result, prepared, true)).toContain(note);
  });

for (const note of [
  "Bookmark main moved to the source's parent.",
  "1 other revision rebased. Check the conflict.",
  "2 other revisions rebased.\nAnother consequence",
])
  test("nonroutine completion still needs attention: " + note, () => {
    const { result, prepared } = createTestNoticeReceipt();
    result.verdict.notes.push(note);
    expect(cleanSquashResultNotice(result, prepared)).toBeNull();
  });

test("the summary reverses only the last owned non-snapshot operation while Details lists every operation", () => {
  const result = createTestMutationResult();
  if (result.change.kind !== "read") throw new Error("Expected readback");
  result.change.value.operations = [
    { operationId: "first-own", description: "first", isOwn: true, isSnapshot: false },
    { operationId: "own-snapshot", description: "snapshot", isOwn: true, isSnapshot: true },
    { operationId: "last-own", description: "second", isOwn: true, isSnapshot: false },
    { operationId: "foreign-later", description: "other writer", isOwn: false, isSnapshot: false },
  ];
  const summary = mutationResultLines(result, createTestRebasePrepared()).join("\n");
  expect(summary).toContain("Recorded as operation last-own.");
  expect(summary).toContain("jj op revert last-own");
  expect(summary).not.toContain("first-own");
  expect(summary).not.toContain("jj op revert own-snapshot");
  expect(summary).not.toContain("jj op revert foreign-later");
  const details = mutationResultLines(result, createTestRebasePrepared(), true).join("\n");
  for (const id of ["first-own", "own-snapshot", "last-own", "foreign-later"])
    expect(details).toContain(`Operation ${id}:`);
  expect(details.match(/jj op revert /g)).toHaveLength(1);
});

for (const outcome of ["completed", "failed", "unexpected", "no-op"] as const)
  test(`${outcome} names an observed owned pending-file snapshot without claiming a foreign snapshot`, () => {
    const result = createTestMutationResult();
    result.verdict.outcome = outcome;
    if (result.change.kind !== "read") throw new Error("Expected readback");
    const snapshot = {
      operationId: "snapshot",
      description: "snapshot",
      isOwn: false,
      isSnapshot: true,
    };
    result.change.value.operations.unshift(snapshot);
    snapshot.isOwn = true;
    // Edits JJ recorded but left on disk need no words on any outcome.
    for (const lines of [
      mutationResultLines(result, createTestRebasePrepared()),
      mutationResultLines(result, createTestRebasePrepared(), true),
      mutationOutcomeLines(result),
    ])
      expect(lines.join("\n")).not.toMatch(/pending file changes|unsaved edits/);
    result.change.value.operations = [snapshot];
    expect(mutationResultLines(result, createTestRebasePrepared()).join("\n")).not.toContain(
      "jj op revert",
    );
  });

test("a foreign snapshot is attributed in the result and prevents a clean Squash shortcut", () => {
  const { prepared, result } = createTestNoticeReceipt();
  if (result.change.kind !== "read") throw new Error("Expected readback");
  result.change.value.operations.push({
    operationId: "foreign-snapshot",
    description: "snapshot working copy",
    isOwn: false,
    isSnapshot: true,
  });
  expect(cleanSquashResultNotice(result, prepared)).toBeNull();
  expect(mutationResultLines(result, prepared)).toContain(
    "Another writer recorded changes while this action ran.",
  );
  expect(mutationResultLines(result, prepared).join("\n")).not.toContain("unsaved edits");
});

test("a newly created working-copy identity is compared by observed content, not a dry-run-only change id", () => {
  const { prepared, result } = createTestNoticeReceipt();
  if (result.change.kind !== "read") throw new Error("Expected readback");
  const created = {
    ...result.change.value.revisions.at(-1)!.after[0]!,
    revisionId: "dry-only-commit",
    logicalId: "dry-only-change",
    description: "",
    isWorkingCopy: true,
    isEmpty: true,
  };
  result.change.value.revisions.push({
    logicalId: created.logicalId,
    before: [],
    after: [created],
  });
  prepared.preview = structuredClone(result.change.value);
  result.change.value.revisions.at(-1)!.logicalId = "actual-created-change";
  Object.assign(created, {
    revisionId: "actual-created-commit",
    logicalId: "actual-created-change",
  });
  expect(mutationEffectKey(prepared.preview)).toBe(mutationEffectKey(result.change.value));
  expect(mutationResultLines(result, prepared).join("\n")).not.toContain("actual changes differ");
  for (const change of [
    { isEmpty: false },
    { hasConflict: true },
    { isWorkingCopy: false },
    { description: "different" },
    { parents: [{ revisionId: "another-parent", logicalId: "another-parent-change" }] },
  ]) {
    const changed = structuredClone(result.change.value);
    Object.assign(changed.revisions.at(-1)!.after[0]!, change);
    expect(mutationEffectKey(changed)).not.toBe(mutationEffectKey(prepared.preview));
  }
});

test("effect comparison retains existing logical identity, parent, conflict, empty and retained-bookmark changes", () => {
  const { result } = createTestNoticeReceipt();
  if (result.change.kind !== "read") throw new Error("Expected readback");
  const original = result.change.value;
  for (const change of [
    { logicalId: "another-change" },
    { parents: [{ revisionId: "another-parent", logicalId: "another-parent-change" }] },
    { isEmpty: true },
    { hasConflict: true },
  ]) {
    const changed = structuredClone(original);
    if ("logicalId" in change) changed.revisions[0]!.logicalId = change.logicalId;
    else Object.assign(changed.revisions[0]!.before[0]!, change);
    expect(mutationEffectKey(changed)).not.toBe(mutationEffectKey(original));
  }
  const bookmark = {
    name: "topic",
    before: [{ revisionId: "old" }],
    after: [{ revisionId: "new" }],
    isConflicted: false,
    followsRevision: false,
  };
  expect(mutationEffectKey({ ...original, bookmarks: [bookmark] })).not.toBe(
    mutationEffectKey(original),
  );
  expect(
    mutationEffectKey({ ...original, bookmarks: [{ ...bookmark, followsRevision: true }] }),
  ).toBe(mutationEffectKey(original));
});

test("result explains the concrete reversal limit and aggregate foreign effects beside their facts", () => {
  const result = createTestMutationResult();
  if (result.change.kind !== "read") throw new Error("Expected readback");
  result.change.value.operations.push({
    operationId: "foreign",
    description: "another action",
    isOwn: false,
    isSnapshot: false,
  });
  const lines = mutationResultLines(result, createTestRebasePrepared());
  expect(lines).toContain("The changes shown may include theirs.");
  expect(lines.join("\n")).toContain("After that it leaves that revision in two versions.");
  expect(lines.findIndex((l) => l.includes("two versions"))).toBeGreaterThan(
    lines.findIndex((l) => l.includes("jj op revert")),
  );
});

/** Build a clean Abandon result whose run recorded its own snapshot first, or did not. */
function createTestSnapshotAbandon(snapshot: boolean, sourceWasWorkingCopy: boolean | undefined) {
  const f = createTestNoticeReceipt();
  if (f.prepared.request.kind !== "squash") throw new Error("Expected squash fixture");
  const prepared: ExtensionVcsMutationPrepared = {
    ...f.prepared,
    request: { kind: "abandon", sources: [f.prepared.request.sources[0]] },
  };
  f.result.verdict.headline = "1 revision was abandoned.";
  if (sourceWasWorkingCopy !== undefined)
    f.result.verdict.sourceWasWorkingCopy = sourceWasWorkingCopy;
  if (f.result.change.kind !== "read") throw Error("expectedread");
  const operations = f.result.change.value.operations.filter((op) => !op.isSnapshot);
  f.result.change.value.operations = snapshot
    ? [
        {
          operationId: "snapshot",
          description: "snapshot working copy",
          isOwn: true,
          isSnapshot: true,
        },
        ...operations,
      ]
    : operations;
  return { result: f.result, prepared };
}

test("a completed Abandon with rebase, bookmark and conflict consequences keeps its outcome lines and no clean notice", () => {
  const f = createTestSnapshotAbandon(false, false);
  f.result.verdict.notes = [
    "1 descendant rebased onto its parent.",
    "Bookmark feature moved to the parent.",
  ];
  f.result.verdict.warnings = ["JJ created conflicts in 1 descendant."];
  expect(cleanAbandonResultNotice(f.result, f.prepared)).toBeNull();
  expect(mutationOutcomeLines(f.result)).toEqual([
    "1 revision was abandoned.",
    "JJ created conflicts in 1 descendant.",
    "1 descendant rebased onto its parent.",
    "Bookmark feature moved to the parent.",
  ]);
});

const WITH_EDITS = "1 revision was abandoned (including unsaved edits).";
const unsavedWords = /pending file changes|unsaved edits/;

test("a completed working-copy Abandon with a bookmark note names the unsaved edits in its headline", () => {
  const f = createTestSnapshotAbandon(true, true);
  f.result.verdict.notes = ["Bookmark feature moved to the parent."];
  expect(cleanAbandonResultNotice(f.result, f.prepared)).toBe(WITH_EDITS);
  const lines = mutationOutcomeLines(f.result, [], "abandon");
  expect(lines[0]).toBe(WITH_EDITS);
  expect(lines).toContain("Bookmark feature moved to the parent.");
  expect(mutationResultLines(f.result, f.prepared, true)[0]).toBe(WITH_EDITS);
});

test("a completed working-copy Abandon whose refresh failed names the edits and keeps the refresh diagnostic", () => {
  const f = createTestSnapshotAbandon(true, true);
  const lines = mutationOutcomeLines(
    f.result,
    ["", "Error: controlled history read failure"],
    "abandon",
  );
  expect(lines[0]).toBe(WITH_EDITS);
  expect(lines.at(-1)).toBe("Error: controlled history read failure");
});

test("a working-copy Abandon that JJ reported as an error still names the edits that left", () => {
  const f = createTestSnapshotAbandon(true, true);
  f.result.verdict.outcome = "failed";
  f.result.verdict.headline = "1 revision was abandoned, but JJ reported an error.";
  expect(mutationOutcomeLines(f.result, [], "abandon")[0]).toBe(
    "1 revision was abandoned (including unsaved edits), but JJ reported an error.",
  );
});

test("a failed or unexpected Abandon of the working copy says nothing about edits", () => {
  for (const outcome of ["failed", "unexpected"] as const) {
    // judge() sets sourceWasWorkingCopy only for a proved removal, so these carry none.
    const f = createTestSnapshotAbandon(true, undefined);
    f.prepared.facts.revisions = f.prepared.facts.revisions.map((revision) => ({
      ...revision,
      isWorkingCopy: true,
    }));
    f.result.verdict.outcome = outcome;
    f.result.verdict.headline =
      outcome === "failed"
        ? "Abandon failed."
        : "JJ ran, but the result is not the requested abandon.";
    expect(cleanAbandonResultNotice(f.result, f.prepared)).toBeNull();
    expect(mutationOutcomeLines(f.result, [], "abandon").join("\n")).not.toMatch(unsavedWords);
    expect(mutationResultLines(f.result, f.prepared, true).join("\n")).not.toMatch(unsavedWords);
  }
});

for (const operation of ["squash", "rebase"] as const)
  test(`a ${operation} verdict carrying the working-copy flag says nothing about edits`, () => {
    const f = createTestSnapshotAbandon(true, true);
    const prepared =
      operation === "squash" ? createTestNoticeReceipt().prepared : createTestRebasePrepared();
    const lines = [
      ...mutationOutcomeLines(f.result, [], operation),
      ...mutationResultLines(f.result, prepared, true),
    ];
    expect(lines.join("\n")).not.toMatch(unsavedWords);
  });

test("Abandon clean notice names the unsaved edits that left with this workspace's working copy", () => {
  const f = createTestSnapshotAbandon(true, true);
  expect(cleanAbandonResultNotice(f.result, f.prepared)).toBe(WITH_EDITS);
});

test("Abandon clean notice is the count alone when another revision was abandoned", () => {
  for (const sourceWasWorkingCopy of [false, undefined]) {
    const f = createTestSnapshotAbandon(true, sourceWasWorkingCopy);
    expect(cleanAbandonResultNotice(f.result, f.prepared)).toBe("1 revision was abandoned.");
  }
});

test("Abandon clean notice keeps the headline alone when the run recorded no snapshot", () => {
  for (const sourceWasWorkingCopy of [true, false]) {
    const f = createTestSnapshotAbandon(false, sourceWasWorkingCopy);
    expect(cleanAbandonResultNotice(f.result, f.prepared)).toBe("1 revision was abandoned.");
  }
});

test("Abandon clean notice trusts owned exact completion despite unrelated operations; inline outcome retains cleanup and foreign qualifications without a report", () => {
  const f = createTestNoticeReceipt();
  if (f.prepared.request.kind !== "squash") throw new Error("Expected squash fixture");
  const prepared: ExtensionVcsMutationPrepared = {
    ...f.prepared,
    request: { kind: "abandon", sources: f.prepared.request.sources },
  };
  f.result.verdict.headline = "1 revision was abandoned.";
  f.result.verdict.notes = ["1 descendant rebased onto its parent."];
  if (f.result.change.kind !== "read") throw Error("expectedread");
  f.result.change.value.operations.push({
    operationId: "foreign",
    description: "unrelated bookmark",
    isOwn: false,
    isSnapshot: false,
  });
  expect(cleanAbandonResultNotice(f.result, prepared)).toBe("1 revision was abandoned.");
  const text = mutationResultLines(f.result, prepared, true).join("\n");
  expect(text).not.toContain("Command exit:");
  expect(text).not.toContain("Cleanup complete:");
  expect(text).toContain("Another writer recorded changes while this action ran.");
  expect(text).not.toContain("jj op revert");
  expect(text).not.toContain("That stays clean");
  f.result.process.terminalRestored = false;
  expect(cleanAbandonResultNotice(f.result, prepared)).toBeNull();
  expect(mutationResultLines(f.result, prepared, true).join("\n")).toContain(
    "Action cleanup failed.",
  );
});

test("creation attention removes completed narration while retaining warnings and unknown consequences", () => {
  const result = createTestMutationResult();
  result.verdict.headline = "Created revision actual (no description).";
  result.verdict.selectAfter = { revisionId: "actual" };
  result.verdict.notes = [
    "Started editing the new revision.",
    "Kept your current logical working copy.",
    "2 existing revisions rewritten.",
    "Bookmark topic changed.",
  ];
  result.verdict.warnings = ["JJ left conflicts in 1 revision."];
  expect(creationOutcomeLines(result)).toEqual([
    "JJ left conflicts in 1 revision.",
    "Bookmark topic changed.",
  ]);
  expect(result.verdict.headline).toBe("Created revision actual (no description).");
  result.process.terminalRestored = false;
  expect(creationOutcomeLines(result, ["History couldn’t be refreshed."])).toEqual([
    "JJ left conflicts in 1 revision.",
    "Bookmark topic changed.",
    "Action cleanup failed.",
    "diagnostic text",
    "History couldn’t be refreshed.",
  ]);
});

test("creation failure retains native errors, interruption, unknown consequences and refresh recovery", () => {
  const result = createTestMutationResult();
  result.verdict.outcome = "failed";
  result.verdict.headline = "Creation did not finish.";
  result.verdict.selectAfter = { revisionId: "actual" };
  result.verdict.notes = ["Bookmark topic changed."];
  result.process.wasInterrupted = true;
  result.process.text = "Error: native creation failed.";
  const lines = creationOutcomeLines(result, ["History couldn’t be refreshed."]);
  for (const text of [
    "Creation did not finish.",
    "Bookmark topic changed.",
    "The action was interrupted.",
    "Error: native creation failed.",
    "History couldn’t be refreshed.",
  ])
    expect(lines).toContain(text);
});

for (const outcome of ["completed", "no-op"] as const) {
  test(`Squash ${outcome} stays plain without host errors, regardless of message wording`, () => {
    const result = createTestMutationResult();
    result.verdict.outcome = outcome;
    result.verdict.headline = "Error: this provider wording is not severity";
    expect(squashOutcomePresentation(result).errorPrefix).toBe(false);
  });
  test(`Squash ${outcome} refresh failure labels the error, never its outcome`, () => {
    const result = createTestMutationResult();
    result.verdict.outcome = outcome;
    result.verdict.headline =
      outcome === "completed" ? "1 revision was squashed." : "Nothing changed.";
    const view = squashOutcomePresentation(result, [], HISTORY_REFRESH_FAILURE);
    expect(view.errorPrefix).toBe(true);
    expect(view.lines[0]).toBe(
      "Error: History refresh failed. Retry refresh before another action.",
    );
    expect(view.lines).toContain(result.verdict.headline);
    expect(view.lines).toContain("Provider consequence");
    expect(view.lines).not.toContain(`Error: ${result.verdict.headline}`);
  });
}

for (const outcome of ["failed", "unexpected"] as const)
  test(`Squash ${outcome} labels the structured result and keeps diagnostics`, () => {
    const result = createTestMutationResult();
    result.verdict.outcome = outcome;
    result.verdict.headline = "Could not verify Squash.";
    const view = squashOutcomePresentation(result);
    expect(view.errorPrefix).toBe(true);
    expect(view.lines[0]).toBe("Error: Could not verify Squash.");
    expect(view.lines).toContain("diagnostic text");
  });

for (const kind of ["read", "cleanup", "stale", "interrupted"] as const)
  test(`Squash promotes its actual ${kind} error ahead of a completed headline`, () => {
    const result = createTestMutationResult();
    result.verdict.headline = "1 revision was squashed.";
    if (kind === "read") result.change = { kind: "unread", reason: "Readback unavailable" };
    if (kind === "cleanup") result.process.terminalRestored = false;
    if (kind === "stale") result.isWorkingCopyStale = true;
    if (kind === "interrupted") result.process.wasInterrupted = true;
    const view = squashOutcomePresentation(result);
    expect(view.errorPrefix).toBe(true);
    expect(view.lines[0]).toStartWith("Error:");
    expect(view.lines[0]).not.toContain("1 revision was squashed.");
    expect(view.lines).toContain("1 revision was squashed.");
  });

test("Squash start failure is labelled without labelling cancellation", () => {
  expect(
    squashOutcomePresentation({ kind: "not-run", reason: "start-failed", text: "spawn failed" })
      .lines[0],
  ).toBe("Error: The command could not be started. Nothing ran.");
  expect(squashOutcomePresentation({ kind: "not-run", reason: "cancelled" }).errorPrefix).toBe(
    false,
  );
  expect(squashOutcomePresentation(null).errorPrefix).toBe(false);
});

test("Squash multiline host recovery keeps each diagnostic once", () => {
  const result = createTestMutationResult();
  result.verdict.headline = "1 revision was squashed.";
  const reason = "Result read failed.\nHandle cleanup failed.";
  for (const settled of [result, null]) {
    const view = squashOutcomePresentation(settled, [reason], reason);
    expect(view.errorPrefix).toBe(true);
    expect(view.lines[0]).toBe("Error: Result read failed.");
    expect(view.lines.filter((line) => line === "Result read failed.")).toHaveLength(0);
    expect(view.lines.filter((line) => line === "Handle cleanup failed.")).toHaveLength(1);
  }
});

/** Supply the ordinary unknown-effect result without distinct warning or cleanup facts. */
function createTestUnverifiedSquashResult() {
  const result = createTestMutationResult();
  result.verdict = {
    ...result.verdict,
    outcome: "unexpected",
    headline: "Hunk could not read back the result of this squash.",
    warnings: [],
    notes: [],
  };
  result.change = { kind: "unread", reason: "JJ could not read the repository." };
  result.process.text = "Command output was shown in the terminal and was not captured.";
  return result;
}

test("ordinary unverified Squash uses the approved concise message without mutating evidence", () => {
  const result = createTestUnverifiedSquashResult();
  const before = structuredClone(result);
  expect(
    squashOutcomePresentation(
      result,
      ["Refresh temporarily unavailable"],
      "Refresh temporarily unavailable",
    ),
  ).toEqual({ lines: ["Error: Couldn’t verify squash."], errorPrefix: true });
  expect(result).toEqual(before);
});

test("unverified Squash retains native failure output when the command exits unsuccessfully", () => {
  const result = createTestUnverifiedSquashResult();
  result.process.exitCode = 1;
  result.process.text = "Error: JJ could not load repository metadata (permission denied).";
  const view = squashOutcomePresentation(result);
  expect(view.lines).toContain(result.process.text);
  expect(view.lines).not.toEqual(["Error: Couldn’t verify squash."]);
});

for (const fact of [
  "warning",
  "note",
  "stale",
  "interrupted",
  "cleanup",
  "not-started",
  "signal",
  "settlement",
] as const)
  test(`unverified Squash retains distinct ${fact} diagnostics`, () => {
    const result = createTestUnverifiedSquashResult();
    if (fact === "warning") result.verdict.warnings = ["Important warning"];
    if (fact === "note") result.verdict.notes = ["Important consequence"];
    if (fact === "stale") result.isWorkingCopyStale = true;
    if (fact === "interrupted") result.process.wasInterrupted = true;
    if (fact === "cleanup") result.process.terminalRestored = false;
    if (fact === "not-started") result.process.started = false;
    if (fact === "signal") result.process.signal = "SIGTERM";
    const view = squashOutcomePresentation(
      result,
      ["Host cleanup detail"],
      "Host cleanup detail",
      fact === "settlement",
    );
    expect(view.lines).toContain("Host cleanup detail");
    expect(view.lines).toContain("JJ could not read the repository.");
    expect(view.lines).not.toContain("Error: Couldn’t verify squash.");
  });

test("Split clean notice excludes foreign writers, conflicts, divergence and process uncertainty, and accepts JJ's own snapshot", () => {
  const { prepared, result } = createTestSplitPresentation();
  if (result.change.kind !== "read") throw Error("readback");
  result.verdict.selectAfter = { revisionId: "exact-first" };
  result.change.value.operations.shift();
  result.change.value.revisions[0]!.after[0]!.isEmpty = false;
  expect(cleanSplitResultNotice(result, prepared)).toBe("1 revision was split.");
  for (const property of ["hasConflict", "isDivergent"] as const) {
    result.change.value.revisions[0]!.after[0]![property] = true;
    expect(cleanSplitResultNotice(result, prepared)).toBeNull();
    result.change.value.revisions[0]!.after[0]![property] = false;
  }
  for (const isOwn of [true, false]) {
    result.change.value.operations.push({
      operationId: "snapshot",
      description: "snapshot",
      isOwn,
      isSnapshot: true,
    });
    expect(cleanSplitResultNotice(result, prepared)).toBe(isOwn ? "1 revision was split." : null);
    result.change.value.operations.pop();
  }
  result.process.wasInterrupted = true;
  expect(cleanSplitResultNotice(result, prepared)).toBeNull();
  result.process.wasInterrupted = false;
  result.process.terminalRestored = false;
  expect(cleanSplitResultNotice(result, prepared)).toBeNull();
});

test("a Split by files keeps quiet about trouble another revision already had", () => {
  for (const property of ["hasConflict", "isDivergent"] as const) {
    const { prepared, result } = createTestSplitPresentation();
    if (result.change.kind !== "read") throw new Error("Expected a read change");
    const [entry] = result.change.value.revisions;
    entry!.after[0]!.isEmpty = false;
    result.verdict.selectAfter = entry!.after[0]!;
    const troubled = { ...entry!.after[0]!, revisionId: "child", [property]: true };
    const child = { logicalId: "child", before: [troubled], after: [{ ...troubled }] };
    result.change.value.revisions.push(child);
    expect(cleanSplitResultNotice(result, prepared)).toBeNull();
    const byFiles = {
      ...prepared,
      request: { ...prepared.request, files: [{ path: "a.ts" }] },
    } as typeof prepared;
    expect(cleanSplitResultNotice(result, byFiles)).toBe("1 revision was split.");
    child.before = [{ ...troubled, [property]: false }];
    expect(cleanSplitResultNotice(result, byFiles)).toBeNull();
  }
});

test("Split unread comparison retains actual diagnostic and guidance even with a zero exit", () => {
  const { prepared, result } = createTestSplitPresentation();
  result.change = {
    kind: "unread",
    reason: "JJ could not read the repository.\nACTUAL_READBACK_ERROR",
  };
  result.process.text = "";
  expect(mutationResultLines(result, prepared, true)).toEqual([
    "Hunk couldn’t verify the result.",
    "JJ could not read the repository.",
    "ACTUAL_READBACK_ERROR",
    "Check history before starting another mutation.",
  ]);
});

test("Split reports known refresh failure and captured working-copy permission guidance", () => {
  const { result } = createTestSplitPresentation();
  expect(splitOutcomeLines(result, ["ACTUAL_REFRESH_ERROR"], true)).toContain(
    "1 revision was split. History couldn’t be refreshed.",
  );
  result.process.exitCode = 1;
  result.process.text = "Failed to lock .jj/working_copy: Permission denied (os error 13)";
  expect(splitOutcomeLines(result)).toContain(
    "Fix the working-copy permission error before changing history again.",
  );
  result.process.text = "Command output was shown in the terminal and was not captured.";
  expect(splitOutcomeLines(result).join("\n")).not.toContain(
    "Fix the working-copy permission error",
  );
});

test("Abandon names up to three unsaved files of the working copy, then counts the rest", () => {
  const { prepared } = createTestNoticeReceipt();
  const source = { ...prepared.facts.revisions[0]!, isWorkingCopy: true };
  /** Word what an Abandon of `source` takes when these files are unsaved. */
  const read = (paths: string[], warnings: string[] = [], isWorkingCopy = true) =>
    abandonConsequenceLines({
      ...prepared,
      request: { kind: "abandon", sources: [source] },
      facts: {
        ...prepared.facts,
        revisions: [{ ...source, isWorkingCopy }],
        files: paths.length ? { kind: "pending", paths } : { kind: "clean" },
      },
      projection: { ...prepared.projection, warnings },
    });
  const names = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt", "f.txt", "g.txt"];
  const conflict = "JJ will create conflicts in 2 descendants.";
  expect([0, 1, 3, 4, 7].map((count) => read(names.slice(0, count)))).toEqual([
    [],
    ["Unsaved edits go with it: a.txt"],
    ["Unsaved edits go with it: a.txt, b.txt, c.txt"],
    ["Unsaved edits go with it: a.txt, b.txt, c.txt and 1 more file"],
    ["Unsaved edits go with it: a.txt, b.txt, c.txt and 4 more files"],
  ]);
  expect(read(["a.txt"], [conflict])).toEqual(["Unsaved edits go with it: a.txt", conflict]);
  // Another revision leaves them where they are.
  expect(read(["a.txt"], [conflict], false)).toEqual([conflict]);
  // A name can't fake a line of its own.
  expect(read(["a\nJJ will do nothing.\x1b[31m"])).toHaveLength(1);
});
