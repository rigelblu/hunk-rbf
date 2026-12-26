/** Verify the actual retained summary consumer while substituting only the provider boundary. */
import { afterEach, expect, test } from "bun:test";
import summaryRawTestCases from "../../../../../test/fixtures/history-summary-raw.json";
import type { KeyEvent } from "@opentui/core";
import type {
  ExtensionVcsDescriptionObservation,
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationResult,
} from "../../extension-api/types";
import type { HistoryMutationRuntime } from "../history/types";
import { createTestRevisionSourcePanelController } from "../../../../../test/helpers/revision-source-panel";
import { resolveTheme } from "../themes";
import { HistoryMutationFlowController } from "./HistoryMutationFlowController";
import { historySummaryLayout } from "./HistorySummaryView";
import { summaryDescription } from "./summaryEditor";

const fixtures: {
  flow: HistoryMutationFlowController;
  controller: Awaited<ReturnType<typeof createTestRevisionSourcePanelController>>;
  releaseAll(): void;
}[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    fixture.releaseAll();
    await fixture.flow.shutdown();
    await fixture.controller.close();
  }
});
/** Fail a missed transition with its actual state instead of waiting indefinitely. */
async function waitTestState(predicate: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("The expected summary transition did not complete.");
}
/** Create a loaded real controller with deterministic original and latest raw observations. */
async function createSummaryTestFlow(
  raw = "before\r\n\r\nbody\u0000data\n",
  autoOpen = true,
  withNeighbor: boolean | "above" = false,
  divergent = false,
) {
  const commit = {
    revisionId: "exact-A",
    logicalId: "change-A",
    displayId: "A",
    subject: "before",
    isDivergent: divergent,
    parentRevisionIds: [],
    authorName: "Test",
    authoredAt: "2026-10-29T00:00:00Z",
    decorations: [],
  };
  let refreshFailure = false;
  const neighbor = {
    ...commit,
    revisionId: "exact-B",
    logicalId: divergent ? commit.logicalId : "change-B",
    subject: "neighbor",
  };
  let currentCommit = commit;
  const controller = await createTestRevisionSourcePanelController(() => {
    if (refreshFailure) throw new Error("Injected history refresh failure");
    if (withNeighbor === "above") return [neighbor, currentCommit];
    return withNeighbor ? [currentCommit, neighbor] : [currentCommit];
  });
  let readCount = 0,
    counter = 0,
    held = false,
    stale = false;
  const requests: ExtensionVcsMutationRequest[] = [],
    disposed: string[] = [],
    observationsDisposed: string[] = [],
    applied: string[] = [];
  const releases: (() => void)[] = [];
  const prepared = new Map<string, ExtensionVcsMutationPrepared>();
  const revision = (description: string) => ({
    revisionId: currentCommit.revisionId,
    logicalId: currentCommit.logicalId,
    description,
    parents: [],
    bookmarks: [],
    isEmpty: false,
    hasConflict: false,
    isDivergent: divergent,
    isImmutable: false,
    isWorkingCopy: true,
    isRoot: false,
  });
  const observation = (): ExtensionVcsDescriptionObservation => ({
    observationId: `observation-${++readCount}`,
    providerVersion: "test",
    profileId: "test-qualified",
    operationId: `operation-${readCount}`,
    revision: revision(raw),
  });
  const runtime: HistoryMutationRuntime = {
    availability: async () => ({
      kind: "supported",
      kinds: ["describe", "create", "edit", "undo", "redo"],
      providerVersion: "test",
    }),
    descriptions: {
      read: async () => ({
        kind: "read",
        observation: observation(),
        completion: {
          readId: `read-${readCount}`,
          commandStarted: true,
          wasInterrupted: false,
          settlement: {
            kind: "settled",
            readId: `read-${readCount}`,
            proof: {
              kind: "closed",
              children: "closed",
              streams: "collected",
              tasks: "joined",
              callbacks: "revoked",
            },
          },
        },
      }),
      settle: async (readId) => ({ kind: "settled", readId, proof: { kind: "not-started" } }),
      dispose: async (id) => {
        observationsDisposed.push(id);
      },
    },
    prepare: async (request) => {
      requests.push(request);
      if (held) await new Promise<void>((resolve) => releases.push(resolve));
      if (stale)
        return {
          kind: "refused",
          code: "description-stale",
          reason: "The original description is stale.",
        };
      const value: ExtensionVcsMutationPrepared = {
        handleId: `handle-${++counter}`,
        request,
        description: request.kind === "describe" ? request.description : undefined,
        facts: {
          providerVersion: "test",
          operationId: "operation",
          files: { kind: "clean" },
          revisions: [revision(raw)],
        },
        preview: { operations: [], revisions: [], bookmarks: [] },
        projection: { headline: "Edit exact description", notes: [], warnings: [], named: [] },
        isInteractive: false,
      };
      prepared.set(value.handleId, value);
      return { kind: "ready", prepared: value };
    },
    apply: async (id) => {
      applied.push(id);
      const p = prepared.get(id)!;
      const description = p.description!;
      const result: ExtensionVcsMutationResult = {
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
        change: { kind: "read", value: { operations: [], revisions: [], bookmarks: [] } },
        description: {
          kind: "read",
          operationId: "actual",
          revision: revision(description),
          comparison: "exact",
        },
        verdict: {
          outcome: "completed",
          headline: "Summary saved.",
          warnings: [],
          notes: [],
          named: [],
        },
        isWorkingCopyStale: false,
      };
      return result;
    },
    dispose: async (id) => {
      disposed.push(id);
    },
  };
  const flow = new HistoryMutationFlowController(controller, runtime);
  let width = 80,
    height = 24;
  const frame = {
    get terminalWidth() {
      return width;
    },
    get terminalHeight() {
      return height;
    },
    theme: resolveTheme("github-dark-default", null),
    highlighted: commit,
  };
  const fixture = {
    controller,
    flow,
    runtime,
    requests,
    disposed,
    applied,
    observationsDisposed,
    frame,
    hold() {
      held = true;
    },
    releaseAll() {
      held = false;
      for (const release of releases.splice(0)) release();
    },
    stale(value: boolean) {
      stale = value;
    },
    divergent(value: boolean) {
      divergent = value;
    },
    raw(value: string) {
      raw = value;
    },
    rewrite(revisionId: string) {
      currentCommit = { ...currentCommit, revisionId };
    },
    refreshFailure(value: boolean) {
      refreshFailure = value;
    },
    resize(w: number, h: number) {
      width = w;
      height = h;
    },
    key(name: string, options: Partial<KeyEvent> = {}) {
      flow.handleKey(
        {
          name,
          sequence: name.length === 1 ? name : "",
          shift: false,
          ctrl: false,
          meta: false,
          option: false,
          eventType: "press",
          ...options,
        } as KeyEvent,
        frame,
      );
    },
    action(action: Parameters<typeof flow.summaryAction>[0]) {
      const s = flow.getSnapshot();
      flow.summaryAction(action, s.visit, s.attempt);
    },
  };
  fixtures.push(fixture);
  if (autoOpen) {
    expect(await flow.beginSources("describe")).toBe(true);
    await waitTestState(() => flow.summaryReady());
  }
  return fixture;
}

