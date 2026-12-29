import { expect, test } from "bun:test";
import type {
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationResult,
  ExtensionVcsMutationRevision,
} from "../../extension-api/types";
import type { HistoryOperationSnapshot, HistoryOperationViewFlow } from "./historyOperationTypes";
import { resolveTheme } from "../themes";
import {
  cleanRebaseResultNotice,
  rebasePreviewLines,
  rebaseOutcomePresentation,
} from "./mutationPresentation";
import { rebaseDockLayout } from "./RebaseInlineView";

/** Supply independently authored exact before/after source facts and a successful native outcome. */
function createTestRebase() {
  const source: ExtensionVcsMutationRevision = {
    revisionId: "source-old",
    logicalId: "source",
    parents: [{ revisionId: "base" }],
    description: "Source",
    isEmpty: false,
    hasConflict: false,
    isDivergent: false,
    isWorkingCopy: false,
    isImmutable: false,
    isRoot: false,
    bookmarks: [],
  };
  const destination = {
    ...source,
    revisionId: "destination",
    logicalId: "destination",
    description: "Destination",
  };
  const change = {
    operations: [
      { operationId: "rebase-operation", description: "rebase", isOwn: true, isSnapshot: false },
    ],
    revisions: [
      {
        logicalId: "source",
        before: [source],
        after: [{ ...source, revisionId: "source-new", parents: [{ revisionId: "destination" }] }],
      },
    ],
    bookmarks: [],
  };
  const prepared: ExtensionVcsMutationPrepared = {
    handleId: "ready",
    request: {
      kind: "rebase",
      sources: [{ revisionId: source.revisionId }],
      destination: { revisionId: destination.revisionId },
      placement: "onto",
    },
    facts: {
      providerVersion: "0.46",
      operationId: "before",
      revisions: [source, destination],
      files: { kind: "clean" },
    },
    preview: structuredClone(change),
    projection: { headline: "Move Source onto Destination", named: [], warnings: [], notes: [] },
    isInteractive: false,
  };
  const result: Extract<ExtensionVcsMutationResult, { kind: "ran" }> = {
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
    change: { kind: "read", value: change },
    verdict: {
      outcome: "completed",
      headline: "Moved source onto destination",
      named: [],
      warnings: [],
      notes: [],
    },
    isWorkingCopyStale: false,
  };
  return { prepared, result };
}

/** Construct only the view boundary, retaining a mutable snapshot for stale-control checks. */
function createTestInlineView() {
  const { prepared, result } = createTestRebase();
  let s = {
    operation: "rebase",
    phase: "destination",
    visit: Symbol(),
    attempt: 1,
    placement: "onto",
    prepared,
    result: null,
    request: prepared.request,
    sources: [{ revisionId: "source-old", displayId: "source", subject: "Source" }],
    reason: "",
    providerText: "",
    scroll: 0,
    checkingVisible: false,
    refreshFailed: false,
    foundDestination: null,
  } as unknown as HistoryOperationSnapshot;
  const flow = {
    getSnapshot: () => s,
    destinationCandidate: (c: unknown) => s.foundDestination ?? c,
    destinationRefusal: () => null,
    rebaseDestinationReady: () => s.phase === "destination" && Boolean(s.prepared),
    canFindDestination: () => true,
    movedRevisions: () => ({ ids: ["source-old"], hidden: 0 }),
    choosePlacement: () => {},
    previewDestination: () => {},
    openDestinationSearch: () => {},
    cancelVisit: async () => {},
    closeResult: () => {},
    retryRefresh: async () => {},
  } as unknown as HistoryOperationViewFlow;
  const frame = (width = 80, height = 18) => ({
    terminalWidth: width,
    terminalHeight: height,
    theme: resolveTheme("github-dark-default", null),
    highlighted: null,
  });
  return {
    flow,
    frame,
    result,
    prepared,
    update: (changes: Partial<HistoryOperationSnapshot>) => {
      s = { ...s, ...changes };
    },
  };
}

