import { afterEach, expect, jest, test } from "bun:test";
import type { KeyEvent } from "@opentui/core";
import { createTestCleanEditResult } from "../../../../../test/helpers/mutation-result";
import { createTestRevisionSourcePanelController } from "../../../../../test/helpers/revision-source-panel";
import type {
  ExtensionVcsHistoryCommit,
  ExtensionVcsMutationPreparation,
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationResult,
} from "../../extension-api/types";
import type { HistoryMutationRuntime } from "../history/types";
import { resolveTheme } from "../themes";
import { creationPickerLayout } from "./HistoryCreationPicker";
import { HistoryMutationFlowController } from "./HistoryMutationFlowController";

const CONFLICT = "This revision has conflicts, so your files contain conflict markers.";
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** Let queued input, provider settlement and subscriber callbacks complete. */
const settleTest = async () => {
  for (let turn = 0; turn < 8; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
};

/** Open history with A, B and C, and record what Edit asks the provider for. */
async function createEditTestFlow(
  decorate: (id: string) => Partial<ExtensionVcsHistoryCommit> = () => ({}),
  pages?: Parameters<typeof createTestRevisionSourcePanelController>[1],
) {
  const rows = ["A", "B", "C"];
  const controller = await createTestRevisionSourcePanelController(
    () =>
      rows.map((revisionId) => ({
        revisionId,
        displayId: revisionId,
        subject: revisionId,
        parentRevisionIds: [],
        authorName: "Test",
        authoredAt: "2026-12-26T00:00:00Z",
        decorations: [],
        ...decorate(revisionId),
      })),
    pages,
  );
  const requests: ExtensionVcsMutationRequest[] = [];
  const applied: string[] = [];
  const disposed: string[] = [];
  const prepareTest = (request: ExtensionVcsMutationRequest): ExtensionVcsMutationPrepared => ({
    handleId: `handle-${requests.length}-${request.kind}`,
    request,
    facts: {
      providerVersion: "test",
      operationId: "before",
      files: { kind: "clean" },
      revisions: [],
    },
    projection: { headline: "Preview", notes: [], warnings: [], named: [] },
    isInteractive: false,
  });
  const target = () => {
    const request = requests.at(-1);
    if (request?.kind !== "edit") throw new Error("Expected an edit");
    return request.source.revisionId;
  };
  const runtime: HistoryMutationRuntime = {
    availability: async () => ({
      kind: "supported",
      kinds: ["create", "edit", "describe"],
      providerVersion: "test",
    }),
    prepare: async (request) => {
      requests.push(request);
      return { kind: "ready", prepared: prepareTest(request) };
    },
    apply: async (id) => {
      applied.push(id);
      return createTestCleanEditResult({ revisionId: target() });
    },
    dispose: async (id) => void disposed.push(id),
  };
  const flow = new HistoryMutationFlowController(controller, runtime, () => true);
  closers.push(async () => {
    await flow.shutdown();
    await controller.close();
  });
  const frame = (width = 80, height = 24) => ({
    terminalWidth: width,
    terminalHeight: height,
    theme: resolveTheme("github-dark-default", null),
    highlighted: controller.getSelectedRow()?.commit ?? null,
  });
  return {
    rows,
    controller,
    flow,
    runtime,
    requests,
    applied,
    disposed,
    prepareTest,
    frame,
    layout: () => creationPickerLayout(flow.getSnapshot(), frame(), flow.creationActions(frame())),
    key: (name: string, modifiers: Partial<KeyEvent> = {}) =>
      flow.handleKey({ name, ...modifiers } as KeyEvent, frame()),
  };
}

test("Edit runs once on the highlighted row, quietly, whatever is marked", async () => {
  const f = await createEditTestFlow();
  await f.controller.queueRevisionSelection();
  await f.controller.select(1, 20);
  f.controller.beginVisualSelection();
  await f.controller.select(2, 20);
  const { marks } = f.controller.getSnapshot();
  expect(await f.flow.editRevision()).toBe(true);
  await settleTest();
  expect(f.requests).toEqual([{ kind: "edit", source: { revisionId: "C" } }]);
  expect(f.applied).toEqual(["handle-1-edit"]);
  expect(f.flow.getSnapshot()).toMatchObject({
    phase: "idle",
    visit: null,
    result: null,
    resultNotice: null,
  });
  expect(f.controller.getSnapshot().notice ?? "").toBe("");
  expect(f.controller.getSnapshot().marks).toEqual(marks);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("C");
});

test("a row that can't be edited says so and opens nothing", async () => {
  const f = await createEditTestFlow((id) =>
    id === "A"
      ? { decorations: [{ kind: "head", label: "@" }] }
      : id === "B"
        ? { isImmutable: true }
        : { decorations: [{ kind: "ref", label: "@agent", workspaceName: "agent" }] },
  );
  for (const [index, notice] of [
    "This is already your working copy.",
    "Can't change to an immutable revision. Press n for a new revision on top.",
    "This is workspace agent's working copy. Press n for a new revision on top.",
  ].entries()) {
    await f.controller.select(index, 20);
    expect(await f.flow.editRevision()).toBe(false);
    expect(f.controller.getSnapshot().notice).toBe(notice);
    expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", visit: null });
  }
  expect(f.requests).toEqual([]);
});

test("the row at the key press counts, and a second press runs nothing", async () => {
  const f = await createEditTestFlow();
  let answer!: (value: ExtensionVcsMutationPreparation) => void;
  f.runtime.prepare = async (request) => {
    f.requests.push(request);
    return new Promise((resolve) => (answer = resolve));
  };
  await f.controller.select(1, 20);
  const first = f.flow.editRevision();
  await settleTest();
  expect(f.layout()).toMatchObject({ title: "Changing working copy…" });
  expect(
    f
      .layout()
      .actionRows.flat()
      .map((action) => action.label),
  ).toEqual(["Cancel"]);
  await f.controller.select(2, 20);
  expect(await f.flow.editRevision()).toBe(false);
  answer({ kind: "ready", prepared: f.prepareTest(f.requests[0]!) });
  expect(await first).toBe(true);
  await settleTest();
  expect(f.requests).toEqual([{ kind: "edit", source: { revisionId: "B" } }]);
  expect(f.applied).toHaveLength(1);
});

test("a mark on the empty revision that JJ discards goes with it", async () => {
  const f = await createEditTestFlow();
  await f.controller.queueRevisionSelection();
  await f.controller.select(1, 20);
  f.runtime.apply = async () => {
    f.rows.shift();
    const clean = createTestCleanEditResult({ revisionId: "B" });
    if (clean.change.kind !== "read") throw new Error("unreachable");
    const left = {
      revisionId: "A",
      parents: [],
      description: "",
      isEmpty: true,
      hasConflict: false,
      isDivergent: false,
      isWorkingCopy: true,
      isImmutable: false,
      isRoot: false,
      bookmarks: [],
    };
    const revisions = [{ logicalId: undefined, before: [left], after: [] }];
    return {
      ...clean,
      change: { ...clean.change, value: { ...clean.change.value, revisions } },
    };
  };
  await f.flow.editRevision();
  await settleTest();
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.controller.getSnapshot().rows.map(({ commit }) => commit.revisionId)).toEqual([
    "B",
    "C",
  ]);
  expect(f.controller.getSnapshot().marks).toEqual([]);
  expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("B");
});