test("summary starts with exact raw observation and retains the full physical body", async () => {
  const f = await createSummaryTestFlow();
  const s = f.flow.getSnapshot();
  expect(s.summary?.draft?.text).toBe("before");
  expect(s.summary?.draft?.suffix).toBe("\r\n\r\nbody\u0000data\n");
  f.key("a", { ctrl: true });
  f.key("e");
  f.key("e", { shift: true, sequence: "E" });
  await waitTestState(() => f.flow.summaryReady());
  expect(f.requests.at(-1)).toMatchObject({
    kind: "describe",
    description: "eE\r\n\r\nbody\u0000data\n",
    source: { revisionId: "exact-A" },
  });
  expect(f.flow.getSnapshot().summary?.draft?.text).toBe("eE");
});

test("Enter during the check locks the text and saves it once the check passes", async () => {
  const f = await createSummaryTestFlow();
  f.hold();
  f.key("x");
  f.key("enter", { repeated: true, eventType: "repeat" });
  expect(f.flow.getSnapshot().summary?.saveRequested ?? false).toBe(false);
  f.key("y");
  f.key("enter");
  const waiting = historySummaryLayout(f.flow, f.frame);
  expect(waiting.lines).toEqual(["Saving summary…"]);
  expect(waiting.actions.map((action) => [action.keyLabel, action.label])).toEqual([
    ["Esc", "Keep editing"],
  ]);
  // The text on screen at Enter is what gets saved: no key, click or paste changes it.
  f.key("z");
  f.key("u", { ctrl: true });
  f.key("f3");
  f.flow.pasteSummary(new TextEncoder().encode("pasted"), f.frame);
  f.flow.editSummary({ kind: "move", to: 0 });
  f.key("enter");
  expect(f.flow.getSnapshot().summary?.draft).toMatchObject({ text: "beforexy", caret: 8 });
  expect(f.applied).toHaveLength(0);
  // Too small a window shows no field, and the save goes on.
  expect(
    historySummaryLayout(f.flow, { ...f.frame, terminalWidth: 50, terminalHeight: 10 }).lines.join(
      " ",
    ),
  ).toContain("Saving continues.");
  const apply = f.runtime.apply;
  let actions: string[] = [];
  f.runtime.apply = async (...args) => {
    actions = historySummaryLayout(f.flow, f.frame).actions.map((action) => action.id!);
    return apply(...args);
  };
  f.releaseAll();
  await waitTestState(() => f.flow.getSnapshot().phase === "idle");
  expect(actions).toEqual(["interrupt", "hide"]);
  expect(f.applied).toHaveLength(1);
  expect(f.requests.at(-1)).toMatchObject({ description: "beforexy\r\n\r\nbody\u0000data\n" });
  expect(f.flow.getSnapshot().summary).toBeNull();
  // The rest of a held Enter belongs to the save, not to history. Another key ends it.
  const press = (name: string) => f.flow.isHeldSummaryEnter({ name } as KeyEvent);
  expect([press("return"), press("return"), press("down"), press("return")]).toEqual([
    true,
    true,
    false,
    false,
  ]);
});

test("Enter on a ready summary applies once, and a held Enter doesn't", async () => {
  const f = await createSummaryTestFlow();
  f.key("enter", { repeated: true, eventType: "repeat" });
  f.key("enter");
  expect(f.applied).toHaveLength(0);
  f.key("left");
  f.key("enter");
  f.key("enter");
  await waitTestState(() => f.flow.getSnapshot().phase === "idle");
  expect(f.applied).toHaveLength(1);
});

test("Enter during the check of a text nobody changed saves nothing", async () => {
  const f = await createSummaryTestFlow();
  f.hold();
  f.key("x");
  f.key("backspace");
  f.key("enter");
  expect(f.flow.getSnapshot().summary?.saveRequested ?? false).toBe(false);
  f.releaseAll();
  await waitTestState(() => f.flow.summaryReady());
  // The same key, still held when the check is done.
  f.key("enter");
  expect(f.applied).toHaveLength(0);
  // Not the same key: something was pasted in between.
  f.flow.pasteSummary(new TextEncoder().encode(" pasted"), f.frame);
  f.key("enter");
  await waitTestState(() => f.flow.getSnapshot().phase === "idle");
  expect(f.applied).toHaveLength(1);
});

test("Esc before the save starts goes back to the text, and the check then saves nothing", async () => {
  const f = await createSummaryTestFlow();
  f.hold();
  f.key("x");
  f.key("enter");
  f.key("escape");
  expect(f.flow.getSnapshot().summary).toMatchObject({ discard: false, saveRequested: false });
  expect(historySummaryLayout(f.flow, f.frame).editable).toBe(true);
  f.releaseAll();
  await waitTestState(() => f.flow.summaryReady());
  expect(f.applied).toHaveLength(0);
  f.key("y");
  await waitTestState(() => f.flow.summaryReady());
  expect(f.flow.getSnapshot().summary?.draft?.text).toBe("beforexy");
  expect(f.applied).toHaveLength(0);
});

