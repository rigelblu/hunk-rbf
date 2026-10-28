import { afterEach, expect, test } from "bun:test";
import type {
  ExtensionVcsMutationPreparation,
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationResult,
} from "../../extension-api/types";
import type { HistoryMutationRuntime } from "../history/types";
import { createTestRevisionSourcePanelController } from "../../../../../test/helpers/revision-source-panel";
import { resolveTheme } from "../themes";
import { HistoryMutationFlowController } from "./HistoryMutationFlowController";
import { planHistoryOperationOverlay } from "./HistoryOperationView";
import { mutationConfirmationLines } from "./mutationPresentation";
const fixtures: Array<{
  flow: HistoryMutationFlowController;
  controller: Awaited<ReturnType<typeof createTestRevisionSourcePanelController>>;
}> = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    await f.flow.shutdown();
    await f.controller.close();
  }
});
/** Join queued provider/controller settlements without a timing guess. */
const tickTestRecovery = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Create a real empty history controller with only the provider boundary supplied by this test. */
async function createRecoveryTestFlow() {
  const controller = await createTestRevisionSourcePanelController(() => []);
  const applied: string[] = [];
  const disposed: string[] = [];
  const requested: unknown[] = [];
  let prepared: ExtensionVcsMutationPrepared;
  const result: ExtensionVcsMutationResult = {
    kind: "ran",
    process: {
      started: true,
      exitCode: 0,
      signal: null,
      wasInterrupted: false,
      terminal: "captured",
      terminalRestored: true,
      text: "native output",
    },
    change: {
      kind: "read",
      value: {
        operations: [
          {
            operationId: "own",
            description: "undo: restore to operation state",
            isOwn: true,
            isSnapshot: false,
          },
        ],
        revisions: [],
        bookmarks: [],
      },
    },
    verdict: {
      outcome: "completed",
      headline: "Undo completed.",
      notes: [],
      warnings: [],
      named: [],
    },
    isWorkingCopyStale: false,
  };
  const runtime: HistoryMutationRuntime = {
    availability: async () => ({
      kind: "supported",
      kinds: ["undo", "redo"],
      providerVersion: "test",
    }),
    prepare: async (request) => {
      requested.push(request);
      prepared = {
        handleId: `test-${requested.length}`,
        request,
        facts: {
          providerVersion: "test",
          operationId: "observed",
          files: { kind: "clean" },
          revisions: [],
        },
        preview: { operations: [], revisions: [], bookmarks: [] },
        previewText: "Native target: exact\nRestored state: previous",
        projection: {
          headline: "Undo exact native operation",
          notes: ["Restore previous state."],
          warnings: [],
          named: [],
        },
        isInteractive: false,
      };
      return { kind: "ready", prepared };
    },
    apply: async (id) => {
      applied.push(id);
      return result;
    },
    dispose: async (id) => {
      disposed.push(id);
    },
  };
  const flow = new HistoryMutationFlowController(controller, runtime);
  const frame = (width = 80) => ({
    terminalWidth: width,
    terminalHeight: 24,
    theme: resolveTheme("github-dark-default", null),
    highlighted: null,
  });
  const f = {
    controller,
    runtime,
    flow,
    frame,
    applied,
    disposed,
    requested,
    result,
    prepared: () => prepared!,
  };
  fixtures.push(f);
  return f;
}

for (const kind of ["undo", "redo"] as const)
  test(`${kind} admits empty history and mouse/keyboard confirmation starts safely on Cancel`, async () => {
    const f = await createRecoveryTestFlow();
    expect(await f.flow.beginSources(kind)).toBe(true);
    expect(f.requested).toEqual([{ kind }]);
    expect(f.flow.getSnapshot().sources).toEqual([]);
    const layout = planHistoryOperationOverlay(f.flow, f.frame());
    expect(layout.actions.map((a) => a.label)).toEqual([
      "[Cancel]",
      kind === "undo" ? "Undo" : "Redo",
      "Details",
    ]);
    expect(mutationConfirmationLines(f.prepared()).join("\n")).not.toContain(
      "cannot undo this yet",
    );
    layout.actions[0]!.run();
    await tickTestRecovery();
    expect(f.applied).toHaveLength(0);
    expect(f.disposed).toEqual(["test-1"]);
    expect(f.flow.getSnapshot().phase).toBe("idle");
  });

test("recovery Details returns to the same handle and positive action dispatches only once", async () => {
  const f = await createRecoveryTestFlow();
  await f.flow.beginSources("undo");
  let layout = planHistoryOperationOverlay(f.flow, f.frame());
  layout.actions[2]!.run();
  expect(f.flow.getSnapshot().details).toBe(true);
  expect(planHistoryOperationOverlay(f.flow, f.frame()).lines.join("\n")).toContain(
    "Native target: exact",
  );
  planHistoryOperationOverlay(f.flow, f.frame()).actions[0]!.run();
  layout = planHistoryOperationOverlay(f.flow, f.frame());
  layout.actions[1]!.run();
  layout.actions[1]!.run();
  for (let i = 0; i < 4; i++) await tickTestRecovery();
  expect(f.applied).toEqual(["test-1"]);
  expect(f.flow.getSnapshot().resultNotice).toBe("Undo completed.");
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.flow.getSnapshot().prepared).toBeNull();
});

