/** Verify the actual retained summary consumer while substituting only the provider boundary. */
import { afterEach, expect, test } from "bun:test";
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
async function createSummaryTestFlow(raw = "before\r\n\r\nbody\u0000data\n", autoOpen = true) {
  const commit = {
    revisionId: "exact-A",
    logicalId: "change-A",
    displayId: "A",
    subject: "before",
    parentRevisionIds: [],
    authorName: "Test",
    authoredAt: "2026-10-29T00:00:00Z",
    decorations: [],
  };
  const controller = await createTestRevisionSourcePanelController(() => [commit]);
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
    revisionId: commit.revisionId,
    logicalId: commit.logicalId,
    description,
    parents: [],
    bookmarks: [],
    isEmpty: false,
    hasConflict: false,
    isDivergent: false,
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
      kinds: ["describe", "undo", "redo"],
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
  // Match LogApp: two query rows plus the Edit summary context row.
  const frame = {
    historyHeaderRows: 3,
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
    raw(value: string) {
      raw = value;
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

test("review: positively acknowledged pre-dispatch cancellation restores the exact draft", async () => {
  const f = await createSummaryTestFlow();
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  const before = structuredClone(f.flow.getSnapshot().summary!.draft!);
  let finish!: () => void;
  const held = new Promise<void>((resolve) => (finish = resolve));
  f.runtime.apply = async () => {
    await held;
    return { kind: "not-run", reason: "cancelled" };
  };
  f.key("enter");
  const s = f.flow.getSnapshot();
  expect(s.phase).toBe("applying");
  const cancelled = f.flow.cancelVisit(s.visit!, s.attempt);
  finish();
  await cancelled;
  expect(f.flow.getSnapshot().summary?.draft).toEqual(before);
  expect(f.flow.getSnapshot().visit).not.toBeNull();
});

test("review: known no-write start failure keeps an editable retry path", async () => {
  const f = await createSummaryTestFlow();
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  f.runtime.apply = async () => ({
    kind: "not-run",
    reason: "start-failed",
    text: "test start failed",
  });
  f.key("enter");
  await waitTestState(() => f.flow.getSnapshot().phase === "result");
  const s = f.flow.getSnapshot();
  const actions = historySummaryLayout(f.flow, f.frame).actions;
  const before = s.summary!.draft!.text;
  const retry = actions.find((a) => a.id === "retry-summary");
  expect(retry).toBeDefined();
  await new Promise<void>((resolve) => setImmediate(resolve));
  retry!.run();
  await waitTestState(() => f.flow.summaryReady());
  f.flow.editSummary({ kind: "insert", text: "y" });
  expect(f.flow.getSnapshot().summary?.draft?.text).toBe(before + "y");
  expect(f.applied).toHaveLength(0);
});

test("review: unread started Save exposes read-only reconciliation without redispatch", async () => {
  const f = await createSummaryTestFlow();
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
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
    change: { kind: "unread", reason: "actual evidence unavailable" },
    description: { kind: "unread", reason: "actual description unavailable" },
    verdict: {
      outcome: "unexpected",
      headline: "Original Save outcome unknown",
      warnings: [],
      notes: [],
      named: [],
    },
    isWorkingCopyStale: false,
  });
  f.key("enter");
  await waitTestState(() => f.flow.getSnapshot().phase === "result");
  const actions = historySummaryLayout(f.flow, f.frame).actions;
  expect(actions.map((a) => a.id)).toEqual(["close"]);
  expect(historySummaryLayout(f.flow, f.frame).lines.join(" ")).toContain(
    "actual evidence unavailable",
  );
});

test("review: stale painted Save cannot apply behind an edited generation or dirty protection", async () => {
  const f = await createSummaryTestFlow();
  const save = historySummaryLayout(f.flow, f.frame).actions.find((a) => a.id === "save")!;
  f.key("x");
  save.run();
  expect(f.applied).toHaveLength(0);
  await waitTestState(() => f.flow.summaryReady());
  f.key("escape");
  save.run();
  expect(f.flow.getSnapshot().summary?.discard).toBe(true);
  expect(f.applied).toHaveLength(0);
});

test("review: a superseded Discard callback cannot discard a resumed draft", async () => {
  const f = await createSummaryTestFlow();
  f.key("x");
  f.key("escape");
  const discard = historySummaryLayout(f.flow, f.frame).actions.find((a) => a.id === "discard")!;
  f.action("keep");
  discard.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(f.flow.getSnapshot().summary?.draft?.text).toBe("beforex");
  expect(f.flow.getSnapshot().visit).not.toBeNull();
});

test("review: Retry preserves latest edits, selection, Clear buffer and undo/redo while reading", async () => {
  const f = await createSummaryTestFlow();
  f.stale(true);
  f.key("x");
  await waitTestState(() => !!f.flow.getSnapshot().summary?.stale);
  const read = f.runtime.descriptions!.read;
  let finish!: () => void,
    reading = false;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  f.runtime.descriptions!.read = async (...args) => {
    reading = true;
    await held;
    return read(...args);
  };
  f.raw("current\r\nNEW BODY\n");
  f.stale(false);
  f.hold();
  f.action("retry-current");
  await waitTestState(() => reading);
  f.key("u", { ctrl: true });
  f.key("y", { ctrl: true });
  f.key("y");
  f.key("z", { ctrl: true });
  f.key("left", { shift: true });
  const latest = structuredClone(f.flow.getSnapshot().summary!.draft!);
  expect(latest.redo.length).toBeGreaterThan(0);
  f.key("enter");
  expect(f.applied).toHaveLength(0);
  finish();
  await waitTestState(() => !f.flow.getSnapshot().summary?.reading);
  expect(f.flow.getSnapshot().summary?.draft).toEqual({
    ...latest,
    original: "current",
    suffix: "\r\nNEW BODY\n",
  });
  f.key("enter");
  expect(f.applied).toHaveLength(0);
  f.releaseAll();
  await waitTestState(() => f.flow.summaryReady());
  f.key("z", { ctrl: true, shift: true });
  await waitTestState(() => f.flow.summaryReady());
  expect(summaryDescription(f.flow.getSnapshot().summary!.draft!)).toBe("beforexy\r\nNEW BODY\n");
  expect(f.applied).toHaveLength(0);
});

test("review: rejected observation cleanup cannot produce a clean success/ordinary admission", async () => {
  const f = await createSummaryTestFlow();
  f.runtime.descriptions!.dispose = async () => {
    throw new Error("disposal blocked");
  };
  f.key("enter");
  await waitTestState(() => ["result", "idle"].includes(f.flow.getSnapshot().phase));
  expect(f.flow.getSnapshot().phase).toBe("result");
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
  expect(f.flow.getSnapshot().resultNotice).toBeNull();
  expect(await f.flow.beginSources("undo")).toBe(false);
  f.runtime.descriptions!.dispose = async (id) => {
    f.observationsDisposed.push(id);
  };
});

test("review: refresh cannot upgrade original unknown even when later text matches", async () => {
  const f = await createSummaryTestFlow();
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  const submitted = summaryDescription(f.flow.getSnapshot().summary!.draft!);
  let dispatches = 0;
  f.runtime.apply = async () => {
    dispatches++;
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
      change: { kind: "unread", reason: "unknown historical effects" },
      description: { kind: "unread", reason: "unknown historical text" },
      verdict: {
        outcome: "unexpected",
        headline: "Original Save outcome unknown",
        warnings: [],
        notes: [],
        named: [],
      },
      isWorkingCopyStale: false,
    };
  };
  f.key("enter");
  await waitTestState(() => f.flow.getSnapshot().phase === "result");
  const original = structuredClone(f.flow.getSnapshot().result);
  await new Promise<void>((resolve) => setImmediate(resolve));
  f.raw(submitted);
  f.flow.closeResult();
  await waitTestState(() => f.flow.getSnapshot().phase === "idle");
  await f.controller.refreshAfterMutation();
  expect(original).toMatchObject({ kind: "ran", verdict: { outcome: "unexpected" } });
  expect(f.flow.getSnapshot().result).toBeNull();
  expect(dispatches).toBe(1);
});