test("Ctrl+C, another row and a broken paste don't ask to discard a summary that is about to be saved", async () => {
  const f = await createSummaryTestFlow();
  f.hold();
  f.key("x");
  f.key("enter");
  const waiting = () => historySummaryLayout(f.flow, f.frame).lines;
  let left = 0;
  expect(f.flow.requestSummaryClose(() => (left += 1), true)).toBe(true);
  f.flow.pasteSummary(new Uint8Array([0xff]), f.frame);
  expect(f.flow.getSnapshot().summary).toMatchObject({ saveRequested: true, discard: false });
  expect(waiting()).toEqual(["Saving summary…"]);
  // The session's own Ctrl+C handler comes in here, past the field's keys.
  await f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  expect(f.flow.getSnapshot().summary).toMatchObject({ saveRequested: false, discard: false });
  expect(f.flow.getSnapshot().summary?.draft?.text).toBe("beforex");
  f.releaseAll();
  await waitTestState(() => f.flow.summaryReady());
  expect(f.applied).toHaveLength(0);
  expect(left).toBe(0);
});

test("shutdown while a save waits ends the check and saves nothing", async () => {
  const f = await createSummaryTestFlow();
  f.hold();
  f.key("x");
  f.key("enter");
  expect(f.flow.getSnapshot().summary?.saveRequested).toBe(true);
  const closing = f.flow.shutdown();
  f.releaseAll();
  await closing;
  expect(f.flow.getSnapshot().visit).toBeNull();
  expect(f.applied).toHaveLength(0);
});

test("the rest of a held Enter neither closes a field the menu opened nor answers the discard question", async () => {
  const f = await createSummaryTestFlow();
  await waitTestState(() => f.flow.summaryReady());
  f.flow.noteMenuEnter();
  f.key("enter");
  expect(f.flow.getSnapshot().phase).toBe("confirmation");
  expect(f.applied).toHaveLength(0);
  f.key("x");
  const { actions } = historySummaryLayout(f.flow, f.frame);
  const cancel = actions.find((action) => action.id === "cancel")!.focusIndex;
  for (let i = 0; i < 6 && f.flow.getSnapshot().focus !== cancel; i += 1) f.key("tab");
  expect(f.flow.getSnapshot().focus).toBe(cancel!);
  f.key("enter");
  expect(f.flow.getSnapshot().summary?.discard).toBe(true);
  f.key("enter");
  expect(f.flow.getSnapshot().summary?.discard).toBe(true);
});

test("a check that fails or finds a changed revision drops the waiting save and keeps the text", async () => {
  for (const code of [undefined, "description-stale"] as const) {
    const f = await createSummaryTestFlow();
    const prepare = f.runtime.prepare;
    f.runtime.prepare = async (request) => ({
      kind: "refused",
      request,
      reason: "Refused.",
      providerText: "",
      ...(code ? { code } : {}),
    });
    f.key("x");
    f.key("enter");
    await waitTestState(() => f.flow.getSnapshot().reason !== "");
    expect(f.flow.getSnapshot().summary).toMatchObject({ saveRequested: false });
    expect(f.flow.getSnapshot().summary?.draft?.text).toBe("beforex");
    expect(historySummaryLayout(f.flow, f.frame).lines.join(" ")).toContain(
      code ? "Revision changed." : "Refused.",
    );
    expect(historySummaryLayout(f.flow, f.frame).editable).toBe(true);
    f.runtime.prepare = prepare;
    f.key("f3");
    await waitTestState(() => f.flow.summaryReady());
    expect(f.applied).toHaveLength(0);
  }
});

test("a check that can't clean up the one before it says so, and F3 tries again", async () => {
  const f = await createSummaryTestFlow();
  const dispose = f.runtime.dispose;
  f.runtime.dispose = async () => {
    throw new Error("disposal blocked");
  };
  f.key("x");
  f.key("enter");
  await waitTestState(() => f.flow.getSnapshot().reason !== "");
  expect(f.flow.getSnapshot().reason).toContain("disposal blocked");
  expect(f.flow.getSnapshot().summary).toMatchObject({ saveRequested: false });
  expect(f.applied).toHaveLength(0);
  f.runtime.dispose = dispose;
  f.key("f3");
  await waitTestState(() => f.flow.summaryReady());
  expect(f.disposed).toContain("handle-1");
  f.key("enter");
  await waitTestState(() => f.flow.getSnapshot().phase === "idle");
  expect(f.applied).toHaveLength(1);
});

test("edits quarantine late readiness and dispose it before preparing the latest draft", async () => {
  const f = await createSummaryTestFlow();
  f.hold();
  f.key("x");
  await waitTestState(() => f.requests.length === 2);
  f.key("y");
  f.releaseAll();
  await waitTestState(() => f.flow.summaryReady());
  expect(f.requests.at(-1)).toMatchObject({ description: "beforexy\r\n\r\nbody\u0000data\n" });
  expect(f.disposed).toContain("handle-2");
  expect(f.applied).toHaveLength(0);
});

test("multiline paste rejects the whole input while keeping ready authority and cleared recovery", async () => {
  const f = await createSummaryTestFlow();
  f.key("u", { ctrl: true });
  f.key("u", { ctrl: true });
  f.key("y", { ctrl: true });
  await waitTestState(() => f.flow.summaryReady());
  const before = f.flow.getSnapshot();
  f.flow.pasteSummary(new TextEncoder().encode("first\nsecond"), f.frame);
  const after = f.flow.getSnapshot();
  expect(after.prepared?.handleId).toBe(before.prepared?.handleId);
  expect(after.summary?.draft?.cleared).toBe("before");
  expect(summaryDescription(after.summary!.draft!)).toBe("before\r\n\r\nbody\u0000data\n");
  expect(after.summary?.draft?.notice).toContain("first line");
});

test("dirty close defaults to Keep editing; explicit discard settles and releases the observation", async () => {
  const f = await createSummaryTestFlow();
  f.key("x");
  f.key("escape");
  expect(f.flow.getSnapshot().summary?.discard).toBe(true);
  f.key("enter");
  expect(f.flow.getSnapshot().summary?.discard).toBe(false);
  expect(f.flow.getSnapshot().summary?.draft?.text).toBe("beforex");
  f.key("escape");
  f.action("discard");
  await waitTestState(() => f.flow.getSnapshot().phase === "idle");
  expect(f.applied).toHaveLength(0);
  expect(f.observationsDisposed).toContain("observation-1");
});

