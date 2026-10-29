import { expect, test } from "bun:test";
import { HistoryMutationFlowController } from "./HistoryMutationFlowController";
import { createTestRevisionSourcePanelController } from "../../../../../test/helpers/revision-source-panel";
import { createTestPagedDestinationController } from "../../../../../test/helpers/revision-destination";
import type { ReactElement } from "react";
import type { RevisionDestinationPanelLayout } from "./RevisionDestinationPanel";
import { measureTextWidth } from "../lib/text";
import type { HistoryMutationRuntime } from "../history/types";
import type { KeyEvent } from "@opentui/core";
import type { ExtensionVcsHistoryCommit } from "../../extension-api/types";
import { resolveTheme } from "../themes";
import type {
  HistoryMutationFlow,
  HistoryMutationModal,
  HistoryMutationModalFrame,
} from "./mutationFlow";
import {
  openRevisionDestinationMode,
  revisionDestinationPanelRows,
  type RevisionDestinationHost,
  type RevisionDestinationState,
} from "./revisionDestination";

/** Supply a complete history row through the same private host contract as production. */
function createTestDestinationCommit(revisionId: string): ExtensionVcsHistoryCommit {
  return {
    revisionId,
    displayId: revisionId,
    logicalId: `${revisionId}-change`,
    subject: revisionId,
    parentRevisionIds: [],
    authorName: "Test",
    authoredAt: "2026-10-23T00:00:00Z",
    decorations: [],
  };
}
/** Retain a real modal object and control only the surrounding flow boundary. */
function createTestDestinationFlow() {
  const a = createTestDestinationCommit("A");
  const b = createTestDestinationCommit("B");
  let modal: HistoryMutationModal | null = null;
  const frame: HistoryMutationModalFrame = {
    terminalWidth: 80,
    terminalHeight: 18,
    theme: resolveTheme("github-dark-default", null),
    highlighted: b,
  };
  let highlightedId = frame.highlighted?.revisionId ?? null;
  let highlightGeneration = 0;
  const flow: HistoryMutationFlow = {
    resolveTargets: () => [a],
    start: () => {},
    openModal(next) {
      modal = next;
      next.attach?.({
        isCurrent: () => modal === next,
        enqueue: (action) => action(),
        readHighlight() {
          const id = frame.highlighted?.revisionId ?? null;
          if (id !== highlightedId) {
            highlightedId = id;
            highlightGeneration += 1;
          }
          return { commit: frame.highlighted, generation: highlightGeneration };
        },
      });
      return () => {
        if (modal === next) modal = null;
      };
    },
    highlight(commit) {
      const loaded = [a, b].find((row) => row.revisionId === commit.revisionId);
      if (!loaded) return false;
      frame.highlighted = loaded;
      return true;
    },
  };
  const key = (name: string, shift = false) =>
    ({ name: name.toLowerCase(), sequence: name, shift, eventType: "press" }) as KeyEvent;
  return {
    a,
    b,
    frame,
    flow,
    key,
    modal: () => {
      if (!modal) throw new Error("No active destination mode");
      return modal;
    },
    isOpen: () => modal !== null,
  };
}

test("private host receives complete commits and active placements; only the candidate is checked", () => {
  const f = createTestDestinationFlow();
  const calls: string[] = [];
  const chosen: unknown[] = [];
  const host: RevisionDestinationHost = {
    operationLabel: "move",
    availability: (commit, role, placement) => {
      calls.push(`${commit.revisionId}:${role}:${placement}`);
      return placement === "second"
        ? { kind: "eligible" }
        : { kind: "unavailable", reason: "Use second." };
    },
    placements: [
      { id: "first", label: "First", key: "o", hint: "First hint" },
      { id: "second", label: "Second", key: "B", hint: "Second hint" },
    ],
    onChoose: (...args) => chosen.push(args),
  };
  openRevisionDestinationMode(f.flow, host, { sources: [f.a] });
  expect(f.modal().statusLine?.(f.frame)).toBe("Use second.");
  f.modal().handleKey(f.key("Enter"), f.frame);
  expect(chosen).toHaveLength(0);
  f.modal().handleKey(f.key("B", true), f.frame);
  expect(f.modal().statusLine?.(f.frame)).not.toBe("Use second.");
  f.modal().handleKey(f.key("Enter"), f.frame);
  expect(chosen).toEqual([[[f.a], f.b, "second"]]);
  expect(calls.every((call) => call.startsWith("B:destination:"))).toBe(true);
});

