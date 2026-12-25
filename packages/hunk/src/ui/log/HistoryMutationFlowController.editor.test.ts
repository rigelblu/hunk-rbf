/** Verify native editor target intent, automatic single dispatch and honest return through the retained UI owner. */
import { afterEach, expect, test } from "bun:test";
import type {
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationResult,
} from "../../extension-api/types";
import type { HistoryMutationRuntime } from "../history/types";
import { createTestRevisionSourcePanelController } from "../../../../../test/helpers/revision-source-panel";
import { HistoryMutationFlowController } from "./HistoryMutationFlowController";
import { historyEditorLayout } from "./HistoryEditorView";
import { resolveTheme } from "../themes";

const fixtures: Array<{
  flow: HistoryMutationFlowController;
  controller: Awaited<ReturnType<typeof createTestRevisionSourcePanelController>>;
}> = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.flow.shutdown();
    await fixture.controller.close();
  }
});

/** Wait on an observable transition rather than guessing a timer for ordinary settlements. */
async function waitTestEditor(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("The editor transition did not settle.");
}

/** Supply only the provider boundary; keep real history selection, visits, refresh and layouts. */
async function createTestEditorFlow() {
  const commits = ["A", "B"].map((id, index, list) => ({
    revisionId: `exact-${id}`,
    isImmutable: false,
    logicalId: `change-${id}`,
    displayId: id,
    subject: id,
    parentRevisionIds: index + 1 < list.length ? [`exact-${list[index + 1]!}`] : [],
    authorName: "Test",
    authoredAt: "2026-10-29T00:00:00Z",
    decorations: [],
  }));
  const initialCommits = [...commits];
  let failRefresh = false;
  const controller = await createTestRevisionSourcePanelController(() => {
    if (failRefresh) throw new Error("injected refresh failure");
    return commits;
  });
  const reads: string[] = [],
    requests: ExtensionVcsMutationRequest[] = [],
    applied: string[] = [],
    disposed: string[] = [];
  const prepared = new Map<string, ExtensionVcsMutationPrepared>();
  const revision = (
    source: { revisionId: string; logicalId?: string },
    description = "stored\n\nbody\n",
  ) => ({
    ...source,
    description,
    parents: [],
    bookmarks: [],
    isEmpty: false,
    hasConflict: false,
    isDivergent: false,
    isImmutable: false,
    isWorkingCopy: false,
    isRoot: false,
  });
  let result: ExtensionVcsMutationResult | null = null;
  const runtime: HistoryMutationRuntime = {
    availability: async () => ({
      kind: "supported",
      kinds: ["describe", "describe-editor", "undo"],
      providerVersion: "test",
    }),
    descriptions: {
      read: async (source) => {
        reads.push(source.revisionId);
        return {
          kind: "read",
          observation: {
            observationId: `original-${reads.length}`,
            providerVersion: "test",
            profileId: "test",
            operationId: "before",
            revision: revision(source),
          },
          completion: {
            readId: "read",
            commandStarted: true,
            wasInterrupted: false,
            settlement: { kind: "settled", readId: "read", proof: { kind: "not-started" } },
          },
        };
      },
      settle: async (readId) => ({ kind: "settled", readId, proof: { kind: "not-started" } }),
      dispose: async (id) => {
        disposed.push(id);
      },
    },
    prepare: async (request) => {
      requests.push(request);
      const value: ExtensionVcsMutationPrepared = {
        handleId: `h${requests.length}`,
        request,
        facts: {
          providerVersion: "test",
          operationId: "before",
          revisions: [],
          files: { kind: "clean" },
        },
        projection: { headline: "Edit", notes: [], warnings: [], named: [] },
        isInteractive: true,
      };
      prepared.set(value.handleId, value);
      return { kind: "ready", prepared: value };
    },
    apply: async (id) => {
      applied.push(id);
      if (result) return result;
      const request = prepared.get(id)!.request;
      if (request.kind !== "describe-editor") throw new Error("unexpected request");
      return {
        kind: "ran",
        process: {
          started: true,
          exitCode: 0,
          signal: null,
          wasInterrupted: false,
          terminal: "handed-over",
          terminalRestored: true,
          text: "",
        },
        change: { kind: "read", value: { operations: [], revisions: [], bookmarks: [] } },
        description: {
          kind: "read",
          operationId: "after",
          revision: revision(request.source, "edited\n"),
          comparison: "editor-authored",
        },
        verdict: {
          outcome: "completed",
          headline: "Description saved.",
          notes: [],
          warnings: [],
          named: [],
        },
        isWorkingCopyStale: false,
      };
    },
    dispose: async (id) => {
      disposed.push(id);
    },
  };
  const flow = new HistoryMutationFlowController(controller, runtime);
  fixtures.push({ flow, controller });
  const frame = {
    terminalWidth: 80,
    terminalHeight: 24,
    theme: resolveTheme("github-dark-default", null),
    highlighted: commits[0]!,
  };
  return {
    flow,
    controller,
    runtime,
    reads,
    requests,
    applied,
    disposed,
    frame,
    restoreTestRevision: (id: string) => {
      commits.push(initialCommits.find((commit) => commit.revisionId === id)!);
    },
    makeTestImmutable: (id: string) => {
      commits.find((commit) => commit.revisionId === id)!.isImmutable = true;
    },
    removeTestRevision: (id: string) => {
      const index = commits.findIndex((commit) => commit.revisionId === id);
      if (index >= 0) commits.splice(index, 1);
    },
    failRefresh: (value: boolean) => {
      failRefresh = value;
    },
    result: (value: ExtensionVcsMutationResult) => {
      result = value;
    },
  };
}

