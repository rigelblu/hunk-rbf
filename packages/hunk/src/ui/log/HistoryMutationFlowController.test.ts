import {
  creationOutcomeLines,
  isCleanCreationResult,
  MUTATION_STALE_NOTICE,
} from "./mutationPresentation";
import { MouseButton } from "@opentui/core";
import { HistoryDestinationSearchPanel } from "./HistoryDestinationSearchPanel";
import type { HistoryDestinationLookup } from "../../core/history/destinationLookup";
import { creationPickerLayout } from "./HistoryCreationPicker";
import {
  createTestCleanSquashResult,
  createTestCleanCreationResult,
} from "../../../../../test/helpers/mutation-result";
import { isValidElement } from "react";
import type { ConfirmDialogAction } from "../components/chrome/ConfirmDialog";
import { afterEach, describe, expect, jest, test } from "bun:test";
import type { KeyEvent } from "@opentui/core";
import type {
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationPreparation,
  ExtensionVcsMutationResult,
  ExtensionVcsHistoryCommit,
} from "../../extension-api/types";
import type { HistoryMutationRuntime } from "../history/types";
import type { HistoryMutationModal, HistoryMutationToggle } from "./mutationFlow";
import { resolveTheme } from "../themes";
import { createTestRevisionSourcePanelController } from "../../../../../test/helpers/revision-source-panel";
import { HistoryMutationFlowController } from "./HistoryMutationFlowController";
import {
  HistoryOperationView,
  planHistoryOperationOverlay,
  squashDockLayout,
  squashIntoPinText,
  abandonDockLayout,
  destinationLayout,
} from "./HistoryOperationView";

import {
  RebaseInlineView,
  rebaseDockLayout,
  rebaseWheelIgnored,
  rebaseWheelPinFits,
} from "./RebaseInlineView";

const retained: Array<{
  flow: HistoryMutationFlowController;
  controller: Awaited<ReturnType<typeof createTestRevisionSourcePanelController>>;
}> = [];
afterEach(async () => {
  for (const fixture of retained.splice(0)) {
    await fixture.flow.shutdown();
    await fixture.controller.close();
  }
});
/** Let queued input, provider settlement and subscriber callbacks complete. */
const tickTestFlow = () => new Promise<void>((resolve) => setImmediate(resolve));

const testCustomModal = (
  handleKey: HistoryMutationModal["handleKey"] = () => false,
): HistoryMutationModal => ({
  presentation: "docked",
  render: () => null,
  rows: () => 4,
  statusLine: () => "Private destination",
  handleKey,
});
const testCustomRequest = (): ExtensionVcsMutationRequest => ({
  kind: "rebase",
  sources: [{ revisionId: "A" }],
  destination: { revisionId: "B" },
  placement: "onto",
});
const testCustomToggles: readonly HistoryMutationToggle[] = [
  {
    id: "early",
    label: "Early option",
    shortLabel: "early",
    key: "s",
    isOn: (r) => r.kind === "rebase" && r.placement === "before",
    apply: (r, on) => (r.kind === "rebase" ? { ...r, placement: on ? "before" : "onto" } : r),
  },
  {
    id: "fixture",
    label: "Fixture option",
    shortLabel: "fixture",
    key: "t",
    isOn: (r) => r.kind === "rebase" && r.placement === "after",
    apply: (r, on) => (r.kind === "rebase" ? { ...r, placement: on ? "after" : "onto" } : r),
  },
];
/** Build deferred provider work so cancellation races are deterministic. */
function deferredTestFlow<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((r, fail) => {
    resolve = r;
    reject = fail;
  });
  return { promise, resolve, reject };
}
/** Observe the real controller and inject only the provider boundary. */
async function createTestFlow(
  revisions?: () => ExtensionVcsHistoryCommit[] | Promise<ExtensionVcsHistoryCommit[]>,
  destinationLookup?: HistoryDestinationLookup,
  pages?: Parameters<typeof createTestRevisionSourcePanelController>[1],
  options?: {
    emptied?: boolean;
    availability?: HistoryMutationRuntime["availability"];
  },
) {
  const controller = await createTestRevisionSourcePanelController(revisions, pages);
  const disposed: string[] = [];
  const applied: string[] = [];
  let preparation = 0;
  const prepareTest = (request: ExtensionVcsMutationRequest): ExtensionVcsMutationPrepared => ({
    handleId: `handle-${++preparation}`,
    request,
    facts: {
      providerVersion: "test",
      operationId: "observed",
      files: { kind: "clean" },
      revisions: controller
        .getSnapshot()
        .rows.slice(0, 2)
        .map(({ commit }) => ({
          revisionId: commit.revisionId,
          logicalId: commit.logicalId,
          parents: [],
          description: `${commit.subject}\nFull second line`,
          isEmpty: false,
          hasConflict: false,
          isDivergent: false,
          isWorkingCopy: false,
          isImmutable: false,
          isRoot: false,
          bookmarks: [],
        })),
    },
    preview:
      request.kind === "rebase"
        ? {
            operations: [],
            bookmarks: [],
            revisions: controller
              .getSnapshot()
              .rows.slice(0, 2)
              .map(({ commit }, i) => ({
                logicalId: commit.logicalId,
                before: [
                  {
                    revisionId: commit.revisionId,
                    logicalId: commit.logicalId,
                    parents: [],
                    description: commit.subject,
                    isEmpty: false,
                    hasConflict: false,
                    isDivergent: false,
                    isWorkingCopy: false,
                    isImmutable: false,
                    isRoot: false,
                    bookmarks: [],
                  },
                ],
                after: [
                  {
                    revisionId: `after-${commit.revisionId}`,
                    logicalId: commit.logicalId,
                    parents: [],
                    description: commit.subject,
                    isEmpty: Boolean(options?.emptied && i === 0),
                    hasConflict: false,
                    isDivergent: false,
                    isWorkingCopy: false,
                    isImmutable: false,
                    isRoot: false,
                    bookmarks: [],
                  },
                ],
              })),
          }
        : undefined,
    projection: {
      headline: "Preview this action",
      notes:
        options?.emptied && request.kind === "rebase"
          ? ["A will become empty and will stay in history."]
          : [],
      warnings: [],
      named: [
        { label: "Source", revision: { revisionId: "A" } },
        { label: "Destination", revision: { revisionId: "B" } },
      ],
    },
    isInteractive: false,
  });
  const runtime: HistoryMutationRuntime = {
    availability:
      options?.availability ??
      (async () => ({
        kind: "supported",
        kinds: ["squash", "rebase", "create", "split"],
        providerVersion: "test",
      })),
    prepare: async (request) => ({ kind: "ready", prepared: prepareTest(request) }),
    apply: async (id) => {
      applied.push(id);
      return { kind: "not-run", reason: "start-failed", text: "Test command did not start" };
    },
    dispose: async (id) => {
      disposed.push(id);
    },
  };
  const flow = new HistoryMutationFlowController(
    controller,
    runtime,
    () => true,
    destinationLookup,
  );
  retained.push({ flow, controller });
  const frame = (width = 80, height = 24) => ({
    terminalWidth: width,
    terminalHeight: height,
    theme: resolveTheme("github-dark-default", null),
    highlighted: controller.getSelectedRow()?.commit ?? null,
  });
  const readyRebase = async () => {
    await readyInlineRebaseTest({ controller, flow });
    expect(flow.getSnapshot().phase).toBe("destination");
    expect(flow.rebaseDestinationReady()).toBe(true);
  };
  /** Exercise only extension-owned confirmation; built-in tests use readyRebase. */
  const confirmCustom = async () => {
    expect(await flow.beginSources("rebase")).toBe(true);
    flow.start(testCustomRequest(), {
      toggles: testCustomToggles,
      reopen: () => {
        flow.openModal(testCustomModal());
      },
    });
    await tickTestFlow();
    expect(flow.getSnapshot().phase).toBe("confirmation");
  };
  return {
    controller,
    flow,
    runtime,
    disposed,
    applied,
    frame,
    readyRebase,
    confirmCustom,
    prepareTest,
  };
}

test("Find chooses and previews exact off-view destinations without accepting the query or applying", async () => {
  const queries: string[] = [];
  const closed: string[] = [];
  const f = await createTestFlow(undefined, {
    expressions: (text) => ({ names: text }),
    query: {
      async open(target) {
        if (target.kind !== "expression") throw new Error("Unexpected launch read");
        queries.push(target.expression);
        return {
          read: async () => ({
            commits: [
              {
                revisionId: target.expression,
                displayId: target.expression,
                subject: "Found destination",
                parentRevisionIds: [],
                authorName: "Test",
                authoredAt: "2026-10-23T00:00:00Z",
                decorations: [],
              },
            ],
            done: true,
          }),
          close: async () => {
            closed.push(target.expression);
          },
        };
      },
      async accept() {
        throw new Error("Find must never accept a query");
      },
    },
  });
  await f.flow.beginSources("rebase");
  const visit = f.flow.getSnapshot().visit!;
  f.flow.choosePlacement(visit, "after");
  await tickTestFlow();
  const attempt = f.flow.getSnapshot().attempt;
  f.flow.openDestinationSearch(visit, attempt);
  await tickTestFlow();
  f.flow.editDestinationSearch(visit, attempt, "outside");
  f.flow.submitDestinationSearch(visit, attempt);
  await tickTestFlow();
  expect(f.flow.getSnapshot().find?.phase).toBe("matches");
  f.flow.chooseDestinationSearch(visit, attempt);
  await tickTestFlow();
  expect(f.flow.getSnapshot()).toMatchObject({
    phase: "destination",
    placement: "after",
    find: null,
    foundDestination: { revisionId: "outside" },
  });
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("A");
  expect(f.flow.getSnapshot().sources.map((commit) => commit.revisionId)).toEqual(["A"]);
  expect(queries).toEqual(["outside"]);
  expect(closed).toEqual(["outside"]);
  await tickTestFlow();
  expect(f.flow.getSnapshot().request).toMatchObject({
    destination: { revisionId: "outside" },
    placement: "after",
  });
  expect(f.applied).toEqual([]);
  expect(
    f.flow.destinationCandidate(f.controller.getSelectedRow()?.commit ?? null)?.revisionId,
  ).toBe("outside");
  await f.controller.select(1, 20);
  expect(f.flow.getSnapshot().foundDestination).toBeNull();
  expect(
    f.flow.destinationCandidate(f.controller.getSelectedRow()?.commit ?? null)?.revisionId,
  ).toBe("B");
});

for (const pointer of ["match", "choose"] as const) {
  test(`Find ignores a retained ${pointer} control after a newer query completes`, async () => {
    const f = await createTestFlow(undefined, {
      expressions: (text) => ({ names: text }),
      query: {
        async open(target) {
          if (target.kind !== "expression") throw new Error("Unexpected launch read");
          return {
            read: async () => ({
              commits: [
                {
                  revisionId: target.expression,
                  displayId: target.expression,
                  subject: "Found destination",
                  parentRevisionIds: [],
                  authorName: "Test",
                  authoredAt: "2026-10-27T00:00:00Z",
                  decorations: [],
                },
              ],
              done: true,
            }),
            close: async () => {},
          };
        },
        async accept() {
          throw new Error("Unexpected accept");
        },
      },
    });
    await f.flow.beginSources("rebase");
    const visit = f.flow.getSnapshot().visit!;
    const attempt = f.flow.getSnapshot().attempt;
    f.flow.openDestinationSearch(visit, attempt);
    await tickTestFlow();
    f.flow.editDestinationSearch(visit, attempt, "rendered-old");
    f.flow.submitDestinationSearch(visit, attempt);
    await tickTestFlow();

    /** Retain the real rendered pointer route without rendering the next query. */
    function retainedTestAction(tree: unknown): (() => void) | undefined {
      if (Array.isArray(tree)) return tree.map(retainedTestAction).find(Boolean);
      if (!isValidElement<Record<string, unknown>>(tree)) return undefined;
      const props = tree.props;
      if (pointer === "match" && typeof props.onMouseUp === "function") {
        const handler = props.onMouseUp as (event: unknown) => void;
        return () => handler({ button: MouseButton.LEFT, stopPropagation() {} });
      }
      if (pointer === "choose" && Array.isArray(props.actions)) {
        const action = (props.actions as ConfirmDialogAction[]).find(
          (item) => item.id === "search",
        );
        if (action) return action.run;
      }
      return retainedTestAction(props.children);
    }
    const stale = retainedTestAction(
      HistoryDestinationSearchPanel({ flow: f.flow, frame: f.frame(), rows: 5 }),
    );
    expect(stale).toBeDefined();
    f.flow.editDestinationSearch(visit, attempt, "unpainted-new");
    f.flow.submitDestinationSearch(visit, attempt);
    await tickTestFlow();
    stale!();
    await tickTestFlow();
    expect(f.flow.getSnapshot().find?.matches[0]?.commit.revisionId).toBe("unpainted-new");
    expect(f.flow.getSnapshot().foundDestination).toBeNull();
    expect(f.flow.getSnapshot().prepared).toBeNull();
    expect(f.applied).toEqual([]);
    const fresh = retainedTestAction(
      HistoryDestinationSearchPanel({ flow: f.flow, frame: f.frame(), rows: 5 }),
    );
    fresh!();
    await tickTestFlow();
    expect(f.flow.getSnapshot().foundDestination?.revisionId).toBe("unpainted-new");
  });
}

for (const pointer of ["back", "input", "search"] as const) {
  test(`Find ignores a retained ${pointer} control after closing and reopening`, async () => {
    const opened: string[] = [];
    const f = await createTestFlow(undefined, {
      expressions: (text) => ({ names: text }),
      query: {
        async open(target) {
          if (target.kind !== "expression") throw new Error("Unexpected target");
          opened.push(target.expression);
          return { read: async () => ({ commits: [], done: true }), close: async () => {} };
        },
        async accept() {
          throw new Error("Unexpected accept");
        },
      },
    });
    await f.flow.beginSources("rebase");
    const visit = f.flow.getSnapshot().visit!;
    const attempt = f.flow.getSnapshot().attempt;
    f.flow.openDestinationSearch(visit, attempt);
    await tickTestFlow();
    f.flow.editDestinationSearch(visit, attempt, "old draft");
    /** Retain a production control from the closed search instance. */
    function retainedTestAction(tree: unknown): (() => void) | undefined {
      if (Array.isArray(tree)) return tree.map(retainedTestAction).find(Boolean);
      if (!isValidElement<Record<string, unknown>>(tree)) return undefined;
      if (pointer === "input" && typeof tree.props.onInput === "function") {
        const handler = tree.props.onInput as (draft: string) => void;
        return () => handler("stale draft");
      }
      if (pointer !== "input" && Array.isArray(tree.props.actions)) {
        const action = (tree.props.actions as ConfirmDialogAction[]).find(
          (item) => item.id === pointer,
        );
        if (action) return action.run;
      }
      return retainedTestAction(tree.props.children);
    }
    const stale = retainedTestAction(
      HistoryDestinationSearchPanel({ flow: f.flow, frame: f.frame(), rows: 5 }),
    );
    expect(stale).toBeDefined();
    f.flow.closeDestinationSearch(visit, attempt);
    await tickTestFlow();
    f.flow.openDestinationSearch(visit, attempt);
    await tickTestFlow();
    f.flow.editDestinationSearch(visit, attempt, "new draft");
    stale!();
    await tickTestFlow();
    expect(f.flow.getSnapshot().find?.draft).toBe("new draft");
    expect(f.flow.getSnapshot().find?.phase).toBe("typed");
    expect(opened).toEqual([]);
    expect(f.applied).toEqual([]);
  });
}

test("Find Back waits for late cursor cleanup and never leaks a result into a later visit", async () => {
  const page = deferredTestFlow<Awaited<ReturnType<HistoryDestinationLookup["query"]["open"]>>>();
  let closed = 0;
  const f = await createTestFlow(undefined, {
    expressions: () => ({ names: "pending" }),
    query: {
      open: async () => page.promise,
      accept: async () => {
        throw new Error("Unexpected accept");
      },
    },
  });
  await f.flow.beginSources("rebase");
  const visit = f.flow.getSnapshot().visit!;
  const attempt = f.flow.getSnapshot().attempt;
  f.flow.openDestinationSearch(visit, attempt);
  await tickTestFlow();
  f.flow.editDestinationSearch(visit, attempt, "pending");
  f.flow.submitDestinationSearch(visit, attempt);
  f.flow.closeDestinationSearch(visit, attempt);
  await tickTestFlow();
  expect(f.flow.getSnapshot().find).not.toBeNull();
  page.resolve({
    read: async () => {
      throw new Error("Aborted read must not run");
    },
    close: async () => {
      closed += 1;
    },
  });
  await tickTestFlow();
  expect(closed).toBe(1);
  expect(f.flow.getSnapshot().find).toBeNull();
  expect(f.flow.getSnapshot().sources[0]?.revisionId).toBe("A");
  await f.flow.cancelVisit(visit);
  await f.flow.beginSources("rebase");
  f.flow.chooseDestinationSearch(visit, attempt);
  expect(f.flow.getSnapshot().foundDestination).toBeNull();
});

test("Split opens inline ready confirmation and cancel restores invocation without changing selection", async () => {
  const f = await createTestFlow();
  await f.controller.queueRevisionSelection();
  await f.controller.select(1, 20);
  expect(await f.flow.beginSplit()).toBe(true);
  await tickTestFlow();
  const s = f.flow.getSnapshot();
  expect(s.phase).toBe("confirmation");
  expect(s.request).toMatchObject({ kind: "split", source: { revisionId: "A" } });
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("A");
  expect(s.focus).toBe(0);
  expect(s.modal?.presentation).toBe("docked");
  const actions = abandonDockLayout(f.flow, f.frame()).actions;
  expect(actions.map((action) => action.id)).toEqual(["split", "cancel"]);
  actions[1]!.run();
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.flow.getSnapshot().visit).toBeNull();
  expect(f.disposed).toEqual([s.prepared!.handleId]);
  expect(f.applied).toEqual([]);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("B");
  expect(f.controller.getSnapshot().marks.map((mark) => mark.mark.revisionId)).toEqual(["A"]);
});

test("Split preparation is quiet then labelled and early input cannot queue execution or retarget", async () => {
  const f = await createTestFlow();
  const gate = deferredTestFlow<ExtensionVcsMutationPreparation>();
  f.runtime.prepare = () => gate.promise;
  await f.flow.beginSplit();
  await tickTestFlow();
  const pending = f.flow.getSnapshot();
  expect(abandonDockLayout(f.flow, f.frame()).lines).toEqual([]);
  for (const name of ["enter", "down", "i", "tab", "m"])
    expect(f.flow.handleKey({ name } as KeyEvent, f.frame())).toBe(true);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("A");
  await Bun.sleep(420);
  expect(abandonDockLayout(f.flow, f.frame()).lines).toEqual(["Checking split…"]);
  gate.resolve({ kind: "ready", prepared: f.prepareTest(pending.request!) });
  await tickTestFlow();
  expect(f.applied).toEqual([]);
  expect(f.flow.getSnapshot().phase).toBe("confirmation");
  f.flow.updateView({ details: true });
  expect(f.flow.getSnapshot().details).toBe(false);
  for (const [width, height] of [
    [31, 12],
    [42, 11],
  ]) {
    expect(abandonDockLayout(f.flow, f.frame(width, height)).lines).toEqual([
      "Resize to continue.",
    ]);
    f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame(width, height));
  }
  expect(f.applied).toEqual([]);
  f.flow.handleKey({ name: "escape" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", reason: "", prepared: null });
});

test("Split scrolls all seventeen message rows with fixed controls at42x18", async () => {
  const f = await createTestFlow();
  f.runtime.prepare = async () => ({
    kind: "refused",
    reason: Array.from({ length: 17 }, (_, i) => `Diagnostic ${i + 1}`).join("\n"),
  });
  await f.flow.beginSplit();
  await tickTestFlow();
  const frame = { ...f.frame(42, 18), historyHeaderRows: 3 };
  let layout = abandonDockLayout(f.flow, frame);
  expect(layout.bodyRows).toBe(5);
  expect(layout.lines.at(-1)).toBe("PgUp/PgDn · 1–5/17");
  for (let i = 0; i < 3; i++) f.flow.handleKey({ name: "pagedown" } as KeyEvent, frame);
  layout = abandonDockLayout(f.flow, frame);
  expect(layout.lines.at(-1)).toBe("PgUp/PgDn · 13–17/17");
  expect(layout.lines[0]).toBe("Diagnostic 13");
  expect(layout.actions.map((action) => action.keyLabel)).toEqual(["Esc"]);
});

test("Split refuses a singleton review range instead of inferring a source", async () => {
  const f = await createTestFlow();
  f.controller.beginVisualSelection();
  expect(f.controller.getSelection()?.count).toBe(1);
  expect(await f.flow.beginSplit()).toBe(false);
  expect(f.flow.getSnapshot().visit).toBeNull();
  expect(f.flow.getSnapshot().reason).toContain("review range");
  expect(f.applied).toEqual([]);
});

test("Split explicit singleton wins an unrelated range and freezes before availability", async () => {
  const f = await createTestFlow();
  f.controller.toggleMark(0);
  await f.controller.select(2, 20, { extend: true });
  const available = deferredTestFlow<Awaited<ReturnType<HistoryMutationRuntime["availability"]>>>();
  f.runtime.availability = () => available.promise;
  const entering = f.flow.beginSplit();
  await tickTestFlow();
  await f.controller.select(1, 20);
  available.resolve({ kind: "supported", kinds: ["split"], providerVersion: "test" });
  expect(await entering).toBe(true);
  await tickTestFlow();
  expect(f.flow.getSnapshot().request).toMatchObject({
    kind: "split",
    source: { revisionId: "A" },
  });
  expect(f.flow.getSnapshot().sources.map((source) => source.revisionId)).toEqual(["A"]);
});

test("Split reserves its visit before settlement and cannot enter twice", async () => {
  const f = await createTestFlow();
  const settled = deferredTestFlow<void>();
  const navigation = jest.spyOn(f.controller, "settleNavigation").mockReturnValue(settled.promise);
  const entering = f.flow.beginSplit();
  expect(f.flow.getSnapshot().visit).not.toBeNull();
  expect(await f.flow.beginSplit()).toBe(false);
  settled.resolve();
  await entering;
  navigation.mockRestore();
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("confirmation");
});

test("Split multiple explicit sources refuse without retargeting", async () => {
  const f = await createTestFlow();
  f.controller.toggleMark(0);
  f.controller.toggleMark(2);
  expect(await f.flow.beginSplit()).toBe(false);
  expect(f.flow.getSnapshot().reason).toContain("exactly one");
  expect(f.flow.getSnapshot().visit).toBeNull();
  expect(f.controller.getSnapshot().marks).toHaveLength(2);
});

for (const reason of ["checking", "refresh-failed", "unresolved"] as const)
  test(`Split ${reason} selection refuses as a whole`, async () => {
    const f = await createTestFlow();
    const targets = jest.spyOn(f.controller, "getOperationTargets").mockReturnValue({
      kind: "blocked",
      reason,
      unresolved: [],
    });
    expect(await f.flow.beginSplit()).toBe(false);
    expect(f.flow.getSnapshot().visit).toBeNull();
    expect(f.flow.getSnapshot().phase).toBe("result");
    expect(f.applied).toEqual([]);
    targets.mockRestore();
  });

test("Split cancellation disposes a late ready handle and never opens destination", async () => {
  const f = await createTestFlow();
  const preparing = deferredTestFlow<ExtensionVcsMutationPreparation>();
  let request!: ExtensionVcsMutationRequest;
  f.runtime.prepare = (next) => {
    request = next;
    return preparing.promise;
  };
  await f.flow.beginSplit();
  const visit = f.flow.getSnapshot().visit!;
  const cancelling = f.flow.cancelVisit(visit);
  const prepared = f.prepareTest(request);
  preparing.resolve({ kind: "ready", prepared });
  await cancelling;
  expect(f.disposed).toEqual([prepared.handleId]);
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.flow.getSnapshot().visit).toBeNull();
});

test("Split provider refusal ends its singleton visit and retains actual diagnostic without Details", async () => {
  const f = await createTestFlow();
  f.runtime.prepare = async () => ({
    kind: "refused",
    reason: "Cannot split",
    providerText: "native reason",
  });
  await f.flow.beginSplit();
  await tickTestFlow();
  expect(f.flow.getSnapshot()).toMatchObject({
    phase: "result",
    visit: null,
    reason: "Cannot split",
  });
  expect(abandonDockLayout(f.flow, f.frame()).lines.join("\n")).toContain("native reason");
});

/** Supply observed Split focus independently of the provider's pure verdict tests. */
function createTestSplitFocusResult(target = "C"): ExtensionVcsMutationResult {
  return {
    kind: "ran",
    process: {
      started: true,
      exitCode: 0,
      signal: null,
      wasInterrupted: false,
      terminal: "handed-over",
      terminalRestored: true,
      text: "not captured",
    },
    change: { kind: "read", value: { revisions: [], bookmarks: [], operations: [] } },
    verdict: {
      outcome: "completed",
      headline: "Revision split",
      notes: [],
      warnings: [],
      named: [],
      selectAfter: { revisionId: target },
    },
    isWorkingCopyStale: false,
  };
}

test("Split successful refresh selects first and closing its result cannot Apply again", async () => {
  const f = await createTestFlow();
  let applied = 0;
  f.runtime.apply = async () => {
    applied++;
    return createTestSplitFocusResult();
  };
  await f.flow.beginSplit();
  await tickTestFlow();
  const s = f.flow.getSnapshot();
  f.flow.apply(s.visit!, s.attempt);
  f.flow.apply(s.visit!, s.attempt);
  await tickTestFlow();
  expect(applied).toBe(1);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("C");
  expect(f.flow.getSnapshot().operation).toBe("split");
  expect(abandonDockLayout(f.flow, f.frame()).actions.map((action) => action.id)).toEqual([
    "cancel",
  ]);
  f.flow.closeResult();
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", result: null, prepared: null });
  expect("openResult" in f.flow).toBe(false);
  f.flow.apply(s.visit!, s.attempt);
  expect(applied).toBe(1);
});

test("a cancelled Squash visit cannot reopen a closed Split result", async () => {
  const f = await createTestFlow();
  f.runtime.apply = async () => createTestSplitFocusResult();
  await f.flow.beginSplit();
  await tickTestFlow();
  const s = f.flow.getSnapshot();
  f.flow.apply(s.visit!, s.attempt);
  await tickTestFlow();
  f.flow.closeResult();
  await f.flow.beginSources("squash");
  await f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", result: null, prepared: null });
  expect("openResult" in f.flow).toBe(false);
});

for (const target of ["C", "outside"])
  for (const closeBeforeRetry of [false, true])
    test(`Split recovery refresh applies exact first hint or retains outside-view notice (${target}, close ${closeBeforeRetry})`, async () => {
      const f = await createTestFlow();
      let applied = 0;
      f.runtime.apply = async () => {
        applied++;
        return createTestSplitFocusResult(target);
      };
      const original = f.controller.refreshAfterMutation.bind(f.controller);
      let refreshes = 0;
      f.controller.refreshAfterMutation = async (...args) =>
        ++refreshes === 1 ? false : original(...args);
      await f.flow.beginSplit();
      await tickTestFlow();
      const s = f.flow.getSnapshot();
      f.flow.apply(s.visit!, s.attempt);
      await tickTestFlow();
      expect(f.flow.getSnapshot().refreshFailed).toBe(true);
      if (closeBeforeRetry) {
        f.flow.closeResult();
        expect(f.flow.getSnapshot()).toMatchObject({
          phase: "idle",
          result: null,
          prepared: null,
          request: null,
          sources: [],
        });
        expect(await f.flow.beginSplit()).toBe(false);
      }
      await f.flow.retryRefresh();
      expect(f.flow.getSnapshot().refreshFailed).toBe(false);
      expect(applied).toBe(1);
      if (target === "C") expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("C");
      else if (closeBeforeRetry)
        expect(f.controller.getSnapshot().notice).toContain("outside this history view");
      else {
        expect(abandonDockLayout(f.flow, f.frame()).lines.join("\n")).toContain(
          "first part is outside",
        );
        f.flow.closeResult();
        expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", result: null, prepared: null });
      }
    });

test("R opens destination directly on single selected mark or highlight with source caption", async () => {
  const f = await createTestFlow();
  expect(await f.flow.beginSources("rebase")).toBe(true);
  expect(f.flow.getSnapshot().phase).toBe("destination");
  expect(f.flow.getSnapshot().sources.map((s) => s.revisionId)).toEqual(["A"]);
  expect(f.flow.indicator("A")).toBe("✓");
});

test("R takes every marked revision, topmost first, and refuses one of them as the destination", async () => {
  const f = await createTestFlow();
  await f.controller.select(2, 20);
  f.controller.toggleMark(2);
  f.controller.toggleMark(0);
  expect(await f.flow.beginSources("rebase")).toBe(true);
  expect(f.flow.getSnapshot().sources.map((source) => source.revisionId)).toEqual(["A", "C"]);
  expect(["A", "B", "C"].map((id) => f.flow.indicator(id))).toEqual(["✓", " ", "✓"]);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("A");
  for (const index of [0, 2])
    expect(f.flow.destinationRefusal(f.controller.getSnapshot().rows[index]!.commit)).toBe(
      "This revision moves too. Pick another one as the destination.",
    );
  await f.controller.select(1, 20);
  for (let turn = 0; turn < 20 && !f.flow.rebaseDestinationReady(); turn += 1) await tickTestFlow();
  expect(f.flow.rebaseDestinationReady()).toBe(true);
  expect(f.flow.getSnapshot().request).toMatchObject({
    kind: "rebase",
    sources: [{ revisionId: "A" }, { revisionId: "C" }],
    destination: { revisionId: "B" },
  });
});