test("host actions run before shifted-key pass-through and receive null or current candidate", () => {
  const f = createTestDestinationFlow();
  f.frame.highlighted = null;
  const states: RevisionDestinationState[] = [];
  const host: RevisionDestinationHost = {
    operationLabel: "move",
    availability: () => ({ kind: "eligible" }),
    actions: [{ id: "find", label: "Find", key: "F", run: (state) => states.push(state) }],
    onChoose: () => {},
  };
  openRevisionDestinationMode(f.flow, host, { sources: [f.a] });
  expect(f.modal().handleKey(f.key("F", true), f.frame)).toBe(true);
  f.frame.highlighted = f.b;
  f.modal().handleKey(f.key("F", true), f.frame);
  expect(states.map((state) => state.candidate)).toEqual([null, f.b]);
  expect(f.modal().handleKey(f.key("Down"), f.frame)).toBe(false);
});

test("an eligible found candidate outside loaded rows is choosable until history highlight moves", () => {
  const f = createTestDestinationFlow();
  const found = createTestDestinationCommit("outside");
  const choices: unknown[] = [];
  const host: RevisionDestinationHost = {
    operationLabel: "move",
    availability: () => ({ kind: "eligible" }),
    onChoose: (...args) => choices.push(args),
  };
  openRevisionDestinationMode(f.flow, host, { sources: [f.a], candidate: found });
  f.modal().render(f.frame);
  expect(f.modal().rowMark?.(f.b, f.frame)?.tags ?? []).toEqual([]);
  f.modal().handleKey(f.key("Enter"), f.frame);
  expect(choices).toEqual([[[f.a], found, undefined]]);
  openRevisionDestinationMode(f.flow, host, { sources: [f.a], candidate: found });
  f.modal().render(f.frame);
  f.frame.highlighted = f.a;
  expect(f.modal().statusLine?.(f.frame)).toBe(
    "This is the source. Pick another revision as the destination.",
  );
  f.frame.highlighted = f.b;
  f.modal().handleKey(f.key("Enter"), f.frame);
  expect(choices.at(-1)).toEqual([[f.a], f.b, undefined]);
});

test("panel row export matches mounted planner with placements, notes and narrow action reflow", () => {
  const f = createTestDestinationFlow();
  for (const placements of [
    undefined,
    [{ id: "one", label: "First", key: "o", hint: "First hint" }],
  ])
    for (const panelNote of [undefined, "A host note"]) {
      const host: RevisionDestinationHost = {
        operationLabel: "move",
        placements,
        panelNote,
        actions: [{ id: "find", label: "Find", key: "F", run: () => {} }],
        availability: () => ({ kind: "eligible" }),
        onChoose: () => {},
      };
      openRevisionDestinationMode(f.flow, host, { sources: [f.a] });
      expect(revisionDestinationPanelRows(host, f.frame)).toBe(
        3 + (placements ? 2 : 0) + (panelNote ? 1 : 0),
      );
      for (const terminalWidth of [80, 42, 28]) {
        const frame = { ...f.frame, terminalWidth };
        expect(f.modal().rows?.(frame)).toBe(revisionDestinationPanelRows(host, frame));
      }
    }
});

test("source candidates refuse locally and stale mode callbacks cannot choose over a replacement", () => {
  const f = createTestDestinationFlow();
  let calls = 0;
  const host: RevisionDestinationHost = {
    operationLabel: "move",
    availability: () => {
      calls++;
      return { kind: "eligible" };
    },
    onChoose: () => {
      throw new Error("Must not choose");
    },
  };
  openRevisionDestinationMode(f.flow, host, { sources: [f.a] });
  const old = f.modal();
  f.frame.highlighted = f.a;
  old.handleKey(f.key("Enter"), f.frame);
  expect(calls).toBe(0);
  const close = openRevisionDestinationMode(f.flow, host, { sources: [f.a] });
  f.frame.highlighted = f.b;
  old.handleKey(f.key("Enter"), f.frame);
  close();
  expect(f.isOpen()).toBe(false);
});

test("rendered long action and active placement labels fit their measured terminal cells", () => {
  const f = createTestDestinationFlow();
  const calls: string[] = [];
  const host: RevisionDestinationHost = {
    operationLabel: "move",
    availability: () => ({ kind: "eligible" }),
    actions: [
      {
        id: "find",
        label: "Find destination by revision",
        key: "F",
        run: () => calls.push("find"),
      },
    ],
    placements: [
      { id: "onto", label: "A very long placement name", key: "o" },
      { id: "after", label: "Another long placement", key: "A" },
    ],
    onChoose: () => calls.push("choose"),
  };
  openRevisionDestinationMode(f.flow, host, { sources: [f.a] });
  for (const terminalWidth of [80, 42, 28, 24]) {
    const frame = { ...f.frame, terminalWidth };
    const rendered = f.modal().render(frame) as ReactElement<{
      layout: RevisionDestinationPanelLayout;
    }>;
    const layout = rendered.props.layout;
    expect(layout.rows).toBe(f.modal().rows!(frame));
    for (const row of [...layout.actionRows, ...layout.placementRows]) {
      const cells = row.reduce(
        (sum, action) => sum + measureTextWidth(`${action.keyLabel} ${action.label}`) + 2,
        Math.max(0, row.length - 1) * 3,
      );
      expect(cells).toBeLessThanOrEqual(terminalWidth - 2);
    }
    layout.actionRows
      .flat()
      .find((action) => action.id === "find")!
      .run();
  }
  expect(calls).toEqual(["find", "find", "find", "find"]);
});