test("a verified edit closes by itself once a failed refresh is retried", async () => {
  const f = await createEditTestFlow();
  const { refresh } = f.controller;
  let fails = true;
  f.controller.refresh = async (...args: Parameters<typeof refresh>) =>
    fails ? false : refresh.apply(f.controller, args);
  await f.flow.editRevision();
  await settleTest();
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "result", refreshFailed: true });
  fails = false;
  f.key("r");
  await settleTest();
  expect(f.applied).toHaveLength(1);
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", visit: null });
});

test("a held `e` runs once, and doesn't talk over what the first press said", async () => {
  const f = await createEditTestFlow();
  f.runtime.apply = async (id) => {
    f.applied.push(id);
    const clean = createTestCleanEditResult({ revisionId: "A" });
    return { ...clean, verdict: { ...clean.verdict, warnings: [CONFLICT] } };
  };
  for (let press = 0; press < 5; press++) {
    await f.flow.editRevision();
    await settleTest();
  }
  expect(f.applied).toHaveLength(1);
  expect(f.controller.getSnapshot().notice).toBe(CONFLICT);
  // Another row is a new press, however soon.
  await f.controller.select(1, 20);
  await f.flow.editRevision();
  await settleTest();
  expect(f.applied).toHaveLength(2);
});

test("an `e` held through a slow edit runs once, and leaves what it said", async () => {
  jest.useFakeTimers();
  try {
    const f = await createEditTestFlow();
    const slow = Promise.withResolvers<void>();
    f.runtime.apply = async (id) => {
      f.applied.push(id);
      await slow.promise;
      const clean = createTestCleanEditResult({ revisionId: "A" });
      return { ...clean, verdict: { ...clean.verdict, warnings: [CONFLICT] } };
    };
    const running = f.flow.editRevision();
    await settleTest();
    expect(f.flow.getSnapshot().phase).toBe("applying");
    // The held key repeats into the running action for longer than a first repeat can take.
    for (let repeat = 0; repeat < 40; repeat++) {
      jest.advanceTimersByTime(40);
      expect(f.key("e")).toBe(true);
    }
    slow.resolve();
    await running;
    await settleTest();
    jest.advanceTimersByTime(40);
    await f.flow.editRevision();
    await settleTest();
    expect(f.applied).toHaveLength(1);
    expect(f.controller.getSnapshot().notice).toBe(CONFLICT);
  } finally {
    jest.useRealTimers();
  }
});