/** Open Rebase of `marked` on the stack B1 ← H (not loaded) ← T, with `X` beside it, for `s`. */
async function openStackTest(
  marked: string[],
  {
    refuse = false,
    /** Rows that are another version of the named revision, which makes both divergent. */
    twins = {} as Record<string, string>,
    /** New versions since the rows were read; the working copy `child` has one unless told otherwise. */
    versions = { child: "child-recorded" } as Record<string, string>,
  } = {},
) {
  const identity = (id: string) => ({
    logicalId: `change-${twins[id] ?? id}`,
    isDivergent: id in twins || Object.values(twins).includes(id),
  });
  const commit = (id: string, parents: string[]): ExtensionVcsHistoryCommit => ({
    revisionId: id,
    ...identity(id),
    displayId: id,
    subject: id,
    parentRevisionIds: parents,
    authorName: "Test",
    authoredAt: "2026-12-29T00:00:00Z",
    decorations: [],
  });
  const commits = [
    commit("top", ["hidden"]),
    commit("child", ["low"]),
    commit("low", ["base"]),
    commit("X", ["base"]),
    commit("base", []),
  ];
  const f = await createTestFlow(() => commits, undefined, undefined, {
    availability: async () => ({
      kind: "supported",
      kinds: ["rebase"],
      rebaseScopes: ["descendants"],
      providerVersion: "test",
    }),
  });
  const requests: ExtensionVcsMutationRequest[] = [];
  f.runtime.prepare = async (request) => {
    requests.push(request);
    const prepared = f.prepareTest(request);
    if (request.kind === "rebase" && request.scope) {
      const like = prepared.facts.revisions[0]!;
      prepared.facts.moved = ["top", "hidden", "child", "low"].map((id) => ({
        ...like,
        ...identity(id),
        revisionId: versions[id] ?? id,
      }));
    }
    return refuse
      ? { kind: "refused", reason: "JJ refused this rebase.", facts: prepared.facts }
      : { kind: "ready", prepared };
  };
  const rowOf = (id: string) =>
    f.controller.getSnapshot().rows.findIndex((row) => row.commit.revisionId === id);
  for (const id of marked) f.controller.toggleMark(rowOf(id));
  expect(await f.flow.beginSources("rebase")).toBe(true);
  const settle = async () => {
    for (let turn = 0; turn < 10; turn += 1) await tickTestFlow();
  };
  const go = async (id: string) => {
    await f.controller.select(rowOf(id), 20);
    await settle();
  };
  const press = async (name: string) => {
    f.flow.handleKey({ name } as KeyEvent, f.frame());
    await settle();
  };
  const dock = () => {
    const layout = rebaseDockLayout(f.flow, f.frame());
    return { lines: layout.lines, keys: layout.placementRows.flat().map(({ label }) => label) };
  };
  /** Answer Enter with a fresh check instead of a run, as when history changed in between. */
  const changeBeforeRun = () => {
    const { request } = f.flow.getSnapshot().prepared!;
    if (request.kind !== "rebase") throw new Error("Expected a Rebase");
    const [low] = request.sources;
    f.runtime.apply = async (id) => {
      f.applied.push(id);
      return {
        kind: "not-run",
        reason: "changed",
        detail: "History changed",
        revisions: [],
        refreshed: await f.runtime.prepare(
          { ...request, sources: [{ ...low, revisionId: versions.low ?? low.revisionId }] },
          new AbortController().signal,
        ),
      };
    };
  };
  return { ...f, requests, versions, settle, go, press, dock, changeBeforeRun };
}

test("s takes what sits on the source along, and s again leaves it", async () => {
  const f = await openStackTest(["low"]);
  await f.go("X");
  expect(f.requests.at(-1)).not.toHaveProperty("scope");
  expect(f.dock().keys).toEqual(["[Onto]", "After", "Before", "With descendants"]);
  expect(f.flow.movedRevisions().ids).toEqual(["low"]);

  await f.press("s");
  expect(f.requests.at(-1)).toMatchObject({
    scope: "descendants",
    sources: [{ revisionId: "low" }],
  });
  expect(f.dock().keys.at(-1)).toBe("[With descendants]");
  // The preview's list brings the row above the hidden one, and `child` by its change id.
  expect(f.flow.movedRevisions()).toMatchObject({
    ids: ["top", "hidden", "child", "low"],
    hidden: 1,
  });
  expect(f.dock().lines).toContain("4 revisions will move, 1 of them not in this view.");
  expect(f.flow.rebaseDestinationReady()).toBe(true);

  await f.press("s");
  expect(f.requests.at(-1)).not.toHaveProperty("scope");
  expect(f.flow.movedRevisions().ids).toEqual(["low"]);
  expect(f.dock().lines.join()).not.toContain("not in this view");
});

const UNLISTED = "Hunk could not read everything that moves with this rebase.";
const OUTDATED =
  "A revision on top changed after history was loaded. Refresh history, then try again.";

test.each([
  ["no list", undefined],
  ["an empty list", []],
  ["a list without a source", ["top", "child"]],
])("a provider that offers descendants but answers %s gets no Enter", async (_name, listed) => {
  const f = await openStackTest(["low"]);
  await f.go("X");
  const prepare = f.runtime.prepare;
  const unlisted: string[] = [];
  const prepareUnlisted: typeof prepare = async (request) => {
    const prepared = f.prepareTest(request);
    unlisted.push(prepared.handleId);
    const [like] = prepared.facts.revisions;
    prepared.facts.moved = listed?.map((id) => ({
      ...like!,
      revisionId: id,
      logicalId: `change-${id}`,
    }));
    return { kind: "ready", prepared };
  };
  f.runtime.prepare = prepareUnlisted;
  await f.press("s");
  expect(f.dock().lines).toContain(UNLISTED);
  expect(f.flow.rebaseDestinationReady()).toBe(false);
  expect(f.flow.movedRevisions().ids).toEqual(["low", "child"]);
  await f.press("enter");
  expect(f.applied).toEqual([]);
  expect(f.flow.getSnapshot().prepared).toBeNull();

  await f.press("s");
  expect(f.flow.rebaseDestinationReady()).toBe(true);

  // The same answer after Enter keeps its reason, because there is no preview to press Enter on.
  f.runtime.prepare = prepare;
  await f.press("s");
  expect(f.flow.rebaseDestinationReady()).toBe(true);
  f.runtime.prepare = prepareUnlisted;
  f.changeBeforeRun();
  await f.press("enter");
  expect(f.applied).toHaveLength(1);
  expect(f.flow.getSnapshot()).toMatchObject({ reason: UNLISTED, prepared: null });
  expect(f.disposed).toEqual(expect.arrayContaining(unlisted));
});

for (const row of ["child", "top"])
  test.each([
    ["another command records the working copy", { low: "low-2", hidden: "hidden-2" }],
    ["another program rewrites it", {}],
  ])(`divergent ${row} on top is out of date when %s before Enter`, async (_name, below) => {
    const f = await openStackTest(["low"], { twins: { X: row }, versions: {} });
    await f.go("base");
    await f.press("s");
    expect(f.flow.rebaseDestinationReady()).toBe(true);
    expect(f.flow.movedRevisions()).toMatchObject({ hidden: 1 });

    Object.assign(f.versions, below, { [row]: `${row}-2` });
    f.changeBeforeRun();
    await f.press("enter");
    expect(f.flow.getSnapshot()).toMatchObject({ reason: OUTDATED, prepared: null });
    expect(f.flow.rebaseDestinationReady()).toBe(false);
    expect(f.disposed).toHaveLength(f.requests.length);
    // The rows keep their marks, and asking again doesn't get past it.
    for (let turn = 0; turn < 2; turn += 1) {
      expect(f.flow.movedRevisions()).toMatchObject({
        ids: ["top", "hidden", "child", "low"],
        hidden: 1,
      });
      await f.press("enter");
      expect(f.flow.getSnapshot()).toMatchObject({ reason: OUTDATED, prepared: null });
    }
    expect(f.applied).toHaveLength(1);
  });

for (const twin of ["X", "top"])
  test(`a hidden version on top is fine when its other version is loaded as ${twin}`, async () => {
    const f = await openStackTest(["low"], { twins: { [twin]: "hidden" } });
    await f.go("base");
    await f.press("s");
    expect(f.flow.rebaseDestinationReady()).toBe(true);
    expect(f.flow.movedRevisions()).toMatchObject({
      ids: ["top", "hidden", "child", "low"],
      hidden: 1,
    });
  });

test("one that comes along is refused as the destination, and the list outlives the preview", async () => {
  const f = await openStackTest(["low"]);
  await f.go("X");
  await f.press("s");
  for (const id of ["top", "child", "low"]) {
    await f.go(id);
    expect(f.dock().lines).toEqual([
      "This revision moves too. Pick another one as the destination.",
    ]);
    expect(f.flow.rebaseDestinationReady()).toBe(false);
  }
  await f.press("s");
  await f.go("child");
  expect(f.flow.rebaseDestinationReady()).toBe(true);
});

test("a refused preview still tells which rows move", async () => {
  const f = await openStackTest(["low"], { refuse: true });
  await f.press("s");
  // On the source itself nothing was asked yet, so only the loaded rows tell.
  expect(f.flow.movedRevisions().ids).toEqual(["low", "child"]);
  await f.go("X");
  expect(f.flow.movedRevisions().ids).toContain("top");
  // Retry asks for the refused request again, so it needs the same choice.
  expect(f.flow.rebasePreviewRetryable()).toBe(true);
  f.flow["publish"]({ withDescendants: false });
  expect(f.flow.rebasePreviewRetryable()).toBe(false);
});

test("the caption names only the lowest of the marked revisions with descendants", async () => {
  const f = await openStackTest(["child", "low"]);
  await f.go("X");
  const lowest = () => f.flow.movedRevisions().lowest.map((source) => source.revisionId);
  expect(lowest()).toEqual(["child", "low"]);
  await f.press("s");
  expect(lowest()).toEqual(["low"]);
});

test("s in the same burst as a placement key keeps both, and Esc turns it off", async () => {
  const f = await openStackTest(["low"]);
  await f.go("X");
  f.flow.handleKey({ name: "a", sequence: "A", shift: true } as KeyEvent, f.frame());
  f.flow.handleKey({ name: "s" } as KeyEvent, f.frame());
  await f.settle();
  expect(f.flow.getSnapshot().prepared?.request).toMatchObject({
    placement: "after",
    scope: "descendants",
  });
  await f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  expect(await f.flow.beginSources("rebase")).toBe(true);
  expect(f.flow.getSnapshot()).toMatchObject({ withDescendants: false, moved: null });
});

test("R takes every row of a range, and Esc gives the range back", async () => {
  const f = await createTestFlow();
  await f.controller.select(2, 20);
  await f.controller.select(0, 20, { extend: true });
  expect(await f.flow.beginSources("rebase")).toBe(true);
  expect(f.flow.getSnapshot().sources.map((source) => source.revisionId)).toEqual(["A", "B", "C"]);
  // The rows say what moves from here on, not the range.
  expect(f.controller.getSnapshot().selectionAnchor).toBeNull();
  await f.flow.cancelVisit(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
  expect(f.controller.getSnapshot()).toMatchObject({ selected: 0, selectionAnchor: 2 });
});

test("marks and a range at once refuse and say which key clears which", async () => {
  const f = await createTestFlow();
  f.controller.toggleMark(0);
  await f.controller.select(2, 20, { extend: true });
  expect(await f.flow.beginSources("rebase")).toBe(false);
  expect(f.flow.getSnapshot().phase).toBe("result");
  expect(f.flow.getSnapshot().reason).toBe("Clear the marks with M or the range with Esc first.");
  expect(f.controller.getSnapshot().selectionAnchor).not.toBeNull();
  expect(f.applied).toEqual([]);
});

for (const emptied of [false, true])
  test(`e and s do nothing during Rebase${emptied ? ", even when the source empties," : ""} and Enter passes no --skip-emptied`, async () => {
    const f = await createTestFlow(undefined, undefined, undefined, { emptied });
    await f.readyRebase();
    const before = f.flow.getSnapshot();
    const lines = () => {
      const layout = rebaseDockLayout(f.flow, f.frame());
      return [
        ...layout.lines,
        ...[...layout.actionRows, ...layout.placementRows].flat().map((a) => a.label),
      ].join("\n");
    };
    expect(lines()).not.toContain("descendants");
    expect(lines()).not.toMatch(/leave history|Keep it in history|abandon if empty/);
    if (emptied) expect(lines()).toContain("A will become empty and will stay in history.");
    // `e` and `i` are consumed so ordinary history's refusals can't fire. This provider can't move
    // descendants, so `s` isn't a Rebase key here.
    for (const name of ["e", "i"])
      expect(f.flow.handleKey({ name } as KeyEvent, f.frame())).toBe(true);
    for (const name of ["e", "i", "s"]) {
      f.flow.handleKey({ name } as KeyEvent, f.frame());
      await tickTestFlow();
      expect(f.flow.getSnapshot().attempt).toBe(before.attempt);
      expect(f.flow.getSnapshot().prepared).toBe(before.prepared);
    }
    // The request names only the move: no empty policy reaches JJ.
    expect(Object.keys(before.prepared!.request).sort()).toEqual([
      "destination",
      "kind",
      "placement",
      "sources",
    ]);
    f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
    await tickTestFlow();
    await tickTestFlow();
    expect(f.applied).toEqual([before.prepared!.handleId]);
  });

test("custom confirmation cancel retains sources and tracked disposal blocks shutdown", async () => {
  const f = await createTestFlow();
  await f.confirmCustom();
  const s = f.flow.getSnapshot();
  const disposal = deferredTestFlow<void>();
  f.runtime.dispose = async () => disposal.promise;
  const cancelled = f.flow.cancelConfirmation(s.visit!, s.attempt);
  expect(f.flow.getSnapshot().phase).toBe("preparing");
  expect(f.flow.getSnapshot().prepared).toBeNull();
  await f.flow.cancelConfirmation(s.visit!, f.flow.getSnapshot().attempt);
  let stopped = false;
  const shutdown = f.flow.shutdown().then(() => {
    stopped = true;
  });
  await tickTestFlow();
  expect(stopped).toBe(false);
  disposal.resolve();
  await cancelled;
  await shutdown;
  expect(f.controller.getSnapshot().marks).toHaveLength(0);
});
test("custom confirmation cancel returns to destination on the same source tuple", async () => {
  const f = await createTestFlow();
  await f.confirmCustom();
  const s = f.flow.getSnapshot();
  await f.flow.cancelConfirmation(s.visit!, s.attempt);
  expect(f.flow.getSnapshot().phase).toBe("destination");
  expect(f.flow.getSnapshot().visit).toBe(s.visit);
  expect(f.flow.indicator("A")).toBe("✓");
  expect(f.disposed).toEqual([s.prepared!.handleId]);
});
test("terminal cancel disposes a late ready preparation before ending", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("squash");
  const visit = f.flow.getSnapshot().visit!;
  await f.controller.select(1, 20);
  const pending = deferredTestFlow<ExtensionVcsMutationPreparation>();
  f.runtime.prepare = async () => pending.promise;
  f.flow.previewDestination(visit);
  await tickTestFlow();
  const request = f.flow.getSnapshot().request!;
  let ended = false;
  const cancellation = f.flow.cancelVisit(visit).then(() => {
    ended = true;
  });
  await tickTestFlow();
  expect(ended).toBe(false);
  const prepared = f.prepareTest(request);
  pending.resolve({ kind: "ready", prepared });
  await cancellation;
  expect(f.disposed).toContain(prepared.handleId);
  expect(f.flow.getSnapshot().visit).toBeNull();
  expect(f.controller.getSnapshot().marks).toHaveLength(0);
});
test("changed inline preview requires a fresh Enter and rejects an old Apply closure", async () => {
  const f = await createTestFlow();
  await f.readyRebase();
  const s = f.flow.getSnapshot();
  const refreshed = f.prepareTest(s.prepared!.request);
  f.runtime.apply = async (id) => {
    f.applied.push(id);
    return {
      kind: "not-run",
      reason: "changed",
      detail: "Repository changed",
      revisions: [],
      refreshed: { kind: "ready", prepared: refreshed },
    };
  };
  f.flow.apply(s.visit!, s.attempt);
  await tickTestFlow();
  expect(f.flow.getSnapshot().attempt).not.toBe(s.attempt);
  f.flow.apply(s.visit!, s.attempt);
  await tickTestFlow();
  expect(f.applied).toEqual([s.prepared!.handleId]);
  expect(f.flow.getSnapshot().prepared?.handleId).toBe(refreshed.handleId);
  expect(f.flow.indicator("A")).toBe("✓");
  expect(f.flow.getSnapshot().phase).toBe("destination");
  expect(f.flow.getSnapshot().details).toBe(false);
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.applied).toEqual([s.prepared!.handleId, refreshed.handleId]);
});
test("tiny layout rejects keyboard and retained Rebase action; resize never queues execution", async () => {
  const f = await createTestFlow();
  await f.readyRebase();
  const ready = rebaseDockLayout(f.flow, f.frame())
    .actionRows.flat()
    .find((a) => a.id === "rebase")!;
  expect(ready).toBeDefined();
  f.flow.handleKey({ name: "tab" } as KeyEvent, f.frame(28, 7));
  f.flow.handleKey({ name: "return" } as KeyEvent, f.frame(28, 7));
  ready.run();
  await tickTestFlow();
  expect(f.applied).toEqual([]);
  expect(
    rebaseDockLayout(f.flow, f.frame(28, 7))
      .actionRows.flat()
      .map((a) => a.id),
  ).toEqual(["cancel"]);
  f.flow.handleKey({ name: "tab" } as KeyEvent, f.frame());
  expect(f.applied).toEqual([]);
  f.flow.handleKey({ name: "return" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.applied).toHaveLength(1);
});
test("a copy click leaves the highlight alone while a built-in operation is open, not in history, a result or an extension mode", async () => {
  const f = await createTestFlow();
  const preparing: Array<{
    request: ExtensionVcsMutationRequest;
    settle: ReturnType<typeof deferredTestFlow<ExtensionVcsMutationPreparation>>;
  }> = [];
  f.runtime.prepare = (request) => {
    const settle = deferredTestFlow<ExtensionVcsMutationPreparation>();
    preparing.push({ request, settle });
    return settle.promise;
  };
  const applying = deferredTestFlow<ExtensionVcsMutationResult>();
  f.runtime.apply = (id) => {
    f.applied.push(id);
    return applying.promise;
  };
  expect(f.flow.copyLeavesHighlight()).toBe(false);
  expect(await f.flow.beginSources("rebase")).toBe(true);
  expect(f.flow.getSnapshot().phase).toBe("destination");
  expect(f.flow.copyLeavesHighlight()).toBe(true);
  // Moving the highlight starts a preparation the provider holds.
  await f.controller.select(1, 20);
  await settleTestProgress();
  expect(preparing).toHaveLength(1);
  expect(f.flow.getSnapshot().phase).toBe("preparing");
  expect(f.flow.copyLeavesHighlight()).toBe(true);
  preparing[0]!.settle.resolve({ kind: "ready", prepared: f.prepareTest(preparing[0]!.request) });
  for (let i = 0; i < 30 && !f.flow.rebaseDestinationReady(); i++) await tickTestFlow();
  expect(f.flow.rebaseDestinationReady()).toBe(true);
  const s = f.flow.getSnapshot();
  f.flow.apply(s.visit!, s.attempt);
  await settleTestProgress();
  expect(f.flow.getSnapshot().phase).toBe("applying");
  expect(f.flow.copyLeavesHighlight()).toBe(true);
  applying.resolve({ kind: "not-run", reason: "start-failed", text: "Test command did not start" });
  for (let i = 0; i < 30 && f.flow.getSnapshot().phase !== "result"; i++) await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("result");
  expect(f.flow.copyLeavesHighlight()).toBe(false);
  f.flow.closeResult();
  f.runtime.prepare = async (request) => ({ kind: "ready", prepared: f.prepareTest(request) });
  await f.controller.select(0, 20);
  // Squash's Into choice and Abandon's target follow the highlight too.
  await f.flow.beginSources("squash");
  expect(f.flow.getSnapshot().phase).toBe("destination");
  expect(f.flow.copyLeavesHighlight()).toBe(true);
  await f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  await tickTestFlow();
  expect(f.flow.copyLeavesHighlight()).toBe(false);
  await confirmAbandonTest(f);
  expect(f.flow.copyLeavesHighlight()).toBe(true);
  await f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  await tickTestFlow();
  expect(await f.flow.beginSources("rebase")).toBe(true);
  expect(f.flow.copyLeavesHighlight()).toBe(true);
  // An extension's own mode keeps its select-then-copy.
  f.flow.openModal(testCustomModal());
  expect(f.flow.getSnapshot().phase).toBe("destination");
  expect(f.flow.copyLeavesHighlight()).toBe(false);
});

test("the wheel's Rebase pin gate follows the body and focused entry heights, and a view it can't keep rejoins", async () => {
  const f = await createTestFlow();
  f.runtime.prepare = async (request) => {
    const prepared = f.prepareTest(request);
    prepared.projection.notes = ["Material note one", "Material note two"];
    return { kind: "ready", prepared };
  };
  await f.readyRebase();
  const frame = (historyBodyRows: number, historyEntryRows = 2) => ({
    ...f.frame(80, 24),
    historyBodyRows,
    historyEntryRows,
    historyDetached: true,
    revisionInView: () => false,
  });
  // Placements, actions, the two-row pin and a two-line message budget need six dock rows
  // beside the focused entry, so a taller focused entry moves the threshold with it.
  expect([7, 8].map((body) => rebaseWheelPinFits(f.flow, frame(body)))).toEqual([false, true]);
  expect([8, 9].map((body) => rebaseWheelPinFits(f.flow, frame(body, 3)))).toEqual([false, true]);
  expect(rebaseWheelIgnored(f.flow, frame(8, 3))).toBe(true);
  // Where the pin fits, the wheel works as before: rows reserved at once, the pin paints out of
  // view, and Rebase stays ready.
  expect(rebaseWheelIgnored(f.flow, frame(8))).toBe(false);
  const roomy = rebaseDockLayout(f.flow, frame(8));
  expect(roomy.pinnedRows).toBe(2);
  expect(roomy.tooSmall).toBe(false);
  expect(roomy.pinned?.revisionId).toBe("B");
  expect(roomy.actionRows.flat().map((a) => a.id)).toContain("rebase");
  // A view scrolled away while the pin fit can't stay once the gate says no: the layout pass
  // rejoins it to the highlight, without counting as the user's navigation.
  expect(f.controller.scrollView(3, 2)).toBe(true);
  expect(f.controller.getSnapshot().detachedView).not.toBeNull();
  let reports = 0;
  f.controller.userNavigationListener = () => {
    reports += 1;
  };
  expect(f.controller.rejoinSelection(2)).toBe(true);
  expect(f.controller.getSnapshot().detachedView ?? null).toBeNull();
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("B");
  expect(f.controller.planViewport(2).selectedRowOffset).not.toBeNull();
  expect(reports).toBe(0);
  expect(f.flow.rebaseDestinationReady()).toBe(true);
  // Outside a Rebase destination step the view may always stay scrolled.
  await f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  await tickTestFlow();
  expect(rebaseWheelIgnored(f.flow, frame(7))).toBe(false);
});

test("at Squash's smallest size the Into reservation leaves readiness alone", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("squash");
  await f.controller.select(1, 20);
  for (let i = 0; i < 30 && !f.flow.squashDestinationReady(); i++) await tickTestFlow();
  const frame = (historyDetached: boolean) => ({
    ...f.frame(28, 14),
    historyDetached,
    revisionInView: () => false,
  });
  const following = squashDockLayout(f.flow, frame(false));
  const scrolled = squashDockLayout(f.flow, frame(true));
  expect(following.tooSmall).toBe(false);
  expect(scrolled.intoReserved).toBe(true);
  expect(scrolled.intoPin?.revisionId).toBe("B");
  expect(scrolled.tooSmall).toBe(false);
  expect(scrolled.actions.map((a) => a.id)).toEqual(following.actions.map((a) => a.id));
  expect(scrolled.actions.map((a) => a.id)).toContain("squash");
  // One row smaller is below Squash's floor whether or not history is scrolled.
  expect(squashDockLayout(f.flow, { ...frame(true), terminalHeight: 13 }).tooSmall).toBe(true);
});

test("no pin shows while Rebase or Squash is still being admitted, before its sources are known", async () => {
  const f = await createTestFlow();
  const frame = () => ({ ...f.frame(), historyDetached: true, revisionInView: () => false });
  for (const operation of ["rebase", "squash"] as const) {
    const gate = deferredTestFlow<Awaited<ReturnType<HistoryMutationRuntime["availability"]>>>();
    f.runtime.availability = () => gate.promise;
    const entry = f.flow.beginSources(operation);
    await tickTestFlow();
    // R/S on an off-view highlight: the highlight is the source, not yet published as one.
    expect(f.flow.getSnapshot().phase).toBe("preparing");
    expect(f.flow.getSnapshot().sources).toEqual([]);
    if (operation === "rebase") {
      expect(rebaseDockLayout(f.flow, frame()).pinned).toBeNull();
      expect(rebaseDockLayout(f.flow, frame()).pinnedRows).toBe(0);
    } else {
      expect(squashDockLayout(f.flow, frame()).intoReserved).toBe(false);
      expect(squashDockLayout(f.flow, frame()).intoPin).toBeNull();
    }
    gate.resolve({ kind: "supported", kinds: [operation], providerVersion: "test" });
    expect(await entry).toBe(true);
    await f.flow.cancelVisit(f.flow.getSnapshot().visit!);
    await tickTestFlow();
  }
});

test("an off-view pin names only a chosen destination, never the source or a refused row", async () => {
  const f = await createTestFlow();
  const frame = () => ({ ...f.frame(), historyDetached: true, revisionInView: () => false });
  await f.flow.beginSources("rebase");
  // The highlight still sits on the source: Rebase pins nothing and reserves nothing.
  expect(f.flow.getSnapshot().sources[0]?.revisionId).toBe(
    f.controller.getSelectedRow()?.commit.revisionId,
  );
  const onSource = rebaseDockLayout(f.flow, frame());
  expect(onSource.pinned).toBeNull();
  expect(onSource.pinnedRows).toBe(0);
  expect(destinationLayout(f.flow, frame()).contextLines.join("\n")).not.toContain(
    "Destination (not in view)",
  );
  await f.controller.select(1, 20);
  for (let i = 0; i < 30 && !f.flow.getSnapshot().prepared; i++) await tickTestFlow();
  expect(rebaseDockLayout(f.flow, frame()).pinned?.revisionId).toBe("B");
  // A refused row that isn't the source (immutable, with Before placement) gets no pin either.
  f.controller.getSnapshot().rows[2]!.commit.isImmutable = true;
  const { visit, attempt } = f.flow.getSnapshot();
  f.flow.choosePlacement(visit!, "before", attempt);
  for (let i = 0; i < 30 && f.flow.getSnapshot().placement !== "before"; i++) await tickTestFlow();
  expect(f.flow.getSnapshot().placement).toBe("before");
  await f.controller.select(2, 20);
  await tickTestFlow();
  expect(f.flow.destinationRefusal(f.controller.getSelectedRow()!.commit)).toContain("immutable");
  expect(rebaseDockLayout(f.flow, frame()).pinned).toBeNull();
  expect(rebaseDockLayout(f.flow, frame()).pinnedRows).toBe(0);
  await f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  await tickTestFlow();
  // Squash's Into pin follows the same rule.
  await f.controller.select(0, 20);
  await f.flow.beginSources("squash");
  const intoSource = squashDockLayout(f.flow, frame());
  expect(intoSource.intoReserved).toBe(false);
  expect(intoSource.intoPin).toBeNull();
  await f.controller.select(1, 20);
  await tickTestFlow();
  expect(squashDockLayout(f.flow, frame()).intoPin?.revisionId).toBe("B");
});

test.each(["kmpqrstu", "kmpqrstu/12"])(
  "Squash's Into pin shows the whole ID %s at every width",
  (displayId) => {
    // Squash needs 28 columns, which leaves 26 inside the margins.
    for (let width = 26; width <= 60; width += 1) {
      const { label, id, subject } = squashIntoPinText(width, {
        displayId,
        subject: "A destination with a long subject",
      });
      expect(id).toBe(displayId);
      expect(`${label}${id} ⧉${subject}`.length).toBeLessThanOrEqual(width);
      expect(subject).not.toBe(" · …");
    }
    expect(squashIntoPinText(26, { displayId, subject: "s" }).label).toBe("Into: ");
    expect(squashIntoPinText(40, { displayId, subject: "s" }).label).toBe("Into (not in view): ");
    expect(squashIntoPinText(60, { displayId, subject: "" }).subject).toBe("");
  },
);

test("the pinned line splits by the ID it paints, tabs as spaces", async () => {
  const f = await createTestFlow(undefined, {
    expressions: (text) => ({ names: text }),
    query: {
      async open() {
        return {
          read: async () => ({
            commits: [
              {
                revisionId: "outside-commit",
                displayId: "out\tside",
                subject: "Found destination",
                parentRevisionIds: [],
                authorName: "Test",
                authoredAt: "2026-10-23T00:00:00Z",
                decorations: [],
              },
            ],
            done: true,
          }),
          close: async () => {},
        };
      },
      async accept() {
        throw new Error("Find must never accept a query");
      },
    },
  });
  await f.flow.beginSources("rebase");
  const visit = f.flow.getSnapshot().visit!;
  const attempt = f.flow.getSnapshot().attempt;
  f.flow.openDestinationSearch(visit, attempt);
  await tickTestFlow();
  f.flow.editDestinationSearch(visit, attempt, "outside");
  f.flow.submitDestinationSearch(visit, attempt);
  await tickTestFlow();
  f.flow.chooseDestinationSearch(visit, attempt);
  for (let i = 0; i < 30 && !f.flow.rebaseDestinationReady(); i++) await tickTestFlow();
  expect(f.flow.getSnapshot().foundDestination?.displayId).toBe("out\tside");
  // `out side` paints 8 cells; the raw tab measures none, which would keep 38 columns on one line.
  const layout = (width: number) => rebaseDockLayout(f.flow, f.frame(width, 30));
  expect(layout(8 + 29 + 2).splitPinned).toBe(false);
  expect(layout(8 + 29 + 1).splitPinned).toBe(true);
});

test("a retained pinned copy control copies nothing once the attempt or pin changed", async () => {
  const f = await createTestFlow(undefined, {
    expressions: (text) => ({ names: text }),
    query: {
      async open(target) {
        if (target.kind !== "expression") throw new Error("Unexpected launch read");
        return {
          read: async () => ({
            commits: [
              {
                revisionId: "outside-commit",
                displayId: "outside",
                subject: "Found destination",
                parentRevisionIds: [],
                authorName: "Test",
                authoredAt: "2026-10-23T00:00:00Z",
                decorations: [],
              },
            ],
            done: true,
          }),
          close: async () => {},
        };
      },
      async accept() {
        throw new Error("Find must never accept a query");
      },
    },
  });
  const copies: Array<[string, string | undefined]> = [];
  const frame = () => ({
    ...f.frame(),
    copyRevision: (revisionId: string, shownId?: string) => copies.push([revisionId, shownId]),
  });
  /** Retain the pinned line's production copy handler from one render. */
  function pinnedTestCopy(tree: unknown): (() => void) | undefined {
    if (Array.isArray(tree)) return tree.map(pinnedTestCopy).find(Boolean);
    if (!isValidElement<Record<string, unknown>>(tree)) return undefined;
    if (typeof tree.props.onCopy === "function" && tree.props.displayRevision === "outside")
      return tree.props.onCopy as () => void;
    return pinnedTestCopy(tree.props.children);
  }
  await f.flow.beginSources("rebase");
  const visit = f.flow.getSnapshot().visit!;
  const attempt = f.flow.getSnapshot().attempt;
  f.flow.openDestinationSearch(visit, attempt);
  await tickTestFlow();
  f.flow.editDestinationSearch(visit, attempt, "outside");
  f.flow.submitDestinationSearch(visit, attempt);
  await tickTestFlow();
  f.flow.chooseDestinationSearch(visit, attempt);
  for (let i = 0; i < 30 && !f.flow.rebaseDestinationReady(); i++) await tickTestFlow();
  expect(f.flow.getSnapshot().foundDestination?.revisionId).toBe("outside-commit");
  const current = pinnedTestCopy(RebaseInlineView({ flow: f.flow, frame: frame() }));
  current!();
  expect(copies).toEqual([["outside-commit", "outside"]]);
  // A placement change re-prepares the same pinned destination under a new attempt.
  const stale = pinnedTestCopy(RebaseInlineView({ flow: f.flow, frame: frame() }));
  const staleAttempt = f.flow.getSnapshot().attempt;
  f.flow.choosePlacement(visit, "after", staleAttempt);
  for (let i = 0; i < 30 && f.flow.getSnapshot().placement !== "after"; i++) await tickTestFlow();
  for (let i = 0; i < 30 && !f.flow.rebaseDestinationReady(); i++) await tickTestFlow();
  expect(f.flow.getSnapshot().attempt).not.toBe(staleAttempt);
  expect(f.flow.getSnapshot().foundDestination?.revisionId).toBe("outside-commit");
  stale!();
  expect(copies).toHaveLength(1);
  pinnedTestCopy(RebaseInlineView({ flow: f.flow, frame: frame() }))!();
  expect(copies).toHaveLength(2);
  // Ordinary movement replaces the pin; the old control copies nothing.
  const replaced = pinnedTestCopy(RebaseInlineView({ flow: f.flow, frame: frame() }));
  await f.controller.select(1, 20);
  expect(f.flow.getSnapshot().foundDestination).toBeNull();
  replaced!();
  expect(copies).toHaveLength(2);
});