for (const ending of ["choose", "replace", "cancel"] as const)
  test(`destination Preview click waits for the delayed page and honors ${ending}`, async () => {
    let release!: () => void;
    const nextPage = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { controller, pageStarted } = await createTestPagedDestinationController(nextPage);
    const runtime: HistoryMutationRuntime = {
      availability: async () => ({
        kind: "supported",
        kinds: ["rebase"],
        providerVersion: "test",
      }),
      prepare: async () => ({ kind: "refused", reason: "Not used by this destination host" }),
      apply: async () => ({ kind: "not-run", reason: "cancelled" }),
      dispose: async () => {},
    };
    const flow = new HistoryMutationFlowController(controller, runtime);
    const calls: string[] = [];
    try {
      await flow.beginSources("rebase");
      flow.continueSources(flow.getSnapshot().visit!);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const source = controller.getSelectedRow()!.commit;
      await controller.select(1, 20);
      await pageStarted;
      const host: RevisionDestinationHost = {
        operationLabel: "move",
        availability: () => ({ kind: "eligible" }),
        actions: [
          {
            id: "find",
            label: "Find",
            key: "F",
            run: (state) => calls.push(state.candidate!.revisionId),
          },
        ],
        onChoose: (_sources, candidate) => calls.push(candidate.revisionId),
      };
      const close = openRevisionDestinationMode(flow, host, { sources: [source] });
      const navigation = controller.move(1, 20);
      const frame: HistoryMutationModalFrame = {
        terminalWidth: 80,
        terminalHeight: 24,
        theme: resolveTheme("github-dark-default", null),
        highlighted: controller.getSelectedRow()!.commit,
      };
      const rendered = flow.getSnapshot().modal!.render(frame) as ReactElement<{
        layout: RevisionDestinationPanelLayout;
      }>;
      rendered.props.layout.actionRows
        .flat()
        .find((action) => action.id === "choose")!
        .run();
      expect(calls).toEqual([]);
      if (ending === "replace") openRevisionDestinationMode(flow, host, { sources: [source] });
      if (ending === "cancel") close();
      release();
      await navigation;
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(calls).toEqual(ending === "choose" ? ["C"] : []);
    } finally {
      release();
      await flow.shutdown();
      await controller.close();
    }
  });

test("placement replacement closes through the current real flow and restores first invocation focus", async () => {
  const controller = await createTestRevisionSourcePanelController();
  const runtime: HistoryMutationRuntime = {
    availability: async () => ({ kind: "supported", kinds: ["rebase"], providerVersion: "test" }),
    prepare: async () => ({ kind: "refused", reason: "Not used by this cancellation case" }),
    apply: async () => ({ kind: "not-run", reason: "cancelled" }),
    dispose: async () => {},
  };
  const flow = new HistoryMutationFlowController(controller, runtime);
  try {
    expect(await flow.beginSources("rebase")).toBe(true);
    flow.continueSources(flow.getSnapshot().visit!);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await controller.select(1, 20);
    const source = controller.getSnapshot().rows[0]!.commit;
    const host: RevisionDestinationHost = {
      operationLabel: "move",
      availability: () => ({ kind: "eligible" }),
      placements: [
        { id: "first", label: "First", key: "o" },
        { id: "second", label: "Second", key: "B" },
      ],
      onChoose: () => {
        throw new Error("Cancel must not choose");
      },
    };
    openRevisionDestinationMode(flow, host, { sources: [source] });
    const frame = (): HistoryMutationModalFrame => ({
      terminalWidth: 80,
      terminalHeight: 24,
      theme: resolveTheme("github-dark-default", null),
      highlighted: controller.getSelectedRow()?.commit ?? null,
    });
    flow
      .getSnapshot()
      .modal!.handleKey(
        { name: "b", sequence: "B", shift: true, eventType: "press" } as KeyEvent,
        frame(),
      );
    flow
      .getSnapshot()
      .modal!.handleKey(
        { name: "escape", sequence: "\u001b", eventType: "press" } as KeyEvent,
        frame(),
      );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(flow.getSnapshot().visit).toBeNull();
    expect(flow.getSnapshot().modal).toBeNull();
    expect(controller.getSelectedRow()?.commit.revisionId).toBe(source.revisionId);
  } finally {
    await flow.shutdown();
    await controller.close();
  }
});