test("review: failed disposal of a late opening observation remains owned after cancellation", async () => {
  const f = await createSummaryTestFlow(undefined, false);
  const read = f.runtime.descriptions!.read;
  let finish!: () => void;
  const held = new Promise<void>((resolve) => (finish = resolve));
  let reading = false;
  f.runtime.descriptions!.read = async (...args) => {
    reading = true;
    await held;
    return read(...args);
  };
  const counts = new Map<string, number>();
  f.runtime.descriptions!.dispose = async (id) => {
    const count = (counts.get(id) ?? 0) + 1;
    counts.set(id, count);
    if (count === 1) throw new Error("first late dispose blocked");
  };
  const opening = f.flow.beginSources("describe");
  await waitTestState(() => reading);
  const s = f.flow.getSnapshot();
  const cancelled = f.flow.cancelVisit(s.visit!, s.attempt);
  finish();
  await cancelled;
  await opening;
  const after = f.flow.getSnapshot();
  expect((counts.get("observation-1") ?? 0) >= 2 || after.refreshFailed).toBe(true);
});

test("review: failed old handle disposal blocks Retry and remains owned", async () => {
  const f = await createSummaryTestFlow();
  const before = structuredClone(f.flow.getSnapshot().summary!.draft!);
  let blocked = true;
  const dispose = f.runtime.dispose;
  f.runtime.dispose = async (...args) => {
    if (blocked) throw new Error("cleanup blocked");
    return dispose(...args);
  };
  f.action("retry-current");
  await waitTestState(() => !f.flow.getSnapshot().summary?.reading);
  expect(f.flow.summaryReady()).toBe(false);
  expect(f.flow.getSnapshot().summary?.draft).toEqual(before);
  expect(historySummaryLayout(f.flow, f.frame).lines.join(" ")).toContain("cleanup blocked");
  expect(f.applied).toHaveLength(0);
  blocked = false;
  f.action("retry-current");
  await waitTestState(() => f.flow.summaryReady());
  expect(f.applied).toHaveLength(0);
});