test("one Apply runs once; closing a start failure clears the current result", async () => {
  const f = await createTestFlow();
  await f.readyRebase();
  const s = f.flow.getSnapshot();
  f.flow.apply(s.visit!, s.attempt);
  f.flow.apply(s.visit!, s.attempt);
  await tickTestFlow();
  expect(f.applied).toHaveLength(1);
  expect(f.flow.getSnapshot().phase).toBe("result");
  expect(f.flow.getSnapshot().visit).toBeNull();
  expect(f.controller.getSnapshot().marks).toHaveLength(0);
  f.flow.closeResult();
  expect(f.flow.getSnapshot().result).toBeNull();
});
test("a later cancelled visit restores its invocation after a closed result", async () => {
  const f = await createTestFlow();
  await f.readyRebase();
  const s = f.flow.getSnapshot();
  f.flow.apply(s.visit!, s.attempt);
  await tickTestFlow();
  f.flow.closeResult();
  await f.controller.select(0, 20);
  await f.flow.beginSources("squash");
  await f.controller.select(1, 20);
  await f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  await tickTestFlow();
  expect(f.controller.getSnapshot().selected).toBe(0);
});
test("failed provider preview retains sources and full diagnostics inline without Details", async () => {
  const f = await createTestFlow();
  f.runtime.prepare = async () => ({
    kind: "refused",
    reason: "Native refusal",
    providerText: "JJ full diagnostic\nHint: choose another destination",
  });
  await f.flow.beginSources("rebase");
  await f.controller.select(1, 20);
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("destination");
  const layout = rebaseDockLayout(f.flow, f.frame());
  expect(layout.lines.join("\n")).toContain("Hint: choose another destination");
  expect(layout.actionRows.flat().map((a) => a.id)).toEqual(["retry-preview", "cancel"]);
  expect(layout.actionRows.flat().find((a) => a.id === "retry-preview")?.label).toBe("Retry");
  f.flow.handleKey({ name: "o" } as KeyEvent, f.frame());
  expect(f.flow.getSnapshot().details).toBe(false);
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  expect(f.flow.indicator("A")).toBe("✓");
  expect(f.applied).toHaveLength(0);
});
test("custom old Details and Close callbacks are rejected after a newer visit/result", async () => {
  const f = await createTestFlow();
  await f.confirmCustom();
  const s = f.flow.getSnapshot();
  const view = HistoryOperationView({ flow: f.flow, frame: f.frame() });
  if (!isValidElement<{ actions: ConfirmDialogAction[] }>(view))
    throw new Error("Expected confirmation element");
  const details = view.props.actions.find((action) => action.id === "details")!.run;
  await f.flow.cancelVisit(s.visit!);
  await f.controller.select(0, 20);
  await f.confirmCustom();
  details();
  expect(f.flow.getSnapshot().details).toBe(false);
});
test("aborted Apply retains actual readback and shutdown waits for its settlement", async () => {
  const f = await createTestFlow();
  await f.readyRebase();
  const s = f.flow.getSnapshot();
  const result = deferredTestFlow<ExtensionVcsMutationResult>();
  let signal: AbortSignal | undefined;
  f.runtime.apply = async (_id, nextSignal) => {
    signal = nextSignal;
    return result.promise;
  };
  f.flow.apply(s.visit!, s.attempt);
  let stopped = false;
  const shutdown = f.flow.shutdown().then(() => {
    stopped = true;
  });
  await tickTestFlow();
  expect(signal?.aborted).toBe(true);
  expect(stopped).toBe(false);
  result.resolve({
    kind: "ran",
    process: {
      started: true,
      exitCode: null,
      signal: "SIGTERM",
      wasInterrupted: true,
      terminal: "captured",
      terminalRestored: true,
      text: "Interrupted",
    },
    change: { kind: "unread", reason: "Test readback unavailable" },
    verdict: {
      outcome: "failed",
      headline: "Interrupted after starting",
      notes: [],
      warnings: [],
      named: [],
    },
    isWorkingCopyStale: false,
  });
  await shutdown;
  expect(f.flow.getSnapshot().result?.kind).toBe("ran");
  expect(f.controller.getSnapshot().marks).toHaveLength(0);
});

test("rejected preview disposal reports recovery, never sticks or leaks an unhandled rejection", async () => {
  const f = await createTestFlow();
  await f.readyRebase();
  const s = f.flow.getSnapshot();
  f.runtime.dispose = async () => {
    throw new Error("Test cleanup failure");
  };
  await f.flow.cancelVisit(s.visit!, s.attempt);
  expect(f.flow.getSnapshot().reason).toContain("Could not discard the preview");
  expect(f.flow.getSnapshot().phase).toBe("result");
  expect(f.flow.getSnapshot().visit).toBeNull();
  expect(await f.flow.beginSources("squash")).toBe(false);
  expect(f.flow.repositorySwitchRefusal()).toContain("Could not discard the preview");
  f.runtime.dispose = async (id) => {
    f.disposed.push(id);
  };
  await f.flow.retryRefresh();
  expect(f.flow.getSnapshot().refreshFailed).toBe(false);
  expect(await f.flow.beginSources("squash")).toBe(true);
});
test("rejected re-prepare disposal retains the same sources with a visible reason", async () => {
  const f = await createTestFlow();
  await f.readyRebase();
  const s = f.flow.getSnapshot();
  f.runtime.dispose = async () => {
    throw new Error("Test cleanup failure");
  };
  f.flow.choosePlacement(s.visit!, "after", s.attempt);
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("destination");
  expect(f.flow.getSnapshot().reason).toContain("Could not discard");
  expect(f.flow.indicator("A")).toBe("✓");
  f.runtime.dispose = async () => {};
});

test("immutable source refuses rebase admission directly", async () => {
  const f = await createTestFlow();
  f.controller.getSnapshot().rows[0]!.commit.isImmutable = true;
  expect(await f.flow.beginSources("rebase")).toBe(false);
  expect(f.flow.getSnapshot().phase).toBe("result");
  expect(f.flow.getSnapshot().reason).toBe("This revision is immutable.");
});

/** Wait for automatic inline preparation rather than assuming one event-loop tick. */
async function readySquashTest(f: Awaited<ReturnType<typeof createTestFlow>>) {
  for (let i = 0; i < 30 && !f.flow.squashDestinationReady(); i++) await tickTestFlow();
  expect(f.flow.squashDestinationReady()).toBe(true);
}
test("Squash prepares in the graph and Enter executes once without a confirmation modal", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("squash");
  const visit = f.flow.getSnapshot().visit!;
  await f.controller.select(1, 20);
  await readySquashTest(f);
  expect(f.flow.getSnapshot().phase).toBe("destination");
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  f.flow.previewDestination(visit);
  f.flow.previewDestination(visit);
  for (let i = 0; i < 10; i++) await tickTestFlow();
  expect(f.applied).toHaveLength(1);
  expect(f.flow.getSnapshot().phase).toBe("result");
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  expect(f.controller.getSnapshot().marks).toHaveLength(0);
});
test("Squash disposes an obsolete candidate preview and never enables its handle", async () => {
  const f = await createTestFlow();
  const pending = deferredTestFlow<ExtensionVcsMutationPreparation>();
  let stale: ExtensionVcsMutationPrepared | undefined;
  f.runtime.prepare = async (request) => {
    if (request.kind === "squash" && request.destination.revisionId === "B") {
      stale = f.prepareTest(request);
      return pending.promise;
    }
    return { kind: "ready", prepared: f.prepareTest(request) };
  };
  await f.flow.beginSources("squash");
  await f.controller.select(1, 20);
  for (let i = 0; i < 5 && !stale; i++) await tickTestFlow();
  expect(stale).toBeDefined();
  await f.controller.select(2, 20);
  expect(f.flow.squashDestinationReady()).toBe(false);
  pending.resolve({ kind: "ready", prepared: stale! });
  await readySquashTest(f);
  expect(f.disposed).toContain(stale!.handleId);
  const prepared = f.flow.getSnapshot().prepared!;
  expect(prepared.request.kind).toBe("squash");
  if (prepared.request.kind === "squash") expect(prepared.request.destination.revisionId).toBe("C");
  expect(f.applied).toHaveLength(0);
});
test("Squash rejects routine Details and a changed final preview requires a fresh Enter", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("squash");
  const visit = f.flow.getSnapshot().visit!;
  await f.controller.select(1, 20);
  await readySquashTest(f);
  const first = f.flow.getSnapshot();
  f.flow.updateView({ details: true }, first);
  expect(f.flow.getSnapshot().details).toBe(false);
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  expect(f.controller.getSnapshot().marks).toHaveLength(0);
  f.flow.updateView({ details: false });
  f.runtime.apply = async (id) => {
    f.applied.push(id);
    return {
      kind: "not-run",
      reason: "changed",
      detail: "changed",
      revisions: [],
      refreshed: {
        kind: "ready",
        prepared: f.prepareTest(first.prepared!.request),
      },
    };
  };
  f.flow.previewDestination(visit);
  for (let i = 0; i < 8; i++) await tickTestFlow();
  expect(f.applied).toHaveLength(1);
  expect(f.flow.getSnapshot().phase).toBe("destination");
  expect(f.flow.getSnapshot().reason).toContain("press Enter again");
  f.flow.apply(visit, first.attempt);
  expect(f.applied).toHaveLength(1);
  expect(f.flow.getSnapshot().attempt).toBeGreaterThan(first.attempt);
});

/** Drain queued provider/navigation microtasks without advancing the feedback deadline. */
async function settleTestProgress() {
  for (let i = 0; i < 30; i++) {
    await Promise.resolve();
  }
}
/** Keep real operation/controller state and defer only the provider boundary. */
async function createTestPendingSquash() {
  const f = await createTestFlow();
  const pending: Array<{
    request: ExtensionVcsMutationRequest;
    signal?: AbortSignal;
    settle: ReturnType<typeof deferredTestFlow<ExtensionVcsMutationPreparation>>;
  }> = [];
  f.runtime.prepare = (request, signal) => {
    const settle = deferredTestFlow<ExtensionVcsMutationPreparation>();
    pending.push({ request, signal, settle });
    return settle.promise;
  };
  jest.useFakeTimers();
  await f.flow.beginSources("squash");
  await f.controller.select(1, 20);
  await settleTestProgress();
  expect(pending).toHaveLength(1);
  const close = async () => {
    f.runtime.prepare = async (request) => ({ kind: "ready", prepared: f.prepareTest(request) });
    for (const item of pending)
      item.settle.resolve({ kind: "ready", prepared: f.prepareTest(item.request) });
    await settleTestProgress();
    await f.flow.shutdown();
    jest.useRealTimers();
  };
  return { ...f, pending, close, dock: () => squashDockLayout(f.flow, f.frame()) };
}

test("Squash feedback waits400ms while keyboard execution stays blocked", async () => {
  const f = await createTestPendingSquash();
  try {
    expect(f.dock().lines).toEqual([]);
    expect(f.dock().actions.map((a) => a.id)).toEqual(["cancel"]);
    jest.advanceTimersByTime(399);
    expect(f.dock().lines).toEqual([]);
    f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
    expect(f.applied).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(f.dock().lines).toEqual(["Checking squash…"]);
    expect(f.dock().actions.map((a) => a.id)).toEqual(["cancel"]);
    f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
    expect(f.applied).toEqual([]);
    f.pending[0]!.settle.resolve({ kind: "ready", prepared: f.prepareTest(f.pending[0]!.request) });
    await settleTestProgress();
    expect(f.dock().lines).toEqual(["1 revision will be squashed."]);
    expect(f.dock().actions.map((a) => a.id)).toEqual(["squash", "cancel"]);
    jest.advanceTimersByTime(1_000);
    expect(f.flow.getSnapshot().checkingVisible).toBe(false);
    await f.controller.select(2, 20);
    await settleTestProgress();
    expect(f.dock().lines).toEqual([]);
    expect(f.dock().actions.map((a) => a.id)).toEqual(["cancel"]);
  } finally {
    await f.close();
  }
});

for (const outcome of ["ready", "refused", "error"] as const)
  test(`Squash ${outcome} before400ms never leaves delayed feedback`, async () => {
    const f = await createTestPendingSquash();
    try {
      jest.advanceTimersByTime(399);
      const item = f.pending[0]!;
      if (outcome === "error") item.settle.reject(new Error("Preview could not be read."));
      else
        item.settle.resolve(
          outcome === "ready"
            ? {
                kind: "ready",
                prepared: {
                  ...f.prepareTest(item.request),
                  projection: {
                    headline: "Ready",
                    named: [],
                    warnings: [],
                    notes: ["One additional effect."],
                  },
                },
              }
            : { kind: "refused", reason: "Destination is unavailable." },
        );
      await settleTestProgress();
      expect(f.dock().lines.join("\n")).toContain(
        outcome === "ready"
          ? "One additional effect."
          : outcome === "error"
            ? "Preview could not be read."
            : "Destination is unavailable.",
      );
      jest.advanceTimersByTime(2_000);
      expect(f.dock().lines.join("\n")).not.toContain("Checking squash");
      expect(f.flow.getSnapshot().checkingVisible).toBe(false);
    } finally {
      await f.close();
    }
  });

test("destination replacement clears old progress and restarts the full400ms delay", async () => {
  const f = await createTestPendingSquash();
  try {
    jest.advanceTimersByTime(400);
    expect(f.dock().lines).toEqual(["Checking squash…"]);
    await f.controller.select(2, 20);
    expect(f.pending[0]!.signal?.aborted).toBe(true);
    expect(f.dock().lines).toEqual([]);
    jest.advanceTimersByTime(1_000);
    expect(f.dock().lines).toEqual([]);
    const first = f.pending[0]!;
    first.settle.resolve({ kind: "ready", prepared: f.prepareTest(first.request) });
    await settleTestProgress();
    expect(f.pending).toHaveLength(2);
    const second = f.pending[1]!.request;
    if (second.kind !== "squash") throw new Error("Expected the current Squash request");
    expect(second.destination.revisionId).toBe(f.controller.getSelectedRow()!.commit.revisionId);
    expect(f.flow.squashDestinationReady()).toBe(false);
    jest.advanceTimersByTime(399);
    expect(f.dock().lines).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(f.dock().lines).toEqual(["Checking squash…"]);
    expect(f.applied).toEqual([]);
  } finally {
    await f.close();
  }
});

for (const end of ["cancel", "shutdown"] as const)
  test(`${end} removes the pending Squash feedback timer`, async () => {
    const f = await createTestPendingSquash();
    try {
      jest.advanceTimersByTime(399);
      const done =
        end === "cancel" ? f.flow.cancelVisit(f.flow.getSnapshot().visit!) : f.flow.shutdown();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(2_000);
      expect(f.flow.getSnapshot().checkingVisible).toBe(false);
      f.pending[0]!.settle.resolve({
        kind: "ready",
        prepared: f.prepareTest(f.pending[0]!.request),
      });
      await settleTestProgress();
      await done;
      expect(f.flow.getSnapshot().checkingVisible).toBe(false);
    } finally {
      await f.close();
    }
  });

test("Rebase starts preparation immediately and reveals checking only after400ms", async () => {
  const f = await createTestFlow();
  const pending = deferredTestFlow<ExtensionVcsMutationPreparation>();
  let request!: ExtensionVcsMutationRequest;
  f.runtime.prepare = (value) => {
    request = value;
    return pending.promise;
  };
  jest.useFakeTimers();
  try {
    await f.flow.beginSources("rebase");
    await f.controller.select(1, 20);
    await settleTestProgress();
    expect(f.flow.getSnapshot().phase).toBe("preparing");
    expect(request.kind).toBe("rebase");
    expect(jest.getTimerCount()).toBe(1);
    expect(f.flow.getSnapshot().checkingVisible).toBe(false);
    jest.advanceTimersByTime(399);
    expect(f.flow.getSnapshot().checkingVisible).toBe(false);
    jest.advanceTimersByTime(1);
    expect(f.flow.getSnapshot().checkingVisible).toBe(true);
    pending.resolve({ kind: "ready", prepared: f.prepareTest(request) });
    await settleTestProgress();
    expect(f.flow.getSnapshot().phase).toBe("destination");
  } finally {
    if (request) pending.resolve({ kind: "ready", prepared: f.prepareTest(request) });
    await settleTestProgress();
    await f.flow.shutdown();
    jest.useRealTimers();
  }
});

test("Squash captures explicit selection directly, wins a range and preserves intent on cancel", async () => {
  const f = await createTestFlow();
  f.controller.toggleMark(2);
  f.controller.toggleMark(0);
  await f.controller.select(1, 20, { extend: true });
  expect(await f.flow.beginSources("squash")).toBe(true);
  expect(f.flow.getSnapshot().phase).not.toBe("sources");
  expect(f.flow.getSnapshot().sources.map((c) => c.revisionId)).toEqual(["A", "C"]);
  await f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  expect(f.controller.getSnapshot().marks.map((m) => m.mark.revisionId)).toEqual(["C", "A"]);
});

test("primary Squash captures without seeding persistent selection", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("squash");
  expect(f.flow.getSnapshot().sources.map((c) => c.revisionId)).toEqual(["A"]);
  expect(f.controller.getSnapshot().marks).toHaveLength(0);
  expect(f.flow.getSnapshot().phase).toBe("destination");
});

test("selected Into is excluded before singleton provider preparation", async () => {
  const f = await createTestFlow();
  f.controller.toggleMark(0);
  f.controller.toggleMark(1);
  await f.controller.select(1, 20);
  await f.flow.beginSources("squash");
  for (let i = 0; i < 12; i++) await tickTestFlow();
  expect(f.flow.squashDestinationReady()).toBe(true);
  const request = f.flow.getSnapshot().prepared!.request;
  if (request.kind !== "squash") throw new Error("Expected Squash request");
  expect(request.sources.map((r) => r.revisionId)).toEqual(["A"]);
  expect(f.controller.getSnapshot().marks).toHaveLength(2);
});

test("Squash freezes its sources before deferred availability and never follows later focus", async () => {
  const f = await createTestFlow();
  const available = deferredTestFlow<Awaited<ReturnType<HistoryMutationRuntime["availability"]>>>();
  f.runtime.availability = () => available.promise;
  const entering = f.flow.beginSources("squash");
  await tickTestFlow();
  await f.controller.select(2, 20);
  available.resolve({ kind: "supported", kinds: ["squash"], providerVersion: "test" });
  await entering;
  expect(f.flow.getSnapshot().sources.map((c) => c.revisionId)).toEqual(["A"]);
  expect(f.controller.getSnapshot().marks).toHaveLength(0);
});

for (const outcome of ["completed", "failed", "unread"] as const)
  test(`Squash ${outcome} readback prunes only proved removals after refresh`, async () => {
    const f = await createTestFlow();
    f.controller.toggleMark(0);
    f.controller.toggleMark(1);
    await f.controller.select(1, 20);
    await f.flow.beginSources("squash");
    await readySquashTest(f);
    const prepared = f.flow.getSnapshot().prepared!;
    const source = prepared.facts.revisions.find((r) => r.revisionId === "A")!;
    const originalRefresh = f.controller.refreshAfterMutation.bind(f.controller);
    let refreshCount = 0;
    f.controller.refreshAfterMutation = async (apply, removed) => {
      refreshCount++;
      expect(f.controller.getSnapshot().marks).toHaveLength(2);
      return outcome === "completed" && refreshCount === 1
        ? false
        : originalRefresh(apply, removed);
    };
    f.runtime.apply = async () => ({
      kind: "ran",
      process: {
        started: true,
        exitCode: outcome === "failed" ? 1 : 0,
        signal: null,
        wasInterrupted: false,
        terminal: "captured",
        terminalRestored: true,
        text: "actual test output",
      },
      change:
        outcome === "unread"
          ? { kind: "unread", reason: "readback unavailable" }
          : {
              kind: "read",
              value: {
                operations: [],
                bookmarks: [],
                revisions: [{ before: [source], after: [] }],
              },
            },
      verdict: {
        outcome: outcome === "unread" ? "unexpected" : outcome,
        headline: "Actual result",
        notes: [],
        warnings: [],
        named: [],
      },
      isWorkingCopyStale: false,
    });
    f.flow.previewDestination(f.flow.getSnapshot().visit!);
    for (let i = 0; i < 12; i++) await tickTestFlow();
    if (outcome === "completed") {
      expect(f.flow.getSnapshot().refreshFailed).toBe(true);
      expect(f.controller.getSnapshot().marks).toHaveLength(2);
      await f.flow.retryRefresh();
    }
    expect(f.controller.getSnapshot().marks.map((m) => m.mark.revisionId)).toEqual(
      outcome === "unread" ? ["A", "B"] : ["B"],
    );
    expect(refreshCount).toBe(outcome === "completed" ? 2 : 1);
  });

test("Squash refuses unresolved intent inline without falling back to a ready highlight", async () => {
  const f = await createTestFlow();
  f.controller.toggleMark(0);
  f.controller.getSnapshot().rows[0]!.commit.revisionId = "replacement";
  expect(await f.flow.beginSources("squash")).toBe(false);
  expect(f.flow.getSnapshot().reason).toContain("unresolved");
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  expect(f.controller.getSnapshot().marks).toHaveLength(1);
  expect(f.applied).toHaveLength(0);
});

test("Squash preserves preview mismatch after releasing preparation without mutating provider facts", async () => {
  const f = await createTestFlow();
  let prepared!: ExtensionVcsMutationPrepared;
  let actual!: ReturnType<typeof createTestCleanSquashResult>;
  f.runtime.prepare = async (request) => ({
    kind: "ready",
    prepared: (prepared = {
      ...f.prepareTest(request),
      preview: { operations: [], revisions: [], bookmarks: [] },
    }),
  });
  f.runtime.apply = async () => {
    actual = createTestCleanSquashResult(prepared);
    actual.verdict.warnings.push("Original provider warning");
    return actual;
  };
  await f.flow.beginSources("squash");
  await f.controller.select(1, 20);
  await tickTestFlow();
  f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
  await tickTestFlow();
  await tickTestFlow();
  expect(f.flow.getSnapshot().prepared).toBeNull();
  expect(f.flow.getSnapshot().request).toBeNull();
  expect(actual.verdict.warnings).toEqual(["Original provider warning"]);
  const text = squashDockLayout(f.flow, f.frame()).lines.join("\n");
  expect(text).toContain("Original provider warning");
  expect(text).toContain("The actual changes differ from the preview.");
  expect(text).not.toContain("Read the actual result above");
});

test("a Squash that didn't run is not compared with its preview", async () => {
  const f = await createTestFlow();
  let prepared!: ExtensionVcsMutationPrepared;
  f.runtime.prepare = async (request) => {
    prepared = f.prepareTest(request);
    prepared.preview = {
      operations: [],
      revisions: [{ before: [prepared.facts.revisions[0]!], after: [] }],
      bookmarks: [],
    };
    return { kind: "ready", prepared };
  };
  f.runtime.apply = async () => {
    const result = createTestCleanSquashResult(prepared);
    result.process.exitCode = 1;
    result.verdict = { ...result.verdict, outcome: "failed", headline: "JJ did not squash A." };
    result.change = {
      kind: "read",
      value: { operations: [], revisions: [], bookmarks: [] },
    };
    return result;
  };
  await f.flow.beginSources("squash");
  await f.controller.select(1, 20);
  await tickTestFlow();
  f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
  for (let i = 0; i < 4; i++) await tickTestFlow();
  const text = squashDockLayout(f.flow, f.frame()).lines.join("\n");
  expect(text).toContain("JJ did not squash A.");
  expect(text).not.toContain("differ from the preview");
});

for (const refreshed of ["ready", "refused"] as const)
  test(`a Squash whose source changed before Enter says what to do when the new preview is ${refreshed}`, async () => {
    const f = await createTestFlow();
    f.runtime.apply = async () => ({
      kind: "not-run",
      reason: "changed",
      detail: "The operation changed.",
      revisions: [],
      refreshed:
        refreshed === "ready"
          ? { kind: "ready", prepared: f.prepareTest(f.flow.getSnapshot().request!) }
          : {
              kind: "refused",
              reason: "A chosen revision changed after history was loaded.",
              isWorkingCopyStale: false,
            },
    });
    await f.flow.beginSources("squash");
    await f.controller.select(1, 20);
    await tickTestFlow();
    f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
    for (let i = 0; i < 4; i++) await tickTestFlow();
    expect(f.flow.getSnapshot().reason).toBe(
      refreshed === "ready"
        ? "History or files changed. Review the updated squash, then press Enter again."
        : "A chosen revision changed after history was loaded.",
    );
  });

for (const refreshed of ["ready", "refused"] as const)
  test(`a Rebase whose source changed before Enter says what to do when the new preview is ${refreshed}`, async () => {
    const f = await createTestFlow();
    await readyInlineRebaseTest(f);
    f.runtime.apply = async () => ({
      kind: "not-run",
      reason: "changed",
      detail: "The operation changed.",
      revisions: [],
      refreshed:
        refreshed === "ready"
          ? { kind: "ready", prepared: f.prepareTest(f.flow.getSnapshot().request!) }
          : {
              kind: "refused",
              reason: "A chosen revision changed after history was loaded.",
              isWorkingCopyStale: false,
            },
    });
    f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
    for (let i = 0; i < 4; i++) await tickTestFlow();
    expect(f.flow.getSnapshot().reason).toBe(
      refreshed === "ready"
        ? "History or files changed. Review the updated rebase, then press Enter again."
        : "A chosen revision changed after history was loaded.",
    );
  });

for (const [outcome, effect] of [
  ["completed", "rebased sibling"],
  ["failed", "rebased sibling"],
  // An extension's provider can call a rewritten source completed.
  ["completed", "rewritten source"],
] as const)
  test(`a ${outcome} Squash with a ${effect} ${outcome === "completed" && effect === "rebased sibling" ? "clears" : "keeps"} the source's mark`, async () => {
    const isSibling = effect === "rebased sibling";
    const row = (revisionId: string, logicalId: string): ExtensionVcsHistoryCommit => ({
      revisionId,
      logicalId,
      displayId: revisionId,
      subject: revisionId,
      parentRevisionIds: [],
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations: [],
    });
    let rows = [row("A", "same"), row("B", "into"), row("C", isSibling ? "same" : "other")];
    const f = await createTestFlow(() => rows);
    f.controller.toggleMark(0);
    let prepared!: ExtensionVcsMutationPrepared;
    f.runtime.prepare = async (request) => ({
      kind: "ready",
      prepared: (prepared = f.prepareTest(request)),
    });
    f.runtime.apply = async () => {
      const [source, into] = prepared.facts.revisions;
      const other = { ...source!, revisionId: "C" };
      const result = createTestCleanSquashResult(prepared);
      result.verdict = { ...result.verdict, outcome, selectAfter: { revisionId: "B2" } };
      result.change = {
        kind: "read",
        value: {
          operations: [],
          bookmarks: [],
          revisions: [
            isSibling
              ? { before: [source!, other], after: [{ ...other, revisionId: "C2" }] }
              : { before: [source!], after: [{ ...source!, revisionId: "A2" }] },
            { before: [into!], after: [{ ...into!, revisionId: "B2" }] },
          ],
        },
      };
      return result;
    };
    await f.controller.select(1, 20);
    await f.flow.beginSources("squash");
    await readySquashTest(f);
    rows = [row("B2", "into"), row(isSibling ? "C2" : "A2", "same")];
    f.flow.previewDestination(f.flow.getSnapshot().visit!);
    for (let i = 0; i < 12; i++) await tickTestFlow();
    expect(f.controller.getSnapshot().marks.map((m) => m.mark.revisionId)).toEqual(
      outcome === "completed" && isSibling ? [] : [isSibling ? "C2" : "A2"],
    );
  });

for (const cleanupFails of [false, true])
  test(`clean Squash notice waits for cleanup and keeps only active recovery (${cleanupFails})`, async () => {
    const f = await createTestFlow();
    let prepared!: ExtensionVcsMutationPrepared;
    f.runtime.prepare = async (request) => ({
      kind: "ready",
      prepared: (prepared = f.prepareTest(request)),
    });
    f.runtime.apply = async () => {
      const result = createTestCleanSquashResult(prepared);
      result.verdict.notes.push("1 other revision rebased.");
      return result;
    };
    const cleanup = deferredTestFlow<void>();
    f.runtime.dispose = async () => {
      await cleanup.promise;
    };
    await f.flow.beginSources("squash");
    await f.controller.select(1, 20);
    await tickTestFlow();
    const { visit, attempt } = f.flow.getSnapshot();
    f.flow.apply(visit!, attempt);
    await tickTestFlow();
    const beforeCleanup = f.flow.getSnapshot().resultNotice;
    if (cleanupFails) cleanup.reject(new Error("cleanup failed"));
    else cleanup.resolve();
    expect(beforeCleanup).toBeNull();
    await tickTestFlow();
    await tickTestFlow();
    if (cleanupFails) {
      expect(f.flow.getSnapshot().phase).toBe("result");
      expect(f.flow.getSnapshot().refreshFailed).toBe(true);
      expect(f.flow.getSnapshot().resultNotice).toBeNull();
      f.flow.closeResult();
      expect(f.flow.getSnapshot().phase).toBe("idle");
      expect(f.flow.getSnapshot().result).toBeNull();
      expect(f.flow.getSnapshot().prepared).toBeNull();
      expect(f.flow.getSnapshot().request).toBeNull();
      f.runtime.dispose = async () => {};
      await f.flow.retryRefresh();
      expect(f.flow.getSnapshot().refreshFailed).toBe(false);
      expect(f.flow.getSnapshot().result).toBeNull();
      expect(f.flow.getSnapshot().prepared).toBeNull();
    } else {
      expect(f.flow.getSnapshot().phase).toBe("idle");
      expect(f.flow.getSnapshot().modal).toBeNull();
      expect(f.flow.getSnapshot().resultNotice).toBe("1 revision was squashed.");
      f.flow.dismissResultNotice(attempt - 1);
      expect(f.flow.getSnapshot().resultNotice).not.toBeNull();
      f.flow.dismissResultNotice(attempt);
      expect(f.flow.getSnapshot().resultNotice).toBeNull();
      expect(f.flow.getSnapshot().result).toBeNull();
      expect(f.flow.getSnapshot().prepared).toBeNull();
      expect(f.flow.getSnapshot().resultNotice).toBeNull();
    }
  });