test("full edit captures highlighted B while preserving marked A, dispatches once with no confirmation and disposes raw observation", async () => {
  const f = await createTestEditorFlow();
  await f.controller.queueRevisionSelection({ revisionId: "exact-A" });
  await f.controller.select(1, 12);
  const marks = f.controller.getSnapshot().marks;
  const phases: string[] = [];
  const stop = f.flow.subscribe(() => phases.push(f.flow.getSnapshot().phase));
  expect(await f.flow.beginSources("describe-editor")).toBe(true);
  await waitTestEditor(() => f.flow.getSnapshot().phase === "idle");
  stop();
  expect(f.reads).toEqual(["exact-B"]);
  expect(f.requests).toEqual([
    {
      kind: "describe-editor",
      source: { revisionId: "exact-B", logicalId: "change-B" },
      originalObservationId: "original-1",
    },
  ]);
  expect(f.controller.getSnapshot().marks).toEqual(marks);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-B");
  expect(f.applied).toHaveLength(1);
  expect(phases).not.toContain("confirmation");
  expect(f.disposed).toContain("original-1");
  expect(f.flow.getSnapshot().resultNotice).toBeNull();
  expect(f.controller.getSnapshot().notice).not.toBe("History refreshed.");
  expect(f.flow.getSnapshot().modal).toBeNull();
});

for (const operation of ["describe", "describe-editor"] as const) {
  for (const marks of ["none", "one", "plural", "unresolved"] as const)
    test(`${operation} edits the highlight independently of ${marks} marks`, async () => {
      const f = await createTestEditorFlow();
      if (marks !== "none") await f.controller.queueRevisionSelection({ revisionId: "exact-A" });
      if (marks === "plural") await f.controller.queueRevisionSelection({ revisionId: "exact-B" });
      await f.controller.select(1, 12);
      if (marks === "unresolved") {
        f.removeTestRevision("exact-A");
        await f.controller.refresh();
        expect(f.controller.getSnapshot().marks[0]?.kind).toBe("unresolved");
      }
      const before = f.controller.getSnapshot().marks;
      expect(await f.flow.beginSources(operation)).toBe(true);
      if (operation === "describe-editor")
        await waitTestEditor(() => f.flow.getSnapshot().phase === "idle");
      else await waitTestEditor(() => f.requests.length > 0);
      expect(f.reads).toEqual(["exact-B"]);
      expect(f.requests[0]).toMatchObject({ kind: operation, source: { revisionId: "exact-B" } });
      expect(f.controller.getSnapshot().marks).toEqual(before);
      expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-B");
    });

  for (const marked of [false, true])
    test(`${operation} refuses a review range with marked=${marked} without reading or clearing`, async () => {
      const f = await createTestEditorFlow();
      if (marked) await f.controller.queueRevisionSelection({ revisionId: "exact-A" });
      await f.controller.select(1, 12, { extend: true });
      const marks = f.controller.getSnapshot().marks;
      const range = f.controller.getSelection();
      expect(await f.flow.beginSources(operation)).toBe(false);
      expect(f.flow.getSnapshot().reason).toBe("Leave the review range to edit a description.");
      expect(f.reads).toEqual([]);
      expect(f.requests).toEqual([]);
      expect(f.controller.getSnapshot().marks).toEqual(marks);
      expect(f.controller.getSelection()).toEqual(range);
    });

  test(`${operation} refuses an immutable highlight instead of editing a mutable marked peer`, async () => {
    const f = await createTestEditorFlow();
    await f.controller.queueRevisionSelection({ revisionId: "exact-A" });
    f.makeTestImmutable("exact-B");
    await f.controller.select(1, 12);
    const marks = f.controller.getSnapshot().marks;
    expect(await f.flow.beginSources(operation)).toBe(false);
    expect(f.flow.getSnapshot().reason).toBe("This revision is immutable.");
    expect(f.reads).toEqual([]);
    expect(f.requests).toEqual([]);
    expect(f.controller.getSnapshot().marks).toEqual(marks);
  });

  test(`${operation} binds a same-burst navigation target before settling`, async () => {
    const f = await createTestEditorFlow();
    await f.controller.queueRevisionSelection({ revisionId: "exact-A" });
    const moving = f.controller.select(1, 12);
    const opening = f.flow.beginSources(operation);
    await moving;
    expect(await opening).toBe(true);
    expect(f.reads).toEqual(["exact-B"]);
  });

  test(`${operation} never replaces a disappeared captured highlight with a marked peer`, async () => {
    const f = await createTestEditorFlow();
    await f.controller.queueRevisionSelection({ revisionId: "exact-A" });
    await f.controller.select(1, 12);
    const settle = f.controller.settleRevisionSelection.bind(f.controller);
    let release!: () => void;
    let waiting = false;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.controller.settleRevisionSelection = async () => {
      waiting = true;
      await pending;
      await settle();
    };
    const opening = f.flow.beginSources(operation);
    await waitTestEditor(() => waiting);
    try {
      f.removeTestRevision("exact-B");
      await f.controller.refresh();
    } finally {
      release();
    }
    expect(await opening).toBe(false);
    expect(f.flow.getSnapshot().reason).toBe("The highlighted revision is unavailable.");
    expect(f.reads).toEqual([]);
    expect(f.requests).toEqual([]);
    expect(f.controller.getSnapshot().marks).toHaveLength(1);
  });
}