test("Esc closes the discard prompt and keeps the draft, unless it's the held Esc that opened it", async () => {
  const f = await createSummaryTestFlow();
  f.key("x");
  f.key("escape");
  f.key("escape", { repeated: true });
  expect(f.flow.getSnapshot().summary?.discard).toBe(true);
  f.key("escape");
  expect(f.flow.getSnapshot().summary?.discard).toBe(false);
  expect(f.flow.getSnapshot().summary?.draft?.text).toBe("beforex");
  expect(f.observationsDisposed).toHaveLength(0);
});

test("resize disables a previously painted Save callback without losing draft", async () => {
  const f = await createSummaryTestFlow();
  const save = historySummaryLayout(f.flow, f.frame).actions.find((a) => a.id === "save")!;
  f.resize(59, 15);
  save.run();
  f.key("x");
  f.key("enter");
  expect(f.applied).toHaveLength(0);
  expect(f.flow.getSnapshot().summary?.draft?.text).toBe("before");
  f.resize(80, 24);
  expect(f.flow.summaryReady()).toBe(true);
});

test("stale Retry changes only the baseline and never applies automatically", async () => {
  const f = await createSummaryTestFlow();
  f.stale(true);
  f.key("x");
  await waitTestState(() => Boolean(f.flow.getSnapshot().summary?.stale));
  f.raw("current\r\nNEW BODY\n");
  f.stale(false);
  const before = structuredClone(f.flow.getSnapshot().summary!.draft!);
  f.action("retry-current");
  await waitTestState(() => f.flow.summaryReady());
  expect(f.flow.getSnapshot().summary?.draft).toEqual({
    ...before,
    original: "current",
    suffix: "\r\nNEW BODY\n",
  });
  expect(f.requests.at(-1)).toMatchObject({ description: "beforex\r\nNEW BODY\n" });
  expect(f.applied).toHaveLength(0);
});

test("stored leave intent is cancelled by Keep and runs exactly once after explicit Discard", async () => {
  const f = await createSummaryTestFlow();
  f.key("x");
  let left = 0;
  expect(
    f.flow.requestSummaryClose(() => {
      left++;
    }),
  ).toBe(true);
  expect(left).toBe(0);
  expect(f.flow.getSnapshot().summary?.discard).toBe(true);
  f.action("keep");
  await waitTestState(() => f.flow.summaryReady());
  expect(left).toBe(0);
  f.flow.requestSummaryClose(() => {
    left++;
  });
  f.flow.requestSummaryClose(() => {
    left += 100;
  });
  f.action("discard");
  await waitTestState(() => left !== 0);
  expect(left).toBe(1);
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.applied).toHaveLength(0);
});

test("New on top over an unsaved summary creates one revision after Discard", async () => {
  const f = await createSummaryTestFlow();
  f.key("x");
  expect(await f.flow.createRevision()).toBe(false);
  expect(f.flow.getSnapshot().summary?.discard).toBe(true);
  expect(f.requests.some((request) => request.kind === "create")).toBe(false);
  f.action("discard");
  await waitTestState(() => f.applied.length > 0);
  expect(f.flow.getSnapshot().creationEntry).toBe("direct");
  expect(f.applied).toHaveLength(1);
  expect(f.requests.at(-1)).toMatchObject({ kind: "create", mode: "on-top" });
});

test("Edit over an unsaved summary runs once after Discard, on the row at the key press", async () => {
  const f = await createSummaryTestFlow(undefined, true, true);
  const pressed = f.controller.getSelectedRow()!.commit.revisionId;
  f.key("x");
  expect(await f.flow.editRevision()).toBe(false);
  expect(f.flow.getSnapshot().summary?.discard).toBe(true);
  expect(f.requests.some((request) => request.kind === "edit")).toBe(false);
  await f.controller.select(f.controller.getSnapshot().selected === 0 ? 1 : 0, 20);
  f.action("discard");
  await waitTestState(() => f.applied.length > 0);
  expect(f.applied).toHaveLength(1);
  expect(f.requests.at(-1)).toEqual({
    kind: "edit",
    source: { revisionId: pressed, logicalId: "change-A" },
  });
});

test("New between over an unsaved summary still opens its placement after Discard", async () => {
  const f = await createSummaryTestFlow();
  f.key("x");
  expect(await f.flow.beginCreation()).toBe(false);
  f.action("discard");
  await waitTestState(() => f.flow.getSnapshot().phase === "creation");
  expect(f.flow.getSnapshot().creationEntry).toBe("insert");
  expect(f.applied).toHaveLength(0);
});

test("ordinary editing exposes only quiet effective actions with stable reserved slots", async () => {
  const f = await createSummaryTestFlow();
  const ready = historySummaryLayout(f.flow, f.frame);
  expect(ready.lines).toEqual([]);
  expect(ready.actions.map((a) => a.id)).toEqual(["save", "cancel", "clear"]);
  const slots = ready.slots!.map((row) => row.map((slot) => [slot.id, slot.width]));
  f.hold();
  f.key("x");
  const checking = historySummaryLayout(f.flow, f.frame);
  expect(checking.lines).toEqual([]);
  expect(checking.slots!.map((row) => row.map((slot) => [slot.id, slot.width]))).toEqual(slots);
  expect(checking.slots!.flat().find((slot) => slot.id === "save")?.action).toBeNull();
  expect(checking.actions.find((a) => a.id === "cancel")?.focusIndex).toBe(2);
  f.key("enter");
  expect(historySummaryLayout(f.flow, f.frame).rows).toBe(checking.rows);
  f.key("escape");
  f.releaseAll();
  await waitTestState(() => f.flow.summaryReady());
  expect(historySummaryLayout(f.flow, f.frame).rows).toBe(checking.rows);
});