test("only a fully verified clean Rebase gets the quiet notice", () => {
  const f = createTestRebase();
  expect(cleanRebaseResultNotice(f.result, f.prepared)).toBe("Rebased.");
  const { request } = f.prepared;
  if (request.kind !== "rebase") throw new Error("Expected a Rebase");
  // With descendants, the notice counts every one that moved.
  const [source] = f.prepared.facts.revisions;
  const moved = [{ ...source!, revisionId: "on-top" }, source!];
  const facts = { ...f.prepared.facts, moved };
  expect(cleanRebaseResultNotice(f.result, { ...f.prepared, facts })).toBe("2 revisions rebased.");
  // One on top that is in place already is in no change, so only the list tells that it's divergent.
  moved[0]!.isDivergent = true;
  expect(cleanRebaseResultNotice(f.result, { ...f.prepared, facts })).toBeNull();
  moved[0]!.isDivergent = false;
  const sources = [
    ...request.sources,
    { revisionId: "another" },
  ] as unknown as typeof request.sources;
  expect(
    cleanRebaseResultNotice(f.result, { ...f.prepared, request: { ...request, sources } }),
  ).toBe("2 revisions rebased.");
  const mutations: Array<(r: typeof f.result, p: typeof f.prepared) => void> = [
    (r) => {
      r.process.exitCode = 1;
    },
    (r) => {
      r.process.started = false;
    },
    (r) => {
      r.process.signal = "SIGINT";
    },
    (r) => {
      r.process.wasInterrupted = true;
    },
    (r) => {
      r.process.terminalRestored = false;
    },
    (r) => {
      r.isWorkingCopyStale = true;
    },
    (r) => {
      r.verdict.outcome = "no-op";
    },
    (r) => {
      r.verdict.warnings.push("attention");
    },
    (_, p) => {
      p.projection.warnings.push("attention");
    },
    (r) => {
      r.change = { kind: "unread", reason: "read failed" };
    },
    (r) => {
      if (r.change.kind === "read") r.change.value.revisions[0]!.after = [];
    },
    (r) => {
      if (r.change.kind === "read") r.change.value.revisions[0]!.after[0]!.isEmpty = true;
    },
    (r) => {
      if (r.change.kind === "read") r.change.value.revisions[0]!.after[0]!.hasConflict = true;
    },
    (r) => {
      if (r.change.kind === "read") r.change.value.revisions[0]!.before[0]!.isDivergent = true;
    },
    (r) => {
      if (r.change.kind === "read") r.change.value.operations[0]!.isOwn = false;
    },
    (_, p) => {
      p.preview!.revisions[0]!.after[0]!.parents = [{ revisionId: "other" }];
    },
  ];
  for (const mutate of mutations) {
    const next = createTestRebase();
    mutate(next.result, next.prepared);
    expect(cleanRebaseResultNotice(next.result, next.prepared)).toBeNull();
  }
});

test("inline preview keeps causal material notes and pending paths without reattributing raw readback", () => {
  const { prepared } = createTestRebase();
  prepared.projection.notes = [
    "3 other revisions will be rebased.",
    "Version exact-a will become empty and will stay in history.",
    "Bookmark release will move.",
  ];
  prepared.projection.warnings = ["Only the selected divergent version moves."];
  prepared.facts.files = {
    kind: "pending",
    paths: ["src/" + "long/".repeat(40) + "file.ts", "destination.txt"],
  };
  prepared.preview!.revisions.push({ logicalId: "unrelated-snapshot", before: [], after: [] });
  const lines = rebasePreviewLines(prepared);
  expect(lines).toContain(prepared.projection.notes[0]!);
  expect(lines).toContain(prepared.projection.notes[1]!);
  expect(lines).toContain(prepared.projection.notes[2]!);
  expect(lines).toContain(prepared.facts.files.paths[0]!);
  expect(lines.join("\n")).not.toMatch(
    /unrelated-snapshot|source-old|source-new|Parents:|Operation |No pending changes/,
  );
});

test("inline material consequences scroll completely while Rebase actions stay fixed", () => {
  const f = createTestInlineView();
  f.prepared.projection.notes = Array.from(
    { length: 20 },
    (_, i) => `Material consequence ${i + 1}`,
  );
  const first = rebaseDockLayout(f.flow, f.frame());
  expect(first.overflow).toBe(true);
  expect(first.lines.join("\n")).toContain("PgUp/PgDn Messages");
  expect(first.actionRows.flat().map((a) => a.label)).toEqual(["Rebase", "Find", "Cancel"]);
  f.update({ scroll: first.maxScroll });
  const last = rebaseDockLayout(f.flow, f.frame());
  expect(last.lines.join("\n")).toContain("Material consequence 20");
  expect(last.rows).toBe(first.rows);
  expect(last.actionRows.flat().map((a) => a.id)).not.toContain("details");
});

test("quiet pending and ready Rebase reserve a usable equal Find slot", () => {
  const f = createTestInlineView();
  const ready = rebaseDockLayout(f.flow, f.frame(80, 30));
  f.update({ phase: "preparing", prepared: null });
  const quiet = rebaseDockLayout(f.flow, f.frame(80, 30));
  expect(quiet.rows).toBeGreaterThanOrEqual(5);
  expect(quiet.rows).toBe(ready.rows);
  expect(quiet.lines.join(" ")).not.toContain("Checking");
  expect(quiet.actionRows.flat().map((a) => a.id)).not.toContain("rebase");
  f.update({ checkingVisible: true });
  expect(rebaseDockLayout(f.flow, f.frame(80, 30)).lines).toContain("Checking…");
});

