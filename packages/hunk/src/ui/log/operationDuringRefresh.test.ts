import { expect, test } from "bun:test";
import { createTestRevisionSourcePanelController } from "../../../../../test/helpers/revision-source-panel";
import type { ExtensionVcsHistoryCommit } from "../../extension-api/types";
import { HistoryMutationFlowController } from "./HistoryMutationFlowController";

type Operation = "create" | "edit" | "rebase" | "squash" | "describe" | "describe-editor";

/** Name a revision by its version, and by the change it is a version of. */
const revision = (id: string, change = id, isDivergent = false): ExtensionVcsHistoryCommit => ({
  isDivergent,
  revisionId: id,
  logicalId: `change-${change}`,
  displayId: id,
  subject: id,
  parentRevisionIds: [],
  authorName: "Tester",
  authoredAt: "2026-10-14T00:00:00Z",
  decorations: [],
});

/** Press an operation key on C while a refresh by hand reads, then let it bring `after`. */
async function pressDuringRefresh(
  operation: Operation,
  after: ExtensionVcsHistoryCommit[],
  {
    marked = false,
    markedElsewhere = false,
    automatic = false,
    cancelled = false,
    pressAgain = false,
    before = [revision("A"), revision("B"), revision("C")],
  } = {},
) {
  let release = () => {};
  let gate: Promise<void> | null = null;
  let rows = before;
  const controller = await createTestRevisionSourcePanelController(async () => {
    if (gate) await gate;
    return rows;
  });
  const requests: unknown[] = [];
  const reads: string[] = [];
  const flow = new HistoryMutationFlowController(
    controller,
    {
      availability: async () => ({
        kind: "supported",
        kinds: ["squash", "rebase", "create", "edit", "describe", "describe-editor", "undo"],
        providerVersion: "test",
      }),
      descriptions: {
        read: async (source: { revisionId: string; logicalId?: string; isDivergent?: boolean }) => {
          reads.push(source.revisionId);
          return {
            kind: "read",
            observation: {
              observationId: `obs-${reads.length}`,
              profileId: "test",
              providerVersion: "test",
              operationId: "op-1",
              revision: {
                revisionId: source.revisionId,
                logicalId: source.logicalId ?? `change-${source.revisionId}`,
                description: `${source.revisionId}\n`,
                parents: [],
                bookmarks: [],
                isEmpty: false,
                isDivergent: Boolean(source.isDivergent),
                hasConflict: false,
                isImmutable: false,
                isWorkingCopy: false,
                isRoot: false,
              },
            },
            completion: {
              readId: `read-${reads.length}`,
              commandStarted: true,
              wasInterrupted: false,
              settlement: {
                kind: "settled",
                readId: `read-${reads.length}`,
                proof: { kind: "not-started" },
              },
            },
          };
        },
        settle: async (readId: string) => ({
          kind: "settled",
          readId,
          proof: { kind: "not-started" },
        }),
        dispose: async () => {},
      },
      prepare: async (request: unknown) => {
        requests.push(request);
        return { kind: "refused", reason: "recorded" };
      },
      apply: async () => {
        throw new Error("Nothing may run here.");
      },
      dispose: async () => {},
    } as never,
    () => true,
    undefined,
  );
  try {
    if (markedElsewhere) {
      await controller.select(0, 20);
      await controller.queueRevisionSelection();
    }
    await controller.select(2, 20);
    if (marked) await controller.queueRevisionSelection();
    gate = new Promise((resolve) => (release = resolve));
    const refresh = automatic
      ? controller.refreshAfterMutation(() => !flow.isAdmitting(), [], undefined, "keep-notice")
      : controller.refreshByHand(() => flow.getSnapshot().visit === null);
    await Bun.sleep(5);
    const pressed =
      operation === "edit" ? flow.editRevision() : flow.beginSources(operation, "direct");
    await Bun.sleep(5);
    expect(flow.isAdmitting()).toBe(true);
    if (cancelled) flow.cancelAdmission();
    rows = after;
    release();
    await refresh;
    const opened = await pressed;
    await Bun.sleep(10);
    if (pressAgain) {
      void flow.editRevision();
      await Bun.sleep(10);
    }
    return {
      opened,
      reads,
      sources: flow.getSnapshot().sources.map((source) => source.revisionId),
      requests: JSON.stringify(requests),
      notice: controller.getSnapshot().notice,
      isAdmitting: flow.isAdmitting(),
      markStatus: controller.getSnapshot().markStatus,
    };
  } finally {
    release();
    await flow.shutdown();
    await controller.close();
  }
}