test("a row that is still loading at the key press is the one that's edited", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const row = (revisionId: string): ExtensionVcsHistoryCommit => ({
    revisionId,
    displayId: revisionId,
    subject: revisionId,
    parentRevisionIds: [],
    authorName: "Test",
    authoredAt: "2026-12-26T00:00:00Z",
    decorations: [],
  });
  const f = await createEditTestFlow(undefined, async (call) => {
    // The row it moves off can't be edited, which says nothing about the next one.
    if (call === 1)
      return { commits: [row("A"), row("B"), { ...row("C"), isImmutable: true }], done: false };
    await held;
    return { commits: [row("D")], done: true };
  });
  await f.controller.select(2, 20);
  const moving = f.controller.move(1, 20);
  const edited = f.flow.editRevision();
  await settleTest();
  expect(f.requests).toEqual([]);
  release();
  await moving;
  expect(await edited).toBe(true);
  await settleTest();
  expect(f.requests).toEqual([{ kind: "edit", source: { revisionId: "D" } }]);
  // The rest of the held key finds the row loaded, and still runs nothing more.
  for (let press = 0; press < 3; press++) {
    await f.flow.editRevision();
    await settleTest();
  }
  expect(f.applied).toHaveLength(1);
});

test("Esc while JJ still prepares runs nothing", async () => {
  const f = await createEditTestFlow();
  let answer!: (value: ExtensionVcsMutationPreparation) => void;
  f.runtime.prepare = async (request) => {
    f.requests.push(request);
    return new Promise((resolve) => (answer = resolve));
  };
  void f.flow.editRevision();
  await settleTest();
  const cancelled = f.flow.cancelVisit(f.flow.getSnapshot().visit!);
  answer({ kind: "ready", prepared: f.prepareTest(f.requests[0]!) });
  await cancelled;
  await settleTest();
  expect(f.applied).toEqual([]);
  expect(f.disposed).toEqual(["handle-1-edit"]);
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", visit: null });
});

for (const [how, cancel] of [
  // While JJ prepares, the app sends Esc and Ctrl+C here and not to the flow's own keys.
  ["Esc while it opens", (f) => f.flow.cancelAdmission()],
  ["Esc", (f) => f.key("escape")],
  ["Ctrl+C", (f) => f.key("c", { ctrl: true })],
  ["a click on Cancel", (f) => f.flow.cancelVisit(f.flow.getSnapshot().visit!)],
] as [string, (f: Awaited<ReturnType<typeof createEditTestFlow>>) => unknown][])
  test(`\`e\` right after ${how} is a new try`, async () => {
    const f = await createEditTestFlow();
    const { prepare } = f.runtime;
    const held = Promise.withResolvers<void>();
    f.runtime.prepare = async (request, signal) => {
      await held.promise;
      return prepare(request, signal);
    };
    void f.flow.editRevision();
    await settleTest();
    void cancel(f);
    held.resolve();
    await settleTest();
    expect(f.applied).toEqual([]);
    await f.flow.editRevision();
    await settleTest();
    expect(f.applied).toHaveLength(1);
  });

for (const [how, close] of [
  ["Esc", (f) => f.key("escape")],
  ["Enter", (f) => f.key("enter")],
  ["a click on Close", (f) => f.layout().actionRows.flat()[0]!.run()],
] as [string, (f: Awaited<ReturnType<typeof createEditTestFlow>>) => unknown][])
  test(`\`e\` right after ${how} closes a result is a new try`, async () => {
    const f = await createEditTestFlow();
    const { prepare } = f.runtime;
    f.runtime.prepare = async () => ({ kind: "refused", reason: "Try again." });
    await f.flow.editRevision();
    await settleTest();
    expect(f.flow.getSnapshot().phase).toBe("result");
    close(f);
    expect(f.flow.getSnapshot().phase).toBe("idle");
    f.runtime.prepare = prepare;
    await f.flow.editRevision();
    await settleTest();
    expect(f.applied).toHaveLength(1);
  });