/** Exercise Abandon through the retained public entry and the real selection controller. */
async function confirmAbandonTest(f: Awaited<ReturnType<typeof createTestFlow>>) {
  f.runtime.availability = async () => ({
    kind: "supported",
    kinds: ["squash", "rebase", "abandon"],
    providerVersion: "test",
  });
  expect(await f.flow.beginSources("abandon")).toBe(true);
  expect(f.flow.getSnapshot().phase).toBe("confirmation");
  return f.flow.getSnapshot().prepared!;
}
/** Make a started failed outcome explicit: failure can still leave proved repository effects. */
function abandonedTestResult(prepared: ExtensionVcsMutationPrepared): ExtensionVcsMutationResult {
  return {
    kind: "ran",
    process: {
      started: true,
      exitCode: 1,
      signal: null,
      wasInterrupted: true,
      terminal: "captured",
      terminalRestored: true,
      text: "Interrupted after write",
    },
    change: {
      kind: "read",
      value: {
        operations: [],
        bookmarks: [],
        revisions: [{ before: [prepared.facts.revisions[0]!], after: [] }],
      },
    },
    verdict: {
      outcome: "failed",
      headline: "Source was abandoned despite interruption",
      notes: [],
      warnings: [],
      named: [],
      selectAfter: { revisionId: "B" },
    },
    isWorkingCopyStale: false,
  };
}

test("Abandon is ready inline; Enter dispatches once and Esc cancels without dispatch", async () => {
  const f = await createTestFlow();
  const prepared = await confirmAbandonTest(f);
  expect(prepared.request).toEqual({ kind: "abandon", sources: [{ revisionId: "A" }] });
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  const view = abandonDockLayout(f.flow, f.frame());
  expect(view.lines).toEqual(['Abandon A "A"?']);
  expect(view.actions.map((a) => a.id)).toEqual(["abandon", "cancel"]);
  f.flow.handleKey({ name: "escape" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.applied).toEqual([]);
  expect(f.disposed).toEqual([prepared.handleId]);
  await confirmAbandonTest(f);
  f.flow.handleKey({ name: "return" } as KeyEvent, f.frame());
  f.flow.handleKey({ name: "return" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.applied).toHaveLength(1);
});

/** Hold each Abandon preparation until the test releases it, recording the requested source. */
function gateAbandonPreparationTest(f: Awaited<ReturnType<typeof createTestFlow>>) {
  const prepare = f.runtime.prepare;
  const requested: string[] = [];
  const gates: (() => void)[] = [];
  f.runtime.prepare = async (request, signal) => {
    if (request.kind === "abandon") {
      requested.push(request.sources[0]!.revisionId);
      await new Promise<void>((resolve) => gates.push(resolve));
    }
    return prepare(request, signal);
  };
  return { requested, release: () => gates.splice(0).forEach((open) => open()) };
}

test("Abandon moves its target with the highlight and offers Enter only for the prepared highlighted row", async () => {
  const f = await createTestFlow();
  const first = await confirmAbandonTest(f);
  expect(first.request).toEqual({ kind: "abandon", sources: [{ revisionId: "A" }] });
  const gate = gateAbandonPreparationTest(f);
  await f.controller.move(1, 20);
  // The label, strike-through and heading follow at once; A's ready preview no longer runs.
  expect(f.flow.getSnapshot().sources.map((source) => source.revisionId)).toEqual(["B"]);
  expect(f.flow.abandonTargetReady()).toBe(false);
  expect(abandonDockLayout(f.flow, f.frame()).actions.map((a) => a.id)).toEqual(["cancel"]);
  const { visit, attempt } = f.flow.getSnapshot();
  f.flow.apply(visit!, attempt);
  f.flow.handleKey({ name: "return" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.applied).toEqual([]);
  expect(gate.requested).toEqual(["B"]);
  expect(f.disposed).toEqual([first.handleId]);
  expect(abandonDockLayout(f.flow, f.frame()).actions.map((a) => a.id)).toEqual(["cancel"]);
  gate.release();
  await tickTestFlow();
  await tickTestFlow();
  const retargeted = f.flow.getSnapshot().prepared!;
  expect(retargeted.request).toEqual({ kind: "abandon", sources: [{ revisionId: "B" }] });
  expect(abandonDockLayout(f.flow, f.frame()).actions.map((a) => a.id)).toEqual([
    "abandon",
    "cancel",
  ]);
  f.flow.handleKey({ name: "return" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.applied).toEqual([retargeted.handleId]);
});

test("Abandon keeps one marked target while the highlight moves", async () => {
  const f = await createTestFlow();
  f.controller.toggleMark(1);
  const prepared = await confirmAbandonTest(f);
  expect(prepared.request).toEqual({ kind: "abandon", sources: [{ revisionId: "B" }] });
  const gate = gateAbandonPreparationTest(f);
  await f.controller.move(2, 20);
  await tickTestFlow();
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("C");
  expect(f.flow.getSnapshot().sources.map((source) => source.revisionId)).toEqual(["B"]);
  expect(gate.requested).toEqual([]);
  expect(f.flow.abandonTargetReady()).toBe(true);
  f.flow.handleKey({ name: "return" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.applied).toEqual([prepared.handleId]);
});

test("Abandon refuses an immutable highlighted row in place and retargets when the highlight leaves it", async () => {
  const f = await createTestFlow();
  f.controller.getSnapshot().rows[1]!.commit.isImmutable = true;
  const first = await confirmAbandonTest(f);
  await f.controller.move(1, 20);
  await tickTestFlow();
  await tickTestFlow();
  const refused = f.flow.getSnapshot();
  expect(refused.visit).not.toBeNull();
  expect(refused.sources).toEqual([]);
  expect(refused.prepared).toBeNull();
  expect(f.disposed).toEqual([first.handleId]);
  const view = abandonDockLayout(f.flow, f.frame());
  expect(view.lines).toEqual(["Cannot abandon immutable revision"]);
  expect(view.actions.map((a) => a.id)).toEqual(["cancel"]);
  f.flow.handleKey({ name: "return" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.applied).toEqual([]);
  await f.controller.move(1, 20);
  await tickTestFlow();
  await tickTestFlow();
  expect(f.flow.getSnapshot().prepared?.request).toEqual({
    kind: "abandon",
    sources: [{ revisionId: "C" }],
  });
  expect(abandonDockLayout(f.flow, f.frame()).actions.map((a) => a.id)).toEqual([
    "abandon",
    "cancel",
  ]);
});

test("Abandon freezes explicit selection over a separate range before availability resolves", async () => {
  const f = await createTestFlow();
  f.controller.toggleMark(0);
  await f.controller.select(2, 20, { extend: true });
  const gate = deferredTestFlow<Awaited<ReturnType<HistoryMutationRuntime["availability"]>>>();
  f.runtime.availability = () => gate.promise;
  const entry = f.flow.beginSources("abandon");
  await tickTestFlow();
  await f.controller.select(1, 20);
  gate.resolve({ kind: "supported", kinds: ["abandon"], providerVersion: "test" });
  expect(await entry).toBe(true);
  expect(f.flow.getSnapshot().prepared?.request).toEqual({
    kind: "abandon",
    sources: [{ revisionId: "A" }],
  });
  expect(f.controller.getSnapshot().marks.map((m) => m.mark.revisionId)).toEqual(["A"]);
});

test("Abandon refuses a prepared row that became immutable while the highlight was away", async () => {
  const f = await createTestFlow();
  const first = await confirmAbandonTest(f);
  // The highlight leaves and returns before the row it passed is prepared.
  const away = f.controller.move(1, 20);
  f.controller.getSnapshot().rows[0]!.commit.isImmutable = true;
  const back = f.controller.move(-1, 20);
  await away;
  await back;
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("A");
  const actions = () => abandonDockLayout(f.flow, f.frame()).actions.map((a) => a.id);
  expect(actions()).toEqual(["cancel"]);
  f.flow.handleKey({ name: "return" } as KeyEvent, f.frame());
  await tickTestFlow();
  await tickTestFlow();
  expect(f.applied).toEqual([]);
  expect(f.disposed).toEqual([first.handleId]);
  expect(abandonDockLayout(f.flow, f.frame()).lines).toEqual(["Cannot abandon immutable revision"]);
  expect(actions()).toEqual(["cancel"]);
});

test("Abandon prepares its row again when the highlight returns while that row's preview is discarded", async () => {
  const f = await createTestFlow();
  const first = await confirmAbandonTest(f);
  const disposal = deferredTestFlow<void>();
  const dispose = f.runtime.dispose;
  f.runtime.dispose = async (id) => {
    await dispose(id);
    await disposal.promise;
  };
  await f.controller.move(1, 20);
  await tickTestFlow();
  expect(f.disposed).toEqual([first.handleId]);
  await f.controller.move(-1, 20);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("A");
  // The discarded preview is for this row, but it can no longer run.
  expect(f.flow.abandonTargetReady()).toBe(false);
  f.flow.handleKey({ name: "return" } as KeyEvent, f.frame());
  disposal.resolve();
  await tickTestFlow();
  await tickTestFlow();
  expect(f.applied).toEqual([]);
  const again = f.flow.getSnapshot().prepared!;
  expect(again.request).toEqual({ kind: "abandon", sources: [{ revisionId: "A" }] });
  expect(again.handleId).not.toBe(first.handleId);
  expect(f.flow.abandonTargetReady()).toBe(true);
  f.flow.handleKey({ name: "return" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.applied).toEqual([again.handleId]);
});

test("Abandon stays open on its row when a passed row's late preview is refused", async () => {
  const f = await createTestFlow();
  await confirmAbandonTest(f);
  const passed = deferredTestFlow<ExtensionVcsMutationPreparation>();
  const prepare = f.runtime.prepare;
  const asked: string[] = [];
  f.runtime.prepare = (request, signal) => {
    if (request.kind !== "abandon") return prepare(request, signal);
    asked.push(request.sources[0]!.revisionId);
    return asked.length === 1 ? passed.promise : prepare(request, signal);
  };
  await f.controller.move(1, 20);
  await tickTestFlow();
  await tickTestFlow();
  expect(asked).toEqual(["B"]);
  await f.controller.move(-1, 20);
  passed.resolve({ kind: "refused", reason: "B cannot be abandoned." });
  for (let i = 0; i < 30 && !f.flow.abandonTargetReady(); i++) await tickTestFlow();
  const state = f.flow.getSnapshot();
  expect(state.reason).toBe("");
  expect(state.phase).toBe("confirmation");
  expect(state.prepared?.request).toEqual({ kind: "abandon", sources: [{ revisionId: "A" }] });
  expect(asked).toEqual(["B", "A"]);
  expect(f.flow.abandonTargetReady()).toBe(true);
});

test("Abandon stays open when the highlight leaves and returns during its first preview", async () => {
  for (const late of ["ready", "refused", "cancelled", "thrown"] as const) {
    const f = await createTestFlow();
    f.runtime.availability = async () => ({
      kind: "supported",
      kinds: ["abandon"],
      providerVersion: "test",
    });
    const first = deferredTestFlow<void>();
    const prepare = f.runtime.prepare;
    let calls = 0;
    f.runtime.prepare = async (request, signal) => {
      if (++calls > 1) return prepare(request, signal);
      await first.promise;
      if (late === "refused") return { kind: "refused", reason: "A was refused too early." };
      if (late === "thrown") throw new Error("The provider was stopped.");
      return late === "cancelled" ? { kind: "cancelled" } : prepare(request, signal);
    };
    const entry = f.flow.beginSources("abandon");
    await tickTestFlow();
    await tickTestFlow();
    await f.controller.move(1, 20);
    await f.controller.move(-1, 20);
    first.resolve();
    expect(await entry, late).toBe(true);
    for (let i = 0; i < 30 && !f.flow.abandonTargetReady(); i++) await tickTestFlow();
    expect(f.flow.getSnapshot().reason, late).toBe("");
    expect(f.flow.getSnapshot().prepared?.request, late).toEqual({
      kind: "abandon",
      sources: [{ revisionId: "A" }],
    });
    expect(f.flow.abandonTargetReady(), late).toBe(true);
  }
});

test("Abandon closes with the reason when a left row's preview can't be discarded", async () => {
  const f = await createTestFlow();
  f.runtime.availability = async () => ({
    kind: "supported",
    kinds: ["abandon"],
    providerVersion: "test",
  });
  const first = deferredTestFlow<void>();
  const prepare = f.runtime.prepare;
  let calls = 0;
  f.runtime.prepare = async (request, signal) => {
    calls += 1;
    await first.promise;
    return prepare(request, signal);
  };
  f.runtime.dispose = async () => {
    throw new Error("The provider kept its preview.");
  };
  const entry = f.flow.beginSources("abandon");
  await tickTestFlow();
  await tickTestFlow();
  await f.controller.move(1, 20);
  first.resolve();
  await entry;
  for (let i = 0; i < 30 && f.flow.getSnapshot().phase === "preparing"; i++) await tickTestFlow();
  expect(f.flow.getSnapshot().phase).not.toBe("preparing");
  expect(f.flow.getSnapshot().reason).not.toBe("");
  expect(calls).toBe(1);
});

test("Abandon picks up a highlight move made while it was starting", async () => {
  const f = await createTestFlow();
  const gate = deferredTestFlow<Awaited<ReturnType<HistoryMutationRuntime["availability"]>>>();
  f.runtime.availability = () => gate.promise;
  const prepare = f.runtime.prepare;
  const prepared: string[] = [];
  f.runtime.prepare = (request, signal) => {
    if (request.kind === "abandon") prepared.push(request.sources[0]!.revisionId);
    return prepare(request, signal);
  };
  const entry = f.flow.beginSources("abandon");
  await tickTestFlow();
  expect(f.flow.getSnapshot().sources.map((source) => source.revisionId)).toEqual(["A"]);
  // ↓ while admission waits (since hk-117, up to 5 s for this Hunk's own reads): the label,
  // strike-through and heading follow at once.
  await f.controller.move(1, 20);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("B");
  expect(f.flow.getSnapshot().sources.map((source) => source.revisionId)).toEqual(["B"]);
  gate.resolve({ kind: "supported", kinds: ["abandon"], providerVersion: "test" });
  expect(await entry).toBe(true);
  // Admission prepares the row the highlight is on; the row it left is never prepared.
  expect(prepared).toEqual(["B"]);
  expect(f.disposed).toEqual([]);
  for (let i = 0; i < 30 && !f.flow.abandonTargetReady(); i++) await tickTestFlow();
  expect(f.flow.getSnapshot().sources.map((source) => source.revisionId)).toEqual(["B"]);
  expect(f.flow.getSnapshot().prepared?.request).toEqual({
    kind: "abandon",
    sources: [{ revisionId: "B" }],
  });
  expect(abandonDockLayout(f.flow, f.frame()).actions.map((a) => a.id)).toEqual([
    "abandon",
    "cancel",
  ]);
});

test("Abandon refuses in place when the highlight moves onto an immutable row while it was starting", async () => {
  const f = await createTestFlow();
  f.controller.getSnapshot().rows[1]!.commit.isImmutable = true;
  const gate = deferredTestFlow<Awaited<ReturnType<HistoryMutationRuntime["availability"]>>>();
  f.runtime.availability = () => gate.promise;
  const prepare = f.runtime.prepare;
  const prepared: string[] = [];
  f.runtime.prepare = (request, signal) => {
    if (request.kind === "abandon") prepared.push(request.sources[0]!.revisionId);
    return prepare(request, signal);
  };
  const entry = f.flow.beginSources("abandon");
  await tickTestFlow();
  await f.controller.move(1, 20);
  // The label leaves A at once and names nothing on the refused row.
  expect(f.flow.getSnapshot().sources).toEqual([]);
  // Later controller publishes while it waits change nothing, so nothing is republished.
  let published = 0;
  const stop = f.flow.subscribe(() => {
    published += 1;
  });
  f.controller.setNotice("one");
  f.controller.setNotice("two");
  stop();
  expect(published).toBe(0);
  gate.resolve({ kind: "supported", kinds: ["abandon"], providerVersion: "test" });
  expect(await entry).toBe(true);
  const s = f.flow.getSnapshot();
  expect(s.phase).toBe("confirmation");
  expect(s.reason).toBe("Cannot abandon immutable revision");
  expect(s.prepared).toBeNull();
  expect(prepared).toEqual([]);
  expect(abandonDockLayout(f.flow, f.frame()).actions.map((a) => a.id)).toEqual(["cancel"]);
});

test("Abandon refuses plural marks and an unmarked review range before preparation", async () => {
  for (const marks of [false, true]) {
    const f = await createTestFlow();
    let prepared = 0;
    f.runtime.prepare = async () => {
      prepared++;
      return { kind: "cancelled" };
    };
    if (marks) {
      f.controller.toggleMark(0);
      f.controller.toggleMark(1);
    } else await f.controller.select(2, 20, { extend: true });
    await f.flow.beginSources("abandon");
    expect(prepared).toBe(0);
    expect(f.flow.getSnapshot().reason).toContain(marks ? "2 are marked" : "review range");
    expect(f.flow.getSnapshot().phase).toBe("result");
    expect(f.flow.getSnapshot().visit).toBeNull();
  }
});

test("Abandon withholds Enter below its execution boundary and resize never queues it", async () => {
  const f = await createTestFlow();
  await confirmAbandonTest(f);
  expect(abandonDockLayout(f.flow, f.frame(32, 12)).actions.map((a) => a.id)).toEqual([
    "abandon",
    "cancel",
  ]);
  for (const [w, h] of [
    [31, 12],
    [32, 11],
    [24, 12],
  ]) {
    const view = abandonDockLayout(f.flow, f.frame(w, h));
    expect(view.lines).toEqual(["Resize to continue."]);
    expect(view.actions.map((a) => a.id)).toEqual(["cancel"]);
    f.flow.handleKey({ name: "return" } as KeyEvent, f.frame(w, h));
    await tickTestFlow();
    expect(f.applied).toEqual([]);
  }
  expect(abandonDockLayout(f.flow, f.frame()).actions[0]!.id).toBe("abandon");
  await tickTestFlow();
  expect(f.applied).toEqual([]);
});

test("later not-run feedback cannot expose a previous closed result", async () => {
  for (const reason of ["cancelled", "stale-handle", "start-failed"] as const) {
    const f = await createTestFlow();
    const p = await confirmAbandonTest(f);
    const actual = abandonedTestResult(p);
    f.runtime.apply = async () => actual;
    f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
    await tickTestFlow();
    await tickTestFlow();
    f.flow.closeResult();
    await confirmAbandonTest(f);
    f.runtime.apply = async () =>
      reason === "start-failed"
        ? { kind: "not-run", reason, text: "Could not spawn JJ" }
        : { kind: "not-run", reason };
    f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
    await tickTestFlow();
    await tickTestFlow();
    expect(f.flow.getSnapshot().phase).toBe("result");
    f.flow.closeResult();
    expect(f.flow.getSnapshot().result).toBeNull();
    expect(f.flow.getSnapshot().operation).toBe("abandon");
  }
});

test("current failed and unread diagnostics clear on settled Close", async () => {
  const f = await createTestFlow();
  for (const outcome of ["failed", "unread"] as const) {
    const prepared = await confirmAbandonTest(f);
    const actual = abandonedTestResult(prepared);
    if (actual.kind !== "ran") throw Error("Expected a started command");
    actual.process.exitCode = 1;
    actual.process.wasInterrupted = false;
    actual.process.text = `${outcome} full native diagnostic\nrepeated stack frame\nrepeated stack frame`;
    actual.verdict.outcome = outcome === "unread" ? "unexpected" : "failed";
    actual.verdict.headline = `${outcome} actual command`;
    if (outcome === "unread") actual.change = { kind: "unread", reason: "Effects unavailable" };
    f.runtime.apply = async () => actual;
    f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
    await tickTestFlow();
    await tickTestFlow();
    expect(f.flow.getSnapshot().phase).toBe("result");
    expect(f.flow.getSnapshot().result).toBe(actual);
    expect(f.flow.getSnapshot().prepared).toBeNull();
    expect(f.flow.getSnapshot().request).toBeNull();
    expect(f.flow.getSnapshot().sources).toEqual([]);
    f.flow.updateView({ details: true });
    expect(f.flow.getSnapshot().details).toBe(false);
    const plan = abandonDockLayout(f.flow, f.frame());
    expect(plan.lines.join("\n")).toContain(actual.process.text);
    expect(plan.lines.filter((line) => line === "repeated stack frame")).toHaveLength(2);
    if (outcome === "unread") expect(plan.lines.join("\n")).toContain("Effects unavailable");
    expect(plan.actions.map((a) => a.id)).toEqual(["cancel"]);
    f.flow.closeResult();
    expect(f.flow.getSnapshot().result).toBeNull();
    expect(f.flow.getSnapshot().prepared).toBeNull();
  }
});

for (const operation of ["squash", "abandon"] as const)
  test(`terminal cancellation clears a not-run ${operation} attempt`, async () => {
    const f = await createTestFlow();
    if (operation === "abandon") await confirmAbandonTest(f);
    else {
      await f.flow.beginSources("squash");
      await f.controller.select(1, 20);
      await tickTestFlow();
    }
    const pending = deferredTestFlow<ExtensionVcsMutationResult>();
    f.runtime.apply = async () => pending.promise;
    const ready = f.flow.getSnapshot();
    f.flow.apply(ready.visit!, ready.attempt);
    const cancelled = f.flow.cancelVisit(ready.visit!);
    pending.resolve({ kind: "not-run", reason: "cancelled" });
    await cancelled;
    const settled = f.flow.getSnapshot();
    expect(settled.phase).toBe("idle");
    expect(settled.refreshFailed).toBe(false);
    expect(settled.result).toBeNull();
    expect(settled.prepared).toBeNull();
    expect(settled.request).toBeNull();
    expect(settled.sources).toEqual([]);
  });

test("terminal custom cancellation clears a changed not-run attempt after disposal", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("rebase");
  f.flow.openModal(testCustomModal());
  f.flow.start(testCustomRequest());
  await tickTestFlow();
  const refreshed = f.prepareTest(testCustomRequest());
  f.runtime.apply = async () => ({
    kind: "not-run",
    reason: "changed",
    detail: "Review the changed request",
    revisions: [],
    refreshed: { kind: "ready", prepared: refreshed },
  });
  const ready = f.flow.getSnapshot();
  f.flow.apply(ready.visit!, ready.attempt);
  await tickTestFlow();
  await tickTestFlow();
  const changed = f.flow.getSnapshot();
  await f.flow.cancelConfirmation(changed.visit!, changed.attempt);
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.flow.getSnapshot().result).toBeNull();
  expect(f.flow.getSnapshot().request).toBeNull();
  expect(f.flow.getSnapshot().sources).toEqual([]);
  expect(f.disposed).toContain(refreshed.handleId);
});

test("clean Abandon retains only its notice without a saved viewer", async () => {
  const f = await createTestFlow();
  const prepared = await confirmAbandonTest(f);
  const result = abandonedTestResult(prepared);
  if (result.kind !== "ran" || result.change.kind !== "read") throw Error("Expected readback");
  result.process.exitCode = 0;
  result.process.wasInterrupted = false;
  result.verdict.outcome = "completed";
  result.verdict.headline = "1 revision was abandoned.";
  result.change.value.operations.push({
    operationId: "owned-abandon",
    description: "abandon source",
    isOwn: true,
    isSnapshot: false,
  });
  f.runtime.apply = async () => result;
  f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
  await tickTestFlow();
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.flow.getSnapshot().resultNotice).toBe("1 revision was abandoned.");
  expect(f.flow.getSnapshot().result).toBeNull();
  expect(f.flow.getSnapshot().prepared).toBeNull();
  expect("openResult" in f.flow).toBe(false);
  f.flow.dismissResultNotice();
  expect(f.flow.getSnapshot().resultNotice).toBeNull();
});

test("closed recovery rejects a new action without losing its attempt or focus hints", async () => {
  const f = await createTestFlow();
  f.controller.toggleMark(0);
  const prepared = await confirmAbandonTest(f);
  const actual = abandonedTestResult(prepared);
  f.runtime.apply = async (handle) => {
    f.applied.push(handle);
    return actual;
  };
  const refresh = f.controller.refreshAfterMutation.bind(f.controller);
  let reads = 0;
  f.controller.refreshAfterMutation = async (guard, removed) =>
    ++reads === 1 ? false : refresh(guard, removed);
  f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
  await tickTestFlow();
  await tickTestFlow();
  f.flow.closeResult();
  const pending = f.flow.getSnapshot();
  expect(await f.flow.beginSources("abandon")).toBe(false);
  expect(await f.flow.beginSources("rebase")).toBe(false);
  expect(f.flow.getSnapshot().attempt).toBe(pending.attempt);
  expect(f.flow.getSnapshot().operation).toBe("abandon");
  expect(f.flow.getSnapshot().result).toBeNull();
  expect(f.flow.getSnapshot().request).toBeNull();
  expect(f.flow.getSnapshot().sources).toEqual([]);
  await f.flow.retryRefresh();
  expect(f.controller.getSnapshot().marks).toEqual([]);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("B");
  expect(f.flow.getSnapshot().result).toBeNull();
  expect(f.flow.getSnapshot().prepared).toBeNull();
  expect(f.applied).toHaveLength(1);
  expect(reads).toBe(2);
});

test("captured interruption waits for actual result and failed refresh, then remains in Hunk", async () => {
  const f = await createTestFlow();
  const p = await confirmAbandonTest(f);
  const pending = deferredTestFlow<ExtensionVcsMutationResult>();
  let signal: AbortSignal | undefined;
  f.runtime.apply = async (_id, next) => {
    signal = next;
    return pending.promise;
  };
  f.controller.refreshAfterMutation = async () => false;
  f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
  const visit = f.flow.getSnapshot().visit!;
  f.flow.handleKey({ name: "c", ctrl: true } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(signal?.aborted).toBe(true);
  expect(planHistoryOperationOverlay(f.flow, f.frame()).actions).toEqual([]);
  const settlement = f.flow.cancelVisit(visit);
  pending.resolve(abandonedTestResult(p));
  await settlement;
  expect(f.flow.getSnapshot().phase).toBe("result");
  expect(f.flow.getSnapshot().result?.kind).toBe("ran");
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  f.flow.closeResult();
  expect(f.flow.getSnapshot().result).toBeNull();
  expect(f.flow.getSnapshot().prepared).toBeNull();
  expect(f.flow.getSnapshot().request).toBeNull();
  expect(await f.flow.beginSources("abandon")).toBe(false);
});

test("Abandon exact removed selection is pruned only after successful refresh and Retry keeps parent focus", async () => {
  const f = await createTestFlow();
  f.controller.toggleMark(0);
  const p = await confirmAbandonTest(f);
  const actual = abandonedTestResult(p);
  f.runtime.apply = async () => actual;
  const refresh = f.controller.refreshAfterMutation.bind(f.controller);
  let calls = 0;
  f.controller.refreshAfterMutation = async (guard, removed) =>
    ++calls === 1 ? false : refresh(guard, removed);
  f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
  await tickTestFlow();
  await tickTestFlow();
  expect(f.controller.getSnapshot().marks.map((m) => m.mark.revisionId)).toEqual(["A"]);
  const oldAttempt = f.flow.getSnapshot().attempt;
  f.flow.closeResult();
  expect(await f.flow.beginSources("abandon")).toBe(false);
  expect(f.flow.getSnapshot().attempt).toBe(oldAttempt);
  f.flow.closeResult(oldAttempt);
  expect(f.flow.getSnapshot().phase).toBe("idle");
  await f.flow.retryRefresh();
  expect(f.controller.getSnapshot().marks).toEqual([]);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("B");
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.flow.getSnapshot().result).toBeNull();
  expect(f.flow.getSnapshot().prepared).toBeNull();
  expect(calls).toBe(2);
});

test("divergent Abandon prunes only the proved removed exact source, while ordinary rewrites retain intent", async () => {
  for (const effect of ["removed", "snapshot-sibling", "rewrite"]) {
    const removed = effect !== "rewrite";
    const row = (revisionId: string, logicalId: string): ExtensionVcsHistoryCommit => ({
      revisionId,
      logicalId,
      displayId: revisionId,
      subject: revisionId,
      parentRevisionIds: [],
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations: [],
    });
    let rows = removed
      ? [row("A", "same"), row("B", "same"), row("C", "other")]
      : [row("A", "same"), row("C", "other")];
    const f = await createTestFlow(() => rows);
    f.controller.toggleMark(0);
    const p = await confirmAbandonTest(f);
    const source = p.facts.revisions[0]!;
    const sibling = { ...source, revisionId: "B" };
    const result = abandonedTestResult(p);
    if (result.kind !== "ran") throw Error("Expected actual result");
    const actual = {
      ...result,
      verdict: { ...result.verdict, selectAfter: removed ? { revisionId: "B" } : undefined },
      change: {
        kind: "read" as const,
        value: {
          operations: [],
          bookmarks: [],
          revisions: [
            {
              before: removed ? [source, sibling] : [source],
              after: removed
                ? [{ ...sibling, revisionId: effect === "snapshot-sibling" ? "B2" : "B" }]
                : [{ ...source, revisionId: "A2" }],
            },
          ],
        },
      },
    };
    f.runtime.apply = async () => actual;
    rows = removed
      ? [row(effect === "snapshot-sibling" ? "B2" : "B", "same"), row("C", "other")]
      : [row("A2", "same"), row("C", "other")];
    f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
    await tickTestFlow();
    await tickTestFlow();
    expect(f.controller.getSnapshot().marks.map((m) => m.mark.revisionId)).toEqual(
      removed ? [] : ["A2"],
    );
  }
});

test("a rejected Apply cannot expose browsing before its preview cleanup settles", async () => {
  const f = await createTestFlow();
  await confirmAbandonTest(f);
  const cleanup = deferredTestFlow<void>();
  f.runtime.apply = async () => {
    throw Error("Unreadable provider settlement");
  };
  f.runtime.dispose = async () => cleanup.promise;
  f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("applying");
  expect(f.flow.getSnapshot().visit).not.toBeNull();
  expect(planHistoryOperationOverlay(f.flow, f.frame()).actions).toEqual([]);
  cleanup.resolve();
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("result");
  expect(f.flow.getSnapshot().reason).toContain("Unreadable provider settlement");
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
});

test("Abandon stale refusal shows the native diagnostic once while other refusals keep their copy", async () => {
  const native =
    "\x1b[31mError: The working copy is stale (not updated since operation 612c1824c5ea).\x1b[0m\nHint: Run `jj workspace update-stale` to update it.\nSee https://docs.jj-vcs.dev/latest/working-copy/#stale-working-copy for more information.";
  for (const stale of [false, true]) {
    const f = await createTestFlow();
    f.runtime.availability = async () => ({
      kind: "supported",
      kinds: ["abandon"],
      providerVersion: "test",
    });
    f.runtime.prepare = async () => ({
      kind: "refused",
      reason: stale ? "arbitrary provider reason" : "The root revision cannot be abandoned.",
      providerText: native,
      isWorkingCopyStale: stale,
    });
    expect(await f.flow.beginSources("abandon")).toBe(false);
    expect(f.flow.getSnapshot().visit).toBeNull();
    const plan = abandonDockLayout(f.flow, f.frame());
    expect(plan.actions.some((a) => a.id === "apply")).toBe(false);
    const text = plan.lines.join("\n");
    if (stale) {
      expect(text.split("Error: The working copy is stale.")).toHaveLength(2);
      expect(text).toContain("Hint: Run `jj workspace update-stale` to update it.");
      expect(text).not.toContain("\x1b");
      expect(text).not.toContain("so they leave the files");
      expect(text).not.toContain("not updated since operation");
      expect(text).not.toContain("https://docs.jj-vcs.dev");
      expect(f.flow.getSnapshot().providerText).toBe("");
    } else {
      expect(text).toContain("The root revision cannot be abandoned.");
      expect(text).not.toContain("working copy is stale");
    }
    expect(plan.actions.map((a) => a.id)).toEqual(["cancel"]);
    expect(f.applied).toEqual([]);
  }
});

test("Abandon stale refusal falls back to the provider reason when native text is missing", async () => {
  for (const providerText of [undefined, "", "  \n  "]) {
    const f = await createTestFlow();
    f.runtime.availability = async () => ({
      kind: "supported",
      kinds: ["abandon"],
      providerVersion: "test",
    });
    f.runtime.prepare = async () => ({
      kind: "refused",
      reason: "Provider refused this stale working copy.",
      providerText,
      isWorkingCopyStale: true,
    });
    expect(await f.flow.beginSources("abandon")).toBe(false);
    expect(abandonDockLayout(f.flow, f.frame()).lines).toEqual([
      "Provider refused this stale working copy.",
    ]);
    expect(f.applied).toEqual([]);
  }
});

test("Rebase and its custom Abandon request keep the existing shared stale explanation", async () => {
  const native =
    "Error: The working copy is stale (not updated since operation 612c1824c5ea).\nHint: Run `jj workspace update-stale` to update it.\nSee https://docs.jj-vcs.dev/latest/working-copy/#stale-working-copy for more information.";
  for (const custom of [false, true]) {
    const f = await createTestFlow();
    await f.flow.beginSources("rebase");
    if (custom) f.flow.openModal(testCustomModal());
    f.runtime.prepare = async () => ({
      kind: "refused",
      reason: "Provider refused this stale working copy.",
      providerText: native,
      isWorkingCopyStale: true,
    });
    f.flow.start(
      custom ? { kind: "abandon", sources: [{ revisionId: "A" }] } : testCustomRequest(),
    );
    await tickTestFlow();
    expect(f.flow.getSnapshot().operation).toBe("rebase");
    expect(f.flow.getSnapshot().reason).toContain("so they leave the files");
    expect(f.flow.getSnapshot().providerText).toBe(native);
    expect(f.applied).toEqual([]);
  }
});

test("known immutable Abandon refuses before provider preparation; unsupported and empty remain explained", async () => {
  const f = await createTestFlow(() => [
    {
      revisionId: "A",
      displayId: "A",
      subject: "Protected",
      isImmutable: true,
      parentRevisionIds: [],
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations: [],
    },
  ]);
  let prepares = 0;
  f.runtime.prepare = async () => {
    prepares++;
    return { kind: "cancelled" };
  };
  expect(await f.flow.beginSources("abandon")).toBe(false);
  expect(prepares).toBe(0);
  expect(f.flow.getSnapshot().reason).toBe("Cannot abandon immutable revision");
  expect(planHistoryOperationOverlay(f.flow, f.frame()).actions.some((a) => a.id === "apply")).toBe(
    false,
  );
  const unsupported = await createTestFlow();
  unsupported.runtime.availability = async () => ({
    kind: "unsupported",
    reason: "Needs JJ 0.46.0 or newer",
  });
  expect(await unsupported.flow.beginSources("abandon")).toBe(false);
  expect(unsupported.flow.getSnapshot().reason).toContain("0.46.0");
  const empty = await createTestFlow(() => []);
  expect(await empty.flow.beginSources("abandon")).toBe(false);
  expect(empty.flow.getSnapshot().reason).toBe("No revisions to abandon in this view.");
});

test("private descriptors dispose before reprepare and share the multiple-row size guard", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("rebase");
  f.flow.openModal(testCustomModal());
  f.flow.start(testCustomRequest(), { toggles: testCustomToggles });
  await tickTestFlow();
  const old = f.flow.getSnapshot();
  const small = planHistoryOperationOverlay(f.flow, f.frame(33, 13));
  expect(small.tooSmall).toBe(true);
  expect(small.actions.map((a) => a.id)).not.toContain("apply");
  f.flow.handleKey({ name: "t" } as KeyEvent, f.frame(33, 13));
  expect(f.flow.getSnapshot().attempt).toBe(old.attempt);
  const fit = planHistoryOperationOverlay(f.flow, f.frame(33, 14));
  expect(fit.tooSmall).toBe(false);
  expect(fit.lines.join("\n")).toContain("Fixture option: off");
  const disposal = deferredTestFlow<void>();
  f.runtime.dispose = async () => disposal.promise;
  const requests: ExtensionVcsMutationRequest[] = [];
  f.runtime.prepare = async (r) => {
    requests.push(r);
    return { kind: "ready", prepared: f.prepareTest(r) };
  };
  f.flow.handleKey({ name: "t" } as KeyEvent, f.frame(33, 14));
  await tickTestFlow();
  expect(requests).toEqual([]);
  expect(f.flow.getSnapshot().phase).toBe("preparing");
  disposal.resolve();
  await tickTestFlow();
  expect(requests).toMatchObject([{ kind: "rebase", placement: "after" }]);
  expect(f.flow.getSnapshot().focus).toBe(0);
  expect(planHistoryOperationOverlay(f.flow, f.frame()).lines.join("\n")).toContain(
    "Fixture option: on",
  );
  f.flow.apply(old.visit!, old.attempt);
  expect(f.applied).toEqual([]);
});

test("private confirmation Cancel cleans up then reopens once, and an obsolete closer has no authority", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("rebase");
  const modal = testCustomModal();
  const oldClose = f.flow.openModal(modal);
  const reopened: ExtensionVcsMutationRequest[] = [];
  f.flow.start(testCustomRequest(), {
    reopen: (r) => {
      reopened.push(r);
      f.flow.openModal(modal);
    },
  });
  await tickTestFlow();
  oldClose();
  expect(f.flow.getSnapshot().phase).toBe("confirmation");
  const old = f.flow.getSnapshot();
  const disposal = deferredTestFlow<void>();
  f.runtime.dispose = async () => disposal.promise;
  const cancelled = f.flow.cancelConfirmation(old.visit!, old.attempt);
  expect(reopened).toEqual([]);
  disposal.resolve();
  await cancelled;
  expect(reopened).toEqual([old.request!]);
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  await f.flow.cancelConfirmation(old.visit!, old.attempt);
  expect(reopened).toHaveLength(1);
});

test("private preparation refusal stays visible until Close then reopens once or ends without a callback", async () => {
  for (const reopen of [false, true]) {
    const f = await createTestFlow();
    await f.flow.beginSources("rebase");
    f.flow.openModal(testCustomModal());
    const reopened: ExtensionVcsMutationRequest[] = [];
    f.runtime.prepare = async () => ({ kind: "refused", reason: "Private refusal" });
    f.flow.start(
      testCustomRequest(),
      reopen
        ? {
            reopen: (r) => {
              reopened.push(r);
              f.flow.openModal(testCustomModal());
            },
          }
        : {},
    );
    await tickTestFlow();
    expect(reopened).toEqual([]);
    expect(f.flow.getSnapshot().phase).toBe("result");
    expect(f.flow.getSnapshot().modal?.presentation).toBe("overlay");
    const close = planHistoryOperationOverlay(f.flow, f.frame()).actions[0]!;
    close.run();
    close.run();
    await tickTestFlow();
    expect(reopened).toHaveLength(reopen ? 1 : 0);
    expect(f.flow.getSnapshot().visit === null).toBe(!reopen);
    expect(f.flow.getSnapshot().phase).toBe(reopen ? "destination" : "idle");
  }
});

test("private modal replacement preserves invocation; current closer and Ctrl+C end it without leaking keys", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("rebase");
  const oldClose = f.flow.openModal(testCustomModal());
  await f.controller.select(1, 20);
  const keys: string[] = [];
  const close = f.flow.openModal(
    testCustomModal((key) => {
      keys.push(key.name);
      return false;
    }),
  );
  oldClose();
  expect(f.controller.getSnapshot().selected).toBe(1);
  expect(f.flow.getSnapshot().visit).not.toBeNull();
  close();
  await tickTestFlow();
  expect(f.controller.getSnapshot().selected).toBe(0);
  expect(f.flow.getSnapshot().visit).toBeNull();
  await f.flow.beginSources("rebase");
  f.flow.openModal(
    testCustomModal((key) => {
      keys.push(key.name);
      return false;
    }),
  );
  f.flow.getSnapshot().modal!.handleKey({ name: "c", ctrl: true } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(keys).toEqual([]);
  expect(f.flow.getSnapshot().visit).toBeNull();
});

test("private Enter observes settled navigation and a throwing reopen ends cleanly", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("rebase");
  const seen: string[] = [];
  f.flow.openModal(
    testCustomModal((key, frame) => {
      if (key.name === "return") seen.push(frame.highlighted!.revisionId);
      return true;
    }),
  );
  const moving = f.controller.select(2, 20);
  f.flow.getSnapshot().modal!.handleKey({ name: "return" } as KeyEvent, f.frame());
  await moving;
  await tickTestFlow();
  expect(seen).toEqual(["C"]);
  f.flow.start(testCustomRequest(), {
    reopen: () => {
      throw Error("Owner failed");
    },
  });
  await tickTestFlow();
  const s = f.flow.getSnapshot();
  await f.flow.cancelConfirmation(s.visit!, s.attempt);
  expect(f.flow.getSnapshot().visit).toBeNull();
  expect(f.controller.getSnapshot().notice).toContain("Owner failed");
});

test("private start options work without a custom picker; cleanup failure blocks reopen until recovered", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("rebase");
  const reopened: ExtensionVcsMutationRequest[] = [];
  f.flow.start(testCustomRequest(), {
    reopen: (r) => {
      reopened.push(r);
      f.flow.openModal(testCustomModal());
    },
  });
  await tickTestFlow();
  let broken = true;
  f.runtime.dispose = async () => {
    if (broken) throw Error("Private cleanup failure");
  };
  const s = f.flow.getSnapshot();
  await f.flow.cancelConfirmation(s.visit!, s.attempt);
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
  expect(reopened).toEqual([]);
  const recovery = f.flow.getSnapshot();
  f.flow.openModal(testCustomModal());
  f.flow.start(testCustomRequest());
  expect(f.flow.getSnapshot()).toBe(recovery);
  f.flow.closeResult();
  await tickTestFlow();
  expect(reopened).toEqual([]);
  expect(f.flow.getSnapshot().visit).toBe(s.visit);
  broken = false;
  await f.flow.retryRefresh();
  f.flow.closeResult();
  await tickTestFlow();
  expect(reopened).toEqual([s.request!]);
});