const GONE = [revision("A"), revision("B")];
const DIVERGENT = [revision("A"), revision("C1", "C"), revision("C2", "C")];
/** One of two divergent versions was highlighted; the other is all that is left, or comes first. */
const version = (id: string, isDivergent = true) => revision(id, "C", isDivergent);
const SIBLINGS = [
  { before: [revision("A"), version("C2"), version("C1")], after: [version("C2", false)] },
  { before: [revision("A"), version("C2"), version("C1")], after: [version("C2"), version("C3")] },
  {
    before: [revision("A"), revision("B"), revision("C")],
    after: [version("C2"), version("C1"), revision("A")],
  },
];
const REWRITTEN = [revision("A"), revision("B"), revision("C1", "C")];

for (const operation of [
  "create",
  "edit",
  "rebase",
  "squash",
  "describe",
  "describe-editor",
] as const) {
  const isDescription = operation === "describe" || operation === "describe-editor";
  const preparesAtOnce = operation === "create" || operation === "edit" || isDescription;

  test(`${operation} never moves to another revision when a refresh takes its own away`, async () => {
    for (const after of [GONE, DIVERGENT]) {
      const result = await pressDuringRefresh(operation, after);
      expect(result.opened).toBe(false);
      expect(result.reads).toEqual([]);
      expect(result.requests).toBe("[]");
      expect(result.notice).toContain("The highlighted revision changed");
      expect(result.isAdmitting).toBe(false);
    }
  });

  test(`${operation} never moves to another divergent version of its revision`, async () => {
    for (const { before, after } of SIBLINGS) {
      const result = await pressDuringRefresh(operation, after, { before });
      expect(result.opened).toBe(false);
      expect(result.reads).toEqual([]);
      expect(result.requests).toBe("[]");
    }
  });

  test(`${operation} acts on the newest version of its revision after a refresh`, async () => {
    const result = await pressDuringRefresh(operation, REWRITTEN);
    if (preparesAtOnce) expect(result.requests).toContain('"C1"');
    if (isDescription) expect(result.reads).toEqual(["C1"]);
    else if (!preparesAtOnce) expect(result.sources).toEqual(["C1"]);
    expect(result.requests).not.toContain('"A"');
    expect(result.requests).not.toContain('"B"');
  });

  test(`${operation} keeps the rows it was pressed on when an automatic refresh waits`, async () => {
    const result = await pressDuringRefresh(operation, GONE, { automatic: true });
    if (preparesAtOnce) expect(result.requests).toContain('"C"');
    if (isDescription) expect(result.reads).toEqual(["C"]);
    else if (!preparesAtOnce) expect(result.sources).toEqual(["C"]);
    expect(result.markStatus).toBe("ready");
  });

  test(`${operation} refuses a marked revision that is gone, and Esc takes the key back`, async () => {
    if (!isDescription) {
      const marked = await pressDuringRefresh(operation, GONE, { marked: true });
      expect(marked.requests).toBe("[]");
    } else {
      const markedElsewhere = await pressDuringRefresh(operation, GONE, { markedElsewhere: true });
      expect(markedElsewhere.opened).toBe(false);
      expect(markedElsewhere.reads).toEqual([]);
      expect(markedElsewhere.requests).toBe("[]");
      expect(markedElsewhere.notice).toContain("The highlighted revision changed");
    }
    const cancelled = await pressDuringRefresh(operation, REWRITTEN, { cancelled: true });
    expect(cancelled).toMatchObject({
      opened: false,
      reads: [],
      sources: [],
      requests: "[]",
      isAdmitting: false,
    });
  });
}

