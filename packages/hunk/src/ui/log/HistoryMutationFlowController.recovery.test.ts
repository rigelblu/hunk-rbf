import { afterEach, expect, test } from "bun:test";
import type { KeyEvent } from "@opentui/core";
import type {
  ExtensionVcsMutationPreparation,
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationResult,
} from "../../extension-api/types";
import type { HistoryMutationRuntime } from "../history/types";
import { createTestRevisionSourcePanelController } from "../../../../../test/helpers/revision-source-panel";
import { resolveTheme } from "../themes";
import { HistoryMutationFlowController } from "./HistoryMutationFlowController";
import { recoveryDockLayout } from "./HistoryOperationView";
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

/** Let native-independent host work finish while keeping deferred races under test control. */
async function settleTestRecovery() {
  for (let i = 0; i < 6; i++) await tickTestRecovery();
}

for (const kind of ["undo", "redo"] as const)
  test(`direct ${kind} executes once from empty history and releases clean success quietly`, async () => {
    const f = await createRecoveryTestFlow();
    const frames: Array<{ overlay: boolean; rows: number; notice: string | null }> = [];
    f.flow.subscribe(() =>
      frames.push({
        overlay: f.flow.getSnapshot().modal?.presentation === "overlay",
        rows: recoveryDockLayout(f.flow, f.frame()).rows,
        notice: f.flow.getSnapshot().resultNotice,
      }),
    );
    expect(await f.flow.beginSources(kind)).toBe(true);
    await settleTestRecovery();
    expect(f.requested).toEqual([{ kind }]);
    expect(f.applied).toEqual(["test-1"]);
    expect(f.disposed).toEqual(["test-1"]);
    expect(
      frames.every((frame) => !frame.overlay && frame.rows === 0 && frame.notice === null),
    ).toBe(true);
    expect(f.flow.getSnapshot()).toMatchObject({
      phase: "idle",
      visit: null,
      modal: null,
      prepared: null,
      result: null,
      resultNotice: null,
    });
  });