for (const operation of ["describe", "describe-editor"] as const)
  for (const state of ["range", "empty"] as const)
    test(`${operation} preserves gesture-time ${state} refusal across refresh`, async () => {
      const f = await createTestEditorFlow();
      if (state === "range") {
        await f.controller.queueRevisionSelection({ revisionId: "exact-A" });
        await f.controller.select(1, 12, { extend: true });
      } else {
        await f.controller.queueRevisionSelection({ revisionId: "exact-A" });
        f.removeTestRevision("exact-A");
        f.removeTestRevision("exact-B");
        await f.controller.refresh();
        expect(f.controller.getSnapshot().rows).toHaveLength(0);
        expect(f.controller.getSnapshot().marks[0]?.kind).toBe("unresolved");
      }
      const settle = f.controller.settleRevisionSelection.bind(f.controller);
      let release!: () => void;
      let waiting = false;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.controller.settleRevisionSelection = async () => {
        waiting = true;
        await pending;
        await settle();
      };
      const opening = f.flow.beginSources(operation);
      await waitTestEditor(() => waiting);
      try {
        if (state === "range") f.removeTestRevision("exact-A");
        else f.restoreTestRevision("exact-B");
        await f.controller.refresh();
        expect(f.controller.getSnapshot().selectionAnchor).toBeNull();
      } finally {
        release();
      }
      expect(await opening).toBe(false);
      expect(f.flow.getSnapshot().reason).toBe(
        state === "range"
          ? "Leave the review range to edit a description."
          : "No revision is highlighted.",
      );
      expect(f.reads).toEqual([]);
      expect(f.requests).toEqual([]);
      expect(f.applied).toEqual([]);
    });

test("full edit keeps preflight quiet until400ms and cancellation never dispatches a late preparation", async () => {
  const f = await createTestEditorFlow();
  let release!: () => void;
  const original = f.runtime.prepare;
  f.runtime.prepare = async (...args) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return original(...args);
  };
  const opening = f.flow.beginSources("describe-editor");
  await waitTestEditor(() => Boolean(release));
  expect(historyEditorLayout(f.flow, f.frame).rows).toBe(0);
  await Bun.sleep(430);
  expect(historyEditorLayout(f.flow, f.frame).lines).toEqual(["Preparing…"]);
  const cancelling = f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  release();
  await opening;
  await cancelling;
  expect(f.applied).toEqual([]);
});