test("Edit ignores marks while history refreshes, also one that the refresh takes away", async () => {
  const kept = [revision("B"), revision("C1", "C")];
  const result = await pressDuringRefresh("edit", kept, { markedElsewhere: true });
  expect(result.requests).toContain('"C1"');
});

test("the rest of a held `e` doesn't take the row that a refresh moved the highlight to", async () => {
  for (const after of [GONE, DIVERGENT]) {
    const result = await pressDuringRefresh("edit", after, { pressAgain: true });
    expect(result.requests).toBe("[]");
    expect(result.notice).toContain("The highlighted revision changed");
  }
});

test("`e` right after Esc is a new try while it waits for a refresh", async () => {
  const same = [revision("A"), revision("B"), revision("C")];
  const result = await pressDuringRefresh("edit", same, { cancelled: true, pressAgain: true });
  expect(result.requests).toContain('"C"');
});

test("Edit says why a row can't be edited only once the refresh is in", async () => {
  const workingCopy = (id: string): ExtensionVcsHistoryCommit => ({
    ...revision(id),
    decorations: [{ kind: "head", label: "@" }],
  });
  const left = await pressDuringRefresh("edit", [revision("A"), workingCopy("B"), revision("C")], {
    before: [revision("A"), revision("B"), workingCopy("C")],
  });
  expect(left.requests).toContain('"C"');
  const reached = await pressDuringRefresh("edit", [
    revision("A"),
    revision("B"),
    workingCopy("C"),
  ]);
  expect(reached.requests).toBe("[]");
  expect(reached.notice).toBe("This is already your working copy.");
});

test("Esc and shutdown return promptly for Abandon and Split queued after m while a refresh hangs", async () => {
  for (const operation of ["abandon", "split"] as const) {
    for (const action of ["esc", "shutdown"] as const) {
      let release = () => {};
      let gate: Promise<void> | null = null;
      const controller = await createTestRevisionSourcePanelController(async () => {
        if (gate) await gate;
        return [revision("A"), revision("B"), revision("C")];
      });
      const flow = new HistoryMutationFlowController(
        controller,
        {
          availability: async () => ({
            kind: "supported",
            kinds: ["abandon", "split", "undo"],
            providerVersion: "test",
          }),
          prepare: async () => ({ kind: "refused", reason: "recorded" }),
          apply: async () => {
            throw new Error("Nothing may run here.");
          },
          dispose: async () => {},
        } as never,
        () => true,
        undefined,
      );
      try {
        gate = new Promise((resolve) => (release = resolve));
        const refresh = controller.refreshByHand(() => flow.getSnapshot().visit === null);
        await Bun.sleep(5);
        void controller.queueRevisionSelection();
        const pressed = flow.beginSources(operation);
        await Bun.sleep(5);
        if (action === "esc") {
          expect(flow.cancelAdmission()).toBe(true);
          const opened = await Promise.race([pressed, Bun.sleep(200).then(() => "hung" as const)]);
          expect(opened).toBe(false);
          expect(flow.getSnapshot()).toMatchObject({ phase: "idle", visit: null });
          const undo = await Promise.race([
            flow.beginSources("undo"),
            Bun.sleep(200).then(() => "hung" as const),
          ]);
          expect(undo).toBe(false);
          expect(controller.getSnapshot().notice).not.toContain("Finish or cancel");
        } else {
          const stopped = await Promise.race([
            flow.shutdown().then(() => "done" as const),
            Bun.sleep(200).then(() => "hung" as const),
          ]);
          expect(stopped).toBe("done");
        }
        release();
        await refresh.catch(() => undefined);
      } finally {
        release();
        await flow.shutdown();
        await controller.close();
      }
    }
  }
});