/** Add realistic bound pending-file and descendant effects to the public preparation result. */
function addReviewTestEffects(
  f: Awaited<ReturnType<typeof createSummaryTestFlow>>,
  paths: string[],
) {
  const prepare = f.runtime.prepare;
  f.runtime.prepare = async (...args) => {
    const result = await prepare(...args);
    if (result.kind !== "ready") return result;
    const revision = result.prepared.facts.revisions[0]!;
    return {
      ...result,
      prepared: {
        ...result.prepared,
        facts: { ...result.prepared.facts, files: { kind: "pending", paths } },
        preview: {
          operations: [],
          revisions: [
            { logicalId: revision.logicalId, before: [revision], after: [revision] },
            { logicalId: "descendant-1", before: [revision], after: [revision] },
            { logicalId: "descendant-2", before: [revision], after: [revision] },
          ],
          bookmarks: [],
        },
      },
    };
  };
}

test("review: minimum supported layout keeps pending and descendant proof internal", async () => {
  const f = await createSummaryTestFlow();
  f.resize(60, 16);
  addReviewTestEffects(f, ["M src/retry.ts", "A test/retry.test.ts"]);
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  const layout = historySummaryLayout(f.flow, f.frame);
  expect(layout.lines).toEqual([]);
  expect(f.flow.getSnapshot().prepared?.facts.files.kind).toBe("pending");
  expect(f.flow.getSnapshot().prepared?.preview?.revisions).toHaveLength(3);
  expect(layout.actions.some((a) => a.id === "save")).toBe(true);
  expect(layout.slots).toHaveLength(1);
  expect(layout.rows).toBe(2);
});

test("review: large internally proved effects do not impose another approval step", async () => {
  const f = await createSummaryTestFlow();
  f.resize(60, 16);
  addReviewTestEffects(
    f,
    Array.from({ length: 40 }, (_, n) => `M path-${n}.ts`),
  );
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  const layout = historySummaryLayout(f.flow, f.frame);
  expect(layout.lines).toEqual([]);
  expect(layout.actions.some((a) => a.id === "save")).toBe(true);
  expect(layout.rows).toBe(2);
  f.key("enter");
  await waitTestState(() => f.applied.length === 1);
});

test("review: stored close intent runs only after explicit Discard and positive cleanup", async () => {
  const f = await createSummaryTestFlow();
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  let selected = "none";
  expect(f.flow.requestSummaryClose(() => (selected = "first exact row"))).toBe(true);
  expect(selected).toBe("none");
  expect(f.flow.getSnapshot().summary?.discard).toBe(true);
  f.action("keep");
  expect(selected).toBe("none");
  expect(f.flow.getSnapshot().summary?.draft?.text).toBe("beforex");
  expect(f.flow.requestSummaryClose(() => (selected = "second exact row"))).toBe(true);
  expect(f.flow.requestSummaryClose(() => (selected = "superseding row"))).toBe(true);
  f.action("discard");
  await waitTestState(() => selected !== "none");
  expect(selected).toBe("second exact row");
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.flow.getSnapshot().summary).toBeNull();
  expect(f.observationsDisposed).toContain("observation-1");
});