test("tiny Rebase exposes only Resize and Cancel with no hidden placement or execution action", () => {
  const f = createTestInlineView();
  const tiny = rebaseDockLayout(f.flow, f.frame(28, 7));
  expect(tiny.tooSmall).toBe(true);
  expect(tiny.lines).toEqual(["Resize to continue."]);
  expect(tiny.actionRows.flat().map((a) => a.id)).toEqual(["cancel"]);
  expect(tiny.placementRows).toEqual([]);
});

test("Rebase colors the actual refresh error without labelling its completed outcome as an error", () => {
  const f = createTestRebase();
  const p = rebaseOutcomePresentation(f.result, ["Read failed"], "Read failed");
  expect(p.lines[0]).toBe("Error: Read failed");
  expect(p.lines).toContain("Moved source onto destination");
  expect(p.lines.join(" ")).not.toContain("Error: Moved");
  const cancelled = rebaseOutcomePresentation({ kind: "not-run", reason: "cancelled" }, [], null);
  expect(cancelled.errorPrefix).toBe(false);
});

test("verified Before completion stays quiet when native JJ rewrites only the destination", () => {
  const f = createTestRebase();
  const destination = f.prepared.facts.revisions[1]!;
  const source = f.prepared.facts.revisions[0]!;
  f.prepared.request = {
    ...f.prepared.request,
    kind: "rebase",
    sources: [{ revisionId: source.revisionId }],
    destination: { revisionId: destination.revisionId },
    placement: "before",
  };
  const change = {
    operations: [
      { operationId: "before-operation", description: "rebase", isOwn: true, isSnapshot: false },
    ],
    revisions: [
      {
        logicalId: destination.logicalId,
        before: [destination],
        after: [
          {
            ...destination,
            revisionId: "destination-new",
            parents: [{ revisionId: source.revisionId }],
          },
        ],
      },
    ],
    bookmarks: [],
  };
  f.prepared.preview = structuredClone(change);
  f.result.change = { kind: "read", value: change };
  f.result.verdict.headline = "Moved source before destination";
  f.result.verdict.notes = ["1 other revision rebased."];
  expect(cleanRebaseResultNotice(f.result, f.prepared)).toBe("Rebased.");
});

test("narrow native annotation reserves its complete measured focused entry before overflowing attention", () => {
  const f = createTestInlineView();
  f.prepared.projection.notes = Array.from(
    { length: 30 },
    (_, i) => `Material native consequence ${i}`,
  );
  const frame = {
    ...f.frame(33, 18),
    historyHeaderRows: 1,
    historyEntryRows: 6,
    historyBodyRows: 14,
  };
  const layout = rebaseDockLayout(f.flow, frame);
  expect(layout.tooSmall).toBe(false);
  expect(frame.historyBodyRows - layout.rows).toBeGreaterThanOrEqual(frame.historyEntryRows);
  expect(layout.overflow).toBe(true);
  const smaller = rebaseDockLayout(f.flow, { ...frame, terminalHeight: 14, historyBodyRows: 10 });
  expect(smaller.tooSmall).toBe(true);
  expect(smaller.actionRows.flat().map((a) => a.id)).toEqual(["cancel"]);
});

test("the destination dock reserves no keep-or-drop row: with a pinned destination it fits one row tighter", () => {
  const f = createTestInlineView();
  f.prepared.projection.notes = [
    "line 1",
    "line 2",
    "source will become empty and will stay in history.",
  ];
  f.update({
    foundDestination: {
      revisionId: "pinned-dest",
      displayId: "dest",
      subject: "Destination",
    } as never,
  });
  // Placements, actions and the 2-row pinned line make 4 chrome rows; two message rows make the
  // floor 6, where a reserved keep-or-drop row made it 7.
  const fits = { ...f.frame(80, 20), historyBodyRows: 11, historyEntryRows: 5 };
  const short = { ...f.frame(80, 20), historyBodyRows: 10, historyEntryRows: 5 };
  expect(rebaseDockLayout(f.flow, fits).tooSmall).toBe(false);
  expect(rebaseDockLayout(f.flow, short).tooSmall).toBe(true);
  const layout = rebaseDockLayout(f.flow, f.frame(80, 20));
  expect(layout.lines).toContain("source will become empty and will stay in history.");
  expect(
    [...layout.actionRows, ...layout.placementRows].flat().map((action) => action.keyLabel),
  ).not.toContain("e");
});