test("Ctrl+R with pending m and an operation on unchanged rows says history refreshed while selection was changing", async () => {
  for (const operation of ["create", "rebase", "squash", "abandon", "split"] as const) {
    let release = () => {};
    let gate: Promise<void> | null = null;
    const rows = [revision("A"), revision("B"), revision("C")];
    const controller = await createTestRevisionSourcePanelController(async () => {
      if (gate) await gate;
      return rows;
    });
    const requests: unknown[] = [];
    const flow = new HistoryMutationFlowController(
      controller,
      {
        availability: async () => ({
          kind: "supported",
          kinds: ["create", "rebase", "squash", "abandon", "split"],
          providerVersion: "test",
        }),
        prepare: async (request: unknown) => {
          requests.push(request);
          return { kind: "refused", reason: "recorded" };
        },
        apply: async () => {
          throw new Error("Nothing may run here.");
        },
        dispose: async () => {},
      } as never,
      () => true,
      undefined,
    );
    try {
      await controller.select(2, 20);
      gate = new Promise((resolve) => (release = resolve));
      const refresh = controller.refreshByHand(() => flow.getSnapshot().visit === null);
      await Bun.sleep(5);
      const marking = controller.queueRevisionSelection();
      const pressed = operation === "create" ? flow.createRevision() : flow.beginSources(operation);
      await Bun.sleep(5);
      release();
      await refresh;
      expect(await marking).toBe("changed");
      expect(await pressed).toBe(false);
      expect(requests).toEqual([]);
      expect(controller.getSnapshot().marks.map((mark) => mark.mark.revisionId)).toEqual(["C"]);
      expect(controller.getSnapshot().notice).toBe(
        "History refreshed while the selection was changing. Check it, then try again.",
      );
    } finally {
      release();
      await flow.shutdown();
      await controller.close();
    }
  }
});

test("create, squash, rebase and describe refuse a review range broken by a refresh instead of opening on the highlight", async () => {
  const chained = (id: string, parents: string[] = []): ExtensionVcsHistoryCommit => ({
    ...revision(id),
    parentRevisionIds: parents,
  });
  const before = [chained("A", ["B"]), chained("B", ["C"]), chained("C", ["D"]), chained("D")];
  const after = [chained("A", ["D"]), chained("B", ["C"]), chained("C", ["D"]), chained("D")];
  for (const operation of ["create", "squash", "rebase", "describe"] as const) {
    let release = () => {};
    let gate: Promise<void> | null = null;
    let rows = before;
    const controller = await createTestRevisionSourcePanelController(async () => {
      if (gate) await gate;
      return rows;
    });
    const requests: unknown[] = [];
    const flow = new HistoryMutationFlowController(
      controller,
      {
        availability: async () => ({
          kind: "supported",
          kinds: ["create", "squash", "rebase", "describe", "undo"],
          providerVersion: "test",
        }),
        prepare: async (request: unknown) => {
          requests.push(request);
          return { kind: "refused", reason: "recorded" };
        },
        apply: async () => {
          throw new Error("Nothing may run here.");
        },
        dispose: async () => {},
      } as never,
      () => true,
      undefined,
    );
    try {
      await controller.select(2, 20);
      await controller.select(0, 20, { extend: true });
      expect(controller.getSnapshot().selectionAnchor).toBe(2);
      gate = new Promise((resolve) => (release = resolve));
      const refresh = controller.refreshByHand(() => flow.getSnapshot().visit === null);
      await Bun.sleep(5);
      const pressed = operation === "create" ? flow.createRevision() : flow.beginSources(operation);
      await Bun.sleep(5);
      rows = after;
      release();
      await refresh;
      expect(await pressed).toBe(false);
      await Bun.sleep(10);
      expect(requests).toEqual([]);
      expect(flow.getSnapshot().phase).toBe("result");
      expect(flow.getSnapshot().reason).toContain("range");
    } finally {
      release();
      await flow.shutdown();
      await controller.close();
    }
  }
});

/** Build a stack from its newest revision down, each on the next one. */
const stack = (...revisions: ExtensionVcsHistoryCommit[]): ExtensionVcsHistoryCommit[] =>
  revisions.map((commit, index) => ({
    ...commit,
    parentRevisionIds: revisions[index + 1] ? [revisions[index + 1]!.revisionId] : [],
  }));

const RANGE_CHANGED =
  "The selected range changed while history refreshed. Check your selection, then try again.";