test("direct recovery consumes ready preparation after the tracked prepare settles, without queued activation", async () => {
  const f = await createRecoveryTestFlow();
  let finish!: (result: ExtensionVcsMutationResult) => void;
  f.runtime.apply = async (id) => {
    f.applied.push(id);
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  await f.flow.beginSources("undo");
  const active = f.flow.getSnapshot();
  expect(active.phase).toBe("applying");
  expect(active.modal?.rowMark?.({ revisionId: "other" } as never, f.frame())).toEqual({
    tags: [],
    muted: false,
  });
  expect(recoveryDockLayout(f.flow, f.frame()).rows).toBe(0);
  f.flow.apply(active.visit!, active.attempt);
  f.flow.updateView({ details: true });
  expect(f.flow.getSnapshot().details).toBe(false);
  finish(f.result);
  await settleTestRecovery();
  expect(f.applied).toEqual(["test-1"]);
});

test("changed native proof is disposed and stops inline without applying its replacement", async () => {
  const f = await createRecoveryTestFlow();
  f.runtime.apply = async (id) => {
    f.applied.push(id);
    return {
      kind: "not-run",
      reason: "changed",
      detail: "Different target",
      revisions: [],
      refreshed: { kind: "ready", prepared: { ...f.prepared(), handleId: "changed" } },
    };
  };
  await f.flow.beginSources("undo");
  await settleTestRecovery();
  expect(f.applied).toEqual(["test-1"]);
  expect(f.disposed.sort()).toEqual(["changed", "test-1"]);
  expect(f.flow.getSnapshot()).toMatchObject({
    phase: "result",
    visit: null,
    prepared: null,
    reason: "History or files changed. Undo did not run.",
  });
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  expect(recoveryDockLayout(f.flow, f.frame()).actions.map((a) => a.label)).toEqual(["Close"]);
});

test("refused direct recovery shows its reason inline without a picker or positive action", async () => {
  const f = await createRecoveryTestFlow();
  f.runtime.prepare = async () => ({
    kind: "refused",
    reason: "Error: Nothing to redo",
    providerText: "Error: Nothing to redo",
  });
  expect(await f.flow.beginSources("redo")).toBe(false);
  const plan = recoveryDockLayout(f.flow, f.frame(40));
  expect(plan.lines.join(" ")).toBe("Error: Nothing to redo");
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  expect(plan.actions.map((a) => a.keyLabel)).toEqual(["Esc"]);
  plan.actions[0]!.run();
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", result: null, prepared: null });
  expect(f.applied).toHaveLength(0);
});

test("failed direct recovery keeps actual native diagnostics inline and Close does not rerun", async () => {
  const f = await createRecoveryTestFlow();
  if (f.result.kind !== "ran") throw new Error("Expected ran fixture");
  f.result.process.exitCode = 1;
  f.result.process.text = "Error: native failure\nwith detail\u001b[31m";
  f.result.verdict.outcome = "failed";
  f.result.verdict.headline = "Undo did not finish cleanly.";
  await f.flow.beginSources("undo");
  await settleTestRecovery();
  const plan = recoveryDockLayout(f.flow, f.frame());
  expect(plan.lines.join("\n")).toContain("native failure");
  expect(plan.lines.join("\n")).not.toContain("\u001b");
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  expect(plan.actions.map((a) => a.label)).toEqual(["Close"]);
  plan.actions[0]!.run();
  expect(f.applied).toEqual(["test-1"]);
  expect(f.flow.getSnapshot().result).toBeNull();
});

test("failed refresh retains actual recovery and refresh-only retry never redispatches", async () => {
  const f = await createRecoveryTestFlow();
  let refreshes = 0;
  f.controller.refreshAfterMutation = async () => ++refreshes > 1;
  await f.flow.beginSources("undo");
  await settleTestRecovery();
  expect(f.flow.getSnapshot()).toMatchObject({
    phase: "result",
    refreshFailed: true,
    result: { kind: "ran" },
  });
  expect(recoveryDockLayout(f.flow, f.frame()).actions.map((a) => a.label)).toEqual([
    "Retry refresh",
    "Close",
  ]);
  f.flow.closeResult();
  expect(await f.flow.beginSources("redo")).toBe(false);
  await f.flow.retryRefresh();
  expect(f.applied).toEqual(["test-1"]);
  expect(refreshes).toBe(2);
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", refreshFailed: false, result: null });
});

test("late preparation after cancellation is disposed without automatic execution", async () => {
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
  const cancel = f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  resolve({ kind: "cancelled" });
  await begin;
  await cancel;
  expect(f.applied).toHaveLength(0);
  expect(f.disposed).toEqual(["test-1"]);
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", modal: null });
});

test("cleanup failure remains inline and blocks mutation until retained cleanup settles", async () => {
  const f = await createRecoveryTestFlow();
  let failing = true;
  f.runtime.dispose = async () => {
    if (failing) throw new Error("test cleanup failed");
  };
  await f.flow.beginSources("undo");
  await settleTestRecovery();
  expect(f.flow.getSnapshot()).toMatchObject({
    phase: "result",
    refreshFailed: true,
    resultNotice: null,
  });
  expect(recoveryDockLayout(f.flow, f.frame()).lines.join(" ")).toContain("test cleanup failed");
  f.flow.closeResult();
  expect(await f.flow.beginSources("redo")).toBe(false);
  failing = false;
  await f.flow.retryRefresh();
  expect(f.flow.getSnapshot().refreshFailed).toBe(false);
  expect(f.applied).toEqual(["test-1"]);
});

test("warnings and foreign activity prevent quiet success and remain readable inline at narrow widths", async () => {
  const f = await createRecoveryTestFlow();
  if (f.result.kind !== "ran" || f.result.change.kind !== "read")
    throw new Error("Expected read fixture");
  f.result.verdict.warnings.push("The result has conflicts.");
  f.result.change.value.operations.push({
    operationId: "foreign",
    description: "other work",
    isOwn: false,
    isSnapshot: false,
  });
  await f.flow.beginSources("redo");
  await settleTestRecovery();
  for (const width of [24, 40, 80, 120]) {
    const plan = recoveryDockLayout(f.flow, f.frame(width));
    expect(plan.lines.every((line) => line.length <= width - 2)).toBe(true);
    expect(plan.actions.at(-1)?.keyLabel).toBe("Esc");
    expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  }
  expect(recoveryDockLayout(f.flow, f.frame()).lines.join(" ")).toContain("result has conflicts");
  expect(recoveryDockLayout(f.flow, f.frame()).lines.join(" ")).toContain("Another writer");
});

test("cancellation at the ready boundary prevents automatic dispatch", async () => {
  const f = await createRecoveryTestFlow();
  let cancelling: Promise<void> | undefined;
  let seen = false;
  f.flow.subscribe(() => {
    const s = f.flow.getSnapshot();
    if (!seen && s.phase === "confirmation") {
      seen = true;
      cancelling = f.flow.cancelVisit(s.visit!, s.attempt);
    }
  });
  await f.flow.beginSources("undo");
  await cancelling;
  expect(f.applied).toHaveLength(0);
  expect(f.disposed).toEqual(["test-1"]);
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", modal: null });
});

test("an unreadable outcome stays on screen after the refresh succeeds", async () => {
  const f = await createRecoveryTestFlow();
  f.runtime.apply = async () => {
    throw new Error("IPC lost");
  };
  await f.flow.beginSources("undo");
  await settleTestRecovery();
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "result", refreshFailed: true });
  await f.flow.retryRefresh();
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "result", refreshFailed: false });
  const plan = recoveryDockLayout(f.flow, f.frame());
  expect(plan.lines.join(" ")).toContain("IPC lost");
  expect(plan.actions.map((a) => a.label)).toEqual(["Close"]);
  f.flow.closeResult();
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", reason: "" });
});