test("thrown raw read retains a retryable non-writable baseline and joins original cleanup before retry", async () => {
  const f = await createSummaryTestFlow("before\nbody", false);
  const originalRead = f.runtime.descriptions!.read;
  let reads = 0,
    pending = false,
    settles = 0;
  f.runtime.hasUnsettledReads = () => pending;
  f.runtime.settlePending = async () => {
    settles++;
  };
  f.runtime.descriptions!.read = async (...args) => {
    reads++;
    if (reads === 1) {
      pending = true;
      throw new Error("unsafe read");
    }
    return originalRead(...args);
  };
  await f.flow.beginSources("describe");
  expect(f.flow.getSnapshot().summary?.reading).toBe(false);
  expect(f.flow.getSnapshot().summary?.draft).toBeNull();
  expect(historySummaryLayout(f.flow, f.frame).actions.map((action) => action.id)).toContain(
    "retry-read",
  );
  f.action("retry-read");
  await waitTestState(() => !f.flow.getSnapshot().summary?.reading);
  expect(reads).toBe(1);
  expect(f.applied).toHaveLength(0);
  pending = false;
  f.action("retry-read");
  await waitTestState(() => f.flow.summaryReady());
  expect(reads).toBe(2);
  expect(settles).toBeGreaterThanOrEqual(3);
  expect(f.flow.getSnapshot().summary?.draft?.text).toBe("before");
});

test("hidden Describe completion keeps subsequent history focus and never reopens the editor", async () => {
  const f = await createSummaryTestFlow("before\nbody", true, true);
  const originalApply = f.runtime.apply;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  f.runtime.apply = async (...args) => {
    await held;
    const result = await originalApply(...args);
    return result.kind === "ran"
      ? {
          ...result,
          verdict: {
            ...result.verdict,
            selectAfter: { revisionId: "exact-A", logicalId: "change-A" },
          },
        }
      : result;
  };
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  f.key("enter");
  await waitTestState(() => f.flow.getSnapshot().phase === "applying");
  f.action("hide");
  await f.controller.select(1, 12);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-B");
  release();
  await waitTestState(() => f.flow.getSnapshot().phase === "idle");
  expect(f.applied).toHaveLength(1);
  expect(f.flow.getSnapshot().modal).toBeNull();
  expect(f.flow.getSnapshot().summary).toBeNull();
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-B");
});

test("known Describe Save with failed real history refresh retries only refresh and retains original actual text", async () => {
  const f = await createSummaryTestFlow();
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  f.refreshFailure(true);
  f.key("enter");
  await waitTestState(() => f.flow.getSnapshot().phase === "result");
  const before = f.flow.getSnapshot().result;
  expect(before?.kind).toBe("ran");
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
  expect(f.flow.getSnapshot().resultNotice).toBeNull();
  expect(historySummaryLayout(f.flow, f.frame).actions.map((action) => action.id)).toContain(
    "retry-refresh",
  );
  f.refreshFailure(false);
  f.action("retry-refresh");
  await waitTestState(() => !f.flow.getSnapshot().refreshFailed);
  expect(f.applied).toHaveLength(1);
  expect(f.flow.getSnapshot().result).toBe(before);
  expect(f.flow.getSnapshot().summary?.draft?.text).toBe("beforex");
});

for (const sample of summaryRawTestCases)
  test(`canonical raw consumer preserves exact UTF-8 composite for ${sample.case}`, async () => {
    const f = await createSummaryTestFlow(sample.raw);
    const original = f.flow.getSnapshot().summary!.draft!;
    expect(original.text + original.suffix).toBe(sample.raw);
    f.key("a", { ctrl: true });
    f.key("New", { sequence: "New" });
    await waitTestState(() => f.flow.summaryReady());
    expect(f.requests.at(-1)).toMatchObject({ description: "New" + original.suffix });
    expect(Buffer.from((f.requests.at(-1) as { description: string }).description)).toEqual(
      Buffer.from("New" + original.suffix),
    );
    f.action("clear");
    f.action("recover");
    await waitTestState(() => f.flow.summaryReady());
    expect(f.flow.getSnapshot().summary?.draft?.text).toBe("New");
    expect(f.flow.getSnapshot().summary?.draft?.suffix).toBe(original.suffix);
    expect(f.applied).toHaveLength(0);
  });