const [A, B, C, D] = ["A", "B", "C", "D"].map((id) => revision(id)) as [
  ExtensionVcsHistoryCommit,
  ExtensionVcsHistoryCommit,
  ExtensionVcsHistoryCommit,
  ExtensionVcsHistoryCommit,
];

/** Select A to C, press R `steps` turns after a refresh got its rows, and report what opened. */
async function rebaseRangeTest(
  after: ExtensionVcsHistoryCommit[],
  { steps = 0, isUpward = false, before = stack(A, B, C, D) } = {},
) {
  let release = () => {};
  let gate: Promise<void> | null = null;
  let rows = before;
  const controller = await createTestRevisionSourcePanelController(async () => {
    if (gate) await gate;
    return rows;
  });
  const flow = new HistoryMutationFlowController(
    controller,
    {
      availability: async () => ({
        kind: "supported",
        kinds: ["rebase", "undo"],
        providerVersion: "test",
      }),
      prepare: async () => ({ kind: "refused", reason: "recorded" }),
      apply: async () => {
        throw new Error("Nothing may run here.");
      },
      dispose: async () => {},
    } as never,
    () => true,
    undefined,
  );
  try {
    await controller.select(isUpward ? 2 : 0, 20);
    await controller.select(isUpward ? 0 : 2, 20, { extend: true });
    gate = new Promise((resolve) => (release = resolve));
    const refresh = controller.refreshByHand(() => flow.getSnapshot().visit === null);
    await Bun.sleep(1);
    rows = after;
    release();
    for (let step = 0; step < steps; step++) await Promise.resolve();
    const atKey = controller.getSelectedRows().map((row) => row.commit.logicalId);
    const wasRefreshing = controller.isRefreshing();
    const pressed = flow.beginSources("rebase");
    await refresh;
    await pressed;
    const { phase, reason, sources } = flow.getSnapshot();
    return { atKey, wasRefreshing, phase, reason, sources };
  } finally {
    release();
    await flow.shutdown();
    await controller.close();
  }
}

const brokenRanges: [string, ExtensionVcsHistoryCommit[]][] = [
  ["lost its newest revision", stack(B, C, D)],
  ["lost one in the middle", stack(revision("A2", "A"), C, D)],
  ["lost its oldest revision", stack(revision("A2", "A"), revision("B2", "B"), D)],
  ["got one more in the middle", stack(revision("A2", "A"), revision("X"), B, C, D)],
];

for (const [name, after] of brokenRanges)
  for (const isUpward of [false, true])
    test(`Rebase refuses a range that ${name}, selected ${isUpward ? "upward" : "downward"}`, async () => {
      const result = await rebaseRangeTest(after, { isUpward });
      expect(result).toMatchObject({ phase: "result", reason: RANGE_CHANGED, sources: [] });
    });

test("Rebase takes what was selected at the key or nothing, wherever the refresh ends around it", async () => {
  let refreshingAtKey = 0;
  for (const [name, after] of brokenRanges)
    for (let steps = 0; steps <= 60; steps += 1) {
      const { atKey, wasRefreshing, sources } = await rebaseRangeTest(after, { steps });
      refreshingAtKey += Number(wasRefreshing);
      if (sources.length)
        expect({ name, steps, moved: sources.map((source) => source.logicalId) }).toEqual({
          name,
          steps,
          moved: atKey,
        });
    }
  // Both sides of the moment the new rows arrive were tried.
  expect(refreshingAtKey).toBeGreaterThan(brokenRanges.length);
  expect(refreshingAtKey).toBeLessThan(brokenRanges.length * 61);
});

test("Rebase takes the new versions of a rewritten range, and refuses one with a new divergent version", async () => {
  const rewritten = await rebaseRangeTest(
    stack(revision("A2", "A"), revision("B2", "B"), revision("C2", "C"), D),
  );
  expect(rewritten.sources.map((source) => source.revisionId)).toEqual(["A2", "B2", "C2"]);
  const divergent = await rebaseRangeTest(
    stack(revision("A2", "A"), revision("B2", "B", true), C, D),
  );
  expect(divergent).toMatchObject({ phase: "result", reason: RANGE_CHANGED, sources: [] });
});