test("an unreadable outcome never reaches the next action", async () => {
  const f = await createRecoveryTestFlow();
  const apply = f.runtime.apply;
  f.runtime.apply = async () => {
    throw new Error("IPC lost");
  };
  await f.flow.beginSources("undo");
  await settleTestRecovery();
  await f.flow.retryRefresh();
  f.runtime.apply = apply;
  f.controller.refreshAfterMutation = async () => false;
  await f.flow.beginSources("redo");
  await settleTestRecovery();
  await f.flow.retryRefresh();
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "result", refreshFailed: true });
  expect(recoveryDockLayout(f.flow, f.frame()).lines.join(" ")).not.toContain("IPC lost");
});

for (const route of ["retry", "interrupt"] as const)
  test(`an unreadable outcome survives a failed cleanup after ${route}`, async () => {
    const f = await createRecoveryTestFlow();
    f.runtime.apply = (_id, signal) =>
      new Promise((_resolve, reject) => {
        const fail = () => reject(new Error("IPC lost"));
        if (route === "interrupt") signal.addEventListener("abort", fail, { once: true });
        else fail();
      });
    f.runtime.dispose = async () => {
      throw new Error("test cleanup failed");
    };
    await f.flow.beginSources("undo");
    if (route === "interrupt") await f.flow.cancelVisit(f.flow.getSnapshot().visit!);
    await settleTestRecovery();
    if (route === "retry") await f.flow.retryRefresh();
    const lines = recoveryDockLayout(f.flow, f.frame()).lines.join(" ");
    expect(lines).toContain("IPC lost");
    expect(lines).toContain("test cleanup failed");
  });

test("Close drops the result while a failed refresh is still owed", async () => {
  const f = await createRecoveryTestFlow();
  f.controller.refreshAfterMutation = async () => false;
  await f.flow.beginSources("undo");
  await settleTestRecovery();
  f.flow.closeResult();
  expect(f.flow.getSnapshot()).toMatchObject({
    phase: "idle",
    refreshFailed: true,
    result: null,
    prepared: null,
    request: null,
  });
});

test("a cancelled preparation says to try again, not to preview", async () => {
  const f = await createRecoveryTestFlow();
  f.runtime.prepare = async () => ({ kind: "cancelled" });
  await f.flow.beginSources("redo");
  expect(f.flow.getSnapshot().reason).toBe("Redo was cancelled before it ran. Try again.");
});

test("physical Escape cancels a pending direct preparation", async () => {
  const f = await createRecoveryTestFlow();
  const original = f.runtime.prepare;
  let finish!: () => void;
  f.runtime.prepare = async (request, signal) => {
    const ready = await original(request, signal);
    return new Promise((resolve) => {
      finish = () => resolve(ready);
    });
  };
  const begin = f.flow.beginSources("undo");
  await tickTestRecovery();
  f.flow.handleKey({ name: "escape" } as KeyEvent, f.frame());
  finish();
  await begin;
  await settleTestRecovery();
  expect(f.applied).toHaveLength(0);
  expect(f.disposed).toEqual(["test-1"]);
  expect(f.flow.getSnapshot().phase).toBe("idle");
});