for (const state of ["ready-clean", "ready-pending", "checking", "stale"] as const)
  test(`raw paste and IME refusal keep draft, handle and effects in ${state}`, async () => {
    const f = await createSummaryTestFlow();
    if (state === "ready-pending") {
      const prepare = f.runtime.prepare;
      f.runtime.prepare = async (...args) => {
        const result = await prepare(...args);
        return result.kind === "ready"
          ? {
              ...result,
              prepared: {
                ...result.prepared,
                facts: {
                  ...result.prepared.facts,
                  files: { kind: "pending", paths: ["M src/retry.ts"] },
                },
              },
            }
          : result;
      };
    }
    f.action("clear");
    f.key("x");
    await waitTestState(() => f.flow.summaryReady());
    if (state === "checking") {
      f.hold();
      f.key("z");
      await waitTestState(() => f.flow.getSnapshot().phase === "preparing");
    }
    if (state === "stale") {
      f.stale(true);
      f.key("z");
      await waitTestState(() => !!f.flow.getSnapshot().summary?.stale);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    f.key("home");
    f.key("right", { shift: true });
    const before = f.flow.getSnapshot(),
      point = structuredClone(before.summary!.draft!),
      requests = f.requests.length;
    for (const raw of ["a\nb", "a\rb", "a\r\nb", "a\u2028b", "a\u2029b"]) {
      f.flow.pasteSummary(new TextEncoder().encode(raw), f.frame);
      f.key("ime", { sequence: raw });
      const current = f.flow.getSnapshot();
      expect({ ...current.summary!.draft!, notice: "" }).toEqual({ ...point, notice: "" });
      expect(current.prepared).toBe(before.prepared);
      expect(current.summary!.stale).toBe(before.summary!.stale);
    }
    for (const bytes of [[255], [195, 40], [226, 130]]) {
      f.flow.pasteSummary(Uint8Array.from(bytes), f.frame);
      expect({ ...f.flow.getSnapshot().summary!.draft!, notice: "" }).toEqual({
        ...point,
        notice: "",
      });
    }
    expect(f.requests.length).toBe(requests);
    f.key("end");
    const emptyPoint = f.flow.getSnapshot().summary!.draft!.text;
    f.flow.pasteSummary(new Uint8Array(), f.frame);
    expect(f.flow.getSnapshot().summary!.draft!.text).toBe(emptyPoint);
    expect(f.applied).toHaveLength(0);
    f.releaseAll();
  });

test("repeated Clear/Recover inserts at caret and restores loaded Unicode separators exactly", async () => {
  const f = await createSummaryTestFlow("alpha\nbody");
  f.action("clear");
  f.action("clear");
  f.key("beta", { sequence: "beta" });
  f.key("home");
  f.action("recover");
  f.action("recover");
  await waitTestState(() => f.flow.summaryReady());
  expect(f.requests.at(-1)).toMatchObject({ description: "alphaalphabeta\nbody" });
  const loaded = await createSummaryTestFlow("a\u2028b\u2029c\u0000d\nbody");
  loaded.action("clear");
  loaded.action("recover");
  await waitTestState(() => loaded.flow.summaryReady());
  expect(loaded.requests.at(-1)).toMatchObject({ description: "a\u2028b\u2029c\u0000d\nbody" });
  loaded.flow.pasteSummary(new TextEncoder().encode("�"), loaded.frame);
  await waitTestState(() => loaded.flow.summaryReady());
  expect(loaded.flow.getSnapshot().summary!.draft!.text).toEndWith("�");
  expect(loaded.applied).toHaveLength(0);
});

test("below-minimum feedback never advertises ready Save and restoring size never queues Enter", async () => {
  const f = await createSummaryTestFlow();
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  f.resize(59, 15);
  const small = historySummaryLayout(f.flow, f.frame);
  expect(small.lines.join(" ")).not.toContain("Ready to save");
  expect(small.lines.join(" ")).toContain("Save unavailable");
  f.key("enter");
  expect(f.applied).toHaveLength(0);
  f.resize(60, 16);
  expect(historySummaryLayout(f.flow, f.frame).actions.map((action) => action.id)).toContain(
    "save",
  );
  expect(f.applied).toHaveLength(0);
});

test("started Describe wins an interrupt and never restores an editable cancelled draft", async () => {
  const f = await createSummaryTestFlow();
  const originalApply = f.runtime.apply;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  f.runtime.apply = async (...args) => {
    await held;
    const result = await originalApply(...args);
    return result.kind === "ran"
      ? {
          ...result,
          process: { ...result.process, wasInterrupted: true, exitCode: 130, signal: "SIGINT" },
          verdict: {
            ...result.verdict,
            outcome: "failed",
            headline: "Interrupted after native write",
          },
        }
      : result;
  };
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  f.key("enter");
  await waitTestState(() => f.flow.getSnapshot().phase === "applying");
  f.key("c", { ctrl: true });
  expect(await f.flow.beginSources("describe")).toBe(false);
  release();
  await waitTestState(() => f.flow.getSnapshot().phase === "result");
  expect(f.flow.getSnapshot().result?.kind).toBe("ran");
  expect(f.flow.summaryReady()).toBe(false);
  const submitted = f.flow.getSnapshot().summary?.draft?.text;
  f.key("y");
  expect(f.flow.getSnapshot().summary?.draft?.text).toBe(submitted);
  expect(f.applied).toHaveLength(1);
});

test("Describe Close clears settled raw facts while ordinary refresh recovery blocks B and never replays A", async () => {
  const f = await createSummaryTestFlow();
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  const oldSave = historySummaryLayout(f.flow, f.frame).actions.find(
    (action) => action.id === "save",
  )!.run;
  f.refreshFailure(true);
  f.key("enter");
  await waitTestState(() => f.flow.getSnapshot().phase === "result");
  f.action("close");
  await waitTestState(() => f.flow.getSnapshot().phase === "idle");
  const closed = f.flow.getSnapshot();
  expect(closed.result).toBeNull();
  expect(closed.prepared).toBeNull();
  expect(closed.summary).toBeNull();
  expect(await f.flow.beginSources("describe")).toBe(false);
  expect(f.flow.getSnapshot().result).toBeNull();
  await f.flow.retryRefresh();
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
  f.refreshFailure(false);
  await f.flow.retryRefresh();
  expect(f.flow.getSnapshot().refreshFailed).toBe(false);
  expect(f.applied).toHaveLength(1);
  await f.flow.beginSources("describe");
  await waitTestState(() => f.flow.summaryReady());
  f.key("B");
  await waitTestState(() => f.flow.summaryReady());
  const current = f.flow.getSnapshot().summary;
  oldSave();
  expect(f.applied).toHaveLength(1);
  expect(f.flow.getSnapshot().summary).toBe(current);
});

test("unsupported summary provider explains refusal without claiming an active read", async () => {
  const f = await createSummaryTestFlow("before\nbody", false);
  f.runtime.availability = async () => ({
    kind: "unsupported",
    reason: "Exact summary edits are unavailable.",
  });
  expect(await f.flow.beginSources("describe")).toBe(false);
  expect(f.flow.getSnapshot().summary?.draft).toBeNull();
  expect(f.flow.getSnapshot().summary?.reading).toBe(false);
  expect(historySummaryLayout(f.flow, f.frame).lines.join(" ")).not.toContain(
    "Checking current stored text",
  );
  expect(f.applied).toHaveLength(0);
});

test("summary capture edits highlighted A while preserving a different marked B", async () => {
  const f = await createSummaryTestFlow("before\nbody", false, true);
  await f.controller.queueRevisionSelection({ revisionId: "exact-B" });
  const marks = f.controller.getSnapshot().marks;
  const read = f.runtime.descriptions!.read,
    observed: string[] = [];
  f.runtime.descriptions!.read = async (source, ...rest) => {
    observed.push(source.revisionId);
    return read(source, ...rest);
  };
  await f.flow.beginSources("describe");
  await waitTestState(() => f.flow.summaryReady());
  expect(observed).toEqual(["exact-A"]);
  expect(f.flow.getSnapshot().sources.map((source) => source.revisionId)).toEqual(["exact-A"]);
  expect(f.controller.getSnapshot().marks).toEqual(marks);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-A");
  expect(f.applied).toHaveLength(0);
});

test("review: hidden Save refresh recovery after Close preserves subsequent B focus", async () => {
  const f = await createSummaryTestFlow("before\nbody", true, true);
  const originalApply = f.runtime.apply;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  f.runtime.apply = async (...args) => {
    await held;
    const result = await originalApply(...args);
    return result.kind === "ran"
      ? {
          ...result,
          verdict: {
            ...result.verdict,
            selectAfter: { revisionId: "exact-A", logicalId: "change-A" },
          },
        }
      : result;
  };
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  f.refreshFailure(true);
  f.key("enter");
  await waitTestState(() => f.flow.getSnapshot().phase === "applying");
  f.action("hide");
  await f.controller.select(1, 12);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-B");
  release();
  await waitTestState(
    () => f.flow.getSnapshot().phase === "result" && f.flow.getSnapshot().refreshFailed,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  f.action("close");
  await waitTestState(() => f.flow.getSnapshot().phase === "idle");
  expect(f.flow.getSnapshot().summary).toBeNull();
  expect(f.flow.getSnapshot().resultNotice).toBeNull();
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-B");
  f.refreshFailure(false);
  await f.flow.retryRefresh();
  expect(f.flow.getSnapshot().refreshFailed).toBe(false);
  expect(f.applied).toHaveLength(1);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-B");
});

test("divergent exact summary opens the captured physical version without a confirmation", async () => {
  const f = await createSummaryTestFlow("Shared summary\n\nbody A\n", false, false, true);
  expect(await f.flow.beginSources("describe")).toBe(true);
  await waitTestState(() => f.flow.summaryReady());
  expect(f.flow.getSnapshot().summary?.draft?.suffix).toBe("\n\nbody A\n");
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  expect(f.requests.at(-1)).toMatchObject({
    kind: "describe",
    source: { revisionId: "exact-A" },
    description: "Shared summaryx\n\nbody A\n",
  });
  expect(historySummaryLayout(f.flow, f.frame).lines).toEqual([]);
  expect(f.applied).toHaveLength(0);
});

test("divergent Retry keeps its physical origin after a later nondivergent observation", async () => {
  const f = await createSummaryTestFlow("Shared summary\n\nbody A\n", true, true, true);
  expect(f.flow.getSnapshot().summary?.exactRetry).toBe(true);
  f.stale(true);
  f.key("x");
  await waitTestState(() => !!f.flow.getSnapshot().summary?.stale);
  f.divergent(false);
  f.raw("Current A\n\nfresh A body\n");
  f.stale(false);
  f.action("retry-current");
  await waitTestState(() => f.flow.summaryReady());
  expect(f.flow.getSnapshot().summary?.observation?.revision.isDivergent).toBe(false);
  expect(f.flow.getSnapshot().summary?.exactRetry).toBe(true);
  expect(f.flow.getSnapshot().summary?.draft?.text).toBe("Shared summaryx");
  expect(f.flow.getSnapshot().summary?.draft?.suffix).toBe("\n\nfresh A body\n");
  f.stale(true);
  f.key("y");
  await waitTestState(() => !!f.flow.getSnapshot().summary?.stale);
  f.stale(false);
  const draft = structuredClone(f.flow.getSnapshot().summary!.draft!);
  const reads: string[] = [];
  const originalRead = f.runtime.descriptions!.read;
  f.runtime.descriptions!.read = async (source, signal) => {
    reads.push(source.revisionId);
    const result = await originalRead(source, signal);
    if (result.kind !== "read") throw new Error("Fixture original read failed");
    if (source.revisionId === "exact-A")
      return {
        kind: "stale",
        reason: "Revision changed.",
        current: { revisionId: "exact-B", logicalId: "change-A" },
        completion: result.completion,
      };
    return {
      ...result,
      observation: {
        ...result.observation,
        revision: {
          ...result.observation.revision,
          revisionId: "exact-B",
          description: "Sibling\n\nsibling body\n",
        },
      },
    };
  };
  f.action("retry-current");
  await waitTestState(() => reads.length > 0 && !f.flow.getSnapshot().summary?.reading);
  expect(reads).toEqual(["exact-A"]);
  expect(f.flow.getSnapshot().summary?.draft).toEqual(draft);
  expect(f.flow.getSnapshot().summary?.stale).toBe(true);
  expect(f.flow.getSnapshot().reason).toBe("Revision changed.");
  expect(
    f.requests.every(
      (request) => request.kind !== "describe" || request.source.revisionId === "exact-A",
    ),
  ).toBe(true);
  expect(f.applied).toHaveLength(0);
});

test("a divergent raw observation establishes exact Retry even when history omitted the fact", async () => {
  const f = await createSummaryTestFlow("Shared\n\nbody\n", false);
  f.divergent(true);
  expect(await f.flow.beginSources("describe")).toBe(true);
  await waitTestState(() => f.flow.summaryReady());
  expect(f.flow.getSnapshot().summary?.exactRetry).toBe(true);
  expect(f.flow.getSnapshot().summary?.observation?.revision.revisionId).toBe("exact-A");
});

test("summary checking never labels the highlighted peer as a destination", async () => {
  const f = await createSummaryTestFlow("before\nbody", true, true, true);
  const peer = f.controller.getSnapshot().rows[1]!.commit;
  f.hold();
  f.key("x");
  const state = f.flow.getSnapshot();
  expect(state.phase).toBe("destination");
  expect(state.modal!.rowMark!(peer, { ...f.frame, highlighted: peer })).toBeNull();
});

for (const mode of ["hidden", "unexpected"] as const)
  test(`the highlight stays on the edited divergent version after a save that is ${mode}`, async () => {
    const f = await createSummaryTestFlow("before\nbody", false, "above", true);
    await f.controller.select(1, 12);
    await f.flow.beginSources("describe");
    await waitTestState(() => f.flow.summaryReady());
    let release!: () => void;
    const wait = new Promise<void>((resolve) => (release = resolve));
    const apply = f.runtime.apply;
    f.runtime.apply = async (...args) => {
      await wait;
      f.rewrite("exact-A2");
      const result = await apply(...args);
      if (result.kind !== "ran") throw new Error("Expected a native result");
      if (mode === "unexpected")
        return { ...result, verdict: { ...result.verdict, outcome: "unexpected" as const } };
      const selectAfter = { revisionId: "exact-A2", logicalId: "change-A" };
      return { ...result, verdict: { ...result.verdict, selectAfter } };
    };
    f.key("x");
    await waitTestState(() => f.flow.summaryReady());
    f.key("enter");
    await waitTestState(() => f.flow.getSnapshot().phase === "applying");
    if (mode === "hidden") f.action("hide");
    release();
    await waitTestState(() => ["idle", "result"].includes(f.flow.getSnapshot().phase));
    expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-A2");
  });

for (const mode of [
  "visible",
  "hidden",
  "retry-refresh",
  "clear-reselect",
  "unknown",
  "different-readback",
  "highlight-only",
] as const)
  test(`Describe exact mark transfer respects ${mode} settlement`, async () => {
    const f = await createSummaryTestFlow("before\nbody", false, true, true);
    if (mode !== "highlight-only") {
      f.controller.toggleMark(0);
    }
    await f.flow.beginSources("describe");
    await waitTestState(() => f.flow.summaryReady());
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const apply = f.runtime.apply;
    f.runtime.apply = async (...args) => {
      await wait;
      f.rewrite("exact-A2");
      const result = await apply(...args);
      if (result.kind !== "ran") throw new Error("Expected a native result");
      return {
        ...result,
        ...(mode === "different-readback" && result.description?.kind === "read"
          ? {
              description: {
                ...result.description,
                revision: { ...result.description.revision, revisionId: "unattested" },
              },
            }
          : {}),
        verdict: {
          ...result.verdict,
          outcome: mode === "unknown" ? ("unexpected" as const) : ("completed" as const),
          selectAfter: { revisionId: "exact-A2", logicalId: "change-A" },
        },
      };
    };
    f.key("x");
    await waitTestState(() => f.flow.summaryReady());
    f.key("enter");
    await waitTestState(() => f.flow.getSnapshot().phase === "applying");
    if (mode === "hidden") {
      f.action("hide");
      await f.controller.select(1, 12);
    }
    if (mode === "clear-reselect") {
      f.controller.clearRevisionMarks();
      f.controller.toggleMark(0);
    }
    if (mode === "retry-refresh") f.refreshFailure(true);
    release();
    await waitTestState(() => ["idle", "result"].includes(f.flow.getSnapshot().phase));
    if (mode === "retry-refresh") {
      expect(f.flow.getSnapshot().refreshFailed).toBe(true);
      f.refreshFailure(false);
      await f.flow.retryRefresh();
    }
    if (mode === "highlight-only") expect(f.controller.getSnapshot().marks).toEqual([]);
    else if (["clear-reselect", "unknown", "different-readback"].includes(mode)) {
      expect(f.controller.getOperationTargets()).toMatchObject({
        kind: "blocked",
        reason: "unresolved",
      });
      expect(f.controller.getSnapshot().marks[0]!.mark.revisionId).toBe("exact-A");
    } else {
      expect(f.controller.getOperationTargets()).toMatchObject({
        kind: "ready",
        source: "marks",
        revisionIds: ["exact-A2"],
      });
    }
    if (mode === "hidden") expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-B");
    expect(f.applied).toHaveLength(1);
  });

/** Run a Describe save whose verdict is `outcome`, with the user browsing away while it runs. */
async function browseDuringSummarySave(outcome: "no-op" | "completed", hide: boolean) {
  const f = await createSummaryTestFlow("before\nbody", true, true);
  const originalApply = f.runtime.apply;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  f.runtime.apply = async (...args) => {
    await held;
    const result = await originalApply(...args);
    return result.kind === "ran"
      ? { ...result, verdict: { ...result.verdict, outcome, selectAfter: undefined } }
      : result;
  };
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  f.key("enter");
  await waitTestState(() => f.flow.getSnapshot().phase === "applying");
  if (hide) f.action("hide");
  // The save runs; the user moves to the neighbor, away from the row the editor opened on.
  await f.controller.select(1, 12);
  release();
  await waitTestState(() => f.flow.getSnapshot().phase === "idle");
  return f;
}

test("an unchanged save that ends in view returns to the row the editor opened on", async () => {
  const f = await browseDuringSummarySave("no-op", false);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-A");
});

test("hiding a running save takes the history back: an unchanged result never restores", async () => {
  const f = await browseDuringSummarySave("no-op", true);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-B");
  // The notice outlives the settled save; dismissing it later restores nothing either.
  expect(f.flow.getSnapshot().resultNotice).not.toBeNull();
  f.flow.dismissResultNotice();
  expect(f.flow.getSnapshot().resultNotice).toBeNull();
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-B");
});

test("a click that closed the editor does not leave a navigation flag: the next Esc restores", async () => {
  const f = await createSummaryTestFlow("before\nbody", true, true);
  // The click closes the clean editor; its intent runs and the flag goes with it.
  let landed = false;
  expect(f.flow.requestSummaryClose(() => (landed = true), true)).toBe(true);
  await waitTestState(() => landed);
  expect(f.flow.getSnapshot().phase).toBe("idle");
  // A later Describe on the same row, left by Discard, goes back to the row it opened on.
  expect(await f.flow.beginSources("describe")).toBe(true);
  await waitTestState(() => f.flow.summaryReady());
  f.controller.highlightLoadedRevision("exact-B");
  f.key("escape");
  await waitTestState(() => f.flow.getSnapshot().phase === "idle");
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-A");
});

/** A Describe whose save could not start, so its result stays docked over the editor. */
async function describeResultOpen() {
  const f = await createSummaryTestFlow("before\nbody", true, true);
  f.runtime.apply = async () => ({
    kind: "not-run" as const,
    reason: "start-failed" as const,
    text: "jj not found",
  });
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  f.key("enter");
  await waitTestState(() => f.flow.getSnapshot().phase === "result");
  f.controller.highlightLoadedRevision("exact-B");
  return f;
}

test("a click over an open Describe result is navigation: closing it restores nothing", async () => {
  const f = await describeResultOpen();
  let landed: number | undefined = -1;
  expect(f.flow.requestSummaryClose((height) => (landed = height), true)).toBe(true);
  // The draft is dirty, so closing asks first; discarding it carries the click through.
  f.action("discard");
  await waitTestState(() => landed !== -1 && f.flow.getSnapshot().phase === "idle");
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-B");
  // The open body height travels with the intent, so the click can land at the full body.
  expect(landed).toBeGreaterThan(0);
});

test("control: closing the same Describe result for another reason restores the opening row", async () => {
  const f = await describeResultOpen();
  expect(f.flow.requestSummaryClose(() => {}, false)).toBe(true);
  f.action("discard");
  await waitTestState(() => f.flow.getSnapshot().phase === "idle");
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("exact-A");
});