test("changed recovery target requires a second deliberate confirmation", async () => {
  const f = await createRecoveryTestFlow();
  await f.flow.beginSources("undo");
  const refreshed = {
    ...f.prepared(),
    handleId: "changed",
    projection: { ...f.prepared().projection, headline: "Undo different exact operation" },
  };
  f.runtime.apply = async (id) => {
    f.applied.push(id);
    return {
      kind: "not-run",
      reason: "changed",
      detail: "History changed. Review again.",
      revisions: [],
      refreshed: { kind: "ready", prepared: refreshed },
    };
  };
  const s = f.flow.getSnapshot();
  f.flow.apply(s.visit!, s.attempt);
  await tickTestRecovery();
  expect(f.applied).toEqual(["test-1"]);
  expect(f.flow.getSnapshot()).toMatchObject({
    phase: "confirmation",
    focus: 0,
    prepared: { handleId: "changed" },
  });
});

test("refused recovery has no destination mode and closes cleanly", async () => {
  const f = await createRecoveryTestFlow();
  f.runtime.prepare = async () => ({ kind: "refused", reason: "Nothing to redo." });
  expect(await f.flow.beginSources("redo")).toBe(false);
  expect(f.flow.getSnapshot()).toMatchObject({
    phase: "result",
    reason: "Nothing to redo.",
    visit: null,
  });
  f.flow.closeResult();
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.applied).toHaveLength(0);
});

test("failed refresh retains observed recovery and Retry refresh never redispatches", async () => {
  const f = await createRecoveryTestFlow();
  let refreshes = 0;
  f.controller.refreshAfterMutation = async () => ++refreshes > 1;
  await f.flow.beginSources("undo");
  const s = f.flow.getSnapshot();
  f.flow.apply(s.visit!, s.attempt);
  for (let i = 0; i < 4; i++) await tickTestRecovery();
  expect(f.flow.getSnapshot()).toMatchObject({
    phase: "result",
    refreshFailed: true,
    result: { kind: "ran" },
  });
  f.flow.closeResult();
  expect(f.flow.getSnapshot().result?.kind).toBe("ran");
  expect(await f.flow.beginSources("redo")).toBe(false);
  await f.flow.retryRefresh();
  expect(f.applied).toEqual(["test-1"]);
  expect(refreshes).toBe(2);
  expect(f.flow.getSnapshot().refreshFailed).toBe(false);
});

test("late recovery preparation is disposed after cancellation without opening any picker", async () => {
  const f = await createRecoveryTestFlow();
  let resolve!: (value: ExtensionVcsMutationPreparation) => void;
  const original = f.runtime.prepare;
  f.runtime.prepare = async (request, signal) => {
    const ready = await original(request, signal);
    return new Promise((r) => {
      resolve = () => r(ready);
    });
  };
  const begin = f.flow.beginSources("undo");
  await tickTestRecovery();
  const cancelling = f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  resolve({ kind: "cancelled" });
  await begin;
  await cancelling;
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.applied).toHaveLength(0);
  expect(f.disposed).toEqual(["test-1"]);
});

test("narrow recovery confirmation withholds positive actions and keeps Cancel reachable", async () => {
  const f = await createRecoveryTestFlow();
  await f.flow.beginSources("undo");
  const plan = planHistoryOperationOverlay(f.flow, f.frame(24));
  expect(plan.tooSmall).toBe(true);
  expect(plan.actions.map((a) => a.id)).toEqual(["back"]);
  expect(f.applied).toHaveLength(0);
});

test("recovery cleanup failure blocks new mutations until cleanup and refresh settle", async () => {
  const f = await createRecoveryTestFlow();
  let failing = true;
  f.runtime.dispose = async () => {
    if (failing) throw new Error("test cleanup failed");
  };
  await f.flow.beginSources("undo");
  const s = f.flow.getSnapshot();
  await f.flow.cancelConfirmation(s.visit!, s.attempt);
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
  f.flow.closeResult();
  expect(await f.flow.beginSources("redo")).toBe(false);
  expect(f.applied).toHaveLength(0);
  failing = false;
  await f.flow.retryRefresh();
  expect(f.flow.getSnapshot().refreshFailed).toBe(false);
  expect(await f.flow.beginSources("redo")).toBe(true);
});

test("recovery subject summaries precede generic effects and full descriptions are safe in Details", async () => {
  const f = await createRecoveryTestFlow();
  await f.flow.beginSources("undo");
  const p = f.prepared();
  p.projection.notes.push('Revision change: "third" → "second"');
  p.preview!.revisions.push({
    before: [
      {
        revisionId: "before",
        description: "third\nfull before",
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
    after: [
      {
        revisionId: "after",
        description: "second\u001b[31m\nfull after",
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
  });
  const compact = mutationConfirmationLines(p);
  expect(compact.indexOf('Revision change: "third" → "second"')).toBeLessThan(
    compact.findIndex((l) => l.startsWith("Change ")),
  );
  const full = mutationConfirmationLines(p, true).join("\n");
  expect(full).toContain("full before");
  expect(full).toContain("full after");
  expect(full).not.toContain("\u001b");
});

test("recovery warnings stay initially visible before a long set of subject summaries", async () => {
  const f = await createRecoveryTestFlow();
  await f.flow.beginSources("undo");
  const prepared = f.prepared();
  prepared.projection.warnings.push("Restored history contains conflicts.");
  prepared.projection.notes = Array.from({ length: 18 }, (_, i) => `Revision ${i}: before → after`);
  const plan = planHistoryOperationOverlay(f.flow, f.frame());
  const warning = plan.lines.findIndex((line) => line.startsWith("Warning:"));
  const subjects = plan.lines.findIndex((line) => line.startsWith("Revision 0:"));
  expect(warning).toBeGreaterThanOrEqual(0);
  expect(warning).toBeLessThan(subjects);
  expect(warning).toBeLessThan(plan.bodyRows);
  expect(plan.overflow).toBe(true);
  expect(plan.actions.some((action) => action.id === "apply")).toBe(true);
});