test("private descriptor-only Cancel ends the visit, and throwing reopen cannot leak a visit", async () => {
  for (const rejects of [false, true]) {
    const f = await createTestFlow();
    await f.flow.beginSources("rebase");
    await f.controller.select(1, 20);
    f.flow.start(
      testCustomRequest(),
      rejects
        ? {
            reopen: () => {
              f.flow.openModal(testCustomModal());
              throw Error("Owner failure");
            },
          }
        : { toggles: testCustomToggles },
    );
    await tickTestFlow();
    const s = f.flow.getSnapshot();
    await f.flow.cancelConfirmation(s.visit!, s.attempt);
    await tickTestFlow();
    expect(f.flow.getSnapshot().visit).toBeNull();
    expect(f.controller.getSnapshot().selected).toBe(0);
    if (rejects) expect(f.controller.getSnapshot().notice).toContain("Owner failure");
  }
});

test("private admission cannot replace initial capture, refusal or failed cleanup", async () => {
  const f = await createTestFlow();
  const availability =
    deferredTestFlow<Awaited<ReturnType<HistoryMutationRuntime["availability"]>>>();
  f.runtime.availability = async () => availability.promise;
  const entry = f.flow.beginSources("rebase");
  const initial = f.flow.getSnapshot();
  f.flow.openModal(testCustomModal());
  f.flow.start(testCustomRequest());
  expect(f.flow.getSnapshot()).toBe(initial);
  availability.resolve({ kind: "supported", kinds: ["rebase"], providerVersion: "test" });
  await entry;
  f.flow.openModal(testCustomModal());
  f.runtime.prepare = async () => ({ kind: "refused", reason: "Private refusal" });
  f.flow.start(testCustomRequest());
  await tickTestFlow();
  const refusal = f.flow.getSnapshot();
  f.flow.openModal(testCustomModal());
  f.flow.start(testCustomRequest());
  expect(f.flow.getSnapshot()).toBe(refusal);
  f.flow.closeResult();
  await tickTestFlow();
  expect(f.flow.getSnapshot().visit).toBeNull();
});

test("private highlight and closer follow loaded identity after row reordering", async () => {
  const row = (revisionId: string): ExtensionVcsHistoryCommit => ({
    revisionId,
    logicalId: revisionId,
    displayId: revisionId,
    subject: revisionId,
    parentRevisionIds: [],
    authorName: "Test",
    authoredAt: "2026-10-14T00:00:00Z",
    decorations: [],
  });
  let rows = [row("A"), row("B"), row("C")];
  const f = await createTestFlow(() => rows);
  await f.flow.beginSources("rebase");
  const close = f.flow.openModal(testCustomModal());
  expect(f.flow.highlight(rows[1]!)).toBe(true);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("B");
  expect(f.flow.highlight(row("outside"))).toBe(false);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("B");
  rows = [row("C"), row("B"), row("A")];
  await f.controller.refreshAfterMutation(() => true);
  close();
  await tickTestFlow();
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("A");
  expect(f.controller.getSnapshot().selected).toBe(2);
});

test("Abandon checking captures exact A and refuses validation that follows its rewrite A2", async () => {
  let id = "A";
  let gate: ReturnType<typeof deferredTestFlow<void>> | null = null;
  const f = await createTestFlow(async () => {
    if (gate) await gate.promise;
    return [
      {
        revisionId: id,
        logicalId: "L",
        displayId: id,
        subject: id,
        parentRevisionIds: [],
        authorName: "Test",
        authoredAt: "2026-10-14T00:00:00Z",
        decorations: [],
      },
    ];
  });
  f.runtime.availability = async () => ({
    kind: "supported",
    kinds: ["abandon"],
    providerVersion: "test",
  });
  let preparations = 0;
  f.runtime.prepare = async () => {
    preparations++;
    return { kind: "cancelled" };
  };
  f.controller.toggleMark(0);
  gate = deferredTestFlow<void>();
  const refresh = f.controller.refresh();
  await tickTestFlow();
  expect(f.controller.getSnapshot().markStatus).toBe("checking");
  const entry = f.flow.beginSources("abandon");
  await tickTestFlow();
  expect(f.flow.getSnapshot().sources[0]?.revisionId).toBe("A");
  id = "A2";
  gate.resolve();
  await refresh;
  await entry;
  expect(preparations).toBe(0);
  expect(f.applied).toEqual([]);
  expect(f.flow.getSnapshot().reason).toContain("captured revision changed");
  expect(f.flow.getSnapshot().visit).toBeNull();
  expect(f.controller.getOperationTargets()).toMatchObject({ kind: "ready", revisionIds: ["A2"] });
});

test("Abandon cleanup failure remains explicit and exposes its native diagnostic", async () => {
  const f = await createTestFlow();
  const p = await confirmAbandonTest(f);
  const result = abandonedTestResult(p);
  if (result.kind !== "ran") throw Error("expectedran");
  result.process = {
    ...result.process,
    exitCode: 0,
    wasInterrupted: false,
    signal: null,
    terminalRestored: false,
    text: "owned helper did not settle",
  };
  result.verdict = {
    ...result.verdict,
    outcome: "completed",
    headline: "1 revision was abandoned.",
  };
  f.runtime.apply = async () => result;
  f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
  await tickTestFlow();
  await tickTestFlow();
  const layout = abandonDockLayout(f.flow, f.frame());
  expect(layout.lines).toContain("Action cleanup failed.");
  expect(layout.actions.map((a) => a.id)).not.toContain("output");
  expect(layout.lines.join("\n")).toContain("owned helper did not settle");
  expect(layout.lines.join("\n")).not.toContain("Cleanup complete:");
});

describe("a refusal before the command starts reads as nothing ran", () => {
  const BUSY_TEXT = "Another history change is still running in this Hunk.";
  /** Assert the view says nothing ran and never claims a result or a stale history. */
  function expectNothingRanTest(f: Awaited<ReturnType<typeof createTestFlow>>) {
    const snapshot = f.flow.getSnapshot();
    expect(snapshot.reason).toBe(`${BUSY_TEXT} Nothing ran.`);
    expect(snapshot.refreshFailed).toBe(false);
    expect(snapshot.result).toBeNull();
  }

  test("a busy Rebase says it did not run and can be tried again", async () => {
    const f = await createTestFlow();
    await readyInlineRebaseTest(f);
    const applied: string[] = [];
    f.runtime.apply = async (handleId) => {
      applied.push(handleId);
      return { kind: "not-run", reason: "busy", text: BUSY_TEXT };
    };
    f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
    for (let i = 0; i < 10; i++) await tickTestFlow();
    expect(applied).toHaveLength(1);
    expectNothingRanTest(f);
    expect(f.flow.getSnapshot().phase).toBe("destination");
    expect(rebaseDockLayout(f.flow, f.frame()).lines.join("\n")).toContain(
      `${BUSY_TEXT} Nothing ran.`,
    );
    f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
    await tickTestFlow();
    expect(f.flow.getSnapshot().prepared).not.toBeNull();
  });

  test("a busy Abandon shows that it did not run", async () => {
    const f = await createTestFlow();
    await confirmAbandonTest(f);
    f.runtime.apply = async () => ({ kind: "not-run", reason: "busy", text: BUSY_TEXT });
    f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
    for (let i = 0; i < 10; i++) await tickTestFlow();
    expect(f.flow.getSnapshot().phase).toBe("result");
    expectNothingRanTest(f);
    const dock = abandonDockLayout(f.flow, f.frame()).lines.join("\n");
    expect(dock).toContain("Nothing ran.");
    for (const claim of ["could not be read", "may be out of date", "Retry refresh"])
      expect(dock).not.toContain(claim);
  });
});

test("repository switch refusal uses active mutation ownership and closes delayed operation admission", async () => {
  const f = await createTestFlow();
  expect(f.flow.repositorySwitchRefusal()).toBeNull();
  await f.readyRebase();
  expect(f.flow.repositorySwitchRefusal()).toContain("Finish or cancel");
  await f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  expect(f.flow.repositorySwitchRefusal()).toBeNull();
  let active = true;
  const gated = new HistoryMutationFlowController(f.controller, f.runtime, () => active);
  try {
    active = false;
    expect(await gated.beginSources("rebase")).toBe(false);
    expect(gated.getSnapshot().visit).toBeNull();
  } finally {
    await gated.shutdown();
  }
});

/** Choose an explicit Before through the same retained actions as the live dock. */
async function chooseTestCreationBefore(f: Awaited<ReturnType<typeof createTestFlow>>, index = 1) {
  await f.controller.select(index, 20);
  f.flow.creationActions(f.frame()).selectBefore();
  await tickTestFlow();
}

test("a busy New between says nothing ran, checks again and creates on the next Enter", async () => {
  const f = await createTestFlow();
  const text = "Hunk is still reading history. Try again in a moment.";
  let prepared!: ExtensionVcsMutationPrepared;
  f.runtime.prepare = async (r) => ({ kind: "ready", prepared: (prepared = f.prepareTest(r)) });
  f.runtime.apply = async (id) => {
    f.applied.push(id);
    return f.applied.length === 1
      ? { kind: "not-run", reason: "busy", text }
      : createTestCleanCreationResult(prepared);
  };
  await f.flow.beginCreation();
  await chooseTestCreationBefore(f);
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  for (let i = 0; i < 10; i++) await tickTestFlow();
  expect(f.applied).toHaveLength(1);
  const layout = creationPickerLayout(
    f.flow.getSnapshot(),
    f.frame(),
    f.flow.creationActions(f.frame()),
  );
  expect(layout.lines.join(" ")).toBe(`${text} Nothing ran.`);
  expect(layout.actionRows.flat().map((a) => a.label)).toContain("Create");
  expect(f.flow.getSnapshot().creation?.before.map((r) => r.revisionId)).toEqual(["B"]);
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  for (let i = 0; i < 10; i++) await tickTestFlow();
  expect(f.applied).toHaveLength(2);
  expect(f.flow.getSnapshot().phase).toBe("idle");
});

test("New between opens with fixed After and no incomplete preparation or Create", async () => {
  const f = await createTestFlow();
  expect(await f.flow.beginCreation()).toBe(true);
  await tickTestFlow();
  expect(f.flow.getSnapshot().prepared).toBeNull();
  expect(f.flow.creationActions(f.frame()).ready).toBe(false);
  const layout = creationPickerLayout(
    f.flow.getSnapshot(),
    f.frame(),
    f.flow.creationActions(f.frame()),
  );
  expect(layout.title).toBe("");
  expect(layout.lines).toEqual([]);
  expect(layout.rows).toBe(1);
  expect(layout.actionRows.flat().map((a) => a.label)).toEqual(["Select Before", "Cancel"]);
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  f.flow.handleKey({ name: "space" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.flow.getSnapshot().reason).toBe("Choose another revision.");
  expect(f.flow.getSnapshot().creation?.after).toEqual([{ revisionId: "A" }]);
  expect(f.applied).toEqual([]);
});

test("insertion captures After once and edits independent Before boundaries inline", async () => {
  const f = await createTestFlow();
  expect(await f.flow.beginCreation()).toBe(true);
  await tickTestFlow();
  expect(f.flow.getSnapshot().creation?.after.map((r) => r.revisionId)).toEqual(["A"]);
  await f.controller.select(1, 20);
  await f.controller.select(1, 20);
  f.flow.creationActions(f.frame()).selectBefore();
  await tickTestFlow();
  expect(f.flow.getSnapshot().request).toMatchObject({
    kind: "create",
    mode: "between",
    after: [{ revisionId: "A" }],
    before: [{ revisionId: "B" }],
  });
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  expect(f.flow.getSnapshot().creation?.before.map((r) => r.revisionId)).toEqual(["B"]);
  const resized = f.frame();
  const stale = f.flow.creationActions(resized);
  resized.terminalWidth = 24;
  stale.create();
  await tickTestFlow();
  expect(f.applied).toEqual([]);
  f.flow.handleKey({ name: "escape" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.controller.getSnapshot().marks).toEqual([]);
});

test("cancelling pending creation disposes late preparation and exits before fresh entry", async () => {
  const f = await createTestFlow();
  const delayed = deferredTestFlow<ExtensionVcsMutationPreparation>();
  f.runtime.prepare = async () => delayed.promise;
  expect(await f.flow.beginCreation()).toBe(true);
  await tickTestFlow();
  await chooseTestCreationBefore(f);
  expect(f.flow.getSnapshot().phase).toBe("preparing");
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  const cancelled = f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  delayed.resolve({
    kind: "ready",
    prepared: f.prepareTest({ kind: "create", mode: "on-top", parents: [{ revisionId: "A" }] }),
  });
  await cancelled;
  expect(f.disposed).toHaveLength(1);
  expect(f.applied).toEqual([]);
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.flow.getSnapshot().visit).toBeNull();
  await f.controller.select(1, 20);
  f.runtime.prepare = async (request) => ({ kind: "ready", prepared: f.prepareTest(request) });
  expect(await f.flow.beginCreation()).toBe(true);
  await tickTestFlow();
  expect(f.flow.getSnapshot().creation?.after.map((r) => r.revisionId)).toEqual(["B"]);
});

test("creation captures plural persistent marks and never clears them with local draft edits", async () => {
  const f = await createTestFlow();
  await f.controller.queueRevisionSelection();
  await f.controller.select(1, 20);
  await f.controller.queueRevisionSelection();
  const marks = f.controller.getSnapshot().marks;
  expect(await f.flow.beginCreation()).toBe(true);
  const s = f.flow.getSnapshot(),
    oldActions = f.flow.creationActions(f.frame());
  expect(s.creation?.after.map((r) => r.revisionId)).toEqual(["A", "B"]);
  await f.controller.select(2, 20);
  oldActions.selectBefore();
  await tickTestFlow();
  expect(f.flow.getSnapshot().creation?.after.map((r) => r.revisionId)).toEqual(["A", "B"]);
  expect(f.flow.getSnapshot().creation?.before.map((r) => r.revisionId)).toEqual(["C"]);
  expect(f.controller.getSnapshot().marks).toBe(marks);
  await f.flow.cancelVisit(s.visit!);
  expect(f.controller.getSnapshot().marks).toBe(marks);
  expect(await f.flow.beginCreation()).toBe(true);
  oldActions.selectBefore();
  await tickTestFlow();
  expect(f.flow.getSnapshot().creation?.after).toHaveLength(2);
});

test("cancelling creation entry cannot resurrect an earlier visit's targets", async () => {
  const f = await createTestFlow();
  expect(await f.flow.beginCreation()).toBe(true);
  await f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  const availability =
    deferredTestFlow<Awaited<ReturnType<HistoryMutationRuntime["availability"]>>>();
  f.runtime.availability = async () => availability.promise;
  const entry = f.flow.beginCreation();
  await tickTestFlow();
  expect(f.flow.getSnapshot().creation).toBeNull();
  const cancelled = f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  availability.resolve({ kind: "supported", kinds: ["create"], providerVersion: "test" });
  await entry;
  await cancelled;
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.flow.getSnapshot().visit).toBeNull();
  expect(f.flow.getSnapshot().creation).toBeNull();
});

test("creation automatically prepares in history and executes once on ready Enter", async () => {
  const f = await createTestFlow();
  expect(await f.flow.beginCreation()).toBe(true);
  await tickTestFlow();
  await chooseTestCreationBefore(f);
  expect(f.flow.getSnapshot().prepared?.request.kind).toBe("create");
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  expect(f.applied).toEqual([]);
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.applied).toHaveLength(1);
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.applied).toHaveLength(1);
});

test("Enter while creation is checking never becomes a later command", async () => {
  const f = await createTestFlow();
  const delayed = deferredTestFlow<ExtensionVcsMutationPreparation>();
  let request!: ExtensionVcsMutationRequest;
  f.runtime.prepare = async (r) => {
    request = r;
    return delayed.promise;
  };
  await f.flow.beginCreation();
  await tickTestFlow();
  await chooseTestCreationBefore(f);
  const checking = creationPickerLayout(
    f.flow.getSnapshot(),
    f.frame(),
    f.flow.creationActions(f.frame()),
  );
  expect(checking.lines).toContain("Checking…");
  expect(checking.actionRows.flat().some((a) => a.label === "Create")).toBe(false);
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  delayed.resolve({ kind: "ready", prepared: f.prepareTest(request) });
  await tickTestFlow();
  expect(f.flow.creationActions(f.frame()).ready).toBe(true);
  expect(f.applied).toEqual([]);
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.applied).toHaveLength(1);
});

test("creation role changes invalidate ready callbacks and dispose obsolete preparation", async () => {
  const f = await createTestFlow();
  await f.flow.beginCreation();
  await tickTestFlow();
  await chooseTestCreationBefore(f);
  const stale = f.flow.creationActions(f.frame());
  const old = f.flow.getSnapshot().prepared!.handleId;
  await f.controller.select(2, 20);
  stale.selectBefore();
  await tickTestFlow();
  expect(f.disposed.filter((id) => id === old)).toHaveLength(1);
  stale.create();
  stale.selectBefore();
  await tickTestFlow();
  expect(f.applied).toEqual([]);
  expect(f.flow.getSnapshot().creation?.after.map((r) => r.revisionId)).toEqual(["A"]);
  expect(f.flow.getSnapshot().prepared?.request).toMatchObject({ kind: "create", mode: "between" });
});

test("editing insertion during pending preparation disposes the late handle before preparing new boundaries", async () => {
  const f = await createTestFlow();
  const delayed = deferredTestFlow<ExtensionVcsMutationPreparation>();
  const requests: ExtensionVcsMutationRequest[] = [];
  f.runtime.prepare = async (request) => {
    requests.push(request);
    return requests.length === 1
      ? delayed.promise
      : { kind: "ready", prepared: f.prepareTest(request) };
  };
  await f.flow.beginCreation();
  await tickTestFlow();
  await chooseTestCreationBefore(f);
  await f.controller.select(1, 20);
  f.flow.creationActions(f.frame()).selectBefore();
  await tickTestFlow();
  expect(f.flow.getSnapshot().prepared).toBeNull();
  expect(f.flow.creationActions(f.frame()).ready).toBe(false);
  const old = f.prepareTest(requests[0]!);
  delayed.resolve({ kind: "ready", prepared: old });
  await tickTestFlow();
  expect(f.disposed.filter((id) => id === old.handleId)).toHaveLength(1);
  expect(requests).toMatchObject([{ mode: "between", before: [{ revisionId: "B" }] }]);
  expect(f.flow.getSnapshot().creation?.before).toEqual([]);
  expect(f.flow.creationActions(f.frame()).ready).toBe(false);
  await chooseTestCreationBefore(f);
  expect(requests).toHaveLength(2);
  expect(f.flow.creationActions(f.frame()).ready).toBe(true);
  expect(f.applied).toEqual([]);
});

test("creation keeps overflowing warnings inline with fixed actions", async () => {
  const f = await createTestFlow();
  await f.flow.beginCreation();
  await tickTestFlow();
  await chooseTestCreationBefore(f);
  const base = f.flow.getSnapshot();
  const parents = Array.from({ length: 16 }, (_, i) => ({
    revisionId: `target${String(i).padStart(2, "0")}`,
  }));
  const state = {
    ...base,
    creation: { ...base.creation!, after: parents },
    prepared: {
      ...base.prepared!,
      projection: {
        ...base.prepared!.projection,
        warnings: parents.map((ref) => `Native conflict warning for ${ref.revisionId}.`),
      },
    },
  };
  const actions = f.flow.creationActions(f.frame());
  const first = creationPickerLayout(state, f.frame(), actions);
  expect(first.overflow).toBe(true);
  expect(first.actionRows.flat().map((a) => a.label)).toContain("Create");
  const seen = new Set<string>();
  for (let scroll = 0; scroll <= first.maxScroll; scroll++) {
    const page = creationPickerLayout({ ...state, scroll }, f.frame(), actions);
    for (const line of page.lines) seen.add(line);
    expect(page.actionRows.flat().map((a) => a.label)).toContain("Create");
  }
  const all = [...seen].join("\n");
  for (const parent of parents) expect(all).toContain(parent.revisionId);
  expect(all).toContain("Native conflict warning");
  const narrow = creationPickerLayout(state, f.frame(24, 12), actions);
  expect(narrow.tooSmall).toBe(true);
  expect(narrow.actionRows.flat().map((a) => a.label)).toEqual(["Cancel"]);
});