test("review: Escape hides a running summary without aborting or releasing ownership", async () => {
  const f = await createSummaryTestFlow();
  let finish!: () => void;
  const held = new Promise<void>((resolve) => (finish = resolve));
  const apply = f.runtime.apply;
  f.runtime.apply = async (...args) => {
    await held;
    return apply(...args);
  };
  f.key("x");
  await waitTestState(() => f.flow.summaryReady());
  f.key("enter");
  expect(f.flow.getSnapshot().phase).toBe("applying");
  f.key("escape");
  const hidden = f.flow.getSnapshot();
  finish();
  expect(hidden.summary?.hidden).toBe(true);
  expect(hidden.modal).toBeNull();
  expect(await f.flow.beginSources("undo")).toBe(false);
});

test("review: Retry never follows another logical change or a second changing hint", async () => {
  const f = await createSummaryTestFlow();
  f.stale(true);
  f.key("x");
  await waitTestState(() => !!f.flow.getSnapshot().summary?.stale);
  const before = structuredClone(f.flow.getSnapshot().summary!.draft!);
  const read = f.runtime.descriptions!.read;
  let calls = 0,
    wrong = true;
  f.runtime.descriptions!.read = async (...args) => {
    calls++;
    const original = await read(...args);
    return {
      kind: "stale",
      reason: "Revision is changing.",
      current: { revisionId: `version-${calls}`, logicalId: wrong ? "another-change" : "change-A" },
      completion: original.completion,
    };
  };
  f.action("retry-current");
  await waitTestState(() => !f.flow.getSnapshot().summary?.reading);
  expect(calls).toBe(1);
  expect(f.flow.getSnapshot().summary?.draft).toEqual(before);
  wrong = false;
  f.action("retry-current");
  await waitTestState(() => !f.flow.getSnapshot().summary?.reading);
  expect(calls).toBe(3);
  expect(f.flow.summaryReady()).toBe(false);
  expect(f.flow.getSnapshot().summary?.draft).toEqual(before);
  expect(f.applied).toHaveLength(0);
});

test("review: slow checking feedback waits400ms and resets on actual typing", async () => {
  const f = await createSummaryTestFlow();
  f.hold();
  f.key("x");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(historySummaryLayout(f.flow, f.frame).lines).toEqual([]);
  await new Promise((resolve) => setTimeout(resolve, 350));
  expect(historySummaryLayout(f.flow, f.frame).lines).toEqual(["Preparing…"]);
  f.key("y");
  expect(historySummaryLayout(f.flow, f.frame).lines).toEqual([]);
  f.releaseAll();
  await waitTestState(() => f.flow.summaryReady());
  expect(historySummaryLayout(f.flow, f.frame).lines).toEqual([]);
});

test("review: unavailable action slots are absent from focus and cannot displace Cancel into Save", async () => {
  const f = await createSummaryTestFlow();
  f.hold();
  f.key("x");
  f.key("tab");
  expect(f.flow.getSnapshot().focus).toBe(2);
  f.releaseAll();
  await waitTestState(() => f.flow.summaryReady());
  expect(historySummaryLayout(f.flow, f.frame).actions.find((a) => a.focused)?.id).toBe("cancel");
  f.key("enter");
  expect(f.flow.getSnapshot().summary?.discard).toBe(true);
  expect(f.applied).toHaveLength(0);
});

test("review: actual long refusal scrolls inline while actions stay reachable", async () => {
  const f = await createSummaryTestFlow();
  f.resize(60, 16);
  f.runtime.prepare = async () => ({
    kind: "refused",
    reason: "Native refusal " + "specific evidence ".repeat(100) + "final diagnostic",
  });
  f.key("x");
  await waitTestState(() => !!f.flow.getSnapshot().reason);
  const first = historySummaryLayout(f.flow, f.frame);
  expect(first.overflow).toBe(true);
  expect(first.actions.some((a) => a.id === "cancel")).toBe(true);
  for (let i = 0; i < 30; i++) f.key("pagedown");
  const last = historySummaryLayout(f.flow, f.frame);
  expect(last.body.join(" ")).toContain("final diagnostic");
  expect(last.actionRows.map((row) => row.map((a) => a.id))).toEqual(
    first.actionRows.map((row) => row.map((a) => a.id)),
  );
  expect(f.flow.getSnapshot().modal?.presentation).toBe("docked");
  expect(f.applied).toHaveLength(0);
});