test("saved editor with failed history refresh stays attention and Refresh never launches another editor", async () => {
  const f = await createTestEditorFlow();
  f.failRefresh(true);
  await f.flow.beginSources("describe-editor");
  await waitTestEditor(() => f.flow.getSnapshot().phase === "result");
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
  expect(f.flow.getSnapshot().resultNotice).toBeNull();
  expect(historyEditorLayout(f.flow, f.frame).actions.map((action) => action.label)).toEqual([
    "Refresh",
    "Close",
  ]);
  f.failRefresh(false);
  await f.flow.retryRefresh();
  expect(f.applied).toHaveLength(1);
  expect(f.requests).toHaveLength(1);
  expect(f.flow.getSnapshot().resultNotice).toBeNull();
});

test("unknown editor result offers read-only reconciliation without upgrading or replaying the original attempt", async () => {
  const f = await createTestEditorFlow();
  const apply = f.runtime.apply;
  f.runtime.apply = async (...args) => {
    const result = await apply(...args);
    if (result.kind !== "ran") return result;
    return {
      ...result,
      change: { kind: "unread", reason: "unread" },
      description: { kind: "unread", reason: "unread" },
      verdict: { ...result.verdict, outcome: "unexpected", headline: "Edit result unknown." },
    };
  };
  await f.flow.beginSources("describe-editor");
  await waitTestEditor(() => f.flow.getSnapshot().phase === "result");
  expect(historyEditorLayout(f.flow, f.frame).lines).toEqual(["Edit result unknown."]);
  expect(historyEditorLayout(f.flow, f.frame).actions.map((action) => action.label)).toEqual([
    "Refresh",
    "Close",
  ]);
  await f.flow.retryRefresh();
  expect(f.applied).toHaveLength(1);
  expect(
    f.flow.getSnapshot().result?.kind === "ran" && f.flow.getSnapshot().resultNotice,
  ).toBeNull();
  expect(historyEditorLayout(f.flow, f.frame).lines).toEqual(["Edit result unknown."]);
});

test("long editor attention scrolls at60x16 while Close remains reachable", async () => {
  const f = await createTestEditorFlow();
  f.runtime.prepare = async () => ({
    kind: "refused",
    reason: "Changed. " + "Detailed reason. ".repeat(200) + "END OF REASON",
  });
  await f.flow.beginSources("describe-editor");
  const frame = { ...f.frame, terminalWidth: 60, terminalHeight: 16 };
  const first = historyEditorLayout(f.flow, frame);
  expect(first.rows).toBeLessThanOrEqual(7);
  expect(first.lines.join(" ")).not.toContain("END OF REASON");
  expect(first.actions.map((action) => action.label)).toEqual(["Close"]);
  f.flow.updateView({ scroll: first.maxScroll });
  const last = historyEditorLayout(f.flow, frame);
  expect(last.lines.join(" ")).toContain("END OF REASON");
  expect(last.actions.map((action) => action.label)).toEqual(["Close"]);
  expect(f.applied).toEqual([]);
});

test("unsettled terminal attention exposes no interactive Close or Refresh", async () => {
  const f = await createTestEditorFlow();
  const apply = f.runtime.apply;
  f.runtime.apply = async (...args) => {
    const result = await apply(...args);
    return result.kind !== "ran"
      ? result
      : {
          ...result,
          process: { ...result.process, terminalRestored: false },
          verdict: {
            ...result.verdict,
            outcome: "failed",
            headline: "Editor cleanup is incomplete.",
          },
        };
  };
  await f.flow.beginSources("describe-editor");
  await waitTestEditor(() => f.flow.getSnapshot().phase === "result");
  expect(historyEditorLayout(f.flow, f.frame).lines).toEqual(["Editor cleanup is incomplete."]);
  expect(historyEditorLayout(f.flow, f.frame).actions).toEqual([]);
});

test("a changed editor attempt whose refreshed handle can't be released says so and offers Refresh", async () => {
  const f = await createTestEditorFlow();
  const dispose = f.runtime.dispose;
  f.runtime.dispose = async (id) => {
    if (id === "refreshed") throw new Error("handle is still held");
    return dispose(id);
  };
  f.runtime.apply = async (id) => {
    f.applied.push(id);
    const refreshed = await f.runtime.prepare(f.requests.at(-1)!);
    if (refreshed.kind !== "ready") throw new Error("fixture");
    return {
      kind: "not-run",
      reason: "changed",
      detail: "History or your files changed after this preview was shown.",
      revisions: [],
      refreshed: { ...refreshed, prepared: { ...refreshed.prepared, handleId: "refreshed" } },
    };
  };
  await f.flow.beginSources("describe-editor");
  await waitTestEditor(() => f.flow.getSnapshot().phase === "result");
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
  expect(f.flow.getSnapshot().reason).toContain("changed after this preview was shown");
  expect(f.flow.getSnapshot().reason).toContain("handle is still held");
});