test("creation omits routine placement prose while keeping bookmark consequences and warnings", async () => {
  const f = await createTestFlow();
  await f.flow.beginCreation();
  await chooseTestCreationBefore(f);
  const base = f.flow.getSnapshot();
  const state = {
    ...base,
    prepared: {
      ...base.prepared!,
      projection: {
        ...base.prepared!.projection,
        notes: [
          "Keeps your current logical working copy.",
          "1 existing revision will be rewritten.",
          "2 existing revisions will be rewritten.",
          "Bookmark topic will change.",
        ],
        warnings: ["JJ will leave conflicts in 1 revision."],
      },
    },
  };
  const layout = creationPickerLayout(state, f.frame(), f.flow.creationActions(f.frame()));
  expect(layout.title).toBe("");
  expect(layout.lines).toEqual([
    "Bookmark topic will change.",
    "JJ will leave conflicts in 1 revision.",
  ]);
  expect(layout.actionRows.flat().map((action) => action.label)).toEqual([
    "Remove Before",
    "Create",
    "Cancel",
  ]);
});

test("private creation descriptors retain the generic confirmation presentation", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("rebase");
  f.flow.openModal(testCustomModal());
  f.flow.start(
    { kind: "create", mode: "on-top", parents: [{ revisionId: "A" }] },
    { reopen: () => undefined },
  );
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("confirmation");
  expect(f.flow.getSnapshot().modal?.presentation).toBe("overlay");
  expect(f.flow.confirmationToggles()).toEqual([]);
});

for (const conflict of [false, true])
  test(`creation settles into browsing or inline conflict attention (${conflict})`, async () => {
    const f = await createTestFlow();
    let prepared!: ExtensionVcsMutationPrepared;
    f.runtime.prepare = async (r) => ({ kind: "ready", prepared: (prepared = f.prepareTest(r)) });
    f.runtime.apply = async (id) => {
      f.applied.push(id);
      const result = createTestCleanCreationResult(prepared);
      result.verdict.notes.push("2 existing revisions rewritten.");
      if (conflict) result.verdict.warnings.push("JJ left conflicts in 1 revision.");
      return result;
    };
    await f.flow.beginCreation();
    await chooseTestCreationBefore(f);
    f.flow.creationActions(f.frame()).create();
    await tickTestFlow();
    expect(f.applied).toHaveLength(1);
    expect(f.flow.getSnapshot().phase).toBe(conflict ? "result" : "idle");
    if (conflict) {
      expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
      const lines = creationPickerLayout(
        f.flow.getSnapshot(),
        f.frame(),
        f.flow.creationActions(f.frame()),
      ).lines.join("\n");
      expect(lines).toBe("JJ left conflicts in 1 revision.");
      expect(
        creationPickerLayout(f.flow.getSnapshot(), f.frame(), f.flow.creationActions(f.frame()))
          .title,
      ).toBe("");
      expect(f.flow.getSnapshot().resultNotice).toBeNull();
    } else {
      expect(f.flow.getSnapshot().modal).toBeNull();
      expect(f.flow.getSnapshot().resultNotice).toBeNull();
    }
  });

test("creation returns quietly when a rewritten revision was already conflicted and divergent", async () => {
  const f = await createTestFlow();
  let prepared!: ExtensionVcsMutationPrepared;
  f.runtime.prepare = async (r) => ({ kind: "ready", prepared: (prepared = f.prepareTest(r)) });
  f.runtime.apply = async (id) => {
    f.applied.push(id);
    const result = createTestCleanCreationResult(prepared);
    if (result.change.kind !== "read") throw new Error("Expected readback");
    const version = {
      ...result.change.value.revisions[0]!.after[0]!,
      revisionId: "B-old",
      logicalId: "b-logical",
      hasConflict: true,
      isDivergent: true,
    };
    result.change.value.revisions.push({
      logicalId: "b-logical",
      before: [version],
      after: [{ ...version, revisionId: "B-new" }],
    });
    return result;
  };
  await f.flow.beginCreation();
  await chooseTestCreationBefore(f);
  f.flow.creationActions(f.frame()).create();
  await tickTestFlow();
  expect(f.applied).toHaveLength(1);
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", modal: null });
});

for (const entry of ["direct", "insert"] as const)
  for (const evidence of ["note", "bookmark", "both", "headline"] as const)
    test(`${entry} preserves non-routine completion attention from ${evidence}`, async () => {
      const f = await createTestFlow();
      let prepared!: ExtensionVcsMutationPrepared;
      f.runtime.prepare = async (r) => ({ kind: "ready", prepared: (prepared = f.prepareTest(r)) });
      f.runtime.apply = async (id) => {
        f.applied.push(id);
        const result = createTestCleanCreationResult(prepared);
        if (evidence === "note" || evidence === "both")
          result.verdict.notes.push("Bookmark topic changed.");
        if ((evidence === "bookmark" || evidence === "both") && result.change.kind === "read")
          result.change.value.bookmarks.push({
            name: "topic",
            before: [{ revisionId: "A", logicalId: "a-logical" }],
            after: [{ revisionId: "B", logicalId: "b-logical" }],
            followsRevision: false,
            isConflicted: false,
          });
        if (evidence === "headline")
          result.verdict.headline =
            "Creation completed; inspect the retained bookmark consequence.";
        return result;
      };
      if (entry === "direct") {
        await f.flow.createRevision();
        await tickTestFlow();
        await tickTestFlow();
      } else {
        await f.flow.beginCreation();
        await chooseTestCreationBefore(f);
        f.flow.creationActions(f.frame()).create();
      }
      await tickTestFlow();
      expect(f.applied).toHaveLength(1);
      expect(f.flow.getSnapshot().phase).toBe("result");
      expect(f.flow.getSnapshot().resultNotice).toBeNull();
      expect(
        creationPickerLayout(f.flow.getSnapshot(), f.frame(), f.flow.creationActions(f.frame()))
          .lines,
      ).toEqual([
        evidence === "headline"
          ? "Creation completed; inspect the retained bookmark consequence."
          : "Bookmark topic changed.",
      ]);
    });

test("a creation that stays on screen always has a line, whatever its bookmark is called", async () => {
  const f = await createTestFlow();
  const prepared = f.prepareTest({
    kind: "create",
    mode: "on-top",
    parents: [{ revisionId: "A", logicalId: "a-logical" }],
  });
  for (const name of ["new", "a", "edit", "topic"]) {
    const result = createTestCleanCreationResult(prepared);
    if (result.change.kind !== "read") throw new Error("fixture");
    result.change.value.bookmarks.push({
      name,
      before: [{ revisionId: "A", logicalId: "a-logical" }],
      after: [{ revisionId: "B", logicalId: "b-logical" }],
      followsRevision: false,
      isConflicted: false,
    });
    expect(isCleanCreationResult(result)).toBe(false);
    expect(creationOutcomeLines(result), name).toEqual([`Bookmark ${name} changed.`]);
  }
  const foreign = createTestCleanCreationResult(prepared);
  if (foreign.change.kind !== "read") throw new Error("fixture");
  foreign.change.value.operations = [];
  expect(isCleanCreationResult(foreign)).toBe(false);
  expect(creationOutcomeLines(foreign).length).toBeGreaterThan(0);
});

for (const entry of ["direct", "insert"] as const)
  test(`${entry} closes a clean creation once its failed refresh is retried`, async () => {
    const f = await createTestFlow();
    let prepared!: ExtensionVcsMutationPrepared;
    let refresh = false;
    f.runtime.prepare = async (r) => ({ kind: "ready", prepared: (prepared = f.prepareTest(r)) });
    f.runtime.apply = async (id) => {
      f.applied.push(id);
      return createTestCleanCreationResult(prepared);
    };
    f.controller.refreshAfterMutation = async () => refresh;
    if (entry === "direct") {
      await f.flow.createRevision();
      await tickTestFlow();
      await tickTestFlow();
    } else {
      await f.flow.beginCreation();
      await chooseTestCreationBefore(f);
      f.flow.creationActions(f.frame()).create();
    }
    await tickTestFlow();
    expect(f.flow.getSnapshot()).toMatchObject({ phase: "result", refreshFailed: true });
    refresh = true;
    await f.flow.retryRefresh();
    expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", modal: null, result: null });
    expect(f.applied).toHaveLength(1);
  });

for (const isWorkingCopyStale of [false, true])
  test(`New between keeps why its last check refused, stale working copy=${isWorkingCopyStale}`, async () => {
    const f = await createTestFlow();
    f.runtime.apply = async (id) => {
      f.applied.push(id);
      return {
        kind: "not-run",
        reason: "changed",
        detail: "History or your files changed after this preview was shown.",
        revisions: [],
        refreshed: {
          kind: "refused",
          reason: "A chosen revision changed after history was loaded.",
          ...(isWorkingCopyStale ? { isWorkingCopyStale } : {}),
        },
      };
    };
    await f.flow.beginCreation();
    await chooseTestCreationBefore(f);
    f.flow.creationActions(f.frame()).create();
    await tickTestFlow();
    expect(f.applied).toHaveLength(1);
    expect(f.flow.getSnapshot().reason).toBe(
      isWorkingCopyStale
        ? MUTATION_STALE_NOTICE
        : "A chosen revision changed after history was loaded.",
    );
  });

test("creation refresh retry and Close never redispatch and retain unresolved recovery", async () => {
  const f = await createTestFlow();
  let prepared!: ExtensionVcsMutationPrepared;
  let refresh = false;
  f.runtime.prepare = async (r) => ({ kind: "ready", prepared: (prepared = f.prepareTest(r)) });
  f.runtime.apply = async (id) => {
    f.applied.push(id);
    return createTestCleanCreationResult(prepared);
  };
  f.controller.refreshAfterMutation = async () => refresh;
  await f.flow.beginCreation();
  await tickTestFlow();
  await chooseTestCreationBefore(f);
  f.flow.creationActions(f.frame()).create();
  await tickTestFlow();
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  await f.flow.retryRefresh();
  expect(f.applied).toHaveLength(1);
  f.flow.closeResult();
  expect(f.flow.getSnapshot().result).toBeNull();
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
  refresh = true;
  await f.flow.retryRefresh();
  expect(f.flow.getSnapshot().refreshFailed).toBe(false);
  expect(f.applied).toHaveLength(1);
});

test("creation cleanup failure during target replacement blocks new preparation and execution", async () => {
  const f = await createTestFlow();
  await f.flow.beginCreation();
  await tickTestFlow();
  await chooseTestCreationBefore(f);
  let prepares = 0;
  f.runtime.prepare = async (r) => {
    prepares++;
    return { kind: "ready", prepared: f.prepareTest(r) };
  };
  f.runtime.dispose = async () => {
    throw new Error("cleanup is still pending");
  };
  await f.controller.select(2, 20);
  f.flow.creationActions(f.frame()).selectBefore();
  await tickTestFlow();
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
  expect(f.flow.getSnapshot().reason).toContain("cleanup is still pending");
  f.flow.creationActions(f.frame()).create();
  await tickTestFlow();
  expect(prepares).toBe(0);
  expect(f.applied).toEqual([]);
  f.runtime.dispose = async () => undefined;
});

test("ordered Space toggles keep fixed sources and never queue Enter for removed targets", async () => {
  const f = await createTestFlow();
  await f.flow.beginCreation();
  await tickTestFlow();
  await f.controller.select(1, 20);
  f.flow.handleKey({ name: "space" } as KeyEvent, f.frame());
  f.flow.handleKey({ name: "space" } as KeyEvent, f.frame());
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.flow.getSnapshot().creation).toMatchObject({
    mode: "between",
    after: [{ revisionId: "A" }],
    before: [],
    parents: [{ revisionId: "A" }],
  });
  expect(f.flow.getSnapshot().prepared).toBeNull();
  expect(f.flow.creationActions(f.frame()).ready).toBe(false);
  expect(f.applied).toEqual([]);
});

for (const phase of ["preparation", "stale-handle", "cancelled"] as const) {
  test(`inline creation ${phase} recovery names an available action`, async () => {
    const f = await createTestFlow();
    const prepare = f.runtime.prepare;
    if (phase === "preparation") f.runtime.prepare = async () => ({ kind: "cancelled" });
    else f.runtime.apply = async () => ({ kind: "not-run", reason: phase });
    await f.flow.beginCreation();
    await chooseTestCreationBefore(f);
    if (phase !== "preparation") {
      f.flow.creationActions(f.frame()).create();
      await tickTestFlow();
    }
    const snapshot = f.flow.getSnapshot();
    const layout = creationPickerLayout(snapshot, f.frame(), f.flow.creationActions(f.frame()));
    expect(snapshot.phase).toBe("creation");
    expect(layout.lines.join(" ")).toContain("Change the targets to check again.");
    expect(layout.lines.join(" ")).not.toContain("Preview again");
    expect(f.flow.creationActions(f.frame()).ready).toBe(false);
    f.runtime.prepare = prepare;
    await chooseTestCreationBefore(f, 2);
    expect(f.flow.creationActions(f.frame()).ready).toBe(true);
    expect(f.applied).toEqual([]);
  });
}

test("ordinary New revision applies once without a second Create action", async () => {
  const f = await createTestFlow();
  let prepared!: ExtensionVcsMutationPrepared;
  f.runtime.prepare = async (request) => ({
    kind: "ready",
    prepared: (prepared = f.prepareTest(request)),
  });
  f.runtime.apply = async (id) => {
    f.applied.push(id);
    return createTestCleanCreationResult(prepared);
  };
  expect(await f.flow.createRevision()).toBe(true);
  await tickTestFlow();
  await tickTestFlow();
  await tickTestFlow();
  expect(f.applied).toHaveLength(1);
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.flow.getSnapshot().result).toBeNull();
  expect(f.flow.getSnapshot().resultNotice).toBeNull();
  expect(f.controller.getSnapshot().notice).toContain(
    "Revision createdlogical is outside this history view.",
  );
});

test("direct creation captures plural parents once and ignores repeated entry while preparing", async () => {
  const f = await createTestFlow();
  await f.controller.queueRevisionSelection();
  await f.controller.select(1, 20);
  await f.controller.queueRevisionSelection();
  const marks = f.controller.getSnapshot().marks;
  const delayed = deferredTestFlow<ExtensionVcsMutationPreparation>();
  let request!: ExtensionVcsMutationRequest;
  let prepared!: ExtensionVcsMutationPrepared;
  f.runtime.prepare = async (r) => {
    request = r;
    return delayed.promise;
  };
  f.runtime.apply = async (id) => {
    f.applied.push(id);
    return createTestCleanCreationResult(prepared);
  };
  expect(await f.flow.createRevision()).toBe(true);
  await tickTestFlow();
  expect(await f.flow.createRevision()).toBe(false);
  expect(await f.flow.beginCreation()).toBe(false);
  const layout = creationPickerLayout(
    f.flow.getSnapshot(),
    f.frame(24, 12),
    f.flow.creationActions(f.frame()),
  );
  expect(layout.title).toBe("Creating revision…");
  expect(layout.tooSmall).toBe(false);
  expect(layout.actionRows.flat().map((a) => a.label)).toEqual(["Cancel"]);
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  f.flow.handleKey({ name: "x" } as KeyEvent, f.frame());
  await f.controller.select(0, 20);
  expect(request).toMatchObject({
    kind: "create",
    mode: "on-top",
    parents: [{ revisionId: "A" }, { revisionId: "B" }],
  });
  prepared = f.prepareTest(request);
  delayed.resolve({ kind: "ready", prepared });
  await tickTestFlow();
  await tickTestFlow();
  expect(f.applied).toEqual([prepared.handleId]);
  expect(f.controller.getSnapshot().marks).toEqual(marks);
});

test("Escape during direct preparation joins and disposes its late handle without creating", async () => {
  const f = await createTestFlow();
  const delayed = deferredTestFlow<ExtensionVcsMutationPreparation>();
  let request!: ExtensionVcsMutationRequest;
  f.runtime.prepare = async (r) => {
    request = r;
    return delayed.promise;
  };
  await f.flow.createRevision();
  await tickTestFlow();
  const cancelled = f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  const prepared = f.prepareTest(request);
  delayed.resolve({ kind: "ready", prepared });
  await cancelled;
  await tickTestFlow();
  expect(f.applied).toEqual([]);
  expect(f.disposed).toEqual([prepared.handleId]);
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", visit: null });
});

for (const reason of ["stale-handle", "cancelled", "changed"] as const)
  test(`direct ${reason} dispatch requires a fresh invocation and never applies a refreshed plan`, async () => {
    const f = await createTestFlow();
    let prepared!: ExtensionVcsMutationPrepared;
    let refreshed!: ExtensionVcsMutationPrepared;
    f.runtime.prepare = async (request) => ({
      kind: "ready",
      prepared: (prepared = f.prepareTest(request)),
    });
    f.runtime.apply = async (id) => {
      f.applied.push(id);
      return reason === "changed"
        ? {
            kind: "not-run",
            reason,
            detail: "Review the updated preview.",
            revisions: [],
            refreshed: { kind: "ready", prepared: (refreshed = f.prepareTest(prepared.request)) },
          }
        : { kind: "not-run", reason };
    };
    await f.flow.createRevision();
    await tickTestFlow();
    await tickTestFlow();
    const snapshot = f.flow.getSnapshot();
    const layout = creationPickerLayout(snapshot, f.frame(), f.flow.creationActions(f.frame()));
    expect(snapshot).toMatchObject({ phase: "result", visit: null });
    expect(layout.lines.join(" ")).toContain("Close, then choose New revision again.");
    expect(layout.lines.join(" ")).not.toContain("preview");
    expect(layout.actionRows.flat().map((a) => a.label)).toEqual(["Close"]);
    expect(f.applied).toEqual([prepared.handleId]);
    if (reason === "changed")
      expect(f.disposed.filter((id) => id === refreshed.handleId)).toHaveLength(1);
    if (reason !== "changed") {
      f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
      await tickTestFlow();
    }
    expect(f.applied).toHaveLength(1);
    await f.controller.select(1, 20);
    f.runtime.apply = async (id) => {
      f.applied.push(id);
      return createTestCleanCreationResult(prepared);
    };
    expect(await f.flow.createRevision()).toBe(true);
    await tickTestFlow();
    await tickTestFlow();
    expect(prepared.request).toMatchObject({ kind: "create", parents: [{ revisionId: "B" }] });
    expect(f.applied).toHaveLength(2);
  });

test("cancelled direct preparation exits; a permanent refusal retains its concrete reason", async () => {
  const f = await createTestFlow();
  f.runtime.prepare = async () => ({ kind: "cancelled" });
  await f.flow.createRevision();
  await tickTestFlow();
  await tickTestFlow();
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", visit: null });
  f.runtime.prepare = async () => ({ kind: "refused", reason: "This repository is read-only." });
  await f.flow.createRevision();
  await tickTestFlow();
  await tickTestFlow();
  const layout = creationPickerLayout(
    f.flow.getSnapshot(),
    f.frame(),
    f.flow.creationActions(f.frame()),
  );
  expect(layout.lines).toContain("This repository is read-only.");
  expect(layout.actionRows.flat().map((a) => a.label)).toEqual(["Close"]);
  expect(f.applied).toEqual([]);
});

test("direct changed-plan cleanup failure stays recoverable without applying either plan", async () => {
  const f = await createTestFlow();
  let original!: ExtensionVcsMutationPrepared;
  let refreshed!: ExtensionVcsMutationPrepared;
  f.runtime.prepare = async (r) => ({ kind: "ready", prepared: (original = f.prepareTest(r)) });
  f.runtime.apply = async (id) => {
    f.applied.push(id);
    return {
      kind: "not-run",
      reason: "changed",
      detail: "History changed.",
      revisions: [],
      refreshed: { kind: "ready", prepared: (refreshed = f.prepareTest(original.request)) },
    };
  };
  let canDispose = false;
  f.runtime.dispose = async (id) => {
    if (id === refreshed.handleId && !canDispose) throw new Error("cleanup unavailable");
    f.disposed.push(id);
  };
  await f.flow.createRevision();
  await tickTestFlow();
  await tickTestFlow();
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "result", visit: null, refreshFailed: true });
  const layout = creationPickerLayout(
    f.flow.getSnapshot(),
    f.frame(),
    f.flow.creationActions(f.frame()),
  );
  expect(layout.lines.join(" ")).toContain("cleanup unavailable");
  expect(layout.actionRows.flat().map((a) => a.label)).toContain("Retry refresh");
  expect(await f.flow.createRevision()).toBe(false);
  canDispose = true;
  await f.flow.retryRefresh();
  expect(f.disposed.filter((id) => id === refreshed.handleId)).toHaveLength(1);
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", refreshFailed: false });
  expect(f.applied).toEqual([original.handleId]);
});

test("New between reserves unmodified Space and passes Shift+Space to history paging", async () => {
  const f = await createTestFlow();
  await f.flow.beginCreation();
  await f.controller.select(1, 20);
  expect(f.flow.handleKey({ name: "space", shift: true } as KeyEvent, f.frame())).toBe(false);
  await tickTestFlow();
  expect(f.flow.getSnapshot().creation?.before).toEqual([]);
  expect(f.flow.handleKey({ name: "space" } as KeyEvent, f.frame())).toBe(true);
  await tickTestFlow();
  expect(f.flow.getSnapshot().creation?.before.map((r) => r.revisionId)).toEqual(["B"]);
});

test("ordinary New keeps Space available to history navigation", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("create", "direct");
  expect(f.flow.handleKey({ name: "space" } as KeyEvent, f.frame())).toBe(false);
  expect(f.flow.getSnapshot().creation?.before).toEqual([]);
});

for (const scenario of [
  "surviving-version",
  "selected-into",
  "unselected-into",
  "uncertain-rewrite",
] as const)
  test(`plural Squash reconciles exact removals with ${scenario} in the same logical group`, async () => {
    const row = (revisionId: string, logicalId: string): ExtensionVcsHistoryCommit => ({
      revisionId,
      logicalId,
      displayId: revisionId,
      subject: revisionId,
      parentRevisionIds: [],
      authorName: "Test",
      authoredAt: "2026-10-27T00:00:00Z",
      decorations: [],
    });
    const sharedInto = scenario === "selected-into" || scenario === "unselected-into";
    let rows = [
      row("A", "same"),
      row("C", "same"),
      row("U", "same"),
      row("D", sharedInto ? "same" : "dest"),
    ];
    const f = await createTestFlow(() => rows);
    f.controller.toggleMark(0);
    f.controller.toggleMark(1);
    if (scenario === "selected-into") f.controller.toggleMark(3);
    await f.controller.select(3, 20);
    await f.flow.beginSources("squash");
    await readySquashTest(f);
    const prepared = f.flow.getSnapshot().prepared!;
    const observed = (commit: ExtensionVcsHistoryCommit) => ({
      ...prepared.facts.revisions[0]!,
      revisionId: commit.revisionId,
      logicalId: commit.logicalId,
      description: commit.subject + "\n",
    });
    const [a, c, u, d] = rows.map(observed);
    const nextD = { ...d!, revisionId: "D2" };
    const uncertain = scenario === "uncertain-rewrite";
    const before = sharedInto ? [a!, c!, u!, d!] : [a!, c!, u!];
    const after = uncertain ? [{ ...a!, revisionId: "A2" }] : sharedInto ? [u!, nextD] : [u!];
    const refresh = f.controller.refreshAfterMutation.bind(f.controller);
    let removedIds: readonly string[] = [];
    f.controller.refreshAfterMutation = async (guard, removed) => {
      removedIds = removed ?? [];
      return refresh(guard, removed);
    };
    f.runtime.apply = async () => ({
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
          operations: [],
          bookmarks: [],
          revisions: [
            { logicalId: "same", before, after },
            ...(sharedInto ? [] : [{ logicalId: "dest", before: [d!], after: [nextD] }]),
          ],
        },
      },
      verdict: {
        outcome: uncertain ? "unexpected" : "completed",
        headline: "Actual Squash",
        notes: [],
        warnings: [],
        named: [],
        ...(uncertain ? {} : { selectAfter: { revisionId: "D2", logicalId: nextD.logicalId } }),
      },
      isWorkingCopyStale: false,
    });
    rows = uncertain
      ? [row("A2", "same"), row("D2", "dest")]
      : [row("U", "same"), row("D2", nextD.logicalId!)];
    f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
    await tickTestFlow();
    await tickTestFlow();
    expect([...removedIds].sort()).toEqual(uncertain ? [] : ["A", "C"]);
    if (uncertain) expect(f.controller.getSnapshot().marks.length).toBeGreaterThan(0);
    else if (scenario === "selected-into")
      // Multiple native versions keep Into intent unresolved rather than guessing a sibling.
      expect(f.controller.getSnapshot().marks).toMatchObject([
        { kind: "unresolved", reason: "ambiguous", mark: { revisionId: "D" } },
      ]);
    else expect(f.controller.getSnapshot().marks).toEqual([]);
  });

test("Rebase compact destination and Find share measured space; tiny destinations cannot preview", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("rebase");
  await f.controller.select(1, 20);
  await tickTestFlow();
  for (const width of [42, 80, 120]) {
    const layout = rebaseDockLayout(f.flow, f.frame(width, 24));
    expect(layout.tooSmall).toBe(false);
    expect(layout.rows).toBeLessThanOrEqual(8);
    expect(layout.actionRows.flat().some((a) => a.id === "rebase")).toBe(true);
  }
  const small = rebaseDockLayout(f.flow, f.frame(24, 8));
  expect(small.tooSmall).toBe(true);
  expect(small.actionRows.flat().some((a) => a.id === "rebase")).toBe(false);
  f.flow
    .getSnapshot()
    .modal!.handleKey({ name: "enter", sequence: "\r" } as KeyEvent, f.frame(24, 8));
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("destination");
});

test("custom rebase modal keeps its geometry", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("rebase");
  f.flow.openModal(testCustomModal());
  expect(f.flow.hasBuiltInRebasePresentation()).toBe(false);
  expect(f.flow.getSnapshot().modal!.rows!(f.frame())).toBe(4);
});

test("off-view invalid Rebase target explains why Preview is withheld", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("rebase");
  const visit = f.flow.getSnapshot().visit!;
  f.flow.choosePlacement(visit, "before");
  await tickTestFlow();
  // A retained Find result can be outside the mounted history rows.
  const commit = {
    ...f.controller.getSnapshot().rows[1]!.commit,
    revisionId: "OFFVIEW",
    isImmutable: true,
  };
  f.flow.destinationCandidate = () => commit;
  const snapshot = { ...f.flow.getSnapshot(), foundDestination: commit, reason: "" };
  const getSnapshot = jest.spyOn(f.flow, "getSnapshot").mockReturnValue(snapshot);
  const layout = rebaseDockLayout(f.flow, f.frame());
  expect(layout.actionRows.flat().some((action) => action.id === "rebase")).toBe(false);
  expect(layout.lines.join(" ")).toContain("immutable");
  getSnapshot.mockRestore();
  await f.flow.shutdown();
});

test("wrapped Rebase refusal keeps destination, Find and Back at the same height", async () => {
  const f = await createTestFlow(undefined, {
    expressions: (text) => ({ names: text }),
    query: {
      open: async () => {
        throw Error("Find must not query before Search");
      },
      accept: async () => {
        throw Error("Find must not replace history");
      },
    },
  });
  await f.flow.beginSources("rebase");
  const visit = f.flow.getSnapshot().visit!;
  await f.controller.select(1, 20);
  const reason =
    "The exact captured destination cannot be used because its parents have changed. ".repeat(4);
  f.runtime.prepare = async () => ({ kind: "refused", reason });
  await tickTestFlow();
  const rows = rebaseDockLayout(f.flow, f.frame(42, 24)).rows;
  expect(rows).toBeGreaterThan(4);
  f.flow.openDestinationSearch(visit);
  await tickTestFlow();
  expect(f.flow.getSnapshot().find).not.toBeNull();
  expect(rebaseDockLayout(f.flow, f.frame(42, 24)).rows).toBe(rows);
  f.flow.closeDestinationSearch(visit, f.flow.getSnapshot().attempt);
  await tickTestFlow();
  expect(rebaseDockLayout(f.flow, f.frame(42, 24)).rows).toBe(rows);
  expect(f.flow.getSnapshot().reason).toBe(reason);
  expect(f.applied).toHaveLength(0);
});

test("quiet Rebase preparation retains a working mouse Cancel before Checking", async () => {
  const f = await createTestFlow();
  const pending = deferredTestFlow<ExtensionVcsMutationPreparation>();
  let request!: ExtensionVcsMutationRequest;
  f.runtime.prepare = (value) => {
    request = value;
    return pending.promise;
  };
  await f.flow.beginSources("rebase");
  await f.controller.select(1, 20);
  await tickTestFlow();
  expect(f.flow.getSnapshot().checkingVisible).toBe(false);
  /** Find the actual shared action control rather than invoking keyboard cancellation. */
  function cancelAction(tree: unknown): (() => void) | undefined {
    if (Array.isArray(tree)) return tree.map(cancelAction).find(Boolean);
    if (!isValidElement<Record<string, unknown>>(tree)) return;
    if (Array.isArray(tree.props.actions)) {
      const action = (tree.props.actions as ConfirmDialogAction[]).find(
        (item) => item.id === "cancel",
      );
      if (action) return action.run;
    }
    return cancelAction(tree.props.children);
  }
  const cancel = cancelAction(RebaseInlineView({ flow: f.flow, frame: f.frame() }));
  expect(cancel).toBeDefined();
  cancel!();
  pending.resolve({ kind: "ready", prepared: f.prepareTest(request) });
  await tickTestFlow();
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.disposed).toHaveLength(1);
  expect(f.applied).toHaveLength(0);
});

for (const custom of [false, true])
  test(`${custom ? "custom" : "owned"} Rebase retains its actual-result presentation owner`, async () => {
    const f = await createTestFlow();
    if (custom) {
      await f.flow.beginSources("rebase");
      f.flow.start(testCustomRequest(), { reopen: () => {} });
      await tickTestFlow();
    } else await f.readyRebase();
    const confirmed = f.flow.getSnapshot();
    f.flow.apply(confirmed.visit!, confirmed.attempt);
    await tickTestFlow();
    await tickTestFlow();
    const result = f.flow.getSnapshot();
    expect(result.phase).toBe("result");
    expect(result.modal?.presentation).toBe(custom ? "overlay" : "docked");
    expect(Boolean(result.rebaseResultInline)).toBe(!custom);
    if (!custom) {
      const layout = rebaseDockLayout(f.flow, f.frame());
      expect(layout.lines.join(" ")).toContain("Nothing ran");
      expect(layout.actionRows.flat().map((action) => action.id)).toEqual(["cancel"]);
      f.flow.handleKey({ name: "tab" } as KeyEvent, f.frame());
      f.flow.handleKey({ name: "o" } as KeyEvent, f.frame());
      expect(f.flow.getSnapshot().details).toBe(false);
      expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
      expect(f.applied).toHaveLength(1);
      layout.actionRows.flat()[0]!.run();
      expect(f.flow.getSnapshot().phase).toBe("idle");
    }
  });