test("open recovery attention becomes quiet after refresh succeeds", async () => {
  const f = await createRecoveryTestFlow();
  let refreshes = 0;
  f.controller.refreshAfterMutation = async () => ++refreshes > 1;
  await f.flow.beginSources("undo");
  await settleTestRecovery();
  expect(f.flow.getSnapshot().phase).toBe("result");
  await f.flow.retryRefresh();
  expect(f.flow.getSnapshot()).toMatchObject({
    phase: "idle",
    modal: null,
    result: null,
    prepared: null,
    resultNotice: null,
  });
  expect(f.applied).toEqual(["test-1"]);
});

test("changed recovery exposes failed refreshed-handle cleanup and retries only cleanup and reads", async () => {
  const f = await createRecoveryTestFlow();
  let failing = true;
  f.runtime.apply = async (id) => {
    f.applied.push(id);
    return {
      kind: "not-run",
      reason: "changed",
      detail: "changed",
      revisions: [],
      refreshed: { kind: "ready", prepared: { ...f.prepared(), handleId: "changed" } },
    };
  };
  f.runtime.dispose = async (id) => {
    if (id === "changed" && failing) throw new Error("changed cleanup failed");
    f.disposed.push(id);
  };
  await f.flow.beginSources("undo");
  await settleTestRecovery();
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
  const plan = recoveryDockLayout(f.flow, f.frame());
  expect(plan.lines.join(" ")).toContain("Undo did not run");
  expect(plan.lines.join(" ")).toContain("changed cleanup failed");
  expect(plan.actions.map((a) => a.label)).toEqual(["Retry refresh", "Close"]);
  failing = false;
  await f.flow.retryRefresh();
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", refreshFailed: false });
  expect(f.applied).toEqual(["test-1"]);
});

test("physical Escape requests interruption and retains the settled problem inline", async () => {
  const f = await createRecoveryTestFlow();
  let interrupted = false;
  f.runtime.apply = async (id, signal) => {
    f.applied.push(id);
    return new Promise((resolve) =>
      signal.addEventListener(
        "abort",
        () => {
          interrupted = true;
          if (f.result.kind !== "ran") throw new Error("Expected ran fixture");
          f.result.process.wasInterrupted = true;
          f.result.process.exitCode = 130;
          f.result.verdict.outcome = "failed";
          f.result.verdict.headline = "Undo was interrupted.";
          resolve(f.result);
        },
        { once: true },
      ),
    );
  };
  await f.flow.beginSources("undo");
  f.flow.handleKey({ name: "escape" } as KeyEvent, f.frame());
  await settleTestRecovery();
  expect(interrupted).toBe(true);
  expect(f.applied).toEqual(["test-1"]);
  expect(f.flow.getSnapshot()).toMatchObject({
    phase: "result",
    modal: { presentation: "docked" },
  });
  expect(recoveryDockLayout(f.flow, f.frame()).lines.join(" ")).toContain("interrupted");
});

test("early and repeated Enter do not queue another recovery", async () => {
  const f = await createRecoveryTestFlow();
  const prepare = f.runtime.prepare;
  let finish!: () => void;
  f.runtime.prepare = async (request, signal) => {
    const ready = await prepare(request, signal);
    return new Promise((resolve) => {
      finish = () => resolve(ready);
    });
  };
  const begin = f.flow.beginSources("undo");
  await tickTestRecovery();
  f.flow.handleKey({ name: "enter" } as KeyEvent, f.frame());
  f.flow.handleKey({ name: "enter", repeated: true } as KeyEvent, f.frame());
  finish();
  await begin;
  await settleTestRecovery();
  expect(f.applied).toEqual(["test-1"]);
  expect(f.flow.getSnapshot().phase).toBe("idle");
});

test("successful refresh does not hide a native recovery failure", async () => {
  const f = await createRecoveryTestFlow();
  if (f.result.kind !== "ran") throw new Error("Expected ran fixture");
  f.result.process.exitCode = 1;
  f.result.process.text = "Error: native recovery failed";
  f.result.verdict.outcome = "failed";
  let refreshes = 0;
  f.controller.refreshAfterMutation = async () => ++refreshes > 1;
  await f.flow.beginSources("undo");
  await settleTestRecovery();
  await f.flow.retryRefresh();
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "result", refreshFailed: false });
  expect(recoveryDockLayout(f.flow, f.frame()).lines.join(" ")).toContain("native recovery failed");
  expect(f.applied).toEqual(["test-1"]);
});