test("a refusal closes an open result first, and an outdated history is said before the row", async () => {
  const f = await createEditTestFlow((id) => (id === "B" ? { isImmutable: true } : {}));
  const clean = createTestCleanEditResult({ revisionId: "A" });
  f.runtime.apply = async () => ({
    ...clean,
    verdict: { ...clean.verdict, warnings: ["Something else to read."] },
  });
  await f.flow.editRevision();
  await settleTest();
  expect(f.flow.getSnapshot().phase).toBe("result");
  await f.controller.select(1, 20);
  expect(await f.flow.editRevision()).toBe(false);
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.controller.getSnapshot().notice).toContain("Can't change to an immutable revision.");

  f.controller.refresh = async () => false;
  await f.controller.select(2, 20);
  await f.flow.editRevision();
  await settleTest();
  expect(f.flow.getSnapshot().refreshFailed).toBe(true);
  await f.controller.select(1, 20);
  expect(await f.flow.editRevision()).toBe(false);
  expect(f.controller.getSnapshot().notice).toContain("History is out of date.");
});

test("a retried refresh still says that the edited revision has conflicts", async () => {
  const f = await createEditTestFlow();
  const { refresh } = f.controller;
  const clean = createTestCleanEditResult({ revisionId: "A" });
  f.runtime.apply = async () => ({
    ...clean,
    verdict: { ...clean.verdict, warnings: [CONFLICT] },
  });
  f.controller.refresh = async () => false;
  await f.flow.editRevision();
  await settleTest();
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "result", refreshFailed: true });
  f.controller.refresh = refresh;
  f.key("r");
  await settleTest();
  expect(f.flow.getSnapshot().phase).toBe("idle");
  expect(f.controller.getSnapshot().notice).toBe(CONFLICT);
});

test("a conflicted revision ends in a short notice, and any other warning stays", async () => {
  const f = await createEditTestFlow();
  let warnings = [CONFLICT];
  f.runtime.apply = async () => {
    const clean = createTestCleanEditResult({ revisionId: "A" });
    return { ...clean, verdict: { ...clean.verdict, warnings } };
  };
  await f.flow.editRevision();
  await settleTest();
  expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", resultNotice: null });
  expect(f.controller.getSnapshot().notice).toBe(CONFLICT);

  warnings = ["JJ left conflicts in 1 revision."];
  await f.controller.select(1, 20);
  await f.flow.editRevision();
  await settleTest();
  expect(f.flow.getSnapshot().phase).toBe("result");
  expect(f.layout().lines.join(" ")).toContain("JJ left conflicts in 1 revision.");
  expect(f.key("escape")).toBe(true);
  expect(f.flow.getSnapshot().phase).toBe("idle");
});

test("Edit names itself when it has to be started again, and never runs a refreshed plan", async () => {
  const f = await createEditTestFlow();
  const outcomes: Array<[ExtensionVcsMutationResult, string]> = [
    [
      { kind: "not-run", reason: "stale-handle" },
      "The prepared change is no longer valid. Close, then choose Change working copy again.",
    ],
    [
      { kind: "not-run", reason: "cancelled" },
      "The command was cancelled before it ran. Close, then choose Change working copy again.",
    ],
    [
      {
        kind: "not-run",
        reason: "changed",
        detail: "Moved.",
        revisions: [],
        refreshed: {
          kind: "ready",
          prepared: f.prepareTest({ kind: "edit", source: { revisionId: "A" } }),
        },
      },
      "History or files changed. Close, then choose Change working copy again.",
    ],
    [
      {
        kind: "not-run",
        reason: "changed",
        detail: "Moved.",
        revisions: [],
        refreshed: {
          kind: "refused",
          reason: "This is workspace agent's working copy. Press n for a new revision on top.",
        },
      },
      "This is workspace agent's working copy. Press n for a new revision on top.",
    ],
  ];
  for (const [index, [outcome, words]] of outcomes.entries()) {
    await f.controller.select(index % 3, 20);
    f.runtime.apply = async (id) => {
      f.applied.push(id);
      return outcome;
    };
    const runs = f.applied.length;
    await f.flow.editRevision();
    await settleTest();
    expect(f.applied).toHaveLength(runs + 1);
    expect(f.flow.getSnapshot().phase).toBe("result");
    expect(f.layout().lines.join(" ")).toContain(words);
    f.key("escape");
    await settleTest();
  }
});

test("a refusal and a provider without Edit are answered in the footer", async () => {
  const f = await createEditTestFlow();
  f.runtime.prepare = async () => ({ kind: "refused", reason: "This repository is read-only." });
  await f.flow.editRevision();
  await settleTest();
  expect(f.layout().lines).toContain("This repository is read-only.");
  f.key("escape");
  await settleTest();
  f.runtime.availability = async () => ({
    kind: "supported",
    kinds: ["create"],
    providerVersion: "test",
  });
  await f.controller.select(1, 20);
  await f.flow.editRevision();
  await settleTest();
  expect(f.layout().lines).toContain("This provider does not offer this action.");
  expect(
    f
      .layout()
      .actionRows.flat()
      .map((action) => action.label),
  ).toEqual(["Close"]);
  expect(f.applied).toEqual([]);
});
