import { expect, test } from "bun:test";
import { isValidElement } from "react";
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
import { RebaseInlineView, rebaseDockLayout } from "./RebaseInlineView";
import { HistoryDestinationSearchPanel } from "./HistoryDestinationSearchPanel";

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
      skipEmptied: false,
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
    rebaseSkipEmptied: false,
    prepared,
    result: null,
    request: prepared.request,
    sources: [],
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
    choosePlacement: () => {},
    toggleRebaseEmpty: () => {},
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
    skipEmptied: false,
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

test("e keep-or-drop row layout: row count, reserved slot, unpainted during Find, absent in preparing/result/compact, placed after messages", () => {
  const f = createTestInlineView();
  f.prepared.projection.emptiedSource = "stays";
  f.prepared.projection.notes = [
    "line 1",
    "line 2",
    "line 3",
    "line 4",
    "source will become empty and will stay in history.",
  ];
  if (f.prepared.request.kind === "rebase") {
    f.prepared.request = {
      ...f.prepared.request,
      sources: [{ revisionId: "source-old", logicalId: "source" }],
    };
  }

  // 1. Row count above 5-row floor and placement right after message block
  const layout = rebaseDockLayout(f.flow, f.frame(80, 20));
  expect(layout.emptyRows).toHaveLength(1);
  expect(layout.emptyRows[0]![0]!.id).toBe("empty");
  expect(layout.emptyRows[0]![0]!.keyLabel).toBe("e");
  expect(layout.emptyRows[0]![0]!.label).toBe("Let it leave history");
  expect(layout.lines).toContain("source will become empty and will stay in history.");

  // Dock is tall enough to be above the 5-row floor (layout.rows === 8)
  expect(layout.rows).toBe(8);

  // 2. Without emptiedSource, emptyRows is absent and rows is 7
  const ordinaryFlow = createTestInlineView();
  ordinaryFlow.prepared.projection.notes = [
    "line 1",
    "line 2",
    "line 3",
    "line 4",
    "source will become empty and will stay in history.",
  ];
  ordinaryFlow.prepared.projection.emptiedSource = undefined;
  const ordinaryLayout = rebaseDockLayout(ordinaryFlow.flow, ordinaryFlow.frame(80, 20));
  expect(ordinaryLayout.emptyRows).toHaveLength(0);
  expect(ordinaryLayout.rows).toBe(7);
  expect(layout.rows).toBe(ordinaryLayout.rows + 1);

  // Borderline height check: when pinned destination is present, normalChrome is 5 with emptyReserve (threshold = 7).
  // Without emptyReserve, normalChrome would be 4 (threshold = 6).
  // Both with emptiedSource ("stays") and without it (undefined), dockBudget = 7 is false, dockBudget = 6 is true.
  f.update({
    foundDestination: {
      revisionId: "pinned-dest",
      displayId: "dest",
      subject: "Destination",
    } as any,
  });
  ordinaryFlow.update({
    foundDestination: {
      revisionId: "pinned-dest",
      displayId: "dest",
      subject: "Destination",
    } as any,
  });
  const borderlineFrame = { ...f.frame(80, 20), historyBodyRows: 12, historyEntryRows: 5 };
  const subBorderlineFrame = { ...f.frame(80, 20), historyBodyRows: 11, historyEntryRows: 5 };
  expect(rebaseDockLayout(f.flow, borderlineFrame).tooSmall).toBe(false);
  expect(rebaseDockLayout(f.flow, subBorderlineFrame).tooSmall).toBe(true);
  expect(rebaseDockLayout(ordinaryFlow.flow, borderlineFrame).tooSmall).toBe(false);
  expect(rebaseDockLayout(ordinaryFlow.flow, subBorderlineFrame).tooSmall).toBe(true);
  f.update({ foundDestination: null });

  // Placement check: empty action row comes right after the message block in rendered output
  const renderedView = RebaseInlineView({ flow: f.flow, frame: f.frame(80, 20) });
  expect(isValidElement(renderedView)).toBe(true);
  const elements = (renderedView as any).props.children.flat(Infinity).filter(Boolean);
  const lastLineIdx = elements.findLastIndex((el: any) => el?.type === "text");
  const emptyActionIdx = elements.findIndex((el: any) => el?.key === "empty-0");
  expect(emptyActionIdx).toBe(lastLineIdx + 1);

  // 3. Absent in preparing
  f.update({ phase: "preparing", prepared: null });
  const preparingLayout = rebaseDockLayout(f.flow, f.frame(80, 20));
  expect(preparingLayout.emptyRows).toHaveLength(0);

  // 4. Absent in result
  f.update({ phase: "result", result: f.result });
  const resultLayout = rebaseDockLayout(f.flow, f.frame(80, 20));
  expect(resultLayout.emptyRows).toHaveLength(0);

  // 5. Absent in compact (tooSmall)
  f.update({ phase: "destination", result: null, prepared: f.prepared });
  const compactLayout = rebaseDockLayout(f.flow, f.frame(28, 7));
  expect(compactLayout.tooSmall).toBe(true);
  expect(compactLayout.emptyRows).toHaveLength(0);

  // 6. Counted but unpainted during Find (Find borrows the slot with rows={layout.rows})
  f.update({
    phase: "destination",
    result: null,
    prepared: f.prepared,
    find: { query: "foo" } as any,
  });
  const findLayout = rebaseDockLayout(f.flow, f.frame(80, 20));
  expect(findLayout.rows).toBe(layout.rows);
  const rendered = RebaseInlineView({ flow: f.flow, frame: f.frame(80, 20) });
  expect(isValidElement(rendered) && rendered.type).toBe(HistoryDestinationSearchPanel);
});
