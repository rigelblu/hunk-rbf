import { expect, test } from "bun:test";
import { createTestRevisionSourcePanelController } from "../../../../../test/helpers/revision-source-panel";
import type { ExtensionVcsHistoryCommit } from "../../extension-api/types";
import { HistoryMutationFlowController } from "./HistoryMutationFlowController";

type Operation = "create" | "rebase" | "squash";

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
    automatic = false,
    cancelled = false,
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
  const flow = new HistoryMutationFlowController(
    controller,
    {
      availability: async () => ({
        kind: "supported",
        kinds: ["squash", "rebase", "create"],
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
    if (marked) await controller.queueRevisionSelection();
    gate = new Promise((resolve) => (release = resolve));
    const refresh = automatic
      ? controller.refreshAfterMutation(() => !flow.isAdmitting(), [], undefined, "keep-notice")
      : controller.refreshByHand(() => flow.getSnapshot().visit === null);
    await Bun.sleep(5);
    const pressed = flow.beginSources(operation, "direct");
    await Bun.sleep(5);
    expect(flow.isAdmitting()).toBe(true);
    if (cancelled) flow.cancelAdmission();
    rows = after;
    release();
    await refresh;
    const opened = await pressed;
    await Bun.sleep(10);
    return {
      opened,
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

for (const operation of ["create", "rebase", "squash"] as const) {
  test(`${operation} never moves to another revision when a refresh takes its own away`, async () => {
    for (const after of [GONE, DIVERGENT]) {
      const result = await pressDuringRefresh(operation, after);
      expect(result.opened).toBe(false);
      expect(result.requests).toBe("[]");
      expect(result.notice).toContain("The highlighted revision changed");
      expect(result.isAdmitting).toBe(false);
    }
  });

  test(`${operation} never moves to another divergent version of its revision`, async () => {
    for (const { before, after } of SIBLINGS) {
      const result = await pressDuringRefresh(operation, after, { before });
      expect(result.opened).toBe(false);
      expect(result.requests).toBe("[]");
    }
  });

  test(`${operation} acts on the newest version of its revision after a refresh`, async () => {
    const result = await pressDuringRefresh(operation, REWRITTEN);
    if (operation === "create") expect(result.requests).toContain('"C1"');
    else expect(result.sources).toEqual(["C1"]);
    expect(result.requests).not.toContain('"A"');
  });

  test(`${operation} keeps the rows it was pressed on when an automatic refresh waits`, async () => {
    const result = await pressDuringRefresh(operation, GONE, { automatic: true });
    if (operation === "create") expect(result.requests).toContain('"C"');
    else expect(result.sources).toEqual(["C"]);
    expect(result.markStatus).toBe("ready");
  });

  test(`${operation} refuses a marked revision that is gone, and Esc takes the key back`, async () => {
    const marked = await pressDuringRefresh(operation, GONE, { marked: true });
    expect(marked.requests).toBe("[]");
    const cancelled = await pressDuringRefresh(operation, REWRITTEN, { cancelled: true });
    expect(cancelled).toMatchObject({
      opened: false,
      sources: [],
      requests: "[]",
      isAdmitting: false,
    });
  });
}