test("unreadable owned Rebase result retains inline diagnostics and refresh-only recovery", async () => {
  const f = await createTestFlow();
  await f.readyRebase();
  let applyCalls = 0;
  f.runtime.apply = async () => {
    applyCalls++;
    throw Error("native readback unavailable. ".repeat(12));
  };
  const confirmed = f.flow.getSnapshot();
  f.flow.apply(confirmed.visit!, confirmed.attempt);
  await tickTestFlow();
  await tickTestFlow();
  expect(f.flow.getSnapshot()).toMatchObject({
    phase: "result",
    rebaseResultInline: true,
    refreshFailed: true,
  });
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  const layout = rebaseDockLayout(f.flow, f.frame(42, 18));
  expect(layout.actionRows.flat().map((action) => action.id)).toEqual(["retry", "cancel"]);
  f.flow.handleKey({ name: "pagedown" } as KeyEvent, f.frame(42, 18));
  expect(f.flow.getSnapshot().scroll).toBeGreaterThan(0);
  await f.flow.retryRefresh(f.flow.getSnapshot().attempt);
  expect(applyCalls).toBe(1);
  // History is current again, but nobody read whether the Rebase ran, so that stays until Esc.
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "result", refreshFailed: false });
  const settled = rebaseDockLayout(f.flow, f.frame());
  expect(settled.lines.join(" ")).toContain("result could not be read");
  expect(settled.actionRows.flat().map((action) => action.id)).toEqual(["cancel"]);
  f.flow.handleKey({ name: "escape" } as KeyEvent, f.frame());
  expect(f.flow.getSnapshot().phase).toBe("idle");
});

for (const custom of [false, true])
  test(`${custom ? "custom" : "owned"} interrupted Rebase keeps its result owner`, async () => {
    const f = await createTestFlow();
    await f.flow.beginSources("rebase");
    if (custom) {
      f.flow.start(testCustomRequest(), { reopen: () => {} });
      await tickTestFlow();
    } else {
      await f.controller.select(1, 20);
      await tickTestFlow();
    }
    const pending = deferredTestFlow<ExtensionVcsMutationResult>();
    f.runtime.apply = () => pending.promise;
    const visit = f.flow.getSnapshot().visit!;
    f.flow.apply(visit, f.flow.getSnapshot().attempt);
    const cancelled = f.flow.cancelVisit(visit);
    pending.resolve({
      kind: "ran",
      process: {
        started: true,
        exitCode: null,
        signal: "SIGINT",
        wasInterrupted: true,
        terminal: "captured",
        terminalRestored: true,
        text: "Interrupted",
      },
      change: { kind: "unread", reason: "Readback unavailable" },
      verdict: {
        outcome: "failed",
        headline: "Interrupted after starting",
        notes: [],
        warnings: [],
        named: [],
      },
      isWorkingCopyStale: false,
    });
    await cancelled;
    expect(f.flow.getSnapshot()).toMatchObject({ phase: "result", rebaseResultInline: !custom });
    expect(f.flow.getSnapshot().modal?.presentation).toBe(custom ? "overlay" : "docked");
  });

test("inline result resize retains Close and recovery without introducing Details", async () => {
  const f = await createTestFlow();
  await f.readyRebase();
  f.runtime.apply = async () => {
    throw Error("Unreadable result");
  };
  f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
  await tickTestFlow();
  await tickTestFlow();
  const normal = rebaseDockLayout(f.flow, f.frame());
  expect(normal.actionRows.flat().map((a) => a.id)).toEqual(["retry", "cancel"]);
  for (const [width, height] of [
    [80, 10],
    [24, 8],
  ]) {
    const small = rebaseDockLayout(f.flow, { ...f.frame(width, height), historyEntryRows: 6 });
    expect(small.actionRows.flat().map((a) => a.id)).toEqual(["cancel"]);
    f.flow.handleKey({ name: "o" } as KeyEvent, f.frame(width, height));
    expect(f.flow.getSnapshot().details).toBe(false);
  }
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
  f.flow.handleKey({ name: "escape" } as KeyEvent, f.frame(24, 8));
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
});

test("owned Rebase admission refusal is inline without provider preparation", async () => {
  const f = await createTestFlow(() => [
    {
      revisionId: "immutable",
      displayId: "immut",
      subject: "Protected",
      parentRevisionIds: [],
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations: [],
      isImmutable: true,
    },
  ]);
  let preparations = 0;
  f.runtime.prepare = async () => {
    preparations++;
    return { kind: "cancelled" };
  };
  await f.flow.beginSources("rebase");
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "result", rebaseResultInline: true });
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  expect(rebaseDockLayout(f.flow, f.frame()).lines.join(" ")).toContain("immutable");
  expect(preparations).toBe(0);
  expect(f.applied).toHaveLength(0);
});

test("long Rebase refusal bounds its slot and keeps full native diagnostics scrollable inline", async () => {
  const f = await createTestFlow();
  const lines = Array.from(
    { length: 40 },
    (_, i) => `Native diagnostic ${i}: captured destination changed.`,
  );
  f.runtime.prepare = async () => ({
    kind: "refused",
    reason: "Native refusal",
    providerText: lines.join("\n"),
  });
  await f.flow.beginSources("rebase");
  await f.controller.select(1, 20);
  await tickTestFlow();
  const frame = { ...f.frame(42, 24), historyHeaderRows: 3 };
  let layout = rebaseDockLayout(f.flow, frame);
  expect(layout.rows).toBeLessThanOrEqual(13);
  expect(layout.overflow).toBe(true);
  expect(layout.lines.join(" ")).toContain("PgUp/PgDn Messages");
  expect(layout.actionRows.flat().map((a) => a.id)).toEqual(["retry-preview", "cancel"]);
  const observed: string[] = [];
  for (let i = 0; i < 50; i++) {
    layout = rebaseDockLayout(f.flow, frame);
    observed.push(...layout.lines);
    if (layout.top === layout.maxScroll) break;
    f.flow.handleKey({ name: "pagedown" } as KeyEvent, frame);
  }
  expect(observed.join("\n")).toContain("Native diagnostic 39:");
  expect(f.flow.getSnapshot().details).toBe(false);
  expect(f.applied).toHaveLength(0);
});

test("short off-view Rebase keeps complete pinned target or withholds Preview", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("rebase");
  const commit = { ...f.controller.getSnapshot().rows[1]!.commit, revisionId: "OFFVIEW" };
  f.flow.destinationCandidate = () => commit;
  const getSnapshot = jest
    .spyOn(f.flow, "getSnapshot")
    .mockReturnValue({ ...f.flow.getSnapshot(), foundDestination: commit });
  const layout = rebaseDockLayout(f.flow, { ...f.frame(42, 12), historyHeaderRows: 3 });
  expect(layout.tooSmall).toBe(true);
  expect(layout.actionRows.flat().map((action) => action.id)).toEqual(["cancel"]);
  expect(layout.lines.join(" ")).toContain("Resize to continue.");
  expect(layout.lines.join(" ")).not.toContain("More… Details");
  getSnapshot.mockRestore();
});

test("retained Preview cannot prepare while Find owns the destination", async () => {
  const f = await createTestFlow(undefined, {
    expressions: (text) => ({ names: text }),
    query: {
      open: async () => {
        throw new Error("No search requested");
      },
      accept: async () => {},
    },
  });
  let prepared = 0;
  f.runtime.prepare = async () => {
    prepared++;
    return { kind: "refused", reason: "Unexpected preparation" };
  };
  await f.flow.beginSources("rebase");
  const visit = f.flow.getSnapshot().visit!;
  await f.controller.select(1, 20);
  await tickTestFlow();
  const count = prepared;
  const attempt = f.flow.getSnapshot().attempt;
  f.flow.openDestinationSearch(visit, attempt);
  await tickTestFlow();
  f.flow.previewDestination(visit, attempt);
  await tickTestFlow();
  expect(prepared).toBe(count);
  expect(f.flow.getSnapshot().phase).toBe("destination");
  expect(f.flow.getSnapshot().find).not.toBeNull();
  expect(f.flow.getSnapshot().attempt).toBe(attempt);
});

/** Reach the ordinary built-in destination without an explicit preview command. */
async function readyInlineRebaseTest(f: {
  controller: Awaited<ReturnType<typeof createTestRevisionSourcePanelController>>;
  flow: HistoryMutationFlowController;
}) {
  await f.flow.beginSources("rebase");
  await f.controller.select(1, 20);
  for (let i = 0; i < 30 && !f.flow.getSnapshot().prepared; i++) await tickTestFlow();
}

test("built-in Rebase prepares on destination navigation and Enter executes without a confirmation modal", async () => {
  const f = await createTestFlow();
  await readyInlineRebaseTest(f);
  const ready = f.flow.getSnapshot();
  expect(ready.prepared?.request).toMatchObject({
    kind: "rebase",
    destination: { revisionId: "B" },
    placement: "onto",
  });
  expect(ready.phase).toBe("destination");
  expect(ready.modal?.presentation).toBe("docked");
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  await tickTestFlow();
  expect(f.applied).toHaveLength(1);
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
});

test("busy Rebase Enter is consumed and never dispatches when its preview becomes ready", async () => {
  const f = await createTestFlow();
  const pending = deferredTestFlow<ExtensionVcsMutationPreparation>();
  let request!: ExtensionVcsMutationRequest;
  f.runtime.prepare = (r) => {
    request = r;
    return pending.promise;
  };
  await f.flow.beginSources("rebase");
  await f.controller.select(1, 20);
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("preparing");
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  pending.resolve({ kind: "ready", prepared: f.prepareTest(request) });
  await tickTestFlow();
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("destination");
  expect(f.applied).toHaveLength(0);
});

for (const edit of ["destination", "placement"] as const)
  test(`built-in ready callbacks reject ${edit} replacement and dispose the old handle`, async () => {
    const f = await createTestFlow();
    await f.readyRebase();
    const before = f.flow.getSnapshot();
    const layout = rebaseDockLayout(f.flow, f.frame());
    const oldRebase = layout.actionRows.flat().find((a) => a.id === "rebase")!;
    const oldBefore = layout.placementRows.flat().find((a) => a.id === "before")!;
    if (edit === "destination") await f.controller.select(2, 20);
    else f.flow.choosePlacement(before.visit!, "after", before.attempt);
    await tickTestFlow();
    await tickTestFlow();
    const current = f.flow.getSnapshot();
    expect(current.attempt).not.toBe(before.attempt);
    expect(f.disposed).toContain(before.prepared!.handleId);
    oldRebase.run();
    oldBefore.run();
    await tickTestFlow();
    expect(f.applied).toHaveLength(0);
    expect(f.flow.getSnapshot().request).toEqual(current.request);
    expect(f.flow.getSnapshot().prepared?.handleId).toBe(current.prepared?.handleId);
    expect(f.flow.rebaseDestinationReady()).toBe(true);
  });

test("inline material preview scroll exposes every pending path while history keeps navigation ownership", async () => {
  const f = await createTestFlow();
  const paths = Array.from({ length: 20 }, (_, i) => `src/long-wide-文-${i}/material-path.ts`);
  f.runtime.prepare = async (request) => {
    const prepared = f.prepareTest(request);
    prepared.facts.files = { kind: "pending", paths };
    prepared.projection.notes = [
      "3 other revisions will be rebased.",
      "bookmark release will move.",
    ];
    prepared.projection.warnings = [
      "A retained revision will become empty.",
      "Another exact version stays.",
    ];
    return { kind: "ready", prepared };
  };
  await f.readyRebase();
  const frame = f.frame(80, 18);
  const visible: string[] = [];
  const initial = f.controller.getSnapshot().selected;
  for (let i = 0; i < 50; i++) {
    const layout = rebaseDockLayout(f.flow, frame);
    expect(layout.tooSmall).toBe(false);
    expect(layout.actionRows.flat().some((a) => a.id === "rebase")).toBe(true);
    visible.push(...layout.lines);
    if (layout.top === layout.maxScroll) break;
    expect(f.flow.handleKey({ name: "pagedown" } as KeyEvent, frame)).toBe(true);
  }
  const text = visible.join("\n");
  for (const path of paths) expect(text).toContain(path);
  for (const fact of [
    "3 other revisions",
    "bookmark release",
    "retained revision",
    "Another exact version",
  ])
    expect(text).toContain(fact);
  expect(f.controller.getSnapshot().selected).toBe(initial);
  expect(f.flow.handleKey({ name: "down" } as KeyEvent, frame)).toBe(false);
  expect(f.flow.handleKey({ name: "home" } as KeyEvent, frame)).toBe(false);
  expect(f.applied).toHaveLength(0);
});

test("navigation during an off-view Rebase preview retires that target and disposes its late handle", async () => {
  const outside: ExtensionVcsHistoryCommit = {
    revisionId: "outside",
    displayId: "outside",
    subject: "Off-view destination",
    parentRevisionIds: [],
    authorName: "Test",
    authoredAt: "2026-11-02T00:00:00Z",
    decorations: [],
  };
  const f = await createTestFlow(undefined, {
    expressions: (text) => ({ names: text }),
    query: {
      open: async () => ({
        read: async () => ({ commits: [outside], done: true }),
        close: async () => {},
      }),
      accept: async () => {
        throw Error("Find must not replace history");
      },
    },
  });
  await f.readyRebase();
  const pending = deferredTestFlow<ExtensionVcsMutationPreparation>();
  let captured!: ExtensionVcsMutationRequest;
  const prepare = f.runtime.prepare;
  f.runtime.prepare = (request, signal) => {
    if (request.kind === "rebase" && request.destination.revisionId === "outside") {
      captured = request;
      return pending.promise;
    }
    return prepare(request, signal);
  };
  const state = f.flow.getSnapshot();
  f.flow.openDestinationSearch(state.visit!, state.attempt);
  await tickTestFlow();
  f.flow.editDestinationSearch(state.visit!, state.attempt, "outside");
  f.flow.submitDestinationSearch(state.visit!, state.attempt);
  await tickTestFlow();
  f.flow.chooseDestinationSearch(state.visit!, state.attempt);
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("preparing");
  expect(f.flow.getSnapshot().foundDestination?.revisionId).toBe("outside");
  const oldAttempt = f.flow.getSnapshot().attempt;
  await f.controller.select(2, 20);
  expect(f.flow.getSnapshot().foundDestination).toBeNull();
  f.flow.previewDestination(state.visit!, oldAttempt);
  expect(f.applied).toHaveLength(0);
  const late = f.prepareTest(captured);
  pending.resolve({ kind: "ready", prepared: late });
  for (let i = 0; i < 30 && !f.flow.rebaseDestinationReady(); i++) await tickTestFlow();
  expect(f.disposed).toContain(late.handleId);
  expect(f.flow.getSnapshot().prepared?.request).toMatchObject({
    destination: { revisionId: "C" },
  });
  expect(f.flow.rebaseDestinationReady()).toBe(true);
  expect(f.applied).toHaveLength(0);
});

test("inline Rebase preserves held history navigation and consumes repeated execution", async () => {
  const f = await createTestFlow();
  await f.readyRebase();
  for (const name of ["up", "down", "home", "end"])
    expect(
      f.flow.handleKey({ name, eventType: "repeat", repeated: true } as KeyEvent, f.frame()),
    ).toBe(false);
  expect(
    f.flow.handleKey({ name: "enter", eventType: "repeat", repeated: true } as KeyEvent, f.frame()),
  ).toBe(true);
  await tickTestFlow();
  expect(f.applied).toHaveLength(0);
});

test("refused inline preview retries only its read and keeps its placement until a fresh Enter", async () => {
  const f = await createTestFlow();
  await f.readyRebase();
  f.runtime.prepare = async () => ({
    kind: "refused",
    reason: "Temporary native preview read failed",
  });
  f.flow.choosePlacement(f.flow.getSnapshot().visit!, "after", f.flow.getSnapshot().attempt);
  await tickTestFlow();
  await tickTestFlow();
  expect(f.flow.getSnapshot().placement).toBe("after");
  expect(f.flow.rebasePreviewRetryable()).toBe(true);
  expect(
    rebaseDockLayout(f.flow, f.frame())
      .actionRows.flat()
      .find((a) => a.id === "retry-preview")?.label,
  ).toBe("Retry");
  f.runtime.prepare = async (request) => ({ kind: "ready", prepared: f.prepareTest(request) });
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  await tickTestFlow();
  expect(f.flow.rebaseDestinationReady()).toBe(true);
  expect(f.flow.getSnapshot().prepared?.request).toMatchObject({
    kind: "rebase",
    placement: "after",
  });
  expect(f.applied).toHaveLength(0);
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  await tickTestFlow();
  expect(f.applied).toHaveLength(1);
});

test("built-in Rebase refresh keeps routine success quiet while preserving problem notices", async () => {
  const f = await createTestFlow();
  let noticeMode: string | undefined;
  f.controller.refreshAfterMutation = async (_active, _removed, _select, mode) => {
    noticeMode = mode;
    return true;
  };
  f.runtime.apply = async () => ({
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
    change: { kind: "read", value: { revisions: [], bookmarks: [], operations: [] } },
    verdict: { outcome: "completed", headline: "Moved", notes: [], warnings: [], named: [] },
    isWorkingCopyStale: false,
  });
  await f.readyRebase();
  const s = f.flow.getSnapshot();
  f.flow.apply(s.visit!, s.attempt);
  await tickTestFlow();
  await tickTestFlow();
  expect(noticeMode).toBe("problems-only");
});

test("built-in Rebase discloses actual effects that differ from the preview inline", async () => {
  const f = await createTestFlow();
  let prepared!: ExtensionVcsMutationPrepared;
  f.runtime.prepare = async (request) => {
    prepared = f.prepareTest(request);
    const source = prepared.facts.revisions[0]!;
    prepared.preview = {
      operations: [],
      bookmarks: [],
      revisions: [
        {
          before: [source],
          after: [{ ...source, revisionId: "A2", parents: [{ revisionId: "B" }] }],
        },
      ],
    };
    return { kind: "ready", prepared };
  };
  f.runtime.apply = async () => {
    const source = prepared.facts.revisions[0]!;
    const other = { ...source, revisionId: "C" };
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
            { operationId: "actual", description: "rebase", isOwn: true, isSnapshot: false },
          ],
          bookmarks: [],
          revisions: [
            ...prepared.preview!.revisions,
            {
              before: [other],
              after: [{ ...other, revisionId: "C2", parents: [{ revisionId: "A2" }] }],
            },
          ],
        },
      },
      verdict: {
        outcome: "completed",
        headline: "Moved source onto destination",
        warnings: [],
        notes: [],
        named: [],
      },
      isWorkingCopyStale: false,
    };
  };
  await f.readyRebase();
  const ready = f.flow.getSnapshot();
  f.flow.apply(ready.visit!, ready.attempt);
  await tickTestFlow();
  await tickTestFlow();
  expect(f.flow.getSnapshot().resultNotice).toBeNull();
  expect(rebaseDockLayout(f.flow, f.frame()).lines.join("\n")).toContain(
    "The actual changes differ from the preview.",
  );
});

for (const custom of [false, true])
  test(`${custom ? "private" : "built-in"} Rebase failed preview keeps provider diagnostics in its actual presentation`, async () => {
    const f = await createTestFlow();
    f.runtime.prepare = async () => ({
      kind: "refused",
      reason: "JJ refused this rebase. Read its message under Details.",
      providerText: "Error: destination is protected",
    });
    await f.flow.beginSources("rebase");
    if (custom) {
      f.flow.start(testCustomRequest(), { reopen: () => {} });
      await tickTestFlow();
      expect(f.flow.getSnapshot().reason).toContain("under Details");
    } else {
      await f.controller.select(1, 20);
      await tickTestFlow();
      const text = rebaseDockLayout(f.flow, f.frame()).lines.join("\n");
      expect(text).not.toContain("Details");
      expect(text).toContain("JJ refused this rebase.");
      expect(text).toContain("Error: destination is protected");
    }
    expect(f.applied).toHaveLength(0);
  });

test("an operation opened during in-flight navigation restores the settled row, not the stale one", async () => {
  const row = (revisionId: string): ExtensionVcsHistoryCommit => ({
    revisionId,
    displayId: revisionId,
    subject: revisionId,
    parentRevisionIds: [],
    authorName: "Test",
    authoredAt: "2026-10-14T00:00:00Z",
    decorations: [],
  });
  const second = deferredTestFlow<{ commits: ExtensionVcsHistoryCommit[]; done: boolean }>();
  const f = await createTestFlow(undefined, undefined, async (call) =>
    call === 1 ? { commits: [row("A"), row("B"), row("C")], done: false } : second.promise,
  );
  f.runtime.availability = async () => ({
    kind: "supported",
    kinds: ["abandon"],
    providerVersion: "test",
  });
  // Selecting past the loaded page leaves the highlight unsettled while the next page loads.
  const moving = f.controller.select(4, 20);
  expect(f.controller.hasPendingNavigation()).toBe(true);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("A");
  const entry = f.flow.beginSources("abandon");
  second.resolve({ commits: [row("D"), row("E"), row("F")], done: true });
  await moving;
  expect(await entry).toBe(true);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("E");
  // Browse away, then cancel: the settled row comes back, not the row highlighted at the gesture.
  await f.controller.select(0, 20);
  f.flow.handleKey({ name: "escape" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("E");
});

test("a failed run that changed history keeps the refresh's focus when its result closes", async () => {
  const f = await createTestFlow();
  const p = await confirmAbandonTest(f);
  const actual = abandonedTestResult(p);
  if (actual.kind !== "ran") throw Error("Expected actual result");
  f.runtime.apply = async () => ({
    ...actual,
    verdict: { ...actual.verdict, selectAfter: { revisionId: "C" } },
  });
  f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
  await tickTestFlow();
  await tickTestFlow();
  f.flow.closeResult();
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("C");
});

test("a failed run that read back no change closes to the view it opened with", async () => {
  const f = await createTestFlow();
  const p = await confirmAbandonTest(f);
  const actual = abandonedTestResult(p);
  if (actual.kind !== "ran") throw Error("Expected actual result");
  f.runtime.apply = async () => ({
    ...actual,
    change: { kind: "read" as const, value: { operations: [], bookmarks: [], revisions: [] } },
    verdict: { ...actual.verdict, selectAfter: undefined },
  });
  f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
  await tickTestFlow();
  await tickTestFlow();
  f.controller.highlightLoadedRevision("C");
  f.flow.closeResult();
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("A");
});

test("the user moving the highlight while a result is docked keeps it there when the result closes", async () => {
  const f = await createTestFlow();
  const p = await confirmAbandonTest(f);
  const actual = abandonedTestResult(p);
  if (actual.kind !== "ran") throw Error("Expected actual result");
  f.runtime.apply = async () => ({
    ...actual,
    change: { kind: "read" as const, value: { operations: [], bookmarks: [], revisions: [] } },
    verdict: { ...actual.verdict, selectAfter: undefined },
  });
  f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
  await tickTestFlow();
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("result");
  await f.controller.select(2, 20);
  f.flow.closeResult();
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("C");
});

test("finding a match while a result is docked keeps the found row when the result closes", async () => {
  const f = await createTestFlow();
  const p = await confirmAbandonTest(f);
  const actual = abandonedTestResult(p);
  if (actual.kind !== "ran") throw Error("Expected actual result");
  f.runtime.apply = async () => ({
    ...actual,
    change: { kind: "read" as const, value: { operations: [], bookmarks: [], revisions: [] } },
    verdict: { ...actual.verdict, selectAfter: undefined },
  });
  f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
  await tickTestFlow();
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("result");
  await f.controller.search("C");
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("C");
  f.flow.closeResult();
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("C");
});

test("cancelling the admission wait frees the keyboard at once, before the navigation settles", async () => {
  const row = (id: string): ExtensionVcsHistoryCommit => ({
    revisionId: id,
    displayId: id,
    subject: id,
    parentRevisionIds: [],
    authorName: "Test",
    authoredAt: "2026-10-14T00:00:00Z",
    decorations: [],
  });
  const never = deferredTestFlow<{ commits: ExtensionVcsHistoryCommit[]; done: boolean }>();
  const f = await createTestFlow(undefined, undefined, async (call) =>
    call === 1 ? { commits: [row("A"), row("B"), row("C")], done: false } : never.promise,
  );
  f.runtime.availability = async () => ({
    kind: "supported",
    kinds: ["abandon"],
    providerVersion: "test",
  });
  void f.controller.select(4, 20);
  const entry = f.flow.beginSources("abandon");
  await tickTestFlow();
  expect(f.flow.isAdmitting()).toBe(true);
  expect(f.flow.cancelAdmission()).toBe(true);
  // The page never arrives, yet the gesture ends and the wait is over.
  expect(f.flow.isAdmitting()).toBe(false);
  expect(await entry).toBe(false);
  expect(f.flow.getSnapshot().visit).toBeNull();
  // A second cancel is the ordinary key again.
  expect(f.flow.cancelAdmission()).toBe(false);
});

/** Twelve plain rows, so the list has somewhere to scroll. */
function longTestRows(skip?: string): ExtensionVcsHistoryCommit[] {
  return Array.from({ length: 12 }, (_, index) => `R${index}`)
    .filter((id) => id !== skip)
    .map((revisionId, index, list) => ({
      revisionId,
      displayId: revisionId,
      subject: revisionId,
      parentRevisionIds: index + 1 < list.length ? [list[index + 1]!] : [],
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations: [],
    }));
}

test("closing after the opening row left the list still hands back the dock's scroll", async () => {
  let skip: string | undefined;
  const f = await createTestFlow(() => longTestRows(skip));
  f.runtime.availability = async () => ({
    kind: "supported",
    kinds: ["abandon"],
    providerVersion: "test",
  });
  f.controller.setViewport(80, 8);
  await f.controller.select(9, 8);
  const opened = f.controller.getSnapshot().top;
  expect(opened).toBeGreaterThan(0);
  expect(await f.flow.beginSources("abandon")).toBe(true);
  // The dock takes rows and the list scrolls; then another client abandons the opening row.
  f.controller.setViewport(80, 3);
  await f.controller.select(10, 3);
  expect(f.controller.getSnapshot().top).not.toBe(opened);
  skip = "R9";
  await f.controller.refresh();
  const selectedAfterRefresh = f.controller.getSelectedRow()?.commit.revisionId;
  f.flow.handleKey({ name: "escape" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("idle");
  // The refresh's selection stands, and the list top is the opening view's.
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(selectedAfterRefresh);
  expect(f.controller.getSnapshot().top).toBe(opened);
});

test("Esc while a gesture waits for in-flight navigation drops it, and switching repositories is refused", async () => {
  const row = (revisionId: string): ExtensionVcsHistoryCommit => ({
    revisionId,
    displayId: revisionId,
    subject: revisionId,
    parentRevisionIds: [],
    authorName: "Test",
    authoredAt: "2026-10-14T00:00:00Z",
    decorations: [],
  });
  const second = deferredTestFlow<{ commits: ExtensionVcsHistoryCommit[]; done: boolean }>();
  const f = await createTestFlow(undefined, undefined, async (call) =>
    call === 1 ? { commits: [row("A"), row("B"), row("C")], done: false } : second.promise,
  );
  f.runtime.availability = async () => ({
    kind: "supported",
    kinds: ["abandon"],
    providerVersion: "test",
  });
  const moving = f.controller.select(4, 20);
  expect(f.flow.cancelAdmission()).toBe(false);
  const entry = f.flow.beginSources("abandon");
  await tickTestFlow();
  expect(f.flow.repositorySwitchRefusal()).toContain("Finish or cancel");
  expect(f.flow.cancelAdmission()).toBe(true);
  second.resolve({ commits: [row("D"), row("E"), row("F")], done: true });
  await moving;
  expect(await entry).toBe(false);
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.flow.getSnapshot().visit).toBeNull();
  expect(f.flow.repositorySwitchRefusal()).toBeNull();
});

describe("a closed result keeps the refresh's focus unless history is known unchanged", () => {
  /** Apply Abandon with `outcome`, browse to the third row, close the result, and report the focus. */
  async function focusAfter(
    outcome: (
      actual: Extract<ExtensionVcsMutationResult, { kind: "ran" }>,
    ) => ExtensionVcsMutationResult,
    options: { throws?: boolean } = {},
  ) {
    const f = await createTestFlow();
    const p = await confirmAbandonTest(f);
    const actual = abandonedTestResult(p);
    if (actual.kind !== "ran") throw Error("Expected actual result");
    f.runtime.apply = async () => {
      if (options.throws) throw new Error("provider settlement lost");
      return outcome(actual);
    };
    f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
    await tickTestFlow();
    await tickTestFlow();
    // Something other than the user moves the highlight while the result is docked.
    f.controller.highlightLoadedRevision("C");
    f.flow.closeResult();
    expect(f.flow.getSnapshot().phase).toBe("idle");
    return f.controller.getSelectedRow()?.commit.revisionId;
  }
  const noChange = { operations: [], bookmarks: [], revisions: [] };
  test("a no-op whose read-back lists a change", async () => {
    expect(
      await focusAfter((actual) => ({
        ...actual,
        verdict: { ...actual.verdict, outcome: "no-op", selectAfter: undefined },
        change: { kind: "read", value: { ...noChange, bookmarks: [{ name: "main" } as never] } },
      })),
    ).toBe("C");
  });
  test("a no-op whose read-back lists an operation", async () => {
    expect(
      await focusAfter((actual) => ({
        ...actual,
        verdict: { ...actual.verdict, outcome: "no-op", selectAfter: undefined },
        change: { kind: "read", value: { ...noChange, operations: [{ id: "op" } as never] } },
      })),
    ).toBe("C");
  });
  test("a failed run whose read-back lists a revision change", async () => {
    expect(
      await focusAfter((actual) => ({
        ...actual,
        verdict: { ...actual.verdict, selectAfter: undefined },
        change: { kind: "read", value: { ...noChange, revisions: [{ before: [], after: [] }] } },
      })),
    ).toBe("C");
  });
  test("a failed run whose read-back could not be read", async () => {
    expect(
      await focusAfter((actual) => ({
        ...actual,
        verdict: { ...actual.verdict, selectAfter: undefined },
        change: { kind: "unread", reason: "the repository could not be read" },
      })),
    ).toBe("C");
  });
  for (const outcome of ["completed", "unexpected"] as const)
    test(`${outcome === "unexpected" ? "an" : "a"} ${outcome} run with an empty read-back still keeps the refresh's focus`, async () => {
      expect(
        await focusAfter((actual) => ({
          ...actual,
          verdict: { ...actual.verdict, outcome, selectAfter: undefined },
          change: { kind: "read", value: noChange },
        })),
      ).toBe("C");
    });
  test("a no-op on a stale working copy", async () => {
    expect(
      await focusAfter((actual) => ({
        ...actual,
        verdict: { ...actual.verdict, outcome: "no-op", selectAfter: undefined },
        change: { kind: "read", value: noChange },
        isWorkingCopyStale: true,
      })),
    ).toBe("C");
  });
  test("an apply that throws", async () => {
    expect(await focusAfter((actual) => actual, { throws: true })).toBe("C");
  });
  test("control: a no-op with an empty read-back returns to the opening row", async () => {
    expect(
      await focusAfter((actual) => ({
        ...actual,
        verdict: { ...actual.verdict, outcome: "no-op", selectAfter: undefined },
        change: { kind: "read", value: noChange },
      })),
    ).toBe("A");
  });
});

test("an operation key over an open result captures the un-docked view", async () => {
  const f = await createTestFlow(() => longTestRows());
  f.runtime.availability = async () => ({
    kind: "supported",
    kinds: ["abandon"],
    providerVersion: "test",
  });
  // A body tall enough for every row; the open result's dock then takes most of it.
  f.controller.setViewport(80, 60);
  expect(f.controller.getSnapshot().top).toBe(0);
  // A review range refuses Abandon and leaves a result open.
  await f.controller.select(3, 60, { extend: true });
  await f.flow.beginSources("abandon");
  expect(f.flow.getSnapshot().phase).toBe("result");
  f.controller.setViewport(80, 6);
  await f.controller.select(11, 6);
  expect(f.controller.getSnapshot().top).toBeGreaterThan(0);
  expect(await f.flow.beginSources("abandon")).toBe(true);
  expect(f.flow.getSnapshot().phase).toBe("confirmation");
  f.flow.handleKey({ name: "escape" } as KeyEvent, f.frame());
  await tickTestFlow();
  // Every row fits the full body, so the first frame without the dock shows them all, and the
  // list does not move again when the renderer reports that body.
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("R11");
  expect(f.controller.planViewport(60).top).toBe(0);
  f.controller.setViewport(80, 60);
  expect(f.controller.getSnapshot().top).toBe(0);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("R11");
});

test("closing restores how far an entry taller than the body was scrolled", async () => {
  const f = await createTestFlow(() =>
    longTestRows().map((row) => ({
      ...row,
      nativeGraph: { body: ["○  ", "│  ", "│  "] as [string, string, string], after: [] },
    })),
  );
  f.runtime.availability = async () => ({
    kind: "supported",
    kinds: ["abandon"],
    providerVersion: "test",
  });
  // A one-row body makes every JJ-view entry taller than the viewport, so the user scrolls inside it.
  f.controller.setViewport(80, 1);
  expect(f.controller.scrollEntry(1, 1)).toBe(true);
  const scrolled = f.controller.getSnapshot().entryScroll;
  expect(scrolled).toBeGreaterThan(0);
  expect(await f.flow.beginSources("abandon")).toBe(true);
  await f.controller.select(1, 1);
  expect(f.controller.getSnapshot().entryScroll).toBe(0);
  f.flow.handleKey({ name: "escape" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("R0");
  expect(f.controller.getSnapshot().entryScroll).toBe(scrolled);
});

test("deferred availability waits for resolution before preparing", async () => {
  let resolveAvail!: (val: Awaited<ReturnType<HistoryMutationRuntime["availability"]>>) => void;
  const availPromise = new Promise<Awaited<ReturnType<HistoryMutationRuntime["availability"]>>>(
    (res) => {
      resolveAvail = res;
    },
  );
  const f = await createTestFlow(undefined, undefined, undefined, {
    availability: () => availPromise,
  });
  const beginPromise = f.flow.beginSources("rebase");
  expect(f.flow.getSnapshot().prepared).toBeNull();
  resolveAvail({ kind: "supported", kinds: ["rebase"], providerVersion: "test" });
  await beginPromise;
  await tickTestFlow();
  expect(f.flow.getSnapshot().phase).toBe("destination");
});

test("unsupported availability shows refusal, nothing prepares, highlight and view unchanged", async () => {
  const f = await createTestFlow(undefined, undefined, undefined, {
    availability: async () => ({ kind: "unsupported", reason: "Rebase is not supported." }),
  });
  const beforeRow = f.controller.getSelectedRow()?.commit;
  const result = await f.flow.beginSources("rebase");
  expect(result).toBe(false);
  expect(f.flow.getSnapshot().phase).toBe("result");
  expect(f.flow.getSnapshot().prepared).toBeNull();
  expect(f.controller.getSelectedRow()?.commit).toEqual(beforeRow);
});

test("deferred unsupported availability shows refusal, nothing prepares, highlight and view unchanged", async () => {
  let markCalled!: () => void;
  const calledPromise = new Promise<void>((res) => {
    markCalled = res;
  });
  let resolveAvail!: (val: Awaited<ReturnType<HistoryMutationRuntime["availability"]>>) => void;
  const availPromise = new Promise<Awaited<ReturnType<HistoryMutationRuntime["availability"]>>>(
    (res) => {
      resolveAvail = res;
    },
  );
  let preparedCalls = 0;
  const f = await createTestFlow(undefined, undefined, undefined, {
    availability: () => {
      markCalled();
      return availPromise;
    },
  });
  const origPrepare = f.runtime.prepare;
  f.runtime.prepare = async (req) => {
    preparedCalls++;
    return origPrepare(req);
  };
  // Mark row 1 off the highlighted row 0 so we verify R does not move highlight to marked source while availability is pending
  f.controller.toggleMark(1);
  const beforeRow = f.controller.getSelectedRow()?.commit;
  expect(beforeRow?.revisionId).toBe("A");
  const beforeScroll = f.controller.getSnapshot().entryScroll;

  const beginPromise = f.flow.beginSources("rebase");
  await calledPromise;

  // While availability is pending: assert highlight and view unchanged, phase has not reached destination, no preview started
  expect(f.flow.getSnapshot().phase).not.toBe("destination");
  expect(f.flow.getSnapshot().prepared).toBeNull();
  expect(preparedCalls).toBe(0);
  expect(f.controller.getSelectedRow()?.commit).toEqual(beforeRow);
  expect(f.controller.getSnapshot().entryScroll).toBe(beforeScroll);

  resolveAvail({ kind: "unsupported", reason: "Rebase is not supported." });
  const result = await beginPromise;
  await tickTestFlow();

  // After refusal: assert nothing prepares, refusal shown, highlight and view unchanged
  expect(result).toBe(false);
  expect(preparedCalls).toBe(0);
  expect(f.flow.getSnapshot().phase).toBe("result");
  expect(f.flow.getSnapshot().prepared).toBeNull();
  expect(f.flow.getSnapshot().reason).toBe("Rebase is not supported.");
  expect(f.controller.getSelectedRow()?.commit).toEqual(beforeRow);
  expect(f.controller.getSnapshot().entryScroll).toBe(beforeScroll);
});

test("unresolved marks refusal reads Review unresolved selections or clear them before Rebase.", async () => {
  const f = await createTestFlow();
  (f.controller as any).getOperationTargets = () => ({
    kind: "blocked",
    reason: "unresolved",
    unresolved: [],
  });
  const result = await f.flow.beginSources("rebase");
  expect(result).toBe(false);
  expect(f.flow.getSnapshot().phase).toBe("result");
  expect(f.flow.getSnapshot().reason).toBe(
    "Review unresolved selections or clear them before Rebase.",
  );
});

test("completed Rebase rewrite clears the source mark", async () => {
  let commits = ["A", "B", "C"];
  const f = await createTestFlow(() =>
    commits.map((revisionId) => ({
      revisionId,
      logicalId: revisionId.includes("A") ? "A" : revisionId,
      displayId: revisionId,
      subject: revisionId,
      parentRevisionIds: [],
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations: [],
    })),
  );
  f.controller.toggleMark(0);
  const mark0 = f.controller.getSnapshot().marks[0];
  expect(mark0?.kind === "resolved" ? mark0.revisionId : null).toBe("A");
  await f.readyRebase();
  const mockResult: ExtensionVcsMutationResult = {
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
        operations: [],
        revisions: [
          {
            logicalId: "A",
            before: [
              {
                revisionId: "A",
                logicalId: "A",
                description: "A",
                parents: [],
                isEmpty: false,
                hasConflict: false,
                isDivergent: false,
                isWorkingCopy: false,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
            ],
            after: [
              {
                revisionId: "rewritten-A",
                logicalId: "A",
                description: "A",
                parents: [],
                isEmpty: false,
                hasConflict: false,
                isDivergent: false,
                isWorkingCopy: false,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
            ],
          },
        ],
        bookmarks: [],
      },
    },
    verdict: {
      outcome: "completed",
      headline: "Rebased",
      named: [],
      warnings: [],
      notes: [],
      selectAfter: { revisionId: "rewritten-A" },
    },
    isWorkingCopyStale: false,
  };
  commits = ["rewritten-A", "B", "C"];
  f.runtime.apply = async () => mockResult;
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  await tickTestFlow();
  expect(f.controller.getSnapshot().marks).toEqual([]);
});

test("completed Rebase where source left under Before and selectAfter is the would-be parent clears the source mark", async () => {
  let commits = ["A1", "A2", "B", "C"];
  const f = await createTestFlow(() =>
    commits.map((revisionId) => ({
      revisionId,
      logicalId: revisionId.includes("A") ? "A" : revisionId,
      displayId: revisionId,
      subject: revisionId,
      parentRevisionIds: [],
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations: [],
    })),
  );
  f.controller.toggleMark(0);
  const mark0 = f.controller.getSnapshot().marks[0];
  expect(mark0?.kind === "resolved" ? mark0.revisionId : null).toBe("A1");
  await f.readyRebase();
  const mockResult: ExtensionVcsMutationResult = {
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
        operations: [],
        revisions: [
          {
            logicalId: "A",
            before: [
              {
                revisionId: "A1",
                logicalId: "A",
                description: "A1",
                parents: [],
                isEmpty: false,
                hasConflict: false,
                isDivergent: true,
                isWorkingCopy: false,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
              {
                revisionId: "A2",
                logicalId: "A",
                description: "A2",
                parents: [],
                isEmpty: false,
                hasConflict: false,
                isDivergent: true,
                isWorkingCopy: true,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
            ],
            after: [
              {
                revisionId: "rewritten-A2",
                logicalId: "A",
                description: "A2 snapshot",
                parents: [],
                isEmpty: false,
                hasConflict: false,
                isDivergent: false,
                isWorkingCopy: true,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
            ],
          },
        ],
        bookmarks: [],
      },
    },
    verdict: {
      outcome: "completed",
      headline: "Rebased",
      named: [],
      warnings: [],
      notes: [],
      selectAfter: { revisionId: "rewritten-A2", logicalId: "A" },
    },
    isWorkingCopyStale: false,
  };
  commits = ["rewritten-A2", "B", "C"];
  f.runtime.apply = async () => mockResult;
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  await tickTestFlow();
  expect(f.controller.getSnapshot().marks).toEqual([]);
});

test("Rebase with unread readback clears the source mark without logical-ID fallback", async () => {
  let commits = ["A", "B", "C"];
  const f = await createTestFlow(() =>
    commits.map((revisionId) => ({
      revisionId,
      logicalId: revisionId.includes("A") ? "A" : revisionId,
      displayId: revisionId,
      subject: revisionId,
      parentRevisionIds: [],
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations: [],
    })),
  );
  f.controller.toggleMark(0);
  expect(f.controller.getSnapshot().marks[0]?.mark.revisionId).toBe("A");
  await f.readyRebase();
  const mockResult: ExtensionVcsMutationResult = {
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
      kind: "unread",
      reason: "Could not read repository state after rebase.",
    },
    verdict: {
      outcome: "unexpected",
      headline: "Rebase finished with unread state",
      named: [],
      warnings: [],
      notes: [],
    },
    isWorkingCopyStale: false,
  };
  commits = ["rewritten-A", "B", "C"];
  f.runtime.apply = async () => mockResult;
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  await tickTestFlow();
  expect(f.controller.getSnapshot().marks).toEqual([]);
});

test("a Rebase that JJ fails keeps the marks when it only recorded the working copy", async () => {
  for (const isSnapshot of [true, false]) {
    const f = await createTestFlow();
    f.controller.toggleMark(0);
    f.controller.toggleMark(2);
    await f.controller.select(0, 20);
    expect(await f.flow.beginSources("rebase")).toBe(true);
    await f.controller.select(1, 20);
    for (let turn = 0; turn < 20 && !f.flow.rebaseDestinationReady(); turn += 1)
      await tickTestFlow();
    f.runtime.apply = async () => ({
      kind: "ran",
      process: {
        started: true,
        exitCode: 1,
        signal: null,
        wasInterrupted: false,
        terminal: "captured",
        terminalRestored: true,
        text: "no space left",
      },
      change: {
        kind: "read",
        value: {
          operations: [{ operationId: "op", description: "", isOwn: true, isSnapshot }],
          revisions: [],
          bookmarks: [],
        },
      },
      verdict: { outcome: "failed", headline: "failed", notes: [], warnings: [], named: [] },
      isWorkingCopyStale: false,
    });
    f.flow.handleKey({ name: "return" } as KeyEvent, f.frame());
    for (let turn = 0; turn < 20 && f.flow.getSnapshot().phase !== "result"; turn += 1)
      await tickTestFlow();
    expect(f.flow.getSnapshot().phase).toBe("result");
    expect(f.controller.getSnapshot().marks).toHaveLength(isSnapshot ? 2 : 0);
  }
});

test("no-op Rebase that ran clears the source mark, while Esc and refused preview keep it", async () => {
  const commits = ["A", "B", "C"];
  const f = await createTestFlow(() =>
    commits.map((revisionId) => ({
      revisionId,
      logicalId: revisionId,
      displayId: revisionId,
      subject: revisionId,
      parentRevisionIds: [],
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations: [],
    })),
  );
  f.controller.toggleMark(0);
  expect(f.controller.getSnapshot().marks.map((m) => m.mark.revisionId)).toEqual(["A"]);

  // Esc from destination step keeps the mark
  await f.readyRebase();
  f.flow.handleKey({ name: "escape" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.controller.getSnapshot().marks.map((m) => m.mark.revisionId)).toEqual(["A"]);

  // Refused preview keeps the mark
  const originalPrepare = f.runtime.prepare;
  f.runtime.prepare = async (request) => ({
    kind: "refused",
    request,
    reason: "Destination is not allowed.",
    providerText: "",
  });
  await readyInlineRebaseTest({ controller: f.controller, flow: f.flow });
  expect(f.flow.getSnapshot().reason).toContain("Destination is not allowed.");
  f.flow.handleKey({ name: "escape" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.controller.getSnapshot().marks.map((m) => m.mark.revisionId)).toEqual(["A"]);

  // No-op that ran clears the source mark
  f.runtime.prepare = originalPrepare;
  await f.readyRebase();
  const noopResult: ExtensionVcsMutationResult = {
    kind: "ran",
    process: {
      started: true,
      exitCode: 0,
      signal: null,
      wasInterrupted: false,
      terminal: "captured",
      terminalRestored: true,
      text: "Skipped rebase of 1 commits that were already in place",
    },
    change: {
      kind: "read",
      value: {
        operations: [],
        revisions: [],
        bookmarks: [],
      },
    },
    verdict: {
      outcome: "no-op",
      headline: "Already in place",
      named: [],
      warnings: [],
      notes: [],
      selectAfter: { revisionId: "A", logicalId: "A" },
    },
    isWorkingCopyStale: false,
  };
  f.runtime.apply = async () => noopResult;
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  await tickTestFlow();
  expect(f.controller.getSnapshot().marks).toEqual([]);
});

test("Rebase whose apply reports nothing ran keeps the source mark", async () => {
  const commits = ["A", "B", "C"];
  const f = await createTestFlow(() =>
    commits.map((revisionId) => ({
      revisionId,
      logicalId: revisionId,
      displayId: revisionId,
      subject: revisionId,
      parentRevisionIds: [],
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations: [],
    })),
  );
  f.controller.toggleMark(0);
  const notRun: ExtensionVcsMutationResult[] = [
    { kind: "not-run", reason: "start-failed", text: "Test command did not start" },
    { kind: "not-run", reason: "cancelled" },
    { kind: "not-run", reason: "stale-handle" },
  ];
  for (const result of notRun) {
    await f.readyRebase();
    let applyCalls = 0;
    f.runtime.apply = async () => {
      applyCalls += 1;
      return result;
    };
    f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
    await tickTestFlow();
    await tickTestFlow();
    expect(applyCalls).toBe(1);
    expect(f.controller.getSnapshot().marks.map((m) => m.mark.revisionId)).toEqual(["A"]);
    f.flow.handleKey({ name: "escape" } as KeyEvent, f.frame());
    await tickTestFlow();
    expect(f.controller.getSnapshot().marks.map((m) => m.mark.revisionId)).toEqual(["A"]);
  }
});

test("failed Rebase whose readback shows rewritten source drops mark", async () => {
  let commits = ["A", "B", "C"];
  const f = await createTestFlow(() =>
    commits.map((revisionId) => ({
      revisionId,
      logicalId: revisionId.includes("A") ? "A" : revisionId,
      displayId: revisionId,
      subject: revisionId,
      parentRevisionIds: [],
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations: [],
    })),
  );
  f.controller.toggleMark(0);
  const mark0 = f.controller.getSnapshot().marks[0];
  expect(mark0?.kind === "resolved" ? mark0.revisionId : null).toBe("A");
  await f.readyRebase();
  const mockResult: ExtensionVcsMutationResult = {
    kind: "ran",
    process: {
      started: true,
      exitCode: 1,
      signal: null,
      wasInterrupted: false,
      terminal: "captured",
      terminalRestored: true,
      text: "Hook failed",
    },
    change: {
      kind: "read",
      value: {
        operations: [],
        revisions: [
          {
            logicalId: "A",
            before: [
              {
                revisionId: "A",
                logicalId: "A",
                description: "A",
                parents: [],
                isEmpty: false,
                hasConflict: false,
                isDivergent: false,
                isWorkingCopy: false,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
            ],
            after: [
              {
                revisionId: "rewritten-A",
                logicalId: "A",
                description: "A",
                parents: [],
                isEmpty: false,
                hasConflict: true,
                isDivergent: false,
                isWorkingCopy: false,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
            ],
          },
        ],
        bookmarks: [],
      },
    },
    verdict: {
      outcome: "failed",
      headline: "Rebase stopped with hook failure",
      named: [],
      warnings: [],
      notes: [],
    },
    isWorkingCopyStale: false,
  };
  commits = ["rewritten-A", "B", "C"];
  f.runtime.apply = async () => mockResult;
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  await tickTestFlow();
  expect(f.controller.getSnapshot().marks).toEqual([]);
});

test("unexpected Rebase where source splits into two versions drops mark from both", async () => {
  let commits = ["A", "B", "C"];
  const f = await createTestFlow(() =>
    commits.map((revisionId) => ({
      revisionId,
      logicalId: revisionId.includes("A") ? "A" : revisionId,
      displayId: revisionId,
      subject: revisionId,
      parentRevisionIds: [],
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations: [],
    })),
  );
  f.controller.toggleMark(0);
  const mark0 = f.controller.getSnapshot().marks[0];
  expect(mark0?.kind === "resolved" ? mark0.revisionId : null).toBe("A");
  await f.readyRebase();
  const mockResult: ExtensionVcsMutationResult = {
    kind: "ran",
    process: {
      started: true,
      exitCode: 1,
      signal: null,
      wasInterrupted: false,
      terminal: "captured",
      terminalRestored: true,
      text: "Unexpected split",
    },
    change: {
      kind: "read",
      value: {
        operations: [],
        revisions: [
          {
            logicalId: "A",
            before: [
              {
                revisionId: "A",
                logicalId: "A",
                description: "A",
                parents: [],
                isEmpty: false,
                hasConflict: false,
                isDivergent: false,
                isWorkingCopy: false,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
            ],
            after: [
              {
                revisionId: "split-A1",
                logicalId: "A",
                description: "A split 1",
                parents: [],
                isEmpty: false,
                hasConflict: false,
                isDivergent: true,
                isWorkingCopy: false,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
              {
                revisionId: "split-A2",
                logicalId: "A",
                description: "A split 2",
                parents: [],
                isEmpty: false,
                hasConflict: false,
                isDivergent: true,
                isWorkingCopy: false,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
            ],
          },
        ],
        bookmarks: [],
      },
    },
    verdict: {
      outcome: "unexpected",
      headline: "Unexpected split during rebase",
      named: [],
      warnings: [],
      notes: [],
    },
    isWorkingCopyStale: false,
  };
  commits = ["split-A1", "split-A2", "B", "C"];
  f.runtime.apply = async () => mockResult;
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  await tickTestFlow();
  expect(f.controller.getSnapshot().marks).toEqual([]);
});

test("failed Rebase of divergent source where sibling working copy rewrites drops mark from sibling", async () => {
  let commits = ["A1", "A2", "B", "C"];
  const f = await createTestFlow(() =>
    commits.map((revisionId) => ({
      revisionId,
      logicalId: revisionId.includes("A") ? "A" : revisionId,
      displayId: revisionId,
      subject: revisionId,
      parentRevisionIds: [],
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations: [],
    })),
  );
  f.controller.toggleMark(0);
  const mark0 = f.controller.getSnapshot().marks[0];
  expect(mark0?.kind === "resolved" ? mark0.revisionId : null).toBe("A1");
  await f.readyRebase();
  const mockResult: ExtensionVcsMutationResult = {
    kind: "ran",
    process: {
      started: true,
      exitCode: 1,
      signal: null,
      wasInterrupted: false,
      terminal: "captured",
      terminalRestored: true,
      text: "Failed rebase",
    },
    change: {
      kind: "read",
      value: {
        operations: [],
        revisions: [
          {
            logicalId: "A",
            before: [
              {
                revisionId: "A1",
                logicalId: "A",
                description: "A1",
                parents: [],
                isEmpty: false,
                hasConflict: false,
                isDivergent: true,
                isWorkingCopy: false,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
              {
                revisionId: "A2",
                logicalId: "A",
                description: "A2",
                parents: [],
                isEmpty: false,
                hasConflict: false,
                isDivergent: true,
                isWorkingCopy: true,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
            ],
            after: [
              {
                revisionId: "rewritten-A2",
                logicalId: "A",
                description: "A2 snapshot",
                parents: [],
                isEmpty: false,
                hasConflict: false,
                isDivergent: true,
                isWorkingCopy: true,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
            ],
          },
        ],
        bookmarks: [],
      },
    },
    verdict: {
      outcome: "failed",
      headline: "Failed rebase",
      named: [],
      warnings: [],
      notes: [],
    },
    isWorkingCopyStale: false,
  };
  commits = ["rewritten-A2", "B", "C"];
  f.runtime.apply = async () => mockResult;
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  await tickTestFlow();
  expect(f.controller.getSnapshot().marks).toEqual([]);
});

test("divergent Rebase drops the mark when the source leaves history", async () => {
  const row = (revisionId: string, logicalId: string): ExtensionVcsHistoryCommit => ({
    revisionId,
    logicalId,
    displayId: revisionId,
    subject: revisionId,
    parentRevisionIds: [],
    authorName: "Test",
    authoredAt: "2026-10-14T00:00:00Z",
    decorations: [],
  });
  let rows = [row("A", "same"), row("B", "same"), row("C", "other")];
  const f = await createTestFlow(() => rows, undefined, undefined, { emptied: true });
  f.controller.toggleMark(0);
  expect(f.controller.getSnapshot().marks[0]?.mark.revisionId).toBe("A");
  await f.readyRebase();
  const mockResult: ExtensionVcsMutationResult = {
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
        operations: [],
        revisions: [
          {
            logicalId: "same",
            before: [
              {
                revisionId: "A",
                logicalId: "same",
                description: "A",
                parents: [],
                isEmpty: false,
                hasConflict: false,
                isDivergent: true,
                isWorkingCopy: false,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
              {
                revisionId: "B",
                logicalId: "same",
                description: "B",
                parents: [],
                isEmpty: false,
                hasConflict: false,
                isDivergent: true,
                isWorkingCopy: false,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
            ],
            after: [
              {
                revisionId: "B",
                logicalId: "same",
                description: "B",
                parents: [],
                isEmpty: false,
                hasConflict: false,
                isDivergent: false,
                isWorkingCopy: false,
                isImmutable: false,
                isRoot: false,
                bookmarks: [],
              },
            ],
          },
        ],
        bookmarks: [],
      },
    },
    verdict: {
      outcome: "completed",
      headline: "1 revision rebased.",
      named: [],
      warnings: [],
      notes: [],
      selectAfter: { revisionId: "B" },
    },
    isWorkingCopyStale: false,
  };
  rows = [row("B", "same"), row("C", "other")];
  f.runtime.apply = async () => mockResult;
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  await tickTestFlow();
  await tickTestFlow();
  expect(f.controller.getSnapshot().marks).toEqual([]);
});

test("Abandon ignores Enter while the highlight is still on its way to another row", async () => {
  const second = deferredTestFlow<{ commits: ExtensionVcsHistoryCommit[]; done: boolean }>();
  const row = (revisionId: string): ExtensionVcsHistoryCommit => ({
    revisionId,
    displayId: revisionId,
    subject: revisionId,
    parentRevisionIds: [],
    authorName: "Test",
    authoredAt: "2026-10-14T00:00:00Z",
    decorations: [],
  });
  const f = await createTestFlow(undefined, undefined, async (call) =>
    call === 1 ? { commits: [row("A"), row("B")], done: false } : second.promise,
  );
  await confirmAbandonTest(f);
  expect(f.flow.abandonTargetReady()).toBe(true);
  // The row to go to is on a page that hasn't loaded, so A is still highlighted.
  const moving = f.controller.select(3, 20);
  expect(f.controller.hasPendingNavigation()).toBe(true);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("A");
  f.flow.handleKey({ name: "return" } as KeyEvent, f.frame());
  f.flow.apply(f.flow.getSnapshot().visit!, f.flow.getSnapshot().attempt);
  second.resolve({ commits: [row("C"), row("D")], done: true });
  await moving;
  for (let i = 0; i < 30 && !f.flow.abandonTargetReady(); i++) await tickTestFlow();
  expect(f.applied).toEqual([]);
  expect(f.flow.getSnapshot().sources.map((source) => source.revisionId)).toEqual(["D"]);
  f.flow.handleKey({ name: "return" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.applied).toHaveLength(1);
});

test("Abandon prepares a row again when the highlight leaves it and comes back in one burst", async () => {
  const f = await createTestFlow();
  const first = await confirmAbandonTest(f);
  const gate = gateAbandonPreparationTest(f);
  const moves = [f.controller.move(1, 20), f.controller.move(-1, 20)];
  expect(f.flow.abandonTargetReady()).toBe(false);
  await Promise.all(moves);
  await tickTestFlow();
  expect(f.disposed).toEqual([first.handleId]);
  expect(gate.requested).toEqual(["A"]);
  expect(f.flow.abandonTargetReady()).toBe(false);
  gate.release();
  for (let i = 0; i < 30 && !f.flow.abandonTargetReady(); i++) await tickTestFlow();
  expect(f.flow.getSnapshot().prepared?.handleId).not.toBe(first.handleId);
  f.flow.handleKey({ name: "return" } as KeyEvent, f.frame());
  await tickTestFlow();
  expect(f.applied).toHaveLength(1);
});

/** Run a burst of keys on a flow without giving any of them time to settle. */
async function burstTest(f: Awaited<ReturnType<typeof createTestFlow>>, keys: (() => unknown)[]) {
  for (const key of keys) void key();
  for (let i = 0; i < 6; i++) await tickTestFlow();
}

for (const operation of ["abandon", "rebase"] as const)
  test(`Esc right after the highlight moves on leaves no ${operation} preview behind`, async () => {
    const f = await createTestFlow();
    if (operation === "abandon") await confirmAbandonTest(f);
    else await f.readyRebase();
    const { visit, prepared } = f.flow.getSnapshot();
    void f.controller.move(1, 20);
    await f.flow.cancelVisit(visit!);
    expect(f.flow.getSnapshot().phase).toBe("idle");
    expect(f.disposed.filter((id) => id === prepared!.handleId)).toHaveLength(1);
  });

test("Abandon offers Retry when the preview it left can't be discarded", async () => {
  const f = await createTestFlow();
  await confirmAbandonTest(f);
  f.runtime.dispose = async () => {
    throw new Error("Test cleanup failure");
  };
  await f.controller.move(1, 20);
  for (let i = 0; i < 6; i++) await tickTestFlow();
  expect(f.flow.getSnapshot()).toMatchObject({ refreshFailed: true, prepared: null });
  expect(abandonDockLayout(f.flow, f.frame()).actions.map((a) => a.id)).toContain("retry");
  f.runtime.dispose = async () => {};
  await f.flow.retryRefresh();
  expect(f.flow.getSnapshot().refreshFailed).toBe(false);
});

test("a placement and Find pressed in the same burst as an arrow key both count", async () => {
  const f = await createTestFlow(undefined, {
    expressions: (text) => ({ names: text }),
    query: {
      async open() {
        throw new Error("This test never searches.");
      },
      async accept() {},
    },
  });
  await f.readyRebase();
  const press = (name: string, shift = false) =>
    f.flow.handleKey(
      { name, sequence: shift ? name.toUpperCase() : name, shift } as KeyEvent,
      f.frame(),
    );
  await burstTest(f, [() => f.controller.move(1, 20), () => press("a", true)]);
  expect(f.flow.getSnapshot()).toMatchObject({ placement: "after", find: null });
  expect(f.flow.getSnapshot().prepared?.request).toMatchObject({
    destination: { revisionId: "C" },
    placement: "after",
  });
  await burstTest(f, [() => f.controller.move(-1, 20), () => press("f", true)]);
  expect(f.flow.getSnapshot().find).not.toBeNull();
});

for (const [end, dropped] of [
  ["can't open", false],
  ["Esc drops first", true],
] as const)
  test(`a Find that ${end} frees the keyboard again`, async () => {
    const lookup: HistoryDestinationLookup = {
      expressions: (text) => ({ names: text }),
      query: {
        async open() {
          throw new Error("This test never searches.");
        },
        async accept() {},
      },
    };
    const f = await createTestFlow(undefined, dropped ? lookup : undefined);
    await f.readyRebase();
    const { visit } = f.flow.getSnapshot();
    f.flow.openDestinationSearch(visit!);
    expect(f.flow.isFindOpening()).toBe(true);
    if (dropped) {
      f.flow.cancelFindOpening();
      // At once, not only when the queue gets there.
      expect(f.flow.isFindOpening()).toBe(false);
    }
    await tickTestFlow();
    expect(f.flow.isFindOpening()).toBe(false);
    expect(f.flow.getSnapshot()).toMatchObject({ visit, find: null });
  });

test("cancelling a Squash that is discarding its old preview discards it once", async () => {
  const f = await createTestFlow();
  await f.flow.beginSources("squash");
  await f.controller.select(1, 20);
  await readySquashTest(f);
  const gate = deferredTestFlow<void>();
  const disposed: string[] = [];
  f.runtime.dispose = async (id) => {
    disposed.push(id);
    await gate.promise;
  };
  await f.controller.move(1, 20);
  await tickTestFlow();
  const cancelled = f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  gate.resolve();
  await cancelled;
  expect(disposed.length).toBeGreaterThan(0);
  expect(new Set(disposed).size).toBe(disposed.length);
});
