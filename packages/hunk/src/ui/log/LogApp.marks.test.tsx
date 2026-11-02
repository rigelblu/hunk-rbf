import type { HistoryQueryTarget } from "../../core/history/queryReplacement";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatKeyChord } from "../lib/keymap";
import { createTestCleanSquashResult } from "../../../../../test/helpers/mutation-result";
import { expect, test } from "bun:test";
import {
  MouseButton,
  TextAttributes,
  type KeyEvent,
  type Renderable,
  type MouseEvent as TuiMouseEvent,
} from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { capturedTestColorToHex } from "../../../../../test/helpers/test-color-helpers";
import { contrastRatio } from "../lib/color";
import { createTestExtensionSession } from "../../../../../test/helpers/extension-session";
import { persistedViewPreferencesFromOptions } from "../../core/run/config";
import { createInteractiveSessionInitialization } from "../../core/session/initialization";
import type {
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationResult,
  ExtensionVcsHistoryCommit,
} from "../../extension-api/types";
import type { InteractiveHistoryRuntime } from "../history/types";
import { ThemeController } from "../theme/controller";
import { LogApp, type LogAppOutcome } from "./LogApp";
import { LogController } from "./controller";
import type { HistoryMutationModalFrame } from "./mutationFlow";
import { HistoryMutationFlowController } from "./HistoryMutationFlowController";
import { squashDockLayout } from "./HistoryOperationView";
import { resolveTheme } from "../themes";
import { openRevisionDestinationMode, type RevisionDestinationHost } from "./revisionDestination";

/** Settle controller input, React commits and terminal geometry after a gesture. */
async function flushTestFrame(setup: Awaited<ReturnType<typeof testRender>>) {
  await act(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await setup.renderOnce();
    await Bun.sleep(0);
    await setup.renderOnce();
  });
  return setup.captureCharFrame();
}
/** Mount the actual production log/operation UI while replacing only its provider boundary. */
async function createTestOperationHistory(
  width = 80,
  height = 24,
  count = 12,
  immutableDestination = false,
  subjectLength = 0,
  options: {
    color?: boolean;
    destinationLookup?: InteractiveHistoryRuntime["destinationLookup"];
    editableQuery?: boolean;
    boundedScope?: boolean;
    sourceRef?: string;
    sourceSubject?: string;
    sourceIndex?: number;
    sourceRevisionId?: string;
    divergentSource?: boolean;
    summaryMarkers?: boolean;
    sourceGraph?: string;
    keybindings?: InteractiveHistoryRuntime["keybindings"];
    theme?: "nord" | "github-light-default";
    autoRefresh?: boolean;
    commits?: ExtensionVcsHistoryCommit[];
    graph?: boolean;
    watch?: Pick<InteractiveHistoryRuntime, "historyWatchPlan" | "historyWatchSignature">;
  } = {},
) {
  const sourceIndex = options.sourceIndex ?? 0;
  let refreshFailure = false;
  let historyReadCount = 0;
  let commits: ExtensionVcsHistoryCommit[] =
    options.commits ??
    Array.from({ length: count }, (_, index) => ({
      revisionId:
        index === sourceIndex && options.sourceRevisionId
          ? options.sourceRevisionId
          : `${String(index + 1).repeat(8)}${"a".repeat(32)}`,
      displayId: options.divergentSource && index < 2 ? "sameid00" : String(index + 1).repeat(8),
      logicalId: `change-${options.divergentSource && index === 1 ? 0 : index}`,
      isImmutable: immutableDestination && index === 1,
      ...(options.summaryMarkers && index === sourceIndex
        ? { isEmpty: true, isDivergent: false, displayId: String(sourceIndex + 1).repeat(8) }
        : {}),
      ...(index === sourceIndex && options.sourceGraph
        ? {
            nativeGraph: {
              body: [options.sourceGraph, options.sourceGraph, options.sourceGraph] as [
                string,
                string,
                string,
              ],
              after: [],
            },
          }
        : {}),
      parentRevisionIds: [],
      subject:
        (index === sourceIndex || (options.divergentSource && index === 1)) &&
        options.sourceSubject !== undefined
          ? options.sourceSubject
          : `History subject ${index}${" long description".repeat(subjectLength)}`,
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations:
        index === sourceIndex && options.sourceRef
          ? [{ kind: "ref" as const, label: options.sourceRef }]
          : [],
    }));
  const originalIds = commits.map((commit) => commit.revisionId);
  const makeSource = () => {
    const entries = [...commits];
    return {
      ...(options.sourceGraph ? { graphStyle: "native" as const } : {}),
      ...(options.editableQuery ? { expression: "all()" } : {}),
      ...(options.boundedScope
        ? { scope: { kind: "bounded" as const, boundaryRevisionId: "boundary" } }
        : {}),
      read: async () => {
        historyReadCount++;
        return { commits: entries, done: true };
      },
      close: async () => {},
    };
  };
  const preferences = persistedViewPreferencesFromOptions({
    historyGraph: options.sourceGraph ? true : undefined,
  });
  const outcomes: LogAppOutcome[] = [];
  const applied: string[] = [];
  const prepared = (request: ExtensionVcsMutationRequest): ExtensionVcsMutationPrepared => ({
    handleId: "test-preview",
    request,
    facts: {
      providerVersion: "test",
      operationId: "observed",
      files: { kind: "clean" },
      revisions: commits.slice(0, 2).map((commit) => ({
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
      })),
    },
    projection: { headline: "Test provider preview", named: [], notes: [], warnings: [] },
    isInteractive: false,
  });
  const runtime: InteractiveHistoryRuntime = {
    input: {
      kind: "history",
      color: "never",
      format: "compact",
      ascii: false,
      static: false,
      extensionsEnabled: false,
      extensionPaths: [],
    },
    source: makeSource(),
    initialGraphView: options.graph ?? Boolean(options.sourceGraph),
    providerId: "test",
    providerName: "Test",
    repoRoot: "test-repo",
    notices: [],
    customThemes: [],
    keybindings: options.keybindings ?? {},
    initialViewPreferences: preferences,
    promptSaveViewPreferences: false,
    extensionSession: createTestExtensionSession(),
    initialization: createInteractiveSessionInitialization({
      theme: {},
      viewPreferences: preferences,
    }),
    planReview: async (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
    reopenSource: async () => {
      if (refreshFailure) throw new Error("Test refresh failure");
      return makeSource();
    },
    close: async () => {},
    ...options.watch,
    ...(options.editableQuery
      ? {
          queryReplacement: {
            open: async (target: HistoryQueryTarget) => ({
              ...makeSource(),
              expression: target.kind === "expression" ? target.expression : "all()",
            }),
            accept: async () => {},
          },
        }
      : {}),
    destinationLookup: options.destinationLookup,
    mutations: {
      availability: async () => ({
        kind: "supported",
        providerVersion: "test",
        kinds: ["squash", "rebase"],
      }),
      prepare: async (request) => ({ kind: "ready", prepared: prepared(request) }),
      apply: async (handle) => {
        applied.push(handle);
        return { kind: "not-run", reason: "start-failed", text: "Test process did not start" };
      },
      dispose: async () => {},
    },
  };
  const controller = new LogController(runtime);
  await controller.loadMore();
  const flow = new HistoryMutationFlowController(
    controller,
    runtime.mutations,
    () => true,
    runtime.destinationLookup,
  );
  const setup = await testRender(
    <LogApp
      controller={controller}
      runtime={runtime}
      mutationFlow={flow}
      onOutcome={(outcome) => {
        outcomes.push(outcome);
        if (outcome.kind === "open-review" && outcome.inspectionToken)
          flow.finishInspection(outcome.inspectionToken);
      }}
      sessionViewPreferences={preferences}
      autoRefreshEnabled={options.autoRefresh ?? false}
      onAutoRefreshEnabledChange={() => {}}
      refreshOnMountGeneration={0}
      themeController={new ThemeController({ initialTheme: options.theme ?? "nord" })}
      useColor={options.color ?? false}
    />,
    { width, height, exitOnCtrlC: false },
  );
  const copied: string[] = [];
  setup.renderer.isOsc52Supported = () => true;
  setup.renderer.copyToClipboardOSC52 = (text) => {
    copied.push(text);
    return true;
  };
  const key = async (name: string) => {
    await act(async () => {
      const bytes: Record<string, string> = {
        enter: "\r",
        escape: "\x1b",
        space: " ",
        down: "\x1b[B",
        up: "\x1b[A",
        right: "\x1b[C",
        left: "\x1b[D",
        f10: "\x1b[21~",
        end: "\x1b[F",
        home: "\x1b[H",
        pagedown: "\x1b[6~",
        pageup: "\x1b[5~",
        "shift+down": "\x1b[1;2B",
      };
      setup.mockInput.pressKey(bytes[name] ?? name);
      if (name === "escape") await Bun.sleep(35);
    });
    return flushTestFrame(setup);
  };
  const click = async (text: string, x?: number, button = MouseButton.LEFT) => {
    const lines = (await flushTestFrame(setup)).split("\n");
    const y = lines.findIndex((line) => line.includes(text));
    if (y < 0) throw new Error(`Missing ${text}:\n${lines.join("\n")}`);
    await act(async () => {
      await setup.mockMouse.click(
        x ?? lines[y]!.indexOf(text),
        y,
        button as Parameters<typeof setup.mockMouse.click>[2],
      );
    });
    return flushTestFrame(setup);
  };
  /** Reach clipped menu entries with the same wheel input available to a pointer user. */
  const clickMenuItem = async (text: string) => {
    for (let i = 0; i < 20 && !(await flushTestFrame(setup)).includes(text); i++) {
      await act(async () => {
        await setup.mockMouse.scroll(4, 3, "down");
        // Let the native mouse-hover frame following the wheel event reach React before the next gesture.
        await Bun.sleep(25);
      });
    }
    return click(text);
  };
  await flushTestFrame(setup);
  return {
    setup,
    controller,
    flow,
    runtime,
    originalIds,
    outcomes,
    copied,
    applied,
    historyReadCount: () => historyReadCount,
    key,
    click,
    clickMenuItem,
    frame: () => flushTestFrame(setup),
    removeHistory: () => {
      commits = [];
    },
    reverseHistory: () => {
      commits = [...commits].reverse();
    },
    markSourceDivergent: () => {
      commits = commits.map((commit, index) =>
        index === sourceIndex
          ? { ...commit, isDivergent: true, displayId: `${String(sourceIndex + 1).repeat(8)}/0` }
          : commit,
      );
    },
    failRefresh: () => {
      refreshFailure = true;
    },
    recoverRefresh: () => {
      refreshFailure = false;
    },
    close: async () => {
      await act(async () => {
        await flow.shutdown();
        await controller.close();
        setup.renderer.destroy();
      });
      await runtime.extensionSession.shutdown();
    },
  };
}

/** Model the accepted destination fixture with a second head, merge and hidden trunk parents. */
function createTestDestinationModeHistory(): ExtensionVcsHistoryCommit[] {
  const parents = [[2], [5], [3, 4], [5], [5], [6], [7], [8], [9]];
  return parents.map((indices, index) => ({
    revisionId: `mode-${index}`,
    logicalId: `mode-change-${index}`,
    displayId: `mode${index}`,
    subject: `Mode subject ${index}`,
    parentRevisionIds: indices.map((parent) => `mode-${parent}`),
    ...(index === 8 ? { graphCutoffParentRevisionIds: ["mode-9"] } : {}),
    authorName: "Test",
    authoredAt: "2026-10-14T00:00:00Z",
    decorations: index === 8 ? [{ kind: "ref", label: "main" }] : [],
    isImmutable: index === 8,
  }));
}

/** Use host-owned candidate rules and two placements without dispatching a repository command. */
function createTestDestinationModeHost(): RevisionDestinationHost {
  return {
    operationLabel: "move",
    placements: [
      { id: "first", key: "o", label: "First", hint: "Hint one." },
      { id: "second", key: "A", label: "Second", hint: "Hint two." },
    ],
    availability: (commit, _role, placement) =>
      commit.isImmutable && placement === "second"
        ? { kind: "unavailable", reason: "Not here." }
        : { kind: "eligible" },
    onChoose: () => {},
  };
}

for (const { width, height, graph, trunk, expected } of [
  { width: 80, height: 18, graph: true, trunk: false, expected: 4 },
  { width: 80, height: 18, graph: true, trunk: true, expected: 1 },
  { width: 120, height: 32, graph: true, trunk: false, expected: 8 },
  { width: 80, height: 14, graph: true, trunk: false, expected: 2 },
  { width: 80, height: 18, graph: false, trunk: false, expected: 4 },
]) {
  test(`private destination mode fits ${expected} complete revisions at ${width}x${height}, graph ${graph}, trunk ${trunk}`, async () => {
    const commits = createTestDestinationModeHistory();
    const f = await createTestOperationHistory(width, height, 9, false, 0, { commits, graph });
    try {
      const host = createTestDestinationModeHost();
      await act(async () => {
        await f.flow.beginSources("rebase");
        openRevisionDestinationMode(f.flow, host, {
          sources: [commits[0]!],
          candidate: commits[trunk ? 8 : 1]!,
          initialPlacementId: trunk ? "second" : "first",
        });
      });
      const frame = await f.frame();
      expect(frame).toContain("Choose move destination");
      expect(frame).toContain(trunk ? "Not here." : "Hint one.");
      const history = frame.split("Choose move destination")[0]!;
      expect(history.match(/Mode subject \d+/g) ?? [], frame).toHaveLength(expected);
      expect(
        f.flow.getSnapshot().modal?.rows?.({
          terminalWidth: width,
          terminalHeight: height,
          theme: resolveTheme("nord", null),
          highlighted: f.controller.getSelectedRow()?.commit ?? null,
        }),
      ).toBe(5);
    } finally {
      await f.close();
    }
  });
}

test("private destination mode highlights loaded choices, replaces found choices on Down and swaps equal-height steps", async () => {
  const commits = createTestDestinationModeHistory();
  const f = await createTestOperationHistory(80, 24, 9, false, 0, { commits });
  try {
    const host = createTestDestinationModeHost();
    await act(async () => {
      await f.flow.beginSources("rebase");
      openRevisionDestinationMode(f.flow, host, { sources: [commits[0]!], candidate: commits[2]! });
    });
    let frame = await f.frame();
    expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("mode-2");
    expect(frame).toMatch(/\[destination\] Mode subject 2/);
    const positions = () =>
      frame
        .split("Choose move destination")[0]!
        .split("\n")
        .flatMap((line, y) =>
          line.includes("Mode subject") ? [[line.match(/Mode subject \d+/)![0], y]] : [],
        );
    const before = positions();
    const top = f.controller.getSnapshot().top;
    await act(async () =>
      f.flow.openModal({
        presentation: "docked",
        rows: () => 5,
        render: () => (
          <box style={{ height: 5 }}>
            <text>Find destination test step</text>
          </box>
        ),
        handleKey: () => false,
      }),
    );
    frame = await f.frame();
    expect(positions()).toEqual(before);
    expect(f.controller.getSnapshot().top).toBe(top);
    await act(async () =>
      openRevisionDestinationMode(f.flow, host, {
        sources: [commits[0]!],
        candidate: {
          ...commits[1]!,
          revisionId: "outside",
          displayId: "outside",
          subject: "Found outside",
        },
      }),
    );
    frame = await f.frame();
    expect(frame).toContain("not in view");
    expect(frame).not.toMatch(/\[destination\] Mode subject/);
    frame = await f.key("down");
    expect(frame).not.toContain("not in view");
    expect(frame).toMatch(/\[destination\] Mode subject 3/);
    await f.key("escape");
    expect(f.controller.getSelectedRow()?.commit.revisionId).toBe("mode-0");
  } finally {
    await f.close();
  }
});

const destinationBurstTestKeys = [["\x1b[B"], ["\x1b[B", "\x1b[A"]];
for (const directions of destinationBurstTestKeys)
  test(`private destination captures focus before a batched Find/navigation/Enter (${directions.length} moves)`, async () => {
    const commits = createTestDestinationModeHistory();
    const f = await createTestOperationHistory(80, 24, 9, false, 0, { commits });
    const choices: string[] = [];
    const host: RevisionDestinationHost = {
      ...createTestDestinationModeHost(),
      actions: [
        {
          id: "find",
          key: "F",
          label: "Find",
          run() {
            openRevisionDestinationMode(f.flow, host, {
              sources: [commits[0]!],
              candidate: { ...commits[1]!, revisionId: "outside", subject: "Found outside" },
            });
          },
        },
      ],
      onChoose(_sources, destination) {
        choices.push(destination.revisionId);
      },
    };
    try {
      await act(async () => {
        await f.flow.beginSources("rebase");
        openRevisionDestinationMode(f.flow, host, {
          sources: [commits[0]!],
          candidate: commits[1]!,
        });
      });
      await f.frame();
      await act(async () => {
        f.setup.mockInput.pressKey("F");
        for (const key of directions) f.setup.mockInput.pressKey(key);
        f.setup.mockInput.pressKey("\r");
      });
      const frame = await f.frame();
      const expected = directions.length === 1 ? "mode-2" : "mode-1";
      expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(expected);
      expect(choices, frame).toEqual([expected]);
    } finally {
      await f.close();
    }
  });

for (const clickedRows of [[2], [2, 1]])
  test(`private destination follows batched mouse selection before a found-candidate frame (${clickedRows.length} clicks)`, async () => {
    const commits = createTestDestinationModeHistory();
    const f = await createTestOperationHistory(80, 24, 9, false, 0, { commits });
    const choices: string[] = [];
    const host: RevisionDestinationHost = {
      ...createTestDestinationModeHost(),
      actions: [
        {
          id: "find",
          key: "F",
          label: "Find",
          run() {
            openRevisionDestinationMode(f.flow, host, {
              sources: [commits[0]!],
              candidate: { ...commits[1]!, revisionId: "outside", subject: "Found outside" },
            });
          },
        },
      ],
      onChoose(_sources, destination) {
        choices.push(destination.revisionId);
      },
    };
    try {
      await act(async () => {
        await f.flow.beginSources("rebase");
        openRevisionDestinationMode(f.flow, host, {
          sources: [commits[0]!],
          candidate: commits[1]!,
        });
      });
      const lines = (await f.frame()).split("\n");
      await act(async () => {
        f.setup.mockInput.pressKey("F");
        const delivered: Promise<void>[] = [];
        for (const index of clickedRows) {
          const subject = `Mode subject ${index}`;
          const y = lines.findIndex((line) => line.includes(subject));
          const x = lines[y]!.indexOf(subject);
          delivered.push(f.setup.mockMouse.emitMouseEvent("down", x, y));
          delivered.push(f.setup.mockMouse.emitMouseEvent("up", x, y));
        }
        f.setup.mockInput.pressKey("\r");
        await Promise.all(delivered);
      });
      const expected = `mode-${clickedRows.at(-1)}`;
      expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(expected);
      expect(choices, await f.frame()).toEqual([expected]);
    } finally {
      await f.close();
    }
  });

test("private destination follows controller focus moves away and back", async () => {
  const commits = createTestDestinationModeHistory();
  const f = await createTestOperationHistory(80, 24, 9, false, 0, { commits });
  const choices: string[] = [];
  const host: RevisionDestinationHost = {
    ...createTestDestinationModeHost(),
    onChoose(_sources, destination) {
      choices.push(destination.revisionId);
    },
  };
  try {
    await act(async () => {
      await f.flow.beginSources("rebase");
      await f.controller.select(1, 20);
      openRevisionDestinationMode(f.flow, host, {
        sources: [commits[0]!],
        candidate: { ...commits[1]!, revisionId: "outside", subject: "Found outside" },
      });
      // Select through the same controller authority as mouse row callbacks without painting.
      await f.controller.select(2, 20);
      await f.controller.select(1, 20);
      f.setup.mockInput.pressKey("\r");
    });
    expect(choices, await f.frame()).toEqual(["mode-1"]);
  } finally {
    await f.close();
  }
});

test("owner cancellation prevents retained destination actions from starting old requests in a newer visit", async () => {
  const commits = createTestDestinationModeHistory();
  const f = await createTestOperationHistory(80, 24, 9, false, 0, { commits });
  const choices: string[] = [];
  const host: RevisionDestinationHost = {
    ...createTestDestinationModeHost(),
    onChoose(_sources, destination) {
      choices.push(destination.revisionId);
    },
  };
  try {
    await act(async () => {
      await f.flow.beginSources("rebase");
      openRevisionDestinationMode(f.flow, host, { sources: [commits[0]!], candidate: commits[1]! });
    });
    await f.frame();
    const operation = f.flow.getSnapshot();
    const frame = {
      terminalWidth: 80,
      terminalHeight: 24,
      theme: resolveTheme("nord", null),
      highlighted: f.controller.getSelectedRow()?.commit ?? null,
    };
    const panel = operation.modal!.render(frame) as {
      props: { layout: { actionRows: { id: string; run: () => void }[][] } };
    };
    const staleChoose = panel.props.layout.actionRows
      .flat()
      .find((action) => action.id === "choose")!.run;
    await act(async () => {
      operation.modal!.handleKey({ name: "c", ctrl: true, eventType: "press" } as KeyEvent, frame);
      await f.flow.cancelVisit(operation.visit!);
      await f.controller.select(2, 20);
      await f.flow.beginSources("rebase");
      staleChoose();
    });
    expect(choices, await f.frame()).toEqual([]);
    expect(f.flow.sourceState().targets).toMatchObject({ revisionIds: ["mode-2"] });
    expect(f.applied).toEqual([]);
  } finally {
    await f.close();
  }
});

for (const width of [80, 120])
  test(`compact Find keeps header actions and scrolls every match at ${width} columns`, async () => {
    const f = await createTestOperationHistory(width, 18, 12, false, 0, {
      destinationLookup: {
        expressions: () => ({ names: "names" }),
        query: {
          open: async () => ({
            read: async () => ({
              commits: [
                "First",
                "Second",
                "Third",
                "Fourth",
                "Fifth",
                "Sixth",
                "Seventh",
                "Last",
              ].map((name) => ({
                revisionId: name,
                displayId: name,
                subject: `${name} target`,
                parentRevisionIds: [],
                authorName: "Test",
                authoredAt: "2026-10-27T00:00:00Z",
                decorations: [],
              })),
              done: true,
            }),
            close: async () => {},
          }),
          accept: async () => {
            throw new Error("Find must not accept a query");
          },
        },
      },
    });
    try {
      await f.key("R");
      await f.key("enter");
      await f.key("F");
      await f.key("tests");
      await f.key("enter");
      let frame = await f.frame();
      expect(frame, frame).toContain("First target");
      expect(frame, frame).toContain("Second target");
      expect(frame).not.toContain("Last target");
      for (let i = 0; i < 7; i++) await f.key("down");
      frame = await f.frame();
      expect(frame).toContain("Last target");
      expect(f.flow.getSnapshot().find?.selected).toBe(7);
      expect(f.applied).toHaveLength(0);
      expect(
        frame.split("\n").find((line) => line.includes("Find rebase destination")),
        frame,
      ).toContain("Enter Choose");
    } finally {
      await f.close();
    }
  });

test("Find labels a bookmarked ID match and choosing it previews the loaded exact row without applying", async () => {
  const id = "22222222" + "a".repeat(32);
  const f = await createTestOperationHistory(80, 18, 12, false, 0, {
    destinationLookup: {
      expressions: () => ({ names: "names", id: "id" }),
      query: {
        open: async (target) => ({
          read: async () => ({
            commits:
              target.kind === "expression" && target.expression === "id"
                ? [
                    {
                      revisionId: id,
                      displayId: "22222222",
                      subject: "Bookmarked loaded match",
                      parentRevisionIds: [],
                      authorName: "Test",
                      authoredAt: "2026-10-27T00:00:00Z",
                      decorations: [{ kind: "ref" as const, label: "tests/loaded" }],
                    },
                  ]
                : [],
            done: true,
          }),
          close: async () => {},
        }),
        accept: async () => {
          throw new Error("Find must not accept a query");
        },
      },
    },
  });
  try {
    const query = f.controller.getSnapshot().query;
    await f.key("R");
    await f.key("enter");
    await f.key("F");
    await f.key("22222222");
    await f.key("enter");
    const frame = await f.frame();
    expect(frame, frame).toContain("by id");
    expect(frame, frame).toContain("tests/loaded");
    await f.click("Bookmarked loaded match");
    expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(id);
    expect(f.flow.getSnapshot().foundDestination).toBeNull();
    expect(f.flow.getSnapshot().sources[0]?.revisionId).toBe(f.originalIds[0]!);
    expect(f.controller.getSnapshot().query).toBe(query);
    expect(f.flow.getSnapshot().prepared?.request).toMatchObject({
      kind: "rebase",
      destination: { revisionId: id },
    });
    expect(await f.frame()).toContain("Enter Rebase");
    expect(f.applied).toEqual([]);
  } finally {
    await f.close();
  }
});

test("Abandon shortcut captures the highlight without marks and respects prompt ownership and rebinding", async () => {
  const f = await createTestOperationHistory(80, 24, 3, false, 0, {
    editableQuery: true,
    keybindings: { "hunk.history.abandon": "z" },
  });
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      providerVersion: "test",
      kinds: ["abandon"],
    });
    await f.key("a");
    expect(f.flow.getSnapshot().visit).toBeNull();
    await f.key("/");
    await f.key("z");
    expect(f.flow.getSnapshot().visit).toBeNull();
    await f.key("escape");
    await f.key("escape");
    await f.key("L");
    await f.key("z");
    expect(f.flow.getSnapshot().visit).toBeNull();
    await f.key("escape");
    await f.key("z");
    expect(f.flow.getSnapshot().phase).toBe("confirmation");
    expect(f.flow.getSnapshot().prepared?.request).toEqual({
      kind: "abandon",
      sources: [{ revisionId: f.originalIds[0]!, logicalId: "change-0" }],
    });
    expect(f.controller.getSnapshot().marks).toHaveLength(0);
    const attempt = f.flow.getSnapshot().attempt;
    await f.key("z");
    expect(f.flow.getSnapshot().attempt).toBe(attempt);
    expect(f.applied).toEqual([]);
  } finally {
    await f.close();
  }
});

for (const [width, height] of [
  [80, 24],
  [120, 30],
  [32, 12],
] as const)
  for (const color of [false, true])
    test(`Abandon preview strikes only captured exact content and restores it on cancel at ${width} color=${color}`, async () => {
      const f = await createTestOperationHistory(width, height, 3, false, 0, {
        color,
        divergentSource: true,
        sourceSubject: "Shared source title",
        sourceRef: "preview-ref",
      });
      const struck = () =>
        f.setup
          .captureSpans()
          .lines.flatMap((line) => line.spans)
          .filter((span) => span.attributes & TextAttributes.STRIKETHROUGH);
      try {
        f.runtime.mutations!.availability = async () => ({
          kind: "supported",
          providerVersion: "test",
          kinds: ["abandon"],
        });
        // Default entry needs no m; the second entry proves a mark overrides another highlight.
        await f.key("a");
        expect(f.flow.getSnapshot().phase).toBe("confirmation");
        expect(f.controller.getSnapshot().marks).toHaveLength(0);
        expect(f.flow.getSnapshot().sources[0]?.revisionId).toBe(f.originalIds[0]);
        await f.key("escape");
        expect(struck()).toHaveLength(0);
        await f.key("m");
        await f.key("down");
        await f.key("a");
        const prepared = f.flow.getSnapshot().prepared;
        expect(prepared?.request).toEqual({
          kind: "abandon",
          sources: [{ revisionId: f.originalIds[0]!, logicalId: "change-0" }],
        });
        expect(f.controller.getSnapshot().selected).toBe(1);
        await f.key("home");
        const content = struck()
          .map((span) => span.text)
          .join("");
        expect(content).toContain("sameid00");
        expect(content).toContain("preview-ref");
        if (width >= 80) {
          expect(content).toContain("Shared source title");
          expect(content).toContain("Test");
        }
        expect(content).not.toMatch(/Abandon|Enter|Esc|⧉|[│○@]/u);
        // Both siblings share logical/display identity; exactly one visible ID is struck.
        expect(struck().filter((span) => span.text.includes("sameid00"))).toHaveLength(1);
        const spans = f.setup.captureSpans().lines.flatMap((line) => line.spans);
        expect(
          spans.some(
            (span) =>
              span.text.includes("Abandon") && !(span.attributes & TextAttributes.STRIKETHROUGH),
          ),
        ).toBe(true);
        if (width >= 80)
          expect(
            spans.filter(
              (span) =>
                span.text.includes("sameid00") && !(span.attributes & TextAttributes.STRIKETHROUGH),
            ).length,
          ).toBeGreaterThanOrEqual(2);
        await f.key("down");
        expect(f.flow.getSnapshot().prepared).toBe(prepared);
        expect(await f.frame()).toContain("Abandon · sameid00 / 11111111");
        await f.key("a");
        expect(f.flow.getSnapshot().prepared).toBe(prepared);
        expect(f.applied).toEqual([]);
        await f.key("escape");
        expect(struck()).toHaveLength(0);
        expect(f.controller.getSnapshot().marks).toHaveLength(1);
      } finally {
        await f.close();
      }
    });

test("Abandon preview spans preparing, running and interruption but clears after settlement and late cancellation", async () => {
  const f = await createTestOperationHistory(80, 24, 3);
  let releasePrepare!: () => void;
  let releaseApply!: () => void;
  let releaseLate!: () => void;
  const prepareGate = new Promise<void>((resolve) => {
    releasePrepare = resolve;
  });
  const applyGate = new Promise<void>((resolve) => {
    releaseApply = resolve;
  });
  const lateGate = new Promise<void>((resolve) => {
    releaseLate = resolve;
  });
  const struck = () =>
    f.setup
      .captureSpans()
      .lines.some((line) =>
        line.spans.some((span) => span.attributes & TextAttributes.STRIKETHROUGH),
      );
  const prepare = f.runtime.mutations!.prepare;
  const apply = f.runtime.mutations!.apply;
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      providerVersion: "test",
      kinds: ["abandon"],
    });
    f.runtime.mutations!.prepare = async (request, signal) => {
      await prepareGate;
      return prepare(request, signal);
    };
    await f.key("a");
    expect(f.flow.getSnapshot().phase).toBe("preparing");
    expect(struck()).toBe(true);
    await f.key("enter");
    expect(f.applied).toEqual([]);
    await act(async () => {
      releasePrepare();
    });
    await f.frame();
    expect(f.flow.getSnapshot().phase).toBe("confirmation");
    f.runtime.mutations!.apply = async (handle, signal) => {
      await applyGate;
      return apply(handle, signal);
    };
    let running!: Promise<void>;
    await act(async () => {
      const s = f.flow.getSnapshot();
      running = f.flow.apply(s.visit!, s.attempt)!;
    });
    await f.frame();
    expect(f.flow.getSnapshot().phase).toBe("applying");
    expect(struck()).toBe(true);
    await f.key("\x03");
    expect(await f.frame()).toContain("Interrupting action…");
    expect(struck()).toBe(true);
    await act(async () => {
      releaseApply();
      await running;
    });
    await f.frame();
    expect(struck()).toBe(false);
    expect(f.applied).toHaveLength(1);
    await f.key("escape");
    f.runtime.mutations!.prepare = async (request, signal) => {
      await lateGate;
      return prepare(request, signal);
    };
    let entry!: Promise<boolean>;
    await act(async () => {
      entry = f.flow.beginSources("abandon");
    });
    await f.frame();
    expect(struck()).toBe(true);
    await f.key("escape");
    await act(async () => {
      releaseLate();
      await entry;
    });
    await f.frame();
    expect(f.flow.getSnapshot().visit).toBeNull();
    expect(struck()).toBe(false);
    expect(f.applied).toHaveLength(1);
  } finally {
    releasePrepare();
    releaseApply();
    releaseLate();
    await f.close();
  }
});

test("Abandon plural and immutable refusals never strike revision content", async () => {
  const f = await createTestOperationHistory(80, 24, 3, true);
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      providerVersion: "test",
      kinds: ["abandon"],
    });
    await f.key("m");
    await f.key("down");
    await f.key("m");
    expect(await f.key("a")).toContain("2 are marked");
    expect(
      f.setup
        .captureSpans()
        .lines.flatMap((line) => line.spans)
        .filter((span) => span.attributes & TextAttributes.STRIKETHROUGH),
    ).toHaveLength(0);
    await f.key("escape");
    await f.key("M");
    const frame = await f.key("a");
    expect(frame.split("Cannot abandon immutable revision")).toHaveLength(2);
    expect(frame).not.toContain("JJ will not rewrite it");
    expect(frame).not.toMatch(/\n\s*Cannot abandon\s*\n/);
    expect(frame).toContain("Abandon · 22222222 / 22222222 · History subject 1");
    expect(frame).toContain("Esc Cancel");
    expect(frame).not.toContain("Details");
    expect(frame).not.toContain("Enter Abandon");
    expect(f.flow.getSnapshot().phase).toBe("result");
    expect(
      f.setup
        .captureSpans()
        .lines.flatMap((line) => line.spans)
        .filter((span) => span.attributes & TextAttributes.STRIKETHROUGH),
    ).toHaveLength(0);
    expect(f.applied).toEqual([]);
  } finally {
    await f.close();
  }
});

for (const [width, height] of [
  [80, 30],
  [120, 40],
  [32, 12],
  [31, 12],
  [32, 11],
] as const)
  test(`Abandon menu mounts a captured in-history ready controls at ${width}x${height}`, async () => {
    const f = await createTestOperationHistory(width, height, 3);
    try {
      f.runtime.mutations!.availability = async () => ({
        kind: "supported",
        providerVersion: "test",
        kinds: ["abandon"],
      });
      const prepare = f.runtime.mutations!.prepare;
      f.runtime.mutations!.prepare = async (request, signal) => {
        const result = await prepare(request, signal);
        if (result.kind !== "ready") return result;
        const facts = result.prepared.facts.revisions[0]!;
        return {
          kind: "ready",
          prepared: {
            ...result.prepared,
            facts: {
              ...result.prepared.facts,
              revisions: [
                { ...facts, description: "Stored source title\nStored full second line" },
              ],
            },
            projection: {
              headline: "Abandon exact prepared source",
              named: [{ label: "Source", revision: { revisionId: facts.revisionId } }],
              notes: [],
              warnings: [],
            },
          },
        };
      };
      await f.key("f10");
      await f.click("Commit");
      await clickTestOperationMenuItem(f, "Abandon revision…");
      let frame = await f.frame();
      expect(f.flow.getSnapshot().phase).toBe("confirmation");
      expect(frame).not.toContain("Choose abandon sources");
      if (width >= 32 && height >= 12) {
        expect(frame).toContain("1 revision will be abandoned.");
        expect(frame).toContain("Enter Abandon");
        expect(frame).toContain("Esc Cancel");
        expect(frame).not.toContain("Abandon revision?");
        expect(frame).not.toContain("Details");
        expect(frame).not.toContain("Stored full second line");
      } else {
        expect(frame).not.toContain("Enter Abandon");
        expect(frame).toContain("Resize");
      }
      if (process.env.HK50_CAPTURE_DIR)
        writeFileSync(
          join(process.env.HK50_CAPTURE_DIR, `abandon-confirmation-${width}x${height}.txt`),
          frame,
        );
      await f.key("escape");
      expect(f.applied).toEqual([]);
      expect(f.flow.getSnapshot().visit).toBeNull();
      expect(f.outcomes).toEqual([]);
      frame = await f.frame();
      expect(frame).not.toContain("Abandon revision?");
    } finally {
      await f.close();
    }
  });

for (const [width, height] of [
  [80, 24],
  [32, 12],
] as const)
  for (const exactPrefix of ["deadbeef", "cafefeed"])
    test(`Abandon keeps its captured identity offscreen at ${width}x${height} for ${exactPrefix}`, async () => {
      const sourceId = `${exactPrefix}${"a".repeat(32)}`;
      const f = await createTestOperationHistory(width, height, 40, false, 0, {
        sourceRevisionId: sourceId,
        sourceSubject: "Same divergent title",
        divergentSource: true,
      });
      try {
        f.runtime.mutations!.availability = async () => ({
          kind: "supported",
          providerVersion: "test",
          kinds: ["abandon"],
        });
        await f.key("m");
        await f.key("end");
        const before = f.controller.getSnapshot();
        expect(before.selected).toBe(39);
        expect(await f.frame()).not.toContain("Same divergent title");
        await f.key("f10");
        await f.click("Commit");
        await clickTestOperationMenuItem(f, "Abandon revision…");
        const prepared = f.flow.getSnapshot().prepared!;
        expect(prepared.request).toEqual({
          kind: "abandon",
          sources: [{ revisionId: sourceId, logicalId: "change-0" }],
        });
        expect(f.controller.getSnapshot().selected).toBe(before.selected);
        // The existing dock can clamp forward to keep B visible, never jump back to A.
        expect(f.controller.getSnapshot().top).toBeGreaterThanOrEqual(before.top);
        const heading = `Abandon · sameid00 / ${exactPrefix}`;
        let frame = await f.frame();
        expect(frame).toContain(heading);
        expect(frame).toContain("1 revision will be abandoned.");
        expect(frame).toContain("Enter Abandon");
        if (width === 80) expect(frame).toContain(`${heading} · Same divergent title`);
        else expect(frame).not.toContain("Same divergent title");
        await f.key("home");
        expect(await f.frame()).toContain(heading);
        await f.key("end");
        frame = await f.frame();
        expect(frame).toContain(heading);
        expect(f.flow.getSnapshot().prepared).toBe(prepared);
        await act(async () => f.setup.resize(31, 12));
        expect(await f.frame()).not.toContain("Enter Abandon");
        await f.key("enter");
        expect(f.applied).toEqual([]);
        await act(async () => f.setup.resize(width, height));
        expect(await f.frame()).toContain(heading);
        await f.key("enter");
        expect(f.applied).toEqual([prepared.handleId]);
      } finally {
        await f.close();
      }
    });

test("Abandon resize to28x7 renders only resize guidance, then restores the same prepared target", async () => {
  const f = await createTestOperationHistory(80, 24, 3);
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      providerVersion: "test",
      kinds: ["abandon"],
    });
    await f.key("f10");
    await f.click("Commit");
    await clickTestOperationMenuItem(f, "Abandon revision…");
    const prepared = f.flow.getSnapshot().prepared;
    await act(async () => f.setup.resize(28, 7));
    const frame = await f.frame();
    expect(frame).toContain("Resize");
    expect(frame).not.toContain("Apply");
    if (process.env.HK50_CAPTURE_DIR)
      writeFileSync(join(process.env.HK50_CAPTURE_DIR, "abandon-resize-28x7.txt"), frame);
    await act(async () => f.setup.resize(80, 24));
    expect(await f.frame()).toContain("Enter Abandon");
    expect(f.flow.getSnapshot().prepared).toBe(prepared);
    expect(f.applied).toEqual([]);
  } finally {
    await f.close();
  }
});

test("auto-refresh watch callback waits through Abandon confirmation, Apply and cleanup before rereading", async () => {
  let signature = "before";
  const signatures: string[] = [];
  let finishApply!: (result: ExtensionVcsMutationResult) => void;
  const applying = new Promise<ExtensionVcsMutationResult>((resolve) => {
    finishApply = resolve;
  });
  let finishCleanup!: () => void;
  const cleanup = new Promise<void>((resolve) => {
    finishCleanup = resolve;
  });
  const actual: ExtensionVcsMutationResult = {
    kind: "ran",
    process: {
      started: true,
      exitCode: 0,
      signal: null,
      wasInterrupted: false,
      terminal: "captured",
      terminalRestored: true,
      text: "Native command settled",
    },
    change: { kind: "read", value: { operations: [], revisions: [], bookmarks: [] } },
    verdict: {
      outcome: "completed",
      headline: "Abandon actual result",
      notes: [],
      warnings: [],
      named: [],
    },
    isWorkingCopyStale: false,
  };
  let close = async () => {};
  try {
    const f = await createTestOperationHistory(80, 24, 3, false, 0, {
      autoRefresh: true,
      watch: {
        historyWatchPlan: { coverage: "poll-only", targets: [] },
        historyWatchSignature: () => {
          signatures.push(signature);
          return signature;
        },
      },
    });
    close = f.close;
    const waitFor = async (predicate: () => boolean, description: string) => {
      const deadline = Date.now() + 15_000;
      while (!predicate()) {
        if (Date.now() > deadline)
          throw new Error(
            `Timed out waiting for ${description}: ${JSON.stringify({ signatures, reads: f.historyReadCount(), phase: f.flow.getSnapshot().phase, notice: f.controller.getSnapshot().notice })}`,
          );
        await act(async () => {
          await Bun.sleep(10);
        });
        await f.frame();
      }
    };
    await waitFor(() => signatures.length >= 1, "the pre-watch baseline");
    expect(f.historyReadCount()).toBe(1);
    const readPhases: string[] = [];
    const reopen = f.runtime.reopenSource!;
    f.runtime.reopenSource = async (signal) => {
      readPhases.push(f.flow.getSnapshot().phase);
      return reopen(signal);
    };
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      providerVersion: "test",
      kinds: ["abandon"],
    });
    f.runtime.mutations!.apply = async (handle) => {
      f.applied.push(handle);
      return applying;
    };
    let cleaning = false;
    f.runtime.mutations!.dispose = async () => {
      cleaning = true;
      await cleanup;
    };
    await f.key("f10");
    await f.click("Commit");
    await clickTestOperationMenuItem(f, "Abandon revision…");
    expect(f.flow.getSnapshot().phase).toBe("confirmation");
    signature = "after";
    // Let the production watch timer read the changed provider signature and request refresh.
    await waitFor(
      () => signatures.includes("after"),
      "the changed provider signature to reach the watch callback",
    );
    await f.frame();
    expect(signatures).toContain("after");
    expect(f.controller.getSnapshot().notice).toContain("refresh will run");
    expect(f.historyReadCount()).toBe(1);
    expect(readPhases).toEqual([]);

    await f.key("enter");
    expect(f.flow.getSnapshot().phase).toBe("applying");
    expect(f.applied).toHaveLength(1);
    expect(f.historyReadCount()).toBe(1);
    await act(async () => finishApply(actual));
    await waitFor(() => cleaning, "post-run refresh and held cleanup");
    expect(f.flow.getSnapshot().phase).toBe("applying");
    expect(f.flow.getSnapshot().visit).not.toBeNull();
    expect(f.historyReadCount()).toBe(2);
    expect(readPhases).toEqual(["applying"]);
    expect(await f.frame()).not.toContain("Abandon actual result");

    await act(async () => finishCleanup());
    await waitFor(() => f.historyReadCount() === 3, "deferred automatic refresh after the result");
    expect(f.flow.getSnapshot().phase).toBe("result");
    expect(f.flow.getSnapshot().visit).toBeNull();
    expect(readPhases).toEqual(["applying", "result"]);
    expect(await f.frame()).toContain("Abandon actual result");
    expect(f.applied).toHaveLength(1);
  } finally {
    await act(async () => {
      finishApply(actual);
      finishCleanup();
    });
    await close();
  }
}, 30_000);

test("keyboard Retry keeps its focus on failure and returns to visible Close on success", async () => {
  const f = await createTestOperationHistory(80, 24, 3);
  f.runtime.mutations!.availability = async () => ({
    kind: "supported",
    providerVersion: "test",
    kinds: ["abandon"],
  });
  let disposed = 0;
  f.runtime.mutations!.dispose = async () => {
    disposed++;
  };
  f.runtime.mutations!.apply = async (handle) => {
    f.applied.push(handle);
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
      change: { kind: "read", value: { operations: [], revisions: [], bookmarks: [] } },
      verdict: {
        outcome: "completed",
        headline: "Abandon actual result",
        notes: [],
        warnings: [],
        named: [],
      },
      isWorkingCopyStale: false,
    };
  };
  try {
    await f.key("f10");
    await f.click("Commit");
    await clickTestOperationMenuItem(f, "Abandon revision…");
    f.failRefresh();
    await f.key("enter");
    const settledDisposals = disposed;
    const failedFrame = await f.frame();
    expect(failedFrame).toContain("History out of date");
    expect(failedFrame).not.toContain("Abandon History subject");
    await f.key("o");
    expect(await f.frame()).toContain("Test refresh failure");
    expect(f.flow.getSnapshot().details).toBe(false);
    await f.key("escape");
    expect(await f.frame()).toContain("History out of date");
    expect(f.flow.getSnapshot().result).toBeNull();
    expect(f.flow.getSnapshot().prepared).toBeNull();
    expect(f.flow.getSnapshot().request).toBeNull();
    expect(await f.key("\x12")).toContain("History out of date");
    expect(f.flow.getSnapshot().refreshFailed).toBe(true);
    f.recoverRefresh();
    const refreshed = await f.key("\x12");
    expect(refreshed).not.toContain("Retry refresh");
    expect(refreshed).not.toContain("History out of date");
    expect(f.flow.getSnapshot().result).toBeNull();
    expect(f.flow.getSnapshot().prepared).toBeNull();
    expect(f.applied).toHaveLength(1);
    expect(disposed).toBe(settledDisposals);
    await f.key("escape");
    expect(f.flow.getSnapshot().phase).toBe("idle");
    expect(f.applied).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("ordinary Refresh completes mutation recovery without replaying the action", async () => {
  const f = await createTestOperationHistory(80, 24, 3, false, 0, {
    keybindings: { "hunk.history.refresh": "ctrl+r" },
  });
  let prepared!: ExtensionVcsMutationPrepared;
  const prepare = f.runtime.mutations!.prepare;
  f.runtime.mutations!.prepare = async (request, signal) => {
    const result = await prepare(request, signal);
    if (result.kind === "ready") prepared = result.prepared;
    return result;
  };
  f.runtime.mutations!.apply = async (handle) => {
    f.applied.push(handle);
    return createTestCleanSquashResult(prepared);
  };
  let reopens = 0;
  const reopen = f.runtime.reopenSource!;
  f.runtime.reopenSource = async () => {
    reopens++;
    return reopen();
  };
  try {
    await f.key("\x12");
    expect(reopens).toBe(1);
    await f.key("m");
    await f.key("down");
    await f.key("m");
    await f.key("S");
    expect(f.flow.squashDestinationReady()).toBe(true);
    f.failRefresh();
    await f.key("enter");
    expect(f.flow.getSnapshot().refreshFailed).toBe(true);
    expect(f.controller.getSnapshot().marks).toHaveLength(2);
    await f.key("escape");
    await f.key("\x12");
    expect(f.flow.getSnapshot().refreshFailed).toBe(true);
    await act(async () => {
      expect(await f.flow.beginSources("rebase")).toBe(false);
    });
    f.recoverRefresh();
    await f.key("\x12");
    expect(f.flow.getSnapshot().refreshFailed).toBe(false);
    expect(f.controller.getSnapshot().marks.map((mark) => mark.mark.revisionId)).toEqual([
      f.originalIds[1]!,
    ]);
    expect(f.applied).toHaveLength(1);
    await act(async () => {
      expect(await f.flow.beginSources("rebase")).toBe(true);
    });
  } finally {
    await f.close();
  }
});

for (const width of [33, 40, 80, 120])
  test(`Find owns native typing, mouse and match choice at ${width} columns`, async () => {
    const searches: string[] = [];
    const f = await createTestOperationHistory(width, 18, 12, false, 0, {
      destinationLookup: {
        expressions: (text) => ({ names: text }),
        query: {
          open: async (target) => {
            if (target.kind !== "expression") throw new Error("Unexpected launch read");
            searches.push(target.expression);
            return {
              read: async () => ({
                commits: [
                  {
                    revisionId: "off-view",
                    displayId: "found",
                    subject: "Outside result",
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
          accept: async () => {
            throw new Error("Unexpected accept");
          },
        },
      },
    });
    try {
      await f.key("R");
      await f.key("enter");
      const before = await f.frame();
      const historyTop = before.split("\n").findIndex((line) => line.includes("11111111"));
      const selected = f.controller.getSnapshot().selected;
      expect(await f.key("F")).toContain("Find rebase destination");
      for (const char of 'qRoAB /"雪') await f.key(char);
      expect(f.flow.getSnapshot().find?.draft).toBe('qRoAB /"雪');
      expect(f.outcomes).toEqual([]);
      // The compact narrow slot leaves only the focused card visible.
      const visibleId = width < 40 ? "11111111" : "22222222";
      await f.click(visibleId);
      expect(f.controller.getSnapshot().selected).toBe(selected);
      const idLine = (await f.frame()).split("\n").find((line) => line.includes(visibleId))!;
      await f.click(visibleId, idLine.indexOf(visibleId) + 9);
      expect(f.controller.getSnapshot().selected).toBe(selected);
      expect(f.copied).toEqual([]);
      await f.key("enter");
      expect(searches).toEqual(['qRoAB /"雪']);
      const matches = await f.frame();
      expect(matches).toContain("Outside result");
      expect(
        matches.split("\n").findIndex((line) => line.includes("11111111")),
        matches,
      ).toBe(historyTop);
      await f.key("enter");
      const destination = await f.frame();
      expect(destination).toContain("not in view");
      expect(destination).toContain("Enter Rebase");
      expect(destination).not.toContain("Confirm rebase");
      expect(f.flow.getSnapshot().foundDestination?.revisionId).toBe("off-view");
      expect(f.applied).toEqual([]);
      await f.key("F");
      await f.key("escape");
      expect(f.flow.getSnapshot().foundDestination?.revisionId).toBe("off-view");
      await f.key("down");
      expect(f.flow.getSnapshot().foundDestination).toBeNull();
    } finally {
      await f.close();
    }
  });

test("ordinary Refresh completes mutation recovery without replaying the action", async () => {
  const f = await createTestOperationHistory(80, 24, 3, false, 0, {
    keybindings: { "hunk.history.refresh": "ctrl+r" },
  });
  let prepared!: ExtensionVcsMutationPrepared;
  const prepare = f.runtime.mutations!.prepare;
  f.runtime.mutations!.prepare = async (request, signal) => {
    const result = await prepare(request, signal);
    if (result.kind === "ready") prepared = result.prepared;
    return result;
  };
  f.runtime.mutations!.apply = async (handle) => {
    f.applied.push(handle);
    return createTestCleanSquashResult(prepared);
  };
  let reopens = 0;
  const reopen = f.runtime.reopenSource!;
  f.runtime.reopenSource = async () => {
    reopens++;
    return reopen();
  };
  try {
    await f.key("\x12");
    expect(reopens).toBe(1);
    await f.key("m");
    await f.key("down");
    await f.key("m");
    await f.key("S");
    expect(f.flow.squashDestinationReady()).toBe(true);
    f.failRefresh();
    await f.key("enter");
    expect(f.flow.getSnapshot().refreshFailed).toBe(true);
    expect(f.controller.getSnapshot().marks).toHaveLength(2);
    await f.key("escape");
    await f.key("\x12");
    expect(f.flow.getSnapshot().refreshFailed).toBe(true);
    await act(async () => {
      expect(await f.flow.beginSources("rebase")).toBe(false);
    });
    f.recoverRefresh();
    await f.key("\x12");
    expect(f.flow.getSnapshot().refreshFailed).toBe(false);
    expect(f.controller.getSnapshot().marks.map((mark) => mark.mark.revisionId)).toEqual([
      f.originalIds[1]!,
    ]);
    expect(f.applied).toHaveLength(1);
    await act(async () => {
      expect(await f.flow.beginSources("rebase")).toBe(true);
    });
  } finally {
    await f.close();
  }
});

test("ordinary history hides marks and x controls, preserves Space paging and Enter review", async () => {
  const f = await createTestOperationHistory();
  try {
    const frame = await f.frame();
    expect(frame).not.toContain("[ ]");
    expect(frame).not.toContain("Select/unselect");
    await f.key("x");
    expect(f.controller.getSnapshot().marks).toHaveLength(0);
    await f.key("space");
    expect(f.controller.getSnapshot().selected).toBeGreaterThan(0);
    await f.key("enter");
    expect(f.outcomes.at(-1)?.kind).toBe("open-review");
  } finally {
    await f.close();
  }
});
for (const width of [80, 120])
  test(`mounted source selection at ${width} columns uses Space and primary checkmark without advancing focus`, async () => {
    const f = await createTestOperationHistory(width);
    try {
      let frame = await f.key("R");
      expect(frame).toContain("Choose rebase sources");
      expect(frame).toContain("1 selected");
      expect(frame).toContain("I Inspect");
      expect(frame).toContain("✓");
      await f.key("down");
      await f.key("down");
      await f.key("space");
      expect(f.controller.getSnapshot().selected).toBe(2);
      expect(f.controller.getSnapshot().marks).toHaveLength(2);
      await f.click("History subject 1", 1, MouseButton.RIGHT);
      expect(f.controller.getSnapshot().marks).toHaveLength(2);
      await f.click("History subject 1", 1);
      await f.click("History subject 1", 1);
      expect(f.controller.getSnapshot().marks).toHaveLength(2);
      expect(f.controller.getSnapshot().selected).toBe(2);
      expect(f.outcomes).toHaveLength(0);
      frame = await f.key("enter");
      expect(frame).toContain("2 are selected");
      expect(f.flow.getSnapshot().phase).toBe("sources");
    } finally {
      await f.close();
    }
  });
test("empty source membership withholds Continue and Enter never opens review or advances", async () => {
  const f = await createTestOperationHistory();
  try {
    await f.key("R");
    let frame = await f.key("space");
    expect(frame).toContain("0 selected");
    expect(frame).not.toContain("Enter Continue");
    await f.key("enter");
    expect(f.flow.getSnapshot().phase).toBe("sources");
    expect(f.outcomes).toHaveLength(0);
    await f.key("escape");
    expect(f.flow.getSnapshot().visit).toBeNull();
    expect(await f.frame()).not.toContain("Choose rebase sources");
  } finally {
    await f.close();
  }
});
test("I inspects only highlight while marks and a review range stay retained", async () => {
  const f = await createTestOperationHistory();
  try {
    await f.key("R");
    await act(async () => f.controller.select(1, 15, { extend: true }));
    await f.key("I");
    const outcome = f.outcomes.at(-1);
    expect(outcome?.kind).toBe("open-review");
    if (outcome?.kind === "open-review") {
      expect(outcome.count).toBe(1);
      expect(outcome.commits[0]?.revisionId).toBe(f.originalIds[1]);
      expect(outcome.inspectionToken).toBeDefined();
    }
    expect(f.controller.getSelection()?.count).toBe(2);
    expect(f.controller.getSnapshot().marks).toHaveLength(1);
    expect(f.flow.getSnapshot().suspended).toBe(false);
  } finally {
    await f.close();
  }
});
test("Enter Continue opens destination; locked membership and range resist source/Shift gestures", async () => {
  const f = await createTestOperationHistory();
  try {
    await f.key("R");
    let frame = await f.key("enter");
    expect(frame).toContain("Scope: Revisions");
    expect(frame).toContain("This is the source");
    expect(frame).not.toContain("Enter Rebase");
    await f.key("down");
    await f.key("space");
    await f.key("shift+down");
    await f.click(`History subject ${f.controller.getSnapshot().selected}`, 3);
    expect(f.controller.getSnapshot().marks).toHaveLength(1);
    expect(f.controller.getSelection()?.count).toBe(1);
    frame = await f.frame();
    expect(frame).toContain("Enter Rebase");
    expect(frame).not.toContain("Confirm rebase");
    expect(f.applied).toHaveLength(0);
    const destination = f.controller.getSelectedRow()!.commit.revisionId;
    expect(f.flow.getSnapshot().prepared?.request).toMatchObject({
      kind: "rebase",
      sources: [{ revisionId: f.originalIds[0] }],
      destination: { revisionId: destination },
    });
    expect(f.flow.indicator(f.originalIds[0]!)).toBe("✓");
    frame = await f.key("enter");
    expect(f.applied).toHaveLength(1);
    expect(frame).not.toContain("Confirm rebase");
    expect(f.controller.getSnapshot().marks).toHaveLength(0);
    await f.key("escape");
    expect(f.flow.getSnapshot().phase).toBe("idle");
  } finally {
    await f.close();
  }
});
test("failed/unresolved source recovery exposes lowercase r and preserves original full-ID copy", async () => {
  const f = await createTestOperationHistory(80, 18, 3);
  try {
    await f.key("R");
    f.removeHistory();
    await act(async () => {
      await f.controller.refresh();
    });
    let frame = await f.frame();
    expect(frame).toContain("No commits");
    expect(frame).toContain("r Review marks");
    frame = await f.key("r");
    expect(frame).toContain("Review marks");
    await f.key("y");
    expect(f.copied).toContain(f.originalIds[0]!);
    await f.key("r");
    expect(f.controller.getSnapshot().marks).toHaveLength(0);
    expect(f.flow.getSnapshot().phase).toBe("sources");
  } finally {
    await f.close();
  }
});
test("menu entry starts selection even with remapped ordinary Rebase/Squash keys", async () => {
  const f = await createTestOperationHistory();
  try {
    f.runtime.keybindings = { "hunk.history.squash": "ctrl+s", "hunk.history.rebase": "ctrl+r" };
    await f.key("f10");
    await f.key("right");
    await f.key("right");
    await f.key("right");
    const frame = await f.frame();
    expect(frame).toContain("Squash revision…");
    await clickTestOperationMenuItem(f, "Squash revision…");
    expect(f.flow.getSnapshot().phase).toBe("destination");
  } finally {
    await f.close();
  }
});

test("destination navigation never inherits source visual-range extension", async () => {
  const f = await createTestOperationHistory();
  try {
    await f.key("R");
    await f.key("v");
    expect(f.controller.getSnapshot().visualSelectionActive).toBe(true);
    await f.key("enter");
    expect(f.flow.getSnapshot().phase).toBe("destination");
    await f.key("down");
    expect(f.controller.getSelection()?.count).toBe(1);
    expect(f.controller.getSnapshot().visualSelectionActive).toBe(false);
    expect(f.controller.getSnapshot().selectionAnchor).toBeNull();
    await f.key("shift+down");
    expect(f.controller.getSnapshot().selected).toBe(1);
    expect(f.controller.getSnapshot().marks).toHaveLength(1);
    expect(await f.frame()).toContain(`<< onto >> rebase revisions 11111111 onto 22222222`);
  } finally {
    await f.close();
  }
});

test("an unavailable highlighted destination keeps its direction badge and visible refusal", async () => {
  const f = await createTestOperationHistory(80, 24, 12, true);
  try {
    await f.key("S");
    await f.key("enter");
    await f.key("down");
    const commit = f.controller.getSelectedRow()!.commit;
    const snapshot = f.flow.getSnapshot();
    const mark = snapshot.modal?.rowMark?.(commit, {
      highlighted: commit,
    } as HistoryMutationModalFrame);
    expect(mark?.tags).toEqual(["into"]);
    expect(mark?.muted).toBe(true);
    expect(await f.frame()).toContain(" Into ");
    expect(await f.frame()).toContain("immutable");
    expect(await f.frame()).not.toContain("Enter Preview");
  } finally {
    await f.close();
  }
});

test("inline Rebase exposes every material consequence through message paging without applying", async () => {
  const f = await createTestOperationHistory();
  const prepare = f.runtime.mutations!.prepare;
  f.runtime.mutations!.prepare = async (request, signal) => {
    const result = await prepare(request, signal);
    if (result.kind === "ready")
      result.prepared.projection.notes = Array.from(
        { length: 30 },
        (_, index) => `Observed consequence ${index}`,
      );
    return result;
  };
  try {
    await f.key("R");
    await f.key("enter");
    let frame = await f.key("down");
    expect(frame).toContain("PgUp/PgDn Messages");
    expect(frame).toContain("Esc Cancel");
    expect(frame).toContain("Enter Rebase");
    expect(frame).not.toContain("Observed consequence 29");
    expect(frame).not.toContain("Confirm rebase");
    const selected = f.controller.getSelectedRow()!.commit.revisionId;
    const observed: string[] = [];
    for (let i = 0; i < 35; i++) {
      observed.push(frame);
      if (frame.includes("Observed consequence 29")) break;
      frame = await f.key("pagedown");
      expect(frame).toContain("Enter Rebase");
      expect(frame).toContain("Esc Cancel");
    }
    const text = observed.join("\n");
    for (let i = 0; i < 30; i++) expect(text).toContain(`Observed consequence ${i}`);
    expect(f.controller.getSelectedRow()!.commit.revisionId).toBe(selected);
    expect(f.applied).toHaveLength(0);
    for (let i = 0; i < 35 && f.flow.getSnapshot().scroll; i++) frame = await f.key("pageup");
    expect(frame).toContain("Observed consequence 0");
    expect(f.flow.getSnapshot().scroll).toBe(0);
  } finally {
    await f.close();
  }
});

test("short inline Rebase retains resize and Cancel without hidden execution or clipped material facts", async () => {
  const f = await createTestOperationHistory(33, 18);
  const prepare = f.runtime.mutations!.prepare;
  f.runtime.mutations!.prepare = async (request, signal) => {
    const result = await prepare(request, signal);
    if (result.kind === "ready")
      result.prepared.projection.notes = Array.from(
        { length: 30 },
        (_, index) => `Observed consequence ${index}`,
      );
    return result;
  };
  try {
    await f.key("R");
    await f.key("enter");
    let frame = await f.key("down");
    expect(frame).toContain("Enter Rebase");
    await act(async () => f.setup.resize(33, 7));
    frame = await f.frame();
    expect(frame).toContain("Resize to continue.");
    expect(frame).toContain("Esc Cancel");
    for (const hidden of ["Enter Rebase", "Apply", "Details", "Observed consequence"])
      expect(frame).not.toContain(hidden);
    frame = await f.key("enter");
    expect(f.applied).toHaveLength(0);
    expect(frame).toContain("Resize to continue.");
    await f.key("escape");
    expect(f.flow.getSnapshot().phase).toBe("idle");
  } finally {
    await f.close();
  }
});

for (const [width, height] of [
  [42, 24],
  [28, 14],
  [80, 14],
] as const)
  test(`Squash scrolls every warning inline without a Details screen at ${width}x${height}`, async () => {
    const f = await createTestOperationHistory(width, height, 12, false, 100, {
      editableQuery: true,
    });
    const prepare = f.runtime.mutations!.prepare;
    f.runtime.mutations!.prepare = async (request, signal) => {
      const result = await prepare(request, signal);
      if (result.kind === "ready")
        result.prepared.projection.warnings = Array.from(
          { length: 8 },
          (_, i) => `Warning ${i} with a long explanation.`,
        );
      return result;
    };
    try {
      await f.key("S");
      await f.key("enter");
      const frame = await f.key("down");
      expect(frame).not.toContain("From:");
      expect(frame).not.toContain("Into:");
      expect(frame).not.toContain("Source is removed.");
      expect(frame).toContain("PgUp/PgDn");
      expect(frame).toContain("Squash");
      expect(frame).not.toContain("Apply");
      expect(f.applied).toHaveLength(0);
      const source = f.flow.getSnapshot().sources[0]!.revisionId;
      await f.key("d");
      expect(f.flow.getSnapshot().details).toBe(false);
      const initial = f.flow.getSnapshot().scroll;
      await act(async () => {
        await f.setup.mockMouse.scroll(4, height - 3, "down");
      });
      await f.frame();
      expect(f.flow.getSnapshot().scroll).toBeGreaterThan(initial);
      let last = "";
      let visited = frame;
      for (let i = 0; i < 40; i++) {
        last = await f.key("pagedown");
        visited += last;
      }
      expect(visited).toContain("Warning 7");
      expect(last).toContain("Enter Squash");
      const candidate = f.controller.getSelectedRow()!.commit.revisionId;
      await f.key("pageup");
      expect(f.controller.getSelectedRow()!.commit.revisionId).toBe(candidate);
      expect(f.flow.getSnapshot().sources[0]!.revisionId).toBe(source);
      expect(f.applied).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
test("plural Squash keeps visible Unicode From and Into IDs with remapped commands and wheel at 28x14", async () => {
  const commits = Array.from({ length: 4 }, (_, index) => ({
    revisionId: `${String(index + 1).repeat(8)}${"a".repeat(32)}`,
    displayId: String(index + 1).repeat(8),
    logicalId: `change-${index}`,
    subject: `日本語 Δ ${index} ${"long subject ".repeat(30)}`,
    parentRevisionIds: [],
    authorName: "Test",
    authoredAt: "2026-10-14T00:00:00Z",
    decorations: [],
  }));
  const f = await createTestOperationHistory(28, 14, 4, false, 30, {
    commits,
    keybindings: { "hunk.history.toggleRevisionSelection": "z", "hunk.history.squash": "x" },
  });
  const prepare = f.runtime.mutations!.prepare;
  f.runtime.mutations!.prepare = async (request, signal) => {
    const result = await prepare(request, signal);
    if (result.kind === "ready")
      result.prepared.projection.warnings = Array.from(
        { length: 12 },
        (_, index) => `Unicode ${index} 日本語 Δ`,
      );
    return result;
  };
  try {
    for (let index = 0; index < 3; index++) {
      await f.key("z");
      if (index < 2) await f.key("down");
    }
    let frame = await f.key("x");
    expect(f.flow.getSnapshot().prepared?.request).toMatchObject({
      kind: "squash",
      sources: [{ revisionId: f.originalIds[0] }, { revisionId: f.originalIds[1] }],
      destination: { revisionId: f.originalIds[2] },
    });
    const from = frame.split("\n").find((line) => /\bFrom\b/.test(line));
    const into = frame.split("\n").find((line) => /\bInto\b/.test(line));
    expect(from, frame).toContain("22222222");
    expect(into, frame).toContain("33333333");
    expect(from).toContain("日本");
    expect(into).toContain("日本");
    expect(frame).toContain("Enter Squash");
    expect(frame).toContain("Esc Cancel");
    const initial = f.flow.getSnapshot().scroll;
    await act(async () => f.setup.mockMouse.scroll(4, 10, "down"));
    frame = await f.frame();
    expect(f.flow.getSnapshot().scroll).toBeGreaterThan(initial);
    let seen = frame;
    for (let index = 0; index < 40; index++) seen += await f.key("pagedown");
    expect(seen).toMatch(/Unicode 11 日本語\s+Δ/);
    expect(f.applied).toHaveLength(0);
  } finally {
    await f.close();
  }
});

for (const [theme, color] of [
  ["nord", true],
  ["github-light-default", true],
  ["nord", false],
] as const)
  test(`Squash error prefix alone is emphasized in ${theme}, color ${color}`, async () => {
    const f = await createTestOperationHistory(80, 24, 12, false, 0, { theme, color });
    let prepared!: ExtensionVcsMutationPrepared;
    const prepare = f.runtime.mutations!.prepare;
    f.runtime.mutations!.prepare = async (request, signal) => {
      const result = await prepare(request, signal);
      if (result.kind === "ready") prepared = result.prepared;
      return result;
    };
    f.runtime.mutations!.apply = async () => {
      const result = createTestCleanSquashResult(prepared);
      result.verdict.outcome = "failed";
      result.verdict.headline = "Squash failed.";
      result.process.exitCode = 1;
      return result;
    };
    try {
      await f.key("S");
      await f.key("down");
      const frame = await f.key("enter");
      expect(frame).toContain("Error: Squash failed.");
      expect(frame).toContain("Esc Close");
      const row = f.setup
        .captureSpans()
        .lines.find((line) => line.spans.some((span) => span.text.includes("Error:")))!;
      const prefix = row.spans.find((span) => span.text.includes("Error:"))!;
      const message = row.spans.find((span) => span.text.includes("Squash failed."))!;
      if (color) {
        const fg = capturedTestColorToHex(prefix.fg)!;
        const bg = capturedTestColorToHex(prefix.bg)!;
        expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(4.5);
        expect(capturedTestColorToHex(message.fg)).toBe(resolveTheme(theme, null).text);
        const rgb = fg
          .replace("#", "")
          .match(/.{2}/g)!
          .map((part) => parseInt(part, 16));
        expect(rgb[0]).toBeGreaterThan(rgb[1]!);
        expect(rgb[0]).toBeGreaterThan(rgb[2]!);
        expect(prefix.fg).not.toEqual(message.fg);
      } else expect(prefix.fg).toEqual(message.fg);
    } finally {
      await f.close();
    }
  });

for (const outcome of ["completed", "no-op"] as const)
  test(`Squash ${outcome} labels host cleanup failure without inventing a refresh failure`, async () => {
    const f = await createTestOperationHistory(80, 24);
    let prepared!: ExtensionVcsMutationPrepared;
    const prepare = f.runtime.mutations!.prepare;
    f.runtime.mutations!.prepare = async (request, signal) => {
      const result = await prepare(request, signal);
      if (result.kind === "ready") prepared = result.prepared;
      return result;
    };
    f.runtime.mutations!.apply = async () => {
      const result = createTestCleanSquashResult(prepared);
      result.verdict.outcome = outcome;
      result.verdict.headline =
        outcome === "completed" ? "1 revision was squashed." : "Nothing changed.";
      return result;
    };
    f.runtime.mutations!.dispose = async () => {
      throw new Error("Test cleanup failure");
    };
    try {
      await f.key("S");
      await f.key("down");
      const frame = await f.key("enter");
      expect(frame).toContain("Error: Could not discard the preview: Test cleanup failure");
      expect(frame).toContain(
        outcome === "completed" ? "1 revision was squashed." : "Nothing changed.",
      );
      expect(frame).not.toContain("History refresh failed");
      expect(f.flow.getSnapshot().refreshFailed).toBe(true);
      expect(f.historyReadCount()).toBeGreaterThan(1);
      expect(frame).toContain("Retry refresh");
      expect(frame).toContain("Esc Close");
    } finally {
      f.runtime.mutations!.dispose = async () => {};
      await f.close();
    }
  });

for (const settlementError of [false, true])
  test(`compact unverified Squash keeps controls and host settlement evidence ${settlementError}`, async () => {
    const f = await createTestOperationHistory(80, 24);
    let prepared!: ExtensionVcsMutationPrepared;
    const prepare = f.runtime.mutations!.prepare;
    f.runtime.mutations!.prepare = async (request, signal) => {
      const result = await prepare(request, signal);
      if (result.kind === "ready") prepared = result.prepared;
      return result;
    };
    f.runtime.mutations!.apply = async (handle) => {
      f.applied.push(handle);
      const result = createTestCleanSquashResult(prepared);
      result.verdict.outcome = "unexpected";
      result.verdict.headline = "Hunk could not read back the result of this squash.";
      result.change = { kind: "unread", reason: "JJ could not read the repository." };
      result.process.text = "Command output was shown in the terminal and was not captured.";
      return result;
    };
    if (settlementError)
      f.runtime.mutations!.dispose = async () => {
        throw new Error("Test cleanup failure");
      };
    try {
      f.failRefresh();
      await f.key("S");
      await f.key("down");
      const frame = await f.key("enter");
      if (settlementError) {
        expect(frame).toContain("Could not discard the preview: Test cleanup failure");
        expect(frame).toContain("JJ could not read the repository.");
      } else {
        expect(frame).toContain("Error: Couldn’t verify squash.");
        expect(frame).not.toContain("Hunk could not read back");
        expect(frame).not.toContain("JJ could not read");
        expect(frame).not.toContain("Command output was shown");
        expect(frame).not.toContain("Test refresh failure");
        expect(f.flow.getSnapshot().result).toMatchObject({
          change: { kind: "unread", reason: "JJ could not read the repository." },
        });
      }
      expect(frame).toContain("r Retry refresh");
      expect(frame).toContain("Esc Close");
      f.runtime.mutations!.dispose = async () => {};
      f.recoverRefresh();
      await f.key("r");
      expect(f.applied).toHaveLength(1);
      await f.key("escape");
      expect(f.flow.getSnapshot().result).toBeNull();
    } finally {
      f.runtime.mutations!.dispose = async () => {};
      await f.close();
    }
  });

test("Squash scrolling never colors native Error words as the retained prefix", async () => {
  const f = await createTestOperationHistory(80, 24, 12, false, 0, { color: true });
  let prepared!: ExtensionVcsMutationPrepared;
  const prepare = f.runtime.mutations!.prepare;
  f.runtime.mutations!.prepare = async (request, signal) => {
    const result = await prepare(request, signal);
    if (result.kind === "ready") prepared = result.prepared;
    return result;
  };
  f.runtime.mutations!.apply = async () => {
    const result = createTestCleanSquashResult(prepared);
    result.verdict.outcome = "failed";
    result.verdict.headline = "Squash failed.";
    result.process.exitCode = 1;
    result.process.text = Array.from(
      { length: 30 },
      (_, index) => `Error: native detail ${index}`,
    ).join("\n");
    return result;
  };
  try {
    await f.key("S");
    await f.key("down");
    await f.key("enter");
    await act(async () => f.setup.resize(24, 12));
    const first = await f.frame();
    expect(first).toContain("Error: Squash failed.");
    await f.key("pagedown");
    const spans = f.setup.captureSpans().lines.flatMap((line) => line.spans);
    const native = spans.filter((span) => span.text.includes("Error: native"));
    expect(native.length).toBeGreaterThan(0);
    for (const span of native)
      expect(capturedTestColorToHex(span.fg)).toBe(resolveTheme("nord", null).text);
    expect(await f.frame()).toContain("Esc Close");
  } finally {
    await f.close();
  }
});

test("Squash attention keeps all sanitized diagnostics and read-only recovery controls at 24x12", async () => {
  const f = await createTestOperationHistory(80, 24);
  let prepared!: ExtensionVcsMutationPrepared;
  const prepare = f.runtime.mutations!.prepare;
  f.runtime.mutations!.prepare = async (request, signal) => {
    const result = await prepare(request, signal);
    if (result.kind === "ready") prepared = result.prepared;
    return result;
  };
  f.runtime.mutations!.apply = async (handle) => {
    f.applied.push(handle);
    const result = createTestCleanSquashResult(prepared);
    result.process.exitCode = 1;
    result.process.text = Array.from(
      { length: 100 },
      (_, index) => `\x1b[31mDiagnostic ${String(index).padStart(3, "0")} 日本語\x1b[0m`,
    ).join("\n");
    result.verdict.outcome = "failed";
    result.verdict.headline = "Squash failed.";
    return result;
  };
  try {
    await f.key("S");
    await f.key("down");
    f.failRefresh();
    await f.key("enter");
    await act(async () => f.setup.resize(24, 12));
    let frame = await f.frame();
    const seen = new Set<string>();
    for (let index = 0; index < 240 && seen.size < 100; index++) {
      expect(frame).toContain("Esc Close");
      expect(frame).toContain("r Retry refresh");
      expect(frame).not.toContain("\x1b");
      expect(frame).not.toMatch(/Details|Error output|Apply/);
      for (const match of frame.matchAll(/Diagnostic (\d{3})/g)) seen.add(match[1]!);
      frame = await f.key("pagedown");
    }
    expect(seen.size).toBe(100);
    expect(f.applied).toHaveLength(1);
    f.recoverRefresh();
    await f.key("r");
    expect(f.applied).toHaveLength(1);
    await f.key("escape");
    expect(f.flow.getSnapshot().result).toBeNull();
  } finally {
    await f.close();
  }
});

test("short Squash dock withholds keyboard and mouse execution", async () => {
  const f = await createTestOperationHistory(42, 13);
  try {
    await f.key("S");
    await f.key("enter");
    await f.key("down");
    expect(await f.frame()).toContain("Resize the terminal");
    await f.key("enter");
    expect(f.applied).toHaveLength(0);
    await f.key("escape");
  } finally {
    await f.close();
  }
});

for (const width of [42, 60, 80, 120])
  test(`unsupported Squash result keeps its reason at ${width}x12`, async () => {
    const f = await createTestOperationHistory(width, 12);
    f.runtime.mutations!.availability = async () => ({
      kind: "unsupported",
      reason: "This provider cannot change history.",
    });
    try {
      const frame = await f.key("S");
      expect(frame).toContain("This provider cannot change history.");
      expect(frame).toContain("Close");
      expect(frame).not.toContain("Resize the terminal");
      expect(f.flow.getSnapshot().phase).toBe("result");
      expect(f.flow.getSnapshot().visit).toBeNull();
      expect(f.applied).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

test("Squash keeps inline direction badges while candidate preparation is pending", async () => {
  const f = await createTestOperationHistory();
  const prepare = f.runtime.mutations!.prepare;
  let settle!: () => void;
  const pending = new Promise<void>((resolve) => {
    settle = resolve;
  });
  f.runtime.mutations!.prepare = async (request, signal) => {
    await pending;
    return prepare(request, signal);
  };
  try {
    await f.key("S");
    await f.key("enter");
    await f.key("down");
    await act(async () => {
      await Bun.sleep(220);
    });
    const quiet = await f.frame();
    expect(quiet).not.toContain("Checking squash");
    expect(quiet).toContain(" From ");
    expect(quiet).toContain(" Into ");
    expect(quiet).not.toContain("Enter Squash");
    await act(async () => {
      await Bun.sleep(200);
    });
    const checking = await f.frame();
    expect(checking).toContain("Checking squash");
    expect(checking).toContain(" From ");
    expect(checking).toContain(" Into ");
    expect(checking).not.toContain("Enter Squash");
    const sourceRow = checking.split("\n").findIndex((line) => line.includes("History subject 0"));
    const destinationRow = checking
      .split("\n")
      .findIndex((line) => line.includes("History subject 1"));
    settle();
    const ready = await f.frame();
    expect(ready).toContain("Enter Squash");
    expect(ready.split("\n").findIndex((line) => line.includes("History subject 0"))).toBe(
      sourceRow,
    );
    expect(ready.split("\n").findIndex((line) => line.includes("History subject 1"))).toBe(
      destinationRow,
    );
  } finally {
    settle();
    await f.close();
  }
});

for (const width of [28, 42, 80, 120]) {
  for (const color of [false, true]) {
    test(`Squash badges share description rows at ${width} columns, color ${color}`, async () => {
      const f = await createTestOperationHistory(width, 24, 3, false, 0, {
        color,
        sourceRef: "role-ref",
      });
      try {
        const original = (await f.frame()).split("\n");
        await f.key("S");
        await f.key("enter");
        const frame = await f.key("down");
        const lines = frame.split("\n");
        const source = lines.findIndex((line) => line.includes(" From "));
        const destination = lines.findIndex((line) => line.includes(" Into "));
        expect(source).toBeGreaterThanOrEqual(0);
        const originalSource = original.findIndex((line) => line.includes("11111111"));
        const originalDestination = original.findIndex((line) => line.includes("22222222"));
        // Badges retain the existing measured entry spacing, including compact two-row entries.
        expect(destination - source).toBe(originalDestination - originalSource);
        const refRow = original.findIndex((line) => line.includes("role-ref"));
        expect(refRow).toBeGreaterThanOrEqual(0);
        expect(lines[refRow]).toBe(original[refRow]);
        expect(frame).not.toContain("[from]");
        expect(frame).not.toContain("[into]");
        expect(frame).toContain("Enter Squash");
        if (width >= 42) {
          const before = original.find((line) => line.includes("11111111"))!;
          expect(lines[source]!.indexOf("11111111")).toBe(before.indexOf("11111111"));
          const metadata = original[original.indexOf(before) + 1];
          expect(lines[source + 1]).toBe(metadata);
        }
        const spans = f.setup
          .captureSpans()
          .lines.flatMap((line) => line.spans)
          .filter((span) => span.text.trim() === "From" || span.text.trim() === "Into");
        expect(spans).toHaveLength(2);
        for (const span of spans) {
          expect(span.attributes & TextAttributes.BOLD).toBe(TextAttributes.BOLD);
          if (color)
            expect(
              contrastRatio(capturedTestColorToHex(span.fg)!, capturedTestColorToHex(span.bg)!),
            ).toBeGreaterThanOrEqual(4.5);
        }
        await f.click(" From ");
        expect(f.controller.getSnapshot().selected).toBe(0);
        expect(await f.frame()).not.toContain(" Into ");
        expect(f.controller.getSnapshot().marks).toHaveLength(0);
        expect(f.outcomes).toHaveLength(0);
        const cancelled = await f.key("escape");
        expect(cancelled).not.toContain(" From ");
        expect(cancelled).not.toContain(" Into ");
      } finally {
        await f.close();
      }
    });
  }
}

for (const sourceSubject of ["(no description set)", "日本語の説明を表示する変更"])
  test(`Squash badge preserves title formatting for ${sourceSubject}`, async () => {
    const f = await createTestOperationHistory(42, 24, 3, false, 0, { sourceSubject });
    try {
      await f.key("S");
      await f.key("enter");
      const frame = await f.key("down");
      expect(frame).toContain(" From ");
      expect(frame).toContain(" Into ");
      expect(frame).toContain("11111111");
      expect(frame).toContain("22222222");
      expect(
        f.setup
          .captureSpans()
          .lines.every((line) => line.spans.reduce((n, span) => n + span.width, 0) <= 42),
      ).toBe(true);
    } finally {
      await f.close();
    }
  });

test("Squash keeps destination hint and shows failure inline without a report route or payload", async () => {
  const f = await createTestOperationHistory();
  try {
    await f.key("S");
    await f.key("enter");
    const ready = await f.key("down");
    expect(ready).toContain("Enter Squash");
    expect(ready).toContain("1 revision will be squashed.");
    expect(ready).not.toContain("From:");
    expect(ready).not.toContain("Into:");
    expect(ready).not.toContain("Source is removed.");
    expect(ready).not.toContain("JJ opens your editor");
    expect(ready).not.toContain("Details");
    expect(
      squashDockLayout(f.flow, {
        terminalWidth: 80,
        terminalHeight: 24,
        theme: resolveTheme("nord", null),
        highlighted: f.controller.getSelectedRow()!.commit,
      }).rows,
    ).toBe(2);
    expect(ready).toContain("↑↓ Destination");
    await f.key("d");
    await f.key("\t");
    expect(f.flow.getSnapshot().details).toBe(false);
    await f.key("enter");
    const failed = await f.frame();
    expect(failed).not.toContain("Error output");
    expect(failed).toContain("Esc Close");
    expect(f.flow.getSnapshot().prepared).toBeNull();
    expect(f.flow.getSnapshot().request).toBeNull();
    await f.key("o");
    expect(await f.frame()).not.toContain("Squash error output");
    expect(f.flow.getSnapshot().phase).toBe("result");
    expect(f.flow.getSnapshot().details).toBe(false);
    f.flow.updateView({ details: true });
    expect(f.flow.getSnapshot().details).toBe(false);
    await f.key("escape");
    expect(f.flow.getSnapshot().result).toBeNull();
  } finally {
    await f.close();
  }
});

for (const sourceCount of [1, 2])
  test(`ready Squash counts ${sourceCount} effective sources separately from selected Into and descendants`, async () => {
    const f = await createTestOperationHistory(42, 24, 3, false, 0, { editableQuery: true });
    const prepare = f.runtime.mutations!.prepare;
    const notes = ["The source revision is removed.", "5 other revisions will be rebased."];
    const warning = "JJ will create conflicts in 5 other revisions.";
    f.runtime.mutations!.prepare = async (request, signal) => {
      const result = await prepare(request, signal);
      if (result.kind === "ready") {
        result.prepared.projection.notes = notes;
        result.prepared.projection.warnings = [warning];
      }
      return result;
    };
    try {
      await f.key("m");
      await f.key("down");
      await f.key("m");
      if (sourceCount === 2) {
        await f.key("down");
        await f.key("m");
        await f.key("up");
      }
      const frame = await f.key("S");
      const snapshot = f.flow.getSnapshot();
      expect(snapshot.sources).toHaveLength(sourceCount + 1);
      expect(snapshot.prepared?.request.kind).toBe("squash");
      if (snapshot.prepared?.request.kind !== "squash") throw new Error("Expected Squash");
      expect(snapshot.prepared.request.sources).toHaveLength(sourceCount);
      expect(snapshot.prepared.request.sources.map((source) => source.revisionId)).not.toContain(
        f.originalIds[1]!,
      );
      expect(frame).toContain(
        `${sourceCount} revision${sourceCount === 1 ? "" : "s"} will be squashed.`,
      );
      expect(frame).not.toContain("will be rebased");
      expect(frame.replace(/\s+/g, " ")).toContain(`Warning: ${warning}`);
      expect(snapshot.prepared.projection.notes).toEqual(notes);
      expect(snapshot.prepared.projection.warnings).toEqual([warning]);
      expect(frame).toContain("Enter Squash · Esc Cancel");
      expect(frame).toContain(f.originalIds[1]!.slice(0, 8));
      expect(f.applied).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

test("Squash preserves nonroutine provider consequences while replacing routine removal and rebase counts", async () => {
  const f = await createTestOperationHistory(80, 24);
  const prepare = f.runtime.mutations!.prepare;
  const notes = [
    "The source revision is removed.",
    "2 other revisions will be rebased.",
    "Only this version is squashed. Another version of the change stays.",
    "JJ creates a new empty working-copy revision.",
    "Bookmark topic will move.",
    "JJ adds your configured trailers to the description: Signed-off-by: Test",
  ];
  f.runtime.mutations!.prepare = async (request, signal) => {
    const result = await prepare(request, signal);
    if (result.kind === "ready") result.prepared.projection.notes = notes;
    return result;
  };
  try {
    await f.key("S");
    await f.key("enter");
    let frame = await f.key("down");
    expect(frame).toContain("1 revision will be squashed.");
    const seen = new Set<string>();
    for (let i = 0; i < 15; i++) {
      expect(frame).not.toContain("will be rebased");
      for (const note of notes.slice(2))
        if (
          frame
            .split("\n")
            .map((line) => line.trim())
            .join(" ")
            .replace(/\s+/g, " ")
            .includes(note)
        )
          seen.add(note);
      expect(frame).not.toContain(notes[0]!);
      expect(frame).not.toContain("Details");
      expect(frame).toContain("Enter Squash");
      frame = await f.key("pagedown");
    }
    expect([...seen]).toEqual(notes.slice(2));
    expect(f.flow.getSnapshot().prepared?.projection.notes).toEqual(notes);
    expect(f.applied).toHaveLength(0);
  } finally {
    await f.close();
  }
});

for (const width of [28, 42, 80])
  test(`ordinary m/M selection at ${width} columns stays separate from focus and range`, async () => {
    const f = await createTestOperationHistory(width, 24, 3);
    try {
      const selected = await f.key("m");
      expect(selected).toContain("Selected");
      expect(selected).toContain("11111111");
      expect(selected).toContain("1 selected");
      expect(selected).toContain("Clear selected revisions");
      await f.key("down");
      await f.key("m");
      const before = f.controller.getSnapshot().selected;
      await f.key("M");
      expect(f.controller.getSnapshot().selected).toBe(before);
      expect(f.controller.getSnapshot().marks).toHaveLength(0);
      expect(await f.frame()).not.toContain("Clear selected revisions");
      expect(await f.frame()).not.toContain("> ");
      await f.key("m");
      await f.key("S");
      expect(f.flow.getSnapshot().sources.map((c) => c.revisionId)).toEqual([f.originalIds[1]!]);
      expect(f.flow.getSnapshot().phase).toBe("destination");
      expect(await f.frame()).not.toContain("Continue");
      expect(await f.frame()).not.toContain("Inspect");
      await f.key("escape");
      expect(f.controller.getSnapshot().marks).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

test("Navigate mouse commands use the same selection intent without moving focus", async () => {
  const f = await createTestOperationHistory();
  try {
    await f.click("Navigate");
    await f.click("Select revision");
    expect(f.controller.getSnapshot().marks).toHaveLength(1);
    expect(f.controller.getSnapshot().selected).toBe(0);
    await f.click("Navigate");
    expect(await f.frame()).toContain("Unselect revision");
    await f.click("Clear selected revisions");
    expect(f.controller.getSnapshot().marks).toHaveLength(0);
    expect(f.controller.getSnapshot().selected).toBe(0);
  } finally {
    await f.close();
  }
});

test("Clear defeats an ordinary toggle still waiting for navigation", async () => {
  const f = await createTestOperationHistory();
  let settle!: () => void;
  const waiting = new Promise<void>((resolve) => {
    settle = resolve;
  });
  try {
    await act(async () => {
      f.controller.toggleMark(1);
    });
    f.controller.settleNavigation = () => waiting;
    await f.key("m");
    await f.key("M");
    settle();
    await f.frame();
    expect(f.controller.getSnapshot().marks).toHaveLength(0);
  } finally {
    settle();
    await f.close();
  }
});

test("an accepted keyboard toggle retains its immutable identity across later focus", async () => {
  const f = await createTestOperationHistory();
  let settle!: () => void;
  const waiting = new Promise<void>((resolve) => {
    settle = resolve;
  });
  try {
    f.controller.settleNavigation = () => waiting;
    await f.key("m");
    await act(async () => {
      await f.controller.select(1, 15);
    });
    settle();
    await f.frame();
    expect(f.controller.getSnapshot().marks.map((m) => m.mark.revisionId)).toEqual([
      f.originalIds[0]!,
    ]);
  } finally {
    settle();
    await f.close();
  }
});

test("explicit selection and review range retain separate labels and clearing", async () => {
  const f = await createTestOperationHistory(80, 24, 12, false, 0, { editableQuery: true });
  try {
    await act(async () => {
      await f.controller.select(1, 15, { extend: true });
    });
    await f.key("m");
    expectTestUpperContext(await f.frame(), "Review range: 2");
    await f.key("M");
    expect(f.controller.getSelection()?.count).toBe(2);
    await f.key("m");
    await f.key("escape");
    expect(f.controller.getSelection()?.count).toBe(1);
    expect(f.controller.getSnapshot().marks).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("a pending ordinary toggle drains before Squash captures its fixed source", async () => {
  const f = await createTestOperationHistory();
  let settle!: () => void;
  const waiting = new Promise<void>((resolve) => {
    settle = resolve;
  });
  try {
    f.controller.settleNavigation = () => waiting;
    await f.key("m");
    await f.key("S");
    expect(f.flow.getSnapshot().phase).toBe("preparing");
    settle();
    await f.frame();
    expect(f.flow.getSnapshot().sources.map((c) => c.revisionId)).toEqual([f.originalIds[0]!]);
    expect(f.controller.getSnapshot().marks).toHaveLength(1);
  } finally {
    settle();
    await f.close();
  }
});

test("ordinary unresolved intent blocks keyboard/menu toggles while retaining Clear", async () => {
  const f = await createTestOperationHistory(42, 24, 3, false, 0, { editableQuery: true });
  try {
    await f.key("m");
    f.removeHistory();
    await act(async () => {
      await f.controller.refresh();
    });
    const before = f.controller.getSnapshot().marks;
    await f.key("m");
    expect(f.controller.getSnapshot().marks).toBe(before);
    expectTestUpperContext(await f.frame(), "unresolved");
    await f.key("M");
    expect(f.controller.getSnapshot().marks).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("long ordinary notices preserve minimum focused entry and full selection actions", async () => {
  const f = await createTestOperationHistory(28, 14, 3);
  try {
    await f.key("m");
    await act(async () => {
      f.controller.setNotice("Provider refresh failed: " + "long diagnostic ".repeat(100));
    });
    const frame = await f.frame();
    expect(frame).toContain("11111111");
    expect(frame).toContain("Selected");
    expect(frame).toContain("M Clear selected revisions");
    expect(frame).toContain("F10 Menu");
    expect(frame.trimEnd().split("\n").length).toBeLessThanOrEqual(14);
  } finally {
    await f.close();
  }
});

test("minimum Squash places its heading above history and keeps destination and actions complete", async () => {
  const f = await createTestOperationHistory(28, 14);
  try {
    await f.key("S");
    const ready = await f.key("down");
    const lines = ready.split("\n");
    expect(ready).toContain("↑↓ Destination");
    expect(lines.some((line) => line.includes("Enter Squash · Esc Cancel"))).toBe(true);
    expect(lines.findIndex((line) => line.trim() === "Squash")).toBeLessThan(
      lines.findIndex((line) => line.includes("Into ")),
    );
    expect(ready).toContain("22222222");
  } finally {
    await f.close();
  }
});

for (const width of [28, 80])
  test(`ordinary search retains its prompt, applied query and navigation at ${width} columns`, async () => {
    const f = await createTestOperationHistory(width, 14, 3);
    try {
      expect(await f.key("/")).toContain("/ search commits");
      await act(async () => {
        f.setup.mockInput.typeText("History subject");
      });
      expect(await f.key("enter")).toContain("/History subject");
      const selected = f.controller.getSnapshot().selected;
      await f.key("f10");
      await f.click("Navigate");
      // Wrap to the search actions using the existing scrollable menu at either width.
      await f.key("up");
      expect(await f.key("up")).toContain("Next match");
      await f.click("Next match");
      expect(f.controller.getSnapshot().selected).not.toBe(selected);
      await f.key("/");
      // The existing prompt clears its draft before a second Escape cancels it.
      expect(await f.key("escape")).toContain("/ search commits");
      expect(await f.key("escape")).toContain("/History subject");
      await f.key("m");
      await act(async () => {
        await f.controller.search("History".repeat(100));
      });
      const frame = await f.frame();
      expect(frame).toContain("M Clear selected revisions");
      expect(frame).toContain("F10 Menu");
      expect(frame).toContain(f.controller.getSelectedRow()!.commit.displayId!);
      expect(
        f.setup
          .captureSpans()
          .lines.every((line) => line.spans.reduce((n, span) => n + span.width, 0) <= width),
      ).toBe(true);
    } finally {
      await f.close();
    }
  });

test("minimum footer retains a long effective clear chord and each physical line activates once", async () => {
  const f = await createTestOperationHistory(28, 14, 3, false, 0, {
    keybindings: { "hunk.history.clearRevisionSelection": "ctrl+alt+shift+m" },
  });
  try {
    let frame = await f.key("m");
    expect(frame.replace(/\s+/g, " ")).toContain("Ctrl+Alt+M Clear selected revisions");
    expect(frame).not.toContain("…");
    expect(frame).toContain("11111111");
    expect(
      f.setup
        .captureSpans()
        .lines.every((line) => line.spans.reduce((n, span) => n + span.width, 0) <= 28),
    ).toBe(true);
    await f.click("Ctrl+Alt+M");
    expect(f.controller.getSnapshot().marks).toHaveLength(0);
    frame = await f.key("m");
    expect(frame).toContain("Clear selected revisions");
    await f.click("Clear selected revisions");
    expect(f.controller.getSnapshot().marks).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("minimum footer reflows a supported named-key chord wider than its content row", async () => {
  const f = await createTestOperationHistory(28, 14, 3, false, 0, {
    keybindings: { "hunk.history.clearRevisionSelection": "ctrl+meta+alt+shift+backspace" },
  });
  const clear = f.controller.clearRevisionMarks.bind(f.controller);
  let clears = 0;
  f.controller.clearRevisionMarks = () => {
    clears++;
    return clear();
  };
  try {
    const frame = await f.key("m");
    expect(frame.replace(/\s+/g, "")).toContain(
      "Ctrl+Cmd+Alt+Shift+BackspaceClearselectedrevisions",
    );
    expect(frame).toContain("11111111");
    expect(frame).toContain("F10 Menu");
    expect(
      f.setup
        .captureSpans()
        .lines.every((line) => line.spans.reduce((n, span) => n + span.width, 0) <= 28),
    ).toBe(true);
    for (const part of ["Ctrl+Cmd+Alt+Shift+Backsp", "ace", "Clear selected revisions"]) {
      if (!f.controller.getSnapshot().marks.length) await f.key("m");
      await f.click(part);
      expect(f.controller.getSnapshot().marks).toHaveLength(0);
    }
    expect(clears).toBe(3);
  } finally {
    await f.close();
  }
});

for (const width of [28, 42, 80])
  for (const [theme, color] of [
    ["nord", true],
    ["github-light-default", true],
    ["nord", false],
  ] as const)
    test(`ordinary four-state selection preserves IDs with hidden metadata at ${width}, ${theme}, color ${color}`, async () => {
      const f = await createTestOperationHistory(width, 24, 4, false, 20, {
        theme,
        color,
        editableQuery: true,
      });
      const background = (id: string) => {
        const row = f.setup
          .captureSpans()
          .lines.find((line) => line.spans.some((span) => span.text.includes(id)))!;
        return capturedTestColorToHex(row.spans.find((span) => span.text.includes(id))!.bg);
      };
      try {
        await act(async () => {
          f.controller.togglePresentation("author");
          f.controller.togglePresentation("date");
        });
        let frame = await f.frame();
        const focused = background("11111111");
        const ordinary = background("33333333");
        expect(focused).not.toBe(ordinary);
        frame = await f.key("m");
        expect(frame).toContain("Selected");
        expect(background("11111111")).toBe(focused);
        frame = await f.key("down");
        const selected = background("11111111");
        expect(background("22222222")).toBe(focused);
        expect(background("33333333")).toBe(ordinary);
        if (color) {
          expect(selected).not.toBe(ordinary);
          expect(selected).not.toBe(focused);
        } else expect(selected).toBe(ordinary);
        for (const id of ["11111111", "22222222", "33333333", "44444444"])
          expect(frame).toContain(id);
        for (const id of ["11111111", "22222222", "33333333", "44444444"]) {
          const lines = frame.split("\n");
          const row = lines.findIndex((line) => line.includes(id));
          expect(lines[row + 1]).not.toContain("Test");
          expect(lines[row + 1]).not.toContain("ago");
        }
        expect(
          f.setup
            .captureSpans()
            .lines.every((line) => line.spans.reduce((n, span) => n + span.width, 0) <= width),
        ).toBe(true);
        await f.key("m");
        expect(f.controller.getSnapshot().marks).toHaveLength(2);
        await f.key("M");
        expect(f.controller.getSnapshot().marks).toHaveLength(0);
        expect(background("22222222")).toBe(focused);
      } finally {
        await f.close();
      }
    });

for (const [width, height] of [
  [80, 24],
  [42, 24],
  [28, 14],
])
  test(`clean Squash notice allows ordinary review and optional dismissal at ${width}x${height}`, async () => {
    const f = await createTestOperationHistory(width, height, 12, false, 0, {
      boundedScope: width === 28,
      keybindings:
        width === 28
          ? { "hunk.history.clearRevisionSelection": "ctrl+meta+alt+shift+backspace" }
          : {},
    });
    try {
      let prepared!: ExtensionVcsMutationPrepared;
      const prepare = f.runtime.mutations!.prepare;
      f.runtime.mutations!.prepare = async (request, signal) => {
        const result = await prepare(request, signal);
        if (result.kind === "ready") prepared = result.prepared;
        return result;
      };
      f.runtime.mutations!.apply = async (handle) => {
        f.applied.push(handle);
        const result = createTestCleanSquashResult(prepared);
        result.verdict.notes.push("1 other revision rebased.");
        return result;
      };
      await f.key("S");
      await f.key("down");
      await f.key("enter");
      let text = await f.frame();
      expect(text.replace(/\s+/g, " ")).toContain("1 revision was squashed.");
      // The generic refresh acknowledgment remains outside this bounded copy change.
      expect(f.controller.getSnapshot().notice).toBe("History refreshed.");
      if (width === 42 || width === 80) expect(text).toContain("History refreshed.");
      expect(text).not.toContain("other revision rebased.");
      expect(text).not.toContain("Recorded as operation");
      expect(text).toContain("Esc Dismiss");
      expect(text).not.toContain("jj op revert");
      expect(text).toContain(width === 28 ? "22222222" : "History subject 1");
      expect(f.flow.getSnapshot().modal).toBeNull();
      const before = f.controller.getSnapshot().selected;
      await f.key("down");
      expect(f.controller.getSnapshot().selected).toBe(before + 1);
      await f.key("m");
      expect(f.controller.getSnapshot().marks).toHaveLength(1);
      await f.key("f10");
      await f.key("escape");
      expect(f.flow.getSnapshot().resultNotice).not.toBeNull();
      await f.key("shift+down");
      const range = f.controller.getSelection();
      text = await f.frame();
      expect(text).toContain(f.controller.getSelectedRow()!.commit.displayId!);
      expect(text).toContain("Esc Dismiss");
      if (width === 28) {
        expect(text).toContain("Clear selected revisions");
        expect(text.replace(/\s+/g, "")).toContain(formatKeyChord("ctrl+meta+alt+shift+backspace"));
      }
      await f.click("Esc Dismiss", undefined, MouseButton.RIGHT);
      expect(f.flow.getSnapshot().resultNotice).not.toBeNull();
      if (width === 42) await f.click("Esc Dismiss");
      else await f.key("escape");
      expect(f.flow.getSnapshot().resultNotice).toBeNull();
      expect(f.controller.getSelection()).toEqual(range);
      expect(f.controller.getSnapshot().marks).toHaveLength(1);
      text = await f.key("f10");
      expect(text).toContain("Refresh history");
      expect(text).not.toContain("Operation result");
      await f.key("escape");
      expect(f.flow.getSnapshot().result).toBeNull();
      expect(f.flow.getSnapshot().prepared).toBeNull();
      expect(f.flow.getSnapshot().modal).toBeNull();
      expect(f.flow.getSnapshot().resultNotice).toBeNull();
      expect(f.applied).toHaveLength(1);
      await f.key("enter");
      expect(f.outcomes.at(-1)?.kind).toBe("open-review");
    } finally {
      await f.close();
    }
  });

/** Require a real query header before comparing task context against visible history. */
function expectTestUpperContext(frame: string, context: string, header = true) {
  const lines = frame.split("\n");
  const policy = lines.findIndex((line) => line.includes("Launch policy"));
  const revset = lines.findIndex((line) => line.includes("Revset:"));
  const task = lines.findIndex((line) => line.includes(context));
  const body = lines.findIndex(
    (line) =>
      line.includes("Commits on") || line.includes("No commits") || /History subject \d/.test(line),
  );
  expect(task).toBeGreaterThanOrEqual(0);
  expect(body).toBeGreaterThanOrEqual(0);
  if (header) {
    expect(revset).toBeGreaterThanOrEqual(0);
    expect(policy).toBeGreaterThanOrEqual(0);
    expect(task).toBeGreaterThan(policy);
  } else {
    expect(revset).toBe(-1);
    expect(policy).toBe(-1);
  }
  expect(task).toBeLessThan(body);
  return { lines, task, body };
}

for (const width of [42, 80]) {
  test(`upper selection context follows launch policy through clear and refresh at ${width}`, async () => {
    const f = await createTestOperationHistory(width, 24, 3, false, 0, { editableQuery: true });
    try {
      expect(await f.frame()).not.toMatch(/0 selected/);
      await f.key("m");
      await f.key("down");
      await f.key("down");
      await f.key("m");
      const selected = await f.key("up");
      expectTestUpperContext(selected, "2 selected");
      expect(f.controller.getSnapshot().marks).toHaveLength(2);
      const focus = f.controller.getSnapshot().selected;
      await act(async () => {
        f.controller.setNotice("History refresh failed.");
      });
      const noticed = await f.frame();
      const view = expectTestUpperContext(noticed, "2 selected");
      expect(
        view.lines.findIndex((line) => line.includes("History refresh failed.")),
      ).toBeGreaterThan(view.body);
      await f.key("M");
      expect(f.controller.getSnapshot().selected).toBe(focus);
      expect(await f.frame()).not.toContain("2 selected");
      await act(async () => {
        f.controller.setNotice("");
      });
      await f.key("m");
      const reopen = f.runtime.reopenSource;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.runtime.reopenSource = async (...args) => {
        await gate;
        return reopen(...args);
      };
      let refreshing!: Promise<unknown>;
      await act(async () => {
        refreshing = f.controller.refresh();
        await Bun.sleep(0);
      });
      expectTestUpperContext(await f.frame(), "1 selected · checking");
      await f.key("M");
      release();
      await act(async () => {
        await refreshing;
      });
      expect(f.controller.getSnapshot().marks).toHaveLength(0);
      f.runtime.reopenSource = reopen;
      await f.key("m");
      f.failRefresh();
      await act(async () => {
        await f.controller.refresh();
      });
      expectTestUpperContext(await f.frame(), "1 selected · refresh failed");
    } finally {
      await f.close();
    }
  });
  test(`upper Squash stays before history through quiet checking ready and refusal at ${width}`, async () => {
    const f = await createTestOperationHistory(width, 24, 3, false, 0, { editableQuery: true });
    const prepare = f.runtime.mutations!.prepare;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.runtime.mutations!.prepare = async (request, signal) => {
      await gate;
      return prepare(request, signal);
    };
    try {
      const initial = await f.key("S");
      expectTestUpperContext(initial, "Squash");
      expect(initial).toContain(" From ");
      expect(initial).not.toContain(" Into ");
      expect(initial).not.toContain("will be squashed.");
      expect(initial).not.toContain("Enter Squash");
      const quiet = await f.key("down");
      expectTestUpperContext(quiet, "Squash");
      expect(quiet).not.toContain("Checking squash");
      expect(quiet).not.toContain("Enter Squash");
      await act(async () => {
        await Bun.sleep(420);
      });
      const checking = await f.frame();
      const { lines, body } = expectTestUpperContext(checking, "Squash");
      expect(lines.findIndex((line) => line.includes("Checking squash"))).toBeGreaterThan(body);
      expect(checking).not.toContain("Enter Squash");
      release();
      const ready = await f.frame();
      expectTestUpperContext(ready, "Squash");
      expect(ready).toContain("Enter Squash");
      expect(ready.split("\n").filter((line) => line.trim() === "Squash")).toHaveLength(1);
      const refused = await f.key("up");
      expectTestUpperContext(refused, "Squash");
      expect(refused).not.toContain("Enter Squash");
      expect(refused).toContain("This is the source.");
      await f.key("escape");
      expect(await f.frame()).not.toMatch(/^\s*Squash\s*$/m);
    } finally {
      release();
      await f.close();
    }
  });
}

for (const [width, height] of [
  [42, 24],
  [42, 14],
  [80, 24],
])
  test(`upper context has no fabricated launch policy at ${width}x${height}`, async () => {
    const f = await createTestOperationHistory(width, height, 3);
    try {
      const marked = await f.key("m");
      expectTestUpperContext(marked, "1 selected", false);
      expectTestUpperContext(await f.key("S"), "Squash", false);
      const ready = await f.key("down");
      expectTestUpperContext(ready, "Squash", false);
      expect(ready).toContain("22222222");
      expect(ready).toContain("Enter Squash");
    } finally {
      await f.close();
    }
  });

test("upper context preserves focused entry with custom query and scrolling warnings at42x15", async () => {
  const f = await createTestOperationHistory(42, 15, 3, false, 0, { editableQuery: true });
  const prepare = f.runtime.mutations!.prepare;
  f.runtime.mutations!.prepare = async (request, signal) => {
    const result = await prepare(request, signal);
    if (result.kind === "ready")
      result.prepared.projection.warnings = Array.from(
        { length: 8 },
        (_, i) => `Warning ${i} with a long explanation.`,
      );
    return result;
  };
  try {
    await act(async () => {
      await f.controller.replaceQuery({
        kind: "apply",
        expression: 'description("long enough expression to wrap the revset header")',
      });
    });
    await f.key("S");
    const ready = await f.key("down");
    const lines = ready.split("\n");
    expect(ready).toContain("long enough");
    const mode = lines.findIndex((line) => line.includes("Custom revset · Limit:"));
    const task = lines.findIndex((line) => line.trim() === "Squash");
    const body = lines.findIndex((line) => /History subject \d/.test(line));
    expect(mode, ready).toBeGreaterThanOrEqual(0);
    expect(task, ready).toBeGreaterThan(mode);
    expect(body, ready).toBeGreaterThan(task);
    const focused = lines.findIndex((line) => line.includes("22222222"));
    expect(focused, ready).toBeGreaterThanOrEqual(0);
    expect(lines[focused + 1], ready).toContain("Test");
    expect(lines[focused + 2], ready).not.toContain("PgUp/PgDn");
    expect(ready).toContain("Enter Squash");
    expect(ready).toContain("PgUp/PgDn");
    expect(lines.length).toBeLessThanOrEqual(16);
  } finally {
    await f.close();
  }
});

for (const [width, height, eligible] of [
  [80, 24, true],
  [120, 30, true],
  [40, 16, true],
  [33, 13, false],
  [33, 14, true],
  [28, 7, false],
] as const) {
  test(`private descriptor confirmation retains controls at ${width}x${height}`, async () => {
    const f = await createTestOperationHistory(width, height, 3);
    try {
      let prepares = 0;
      const prepare = f.runtime.mutations!.prepare;
      f.runtime.mutations!.prepare = async (request, signal) => {
        prepares++;
        return prepare(request, signal);
      };
      await act(async () => {
        await f.flow.beginSources("rebase");
        f.flow.openModal({
          presentation: "docked",
          render: () => <text>Private destination</text>,
          rows: () => 4,
          handleKey: () => false,
        });
        f.flow.start(
          {
            kind: "rebase",
            sources: [{ revisionId: f.originalIds[0]! }],
            destination: { revisionId: f.originalIds[1]! },
            placement: "onto",
            skipEmptied: false,
          },
          {
            toggles: [
              {
                id: "empty",
                label: "Abandon the moved revision if this empties it",
                shortLabel: "abandon if empty",
                key: "s",
                isOn: (r) => r.kind === "rebase" && r.skipEmptied,
                apply: (r, on) => (r.kind === "rebase" ? { ...r, skipEmptied: on } : r),
              },
              {
                id: "fixture",
                label: "Fixture option",
                shortLabel: "fixture",
                key: "t",
                isOn: (r) => r.kind === "rebase" && r.placement === "after",
                apply: (r, on) =>
                  r.kind === "rebase" ? { ...r, placement: on ? "after" : "onto" } : r,
              },
            ],
          },
        );
      });
      let frame = await f.frame();
      if (eligible) {
        expect(frame).toContain("s abandon if empty: off");
        expect(frame).toContain("t fixture: off");
        for (const label of ["Cancel", "Apply", "Details"]) expect(frame).toContain(label);
        for (let step = 0; !frame.includes("Fixture option: off") && step < 100; step++)
          frame = await f.key("down");
        expect(frame).toContain("Fixture option: off");
        await f.click("t fixture: off");
        frame = await f.frame();
        expect(frame).toContain("t fixture: on");
        expect(prepares).toBe(2);
        await f.key("t");
        expect(await f.frame()).toContain("t fixture: off");
        expect(prepares).toBe(3);
      } else {
        expect(frame).toContain("Resize");
        expect(frame).toContain("to continue.");
        expect(frame).not.toContain("Apply");
        await f.key("t");
        expect(prepares).toBe(1);
      }
      if (process.env.HK50_CAPTURE_DIR)
        writeFileSync(
          join(process.env.HK50_CAPTURE_DIR, `private-descriptors-${width}x${height}.txt`),
          frame,
        );
      expect(f.applied).toEqual([]);
    } finally {
      await f.close();
    }
  });
}

test("private dock serializes batched navigation, blocks commands and yields input to search", async () => {
  const f = await createTestOperationHistory(80, 24, 8, false, 0, { editableQuery: true });
  try {
    const keys: string[] = [];
    const entered: string[] = [];
    let textInput = false;
    await act(async () => {
      await f.flow.beginSources("rebase");
      f.flow.openModal({
        presentation: "docked",
        rows: () => 4,
        render: () => <text>Private destination</text>,
        statusLine: () => "Private status",
        rowMark: () => ({ tags: ["private-tag"], muted: true }),
        handleKey: (key, frame) => {
          keys.push(key.name);
          if (key.name === "return" || key.name === "enter") {
            entered.push(frame.highlighted!.revisionId);
            return true;
          }
          return textInput && ["f", "b", "j", "k", "/"].includes(key.name);
        },
      });
    });
    let frame = await f.frame();
    expect(frame).toContain("Private status");
    expect(frame).toContain("[private-tag]");
    await act(async () => f.setup.mockInput.pressKey("\x1b[B\r"));
    await f.frame();
    expect(entered).toEqual([f.originalIds[1]!]);
    expect(f.outcomes).toEqual([]);
    await f.click("History subject 2");
    expect(f.controller.getSnapshot().selected).toBe(2);
    const marks = f.controller.getSnapshot().marks;
    let lines = (await f.frame()).split("\n");
    const sourceY = lines.findIndex((line) => line.includes("History subject 0"));
    expect(sourceY).toBeGreaterThan(0);
    const checkboxX = lines[sourceY]!.indexOf("✓");
    expect(checkboxX).toBeGreaterThan(0);
    await act(async () => f.setup.mockMouse.click(checkboxX, sourceY));
    await f.frame();
    expect(f.controller.getSnapshot().marks).toEqual(marks);
    expect(f.controller.getSnapshot().selected).toBe(2);
    lines = (await f.frame()).split("\n");
    const otherY = lines.findIndex((line) => line.includes("History subject 3"));
    await act(async () =>
      f.setup.mockMouse.click(
        lines[otherY]!.indexOf("History subject 3"),
        otherY,
        MouseButton.LEFT,
        { modifiers: { ctrl: true } },
      ),
    );
    await f.frame();
    expect(f.controller.getSnapshot().marks).toEqual(marks);
    expect(f.controller.getSnapshot().selected).toBe(2);
    expect(f.outcomes).toEqual([]);
    const selected = f.controller.getSnapshot().selected;
    textInput = true;
    for (const key of ["f", "b", "j", "k", "/"]) await f.key(key);
    expect(f.controller.getSnapshot().selected).toBe(selected);
    expect(await f.frame()).not.toContain("/ search commits");
    textInput = false;
    for (const key of ["space", "L", "f10", "q"]) await f.key(key);
    expect(f.controller.getSnapshot().marks).toHaveLength(1);
    expect(f.outcomes).toEqual([]);
    expect(f.flow.getSnapshot().phase).toBe("destination");
    await f.key("/");
    expect(await f.frame()).toContain("/ search commits");
    const count = keys.length;
    await f.key("x");
    expect(keys).toHaveLength(count);
    await f.key("escape");
    expect(f.flow.getSnapshot().visit).not.toBeNull();
    await f.key("escape");
    expect(await f.frame()).toContain("Private status");
    await f.key("/");
    await f.key("\x03");
    await f.frame();
    expect(f.flow.getSnapshot().visit).toBeNull();
    expect(f.outcomes).toEqual([]);
    expect(f.controller.getSnapshot().selected).toBe(0);
  } finally {
    await f.close();
  }
});

for (const height of [18, 14])
  for (const graph of [false, true]) {
    test(`private dock reserves four rows and retains reading position at 80x${height}, graph ${graph}`, async () => {
      const f = await createTestOperationHistory(80, height, 12);
      try {
        await act(async () => {
          if (graph) f.controller.togglePresentation("graph");
        });
        await f.frame();
        const before = f.controller.getSnapshot().top;
        let close = () => {};
        const modal = {
          presentation: "docked" as const,
          rows: () => 4,
          render: () => (
            <box style={{ height: 4, flexShrink: 0, flexDirection: "column" }}>
              <text>Four-row private dock</text>
            </box>
          ),
          rowMark: () => ({ tags: ["private-role"], muted: true }),
          handleKey: () => false,
        };
        await act(async () => {
          await f.flow.beginSources("rebase");
          close = f.flow.openModal(modal);
        });
        let frame = await f.frame();
        expect(f.controller.getSnapshot().top).toBe(before);
        const dockLine = frame
          .split("\n")
          .findIndex((line) => line.includes("Four-row private dock"));
        expect(dockLine).toBeGreaterThan(0);
        expect(frame.split("\n").slice(dockLine).join("\n")).not.toContain("History subject");
        expect(frame).toContain("[private-role]");
        const obsolete = close;
        await act(async () => {
          close = f.flow.openModal(modal);
          obsolete();
        });
        expect(f.flow.getSnapshot().visit).not.toBeNull();
        expect(f.controller.getSnapshot().top).toBe(before);
        await act(async () =>
          f.flow.start(
            {
              kind: "rebase",
              sources: [{ revisionId: f.originalIds[0]! }],
              destination: { revisionId: f.originalIds[1]! },
              placement: "onto",
              skipEmptied: false,
            },
            {
              reopen: () => {
                close = f.flow.openModal(modal);
              },
            },
          ),
        );
        await f.frame();
        expect(f.controller.getSnapshot().top).toBe(before);
        await f.key("escape");
        frame = await f.frame();
        expect(frame).toContain("Four-row private dock");
        expect(f.controller.getSnapshot().top).toBe(before);
        if (process.env.HK50_CAPTURE_DIR)
          writeFileSync(
            join(process.env.HK50_CAPTURE_DIR, `private-dock-80x${height}-graph-${graph}.txt`),
            frame,
          );
        await act(async () => close());
        expect(await f.frame()).not.toContain("private-role");
        expect(f.controller.getSnapshot().top).toBe(before);
      } finally {
        await f.close();
      }
    });
  }

test("Abandon unresolved recovery ends its refusal before r opens Review marks without removing intent", async () => {
  const f = await createTestOperationHistory(80, 24, 3);
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      kinds: ["abandon"],
      providerVersion: "test",
    });
    await f.key("m");
    f.removeHistory();
    await act(async () => {
      await f.controller.refresh();
    });
    await f.key("f10");
    await f.click("Commit");
    await clickTestOperationMenuItem(f, "Abandon revision…");
    expect(await f.frame()).toContain("The marked revision couldn’t be resolved.");
    expect(await f.frame()).toContain("r Review unresolved");
    const marks = f.controller.getSnapshot().marks;
    await f.key("escape");
    expect(f.flow.getSnapshot().modal).toBeNull();
    const reads = f.historyReadCount();
    const refreshed = await f.key("\x12");
    expect(f.historyReadCount()).toBeGreaterThan(reads);
    expect(refreshed).not.toContain("Remove unresolved");
    expect(f.controller.getSnapshot().marks).toEqual(marks);
    const frame = await f.key("r");
    expect(frame).toContain("Review marks");
    expect(f.controller.getSnapshot().marks).toEqual(marks);
    expect(f.flow.getSnapshot().phase).toBe("idle");
    expect(f.applied).toEqual([]);
    await f.key("r");
    expect(f.controller.getSnapshot().marks).toHaveLength(0);
    expect(f.flow.getSnapshot().phase).toBe("idle");
    expect(f.applied).toEqual([]);
  } finally {
    await f.close();
  }
});

test("Abandon joins marked refresh as preparation and never queues early Enter", async () => {
  const f = await createTestOperationHistory(80, 24, 3);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = f.runtime.reopenSource!;
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      kinds: ["abandon"],
      providerVersion: "test",
    });
    await f.key("m");
    f.runtime.reopenSource = async (signal) => {
      await gate;
      return original(signal);
    };
    let refresh!: Promise<boolean>;
    await act(async () => {
      refresh = f.controller.refresh();
      await Bun.sleep(0);
    });
    await f.frame();
    let entry!: Promise<boolean>;
    await act(async () => {
      entry = f.flow.beginSources("abandon");
      await Bun.sleep(0);
    });
    await f.key("enter");
    expect(f.applied).toEqual([]);
    await act(async () => {
      await Bun.sleep(450);
    });
    expect(await f.frame()).toContain("Preparing…");
    expect(await f.frame()).not.toContain("Enter Abandon");
    await act(async () => {
      release();
      await refresh;
      await entry;
    });
    expect(await f.frame()).toContain("Enter Abandon");
    expect(f.applied).toEqual([]);
  } finally {
    release();
    await f.close();
  }
});

test("Abandon resize cannot activate an old ready mouse target before the next paint", async () => {
  const f = await createTestOperationHistory(80, 24, 3);
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      kinds: ["abandon"],
      providerVersion: "test",
    });
    await f.key("f10");
    await f.click("Commit");
    await clickTestOperationMenuItem(f, "Abandon revision…");
    const rows = (await f.frame()).split("\n");
    const y = rows.findIndex((row) => row.includes("Enter Abandon"));
    const x = rows[y]!.indexOf("Enter Abandon") + 1;
    await act(async () => {
      f.setup.resize(24, 24);
      await f.setup.mockMouse.click(x, y, MouseButton.LEFT);
    });
    expect(f.applied).toEqual([]);
    expect(await f.frame()).toContain("Resize to continue.");
  } finally {
    await f.close();
  }
});

/** Reveal an item through the existing keyboard-scrolled menu viewport, then click it. */
async function clickTestOperationMenuItem(
  f: Awaited<ReturnType<typeof createTestOperationHistory>>,
  label: string,
) {
  for (let i = 0; i < 12; i++) {
    if ((await f.frame()).includes(label)) {
      await f.click(label);
      return;
    }
    await f.key("down");
  }
  throw new Error(`Menu item not reachable: ${label}`);
}

test("New between binds each same-burst Space to its preceding highlighted revision", async () => {
  const f = await createTestOperationHistory(80, 24, 5);
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      providerVersion: "test",
      kinds: ["create"],
    });
    await f.key("\x1bn");
    expect(f.flow.getSnapshot().creation).not.toBeNull();
    await act(async () => f.setup.mockInput.pressKey("\x1b[B \x1b[B "));
    await f.frame();
    expect(f.flow.getSnapshot().creation!.after.map((r) => r.revisionId)).toEqual([
      f.originalIds[0]!,
    ]);
    expect(f.flow.getSnapshot().creation!.before.map((r) => r.revisionId)).toEqual([
      f.originalIds[1]!,
      f.originalIds[2]!,
    ]);
    expect(f.applied).toEqual([]);
  } finally {
    await f.close();
  }
});

test("New between help explains Before and keeps Space out of history paging", async () => {
  const f = await createTestOperationHistory(120, 45, 5);
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      providerVersion: "test",
      kinds: ["create"],
    });
    await f.key("\x1bn");
    expect(f.flow.getSnapshot().creation).not.toBeNull();
    await f.key("?");
    const screen = await f.frame();
    const pageDown = screen.split("\n").find((line) => line.includes("page down"));
    expect(pageDown).toBeDefined();
    expect(pageDown).not.toContain("Space");
    expect(screen).toContain("select/unselect Before");
    expect(screen).not.toContain("edit summary");
  } finally {
    await f.close();
  }
});

/** Supply only a raw-description read; these actual UI tests never grant a native writer. */
function configureTestReadOnlySummary(
  f: Awaited<ReturnType<typeof createTestOperationHistory>>,
  raw: string,
) {
  f.runtime.mutations!.availability = async () => ({
    kind: "supported",
    providerVersion: "test",
    kinds: ["describe", "undo"],
  });
  f.runtime.mutations!.descriptions = {
    read: async (source) => ({
      kind: "read",
      observation: {
        observationId: "field-observation",
        profileId: "test-display-only",
        providerVersion: "test",
        operationId: "observed",
        revision: {
          revisionId: source.revisionId,
          logicalId: source.logicalId!,
          description: raw,
          parents: [],
          bookmarks: [],
          isEmpty: true,
          isDivergent: false,
          hasConflict: false,
          isImmutable: false,
          isWorkingCopy: false,
          isRoot: false,
        },
      },
      completion: {
        readId: "field-read",
        commandStarted: true,
        wasInterrupted: false,
        settlement: {
          kind: "settled",
          readId: "field-read",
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
    dispose: async () => {},
  };
  // This provider supplies a read-only observation; the test never grants native JJ divergence writes.
  f.runtime.mutations!.prepare = async () => ({
    kind: "refused",
    reason: "Read-only field fixture.",
  });
}

for (const width of [60, 80, 120])
  test(`HK-43.2 combined markers stay outside the actual summary field at ${width}`, async () => {
    const f = await createTestOperationHistory(width, 16, 2, false, 0, {
      summaryMarkers: true,
      sourceSubject: "Summary",
    });
    const raw = "Summary\r\n\r\nbody retained";
    configureTestReadOnlySummary(f, raw);
    try {
      await f.key("e");
      for (let i = 0; i < 20 && !f.flow.getSnapshot().summary?.draft; i++) await f.frame();
      expect(f.flow.getSnapshot().summary?.draft?.text).toBe("Summary");
      // Model a peer appearing after the admitted baseline; native divergent entry stays refused.
      f.markSourceDivergent();
      await act(async () => {
        await f.controller.refresh();
      });
      expect(await f.frame()).toContain("(empty) (divergent)");
      await f.key("\x15");
      await act(async () => f.setup.mockInput.typeText("eEq"));
      const frame = await f.frame();
      expect(frame).toContain("(empty) (divergent) eEq");
      expect(f.flow.getSnapshot().summary?.draft?.text).toBe("eEq");
      expect(f.flow.getSnapshot().summary?.draft?.suffix).toBe("\r\n\r\nbody retained");
      expect(f.applied).toEqual([]);
      expect(f.outcomes).toEqual([]);
    } finally {
      await f.close();
    }
  });

for (const width of [60, 80, 120])
  for (const [theme, color] of [
    ["nord", true],
    ["github-light-default", true],
    ["nord", false],
  ] as const)
    test(`summary field carries edit focus at ${width}, ${theme}, color ${color}`, async () => {
      const f = await createTestOperationHistory(width, 24, 3, false, 0, {
        theme,
        color,
        summaryMarkers: true,
        sourceSubject: "Summary",
        sourceIndex: 1,
        sourceGraph: width === 60 ? "│ ".repeat(40) : undefined,
      });
      const raw = "Summary\r\n\r\nbody retained";
      configureTestReadOnlySummary(f, raw);
      /** Read the actual ID span background, independently of title text and editable cells. */
      const background = (id: string) => {
        const line = f.setup
          .captureSpans()
          .lines.find((row) => row.spans.some((span) => span.text.includes(id)))!;
        return capturedTestColorToHex(line.spans.find((span) => span.text.includes(id))!.bg);
      };
      try {
        if (width === 60) {
          expect(f.controller.getSnapshot().presentation.graph).toBe(true);
          expect(f.controller.getSnapshot().graphStyle).toBe("native");
          expect(f.controller.getSnapshot().rows[1]?.commit.nativeGraph?.body[0]).toBe(
            "│ ".repeat(40),
          );
        }
        await f.key("m");
        await f.key("down");
        const focused = background("22222222");
        const ordinary = background("33333333");
        const marked = background("11111111");
        const marks = f.controller.getSnapshot().marks;
        await f.key("e");
        for (let i = 0; i < 20 && !f.flow.getSnapshot().summary?.draft; i++) await f.frame();
        expect(f.flow.getSnapshot().summary?.draft?.text).toBe("Summary");
        f.markSourceDivergent();
        await act(async () => {
          await f.controller.refresh();
        });
        const frame = await f.frame();
        expect(frame.split("\n").find((line) => line.includes("11111111"))).toContain("Selected");
        const editing = frame.split("\n").find((line) => line.includes("22222222/0"))!;
        expect(editing).toContain("(empty) (divergent) Summary");
        expect(editing).not.toContain("Selected");
        expect(background("11111111")).toBe(marked);
        expect(background("22222222/0")).toBe(focused);
        expect(f.controller.getSnapshot().selected).toBe(1);
        expect(f.controller.getSnapshot().marks).toEqual(marks);
        expect(f.flow.getSnapshot().sources[0]?.revisionId).toBe(f.originalIds[1]);
        await act(async () => {
          f.setup.mockInput.typeText("x");
        });
        expect((await f.frame()).split("\n").find((line) => line.includes("22222222/0"))).toContain(
          "(empty) (divergent) Summaryx",
        );
        expect(background("11111111")).toBe(marked);
        expect(background("22222222/0")).toBe(focused);
        expect(f.flow.getSnapshot().summary?.draft?.text).toBe("Summaryx");
        expect(f.flow.getSnapshot().summary?.draft?.suffix).toBe("\r\n\r\nbody retained");
        await f.key("escape");
        await f.key("d");
        expect(f.flow.getSnapshot().visit).toBeNull();
        // Existing cancellation returns to the captured invocation, then browsing owns focus again.
        expect(f.controller.getSnapshot().selected).toBe(1);
        await f.frame();
        expect(background("11111111")).toBe(marked);
        expect(background("22222222/0")).toBe(focused);
        await f.key("up");
        expect(background("11111111")).toBe(focused);
        expect(background("22222222/0")).toBe(ordinary);
        await f.key("down");
        expect(background("22222222/0")).toBe(focused);
        expect(background("11111111")).toBe(marked);
        expect(f.controller.getSnapshot().selected).toBe(1);
        expect(f.controller.getSnapshot().marks).toEqual(marks);
        expect(f.applied).toEqual([]);
        expect(f.outcomes).toEqual([]);
      } finally {
        await f.close();
      }
    });

test("highlight-only summary focus does not invent a Selected mark", async () => {
  const f = await createTestOperationHistory(80, 24, 3);
  configureTestReadOnlySummary(f, "Summary\n\nbody");
  try {
    await f.key("e");
    for (let i = 0; i < 20 && !f.flow.getSnapshot().summary?.draft; i++) await f.frame();
    expect(f.flow.getSnapshot().summary?.draft?.text).toBe("Summary");
    expect((await f.frame()).split("\n").find((line) => line.includes("11111111"))).not.toContain(
      "Selected",
    );
    expect(f.controller.getSnapshot().marks).toEqual([]);
    await f.key("escape");
    expect(f.controller.getSnapshot().marks).toEqual([]);
    expect(f.controller.getSnapshot().selected).toBe(0);
    expect(f.applied).toEqual([]);
  } finally {
    await f.close();
  }
});

test("summary range refusal preserves the highlighted row, marks and review range", async () => {
  const f = await createTestOperationHistory(80, 24, 4, false, 0, {
    color: true,
    sourceSubject: "Summary",
  });
  configureTestReadOnlySummary(f, "Summary\n\nbody");
  const background = (id: string) => {
    const row = f.setup
      .captureSpans()
      .lines.find((line) => line.spans.some((span) => span.text.includes(id)))!;
    return capturedTestColorToHex(row.spans.find((span) => span.text.includes(id))!.bg);
  };
  try {
    await f.key("m");
    await f.key("down");
    await f.key("shift+down");
    expect(f.controller.getSnapshot().selectionAnchor).toBe(1);
    const marked = background("11111111");
    const marks = f.controller.getSnapshot().marks;
    const range = background("22222222");
    const focused = background("33333333");
    const ordinary = background("44444444");
    expect(range).not.toBe(ordinary);
    expect(range).not.toBe(focused);
    await f.key("e");
    expect(await f.frame()).toContain("Leave the review range to edit a description.");
    expect(f.flow.getSnapshot().summary?.draft).toBeNull();
    expect(f.flow.getSnapshot().sources).toEqual([]);
    expect(f.controller.getSnapshot().marks).toEqual(marks);
    expect(background("11111111")).toBe(marked);
    expect(background("22222222")).toBe(range);
    expect(background("33333333")).toBe(focused);
    expect(f.controller.getSnapshot().selected).toBe(2);
    expect(f.controller.getSnapshot().selectionAnchor).toBe(1);
    expect(f.applied).toEqual([]);
  } finally {
    await f.close();
  }
});

test("hiding a running summary releases edit focus to unchanged browsing", async () => {
  const f = await createTestOperationHistory(80, 24, 3, false, 0, {
    color: true,
    sourceSubject: "Summary",
  });
  const prepare = f.runtime.mutations!.prepare;
  configureTestReadOnlySummary(f, "Summary\n\nbody");
  // This controlled UI provider owns no native process; hold only its Apply result until Hide is painted.
  f.runtime.mutations!.prepare = async (request) => {
    const outcome = await prepare(request);
    return outcome.kind === "ready" && request.kind === "describe"
      ? { ...outcome, prepared: { ...outcome.prepared, description: request.description } }
      : outcome;
  };
  let release = () => {};
  const pending = new Promise<ExtensionVcsMutationResult>((resolve) => {
    release = () =>
      resolve({ kind: "not-run", reason: "start-failed", text: "Test process did not start" });
  });
  let calls = 0;
  f.runtime.mutations!.apply = async () => {
    calls++;
    return pending;
  };
  const background = (id: string) => {
    const row = f.setup
      .captureSpans()
      .lines.find((line) => line.spans.some((span) => span.text.includes(id)))!;
    return capturedTestColorToHex(row.spans.find((span) => span.text.includes(id))!.bg);
  };
  try {
    await f.key("m");
    await f.key("down");
    const focused = background("22222222");
    const marked = background("11111111");
    await f.key("e");
    for (let i = 0; i < 30 && !f.flow.summaryReady(); i++) await f.frame();
    expect(f.flow.summaryReady()).toBe(true);
    expect(f.flow.getSnapshot().prepared?.request).toMatchObject({
      kind: "describe",
      description: "Summary\n\nbody",
      source: { revisionId: f.originalIds[1] },
    });
    await f.key("enter");
    for (let i = 0; i < 30 && f.flow.getSnapshot().phase !== "applying"; i++) await f.frame();
    expect(f.flow.getSnapshot().phase).toBe("applying");
    expect(background("22222222")).toBe(focused);
    await f.key("escape");
    expect(f.flow.getSnapshot().summary?.hidden).toBe(true);
    await f.frame();
    expect(background("22222222")).toBe(focused);
    expect(background("11111111")).toBe(marked);
    expect(f.controller.getSnapshot().selected).toBe(1);
    expect(calls).toBe(1);
  } finally {
    release();
    await f.close();
  }
});

for (const width of [60, 80, 120])
  for (const kind of ["describe", "describe-editor"] as const)
    test(`Selected stays at its column during ${kind} admission at ${width}`, async () => {
      const f = await createTestOperationHistory(width, 24, 3, false, 0, {
        sourceSubject: "Summary",
      });
      let release!: () => void;
      const admission = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.runtime.mutations!.availability = async () => {
        await admission;
        return { kind: "unsupported", reason: "Test admission ended." };
      };
      try {
        await f.key("m");
        await f.key("down");
        const before = (await f.frame()).split("\n").find((line) => line.includes("11111111"))!;
        expect(before).toContain("Selected");
        const marks = f.controller.getSnapshot().marks;
        await f.key(kind === "describe" ? "e" : "E");
        expect(f.flow.getSnapshot().operation).toBe(kind);
        expect(f.flow.getSnapshot().phase).toBe("preparing");
        expect(f.flow.getSnapshot().summary?.draft ?? null).toBeNull();
        const during = (await f.frame()).split("\n").find((line) => line.includes("11111111"))!;
        expect(during).toContain("Selected");
        expect(during.indexOf("Summary")).toBe(before.indexOf("Summary"));
        expect(f.controller.getSnapshot().marks).toEqual(marks);
        expect(f.controller.getSnapshot().selected).toBe(1);
        expect(f.applied).toEqual([]);
      } finally {
        release();
        await f.close();
      }
    });

for (const [kind, marked] of [
  ["describe", false],
  ["describe-editor", false],
  ["abandon", true],
] as const)
  test(`description label retention does not invent marks or change ${kind} roles, marked ${marked}`, async () => {
    const f = await createTestOperationHistory(80, 24, 3);
    let release!: () => void;
    const admission = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.runtime.mutations!.availability = async () => {
      await admission;
      return { kind: "unsupported", reason: "Test admission ended." };
    };
    let entry!: Promise<boolean>;
    try {
      if (marked) await f.key("m");
      await act(async () => {
        entry = f.flow.beginSources(kind);
        await Bun.sleep(0);
      });
      expect(f.flow.getSnapshot().operation).toBe(kind);
      expect(f.flow.getSnapshot().phase).toBe("preparing");
      expect(await f.frame()).not.toContain("Selected");
      expect(f.controller.getSnapshot().marks).toHaveLength(marked ? 1 : 0);
      expect(f.applied).toEqual([]);
    } finally {
      release();
      await entry;
      await f.close();
    }
  });

for (const width of [80, 120])
  for (const mode of ["timeline", "default", "native"] as const)
    test(`Rebase honors ${mode} row style through source, destination and Find at ${width}`, async () => {
      const f = await createTestOperationHistory(width, 30, 3, false, 0, {
        graph: mode !== "timeline",
        ...(mode === "native" ? { sourceGraph: "│ ○  " } : {}),
        destinationLookup: {
          expressions: () => ({ names: "names" }),
          query: {
            open: async () => ({
              read: async () => ({ commits: [], done: true }),
              close: async () => {},
            }),
            accept: async () => {
              throw new Error("Find must not replace history");
            },
          },
        },
      });
      try {
        const ordinary = await f.frame();
        const body = (frame: string) => {
          const lines = frame.split("\n");
          const title = lines.findIndex((line) => line.includes("History subject 0"));
          expect(title, frame).toBeGreaterThanOrEqual(0);
          return lines
            .slice(title, title + (mode === "native" ? 3 : 2))
            .map((line) => line.slice(2));
        };
        const ordinaryBody = body(ordinary);
        expect(ordinaryBody[0]).toContain("11111111");
        expect(ordinaryBody[1]).toContain("Test");
        const assertActiveBody = (frame: string) => {
          if (mode !== "native") {
            expect(body(frame)).toEqual(ordinaryBody);
            return;
          }
          const lines = frame.split("\n");
          const header = lines.findIndex((line) => line.includes("11111111"));
          expect(lines[header]).toContain("<< move >>");
          expect(lines[header]).not.toContain("History subject 0");
          expect(lines[header + 1]).toContain("History subject 0");
          expect(lines.slice(header, header + 3).map((line) => line.slice(2, 8))).toEqual(
            ordinary
              .split("\n")
              .filter(
                (_, i) => i >= ordinary.split("\n").findIndex((line) => line.includes("11111111")),
              )
              .slice(0, 3)
              .map((line) => line.slice(2, 8)),
          );
        };
        await f.key("R");
        assertActiveBody(await f.frame());
        const sourceLine = (await f.frame()).split("\n").find((line) => line.includes("11111111"))!;
        await f.click("11111111", sourceLine.indexOf("11111111") + 9);
        expect(f.copied).toEqual([f.originalIds[0]!]);
        await f.click("11111111", sourceLine.indexOf("✓"));
        expect(f.flow.sourceState().targets.kind).toBe("empty");
        await f.click("11111111", sourceLine.indexOf("✓"));
        expect(f.flow.sourceState().targets.kind).toBe("ready");
        await f.key("enter");
        await f.key("down");
        assertActiveBody(await f.frame());
        const selected = f.controller.getSnapshot().selected;
        await f.key("F");
        assertActiveBody(await f.frame());
        expect(f.controller.getSnapshot().selected).toBe(selected);
        expect(f.applied).toHaveLength(0);
      } finally {
        await f.close();
      }
    });

/** Retain the actual mounted row callback so a later paint cannot replace the captured gesture. */
function retainedTestHistoryRowClick(root: Renderable, subject: string) {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    if (
      "plainText" in node &&
      typeof node.plainText === "string" &&
      node.plainText.includes(subject)
    ) {
      for (let parent: Renderable | null = node; parent; parent = parent.parent) {
        const handler = (
          parent as unknown as { _mouseListeners: { up?: (event: TuiMouseEvent) => void } }
        )._mouseListeners.up;
        if (handler) return handler.bind(parent);
      }
    }
    pending.push(...node.getChildren());
  }
  throw new Error(`No mounted row for ${subject}`);
}

for (const shift of [false, true])
  test(`retained Rebase source row ${shift ? "range" : "ordinary"} click resolves exact revision after refresh reorders rows`, async () => {
    const f = await createTestOperationHistory(80, 30, 3);
    try {
      await f.key("R");
      const click = retainedTestHistoryRowClick(f.setup.renderer.root, "History subject 0");
      await act(async () => {
        f.reverseHistory();
        await f.controller.refresh();
      });
      await act(async () => {
        click({
          button: MouseButton.LEFT,
          modifiers: { shift, ctrl: false },
          stopPropagation() {},
        } as unknown as TuiMouseEvent);
      });
      await f.frame();
      expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(f.originalIds[0]);
      expect(f.outcomes).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

test("ordinary double click never opens a different revision reusing the former row index", async () => {
  const f = await createTestOperationHistory(80, 30, 3);
  try {
    const first = retainedTestHistoryRowClick(f.setup.renderer.root, "History subject 0");
    await act(async () => {
      first({
        button: MouseButton.LEFT,
        modifiers: { shift: false, ctrl: false },
        stopPropagation() {},
      } as unknown as TuiMouseEvent);
    });
    await act(async () => {
      f.reverseHistory();
      await f.controller.refresh();
      await f.controller.first(25);
    });
    await f.frame();
    const next = retainedTestHistoryRowClick(f.setup.renderer.root, "History subject 2");
    await act(async () => {
      next({
        button: MouseButton.LEFT,
        modifiers: { shift: false, ctrl: false },
        stopPropagation() {},
      } as unknown as TuiMouseEvent);
    });
    await f.frame();
    expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(f.originalIds[2]);
    expect(f.outcomes).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("mounted native Rebase at33x18 reserves the complete focused entry before overflowing attention", async () => {
  const commits: ExtensionVcsHistoryCommit[] = Array.from({ length: 3 }, (_, i) => ({
    revisionId: `${i + 1}`.repeat(40),
    displayId: `${i + 1}`.repeat(8),
    logicalId: `geometry-${i}`,
    subject: `G${i}`,
    parentRevisionIds: [],
    authorName: "Test",
    authoredAt: "2026-11-02T00:00:00Z",
    decorations: [],
    nativeGraph: { body: ["│ ○  ", "│ │  ", "│ ╵  "], after: [] },
  }));
  const f = await createTestOperationHistory(33, 18, 3, false, 0, {
    commits,
    sourceGraph: "│ ○  ",
    editableQuery: true,
    boundedScope: true,
  });
  const prepare = f.runtime.mutations!.prepare;
  f.runtime.mutations!.prepare = async (request, signal) => {
    const result = await prepare(request, signal);
    if (result.kind === "ready")
      result.prepared.projection.warnings = Array.from(
        { length: 30 },
        (_, i) => `Material native attention ${i}`,
      );
    return result;
  };
  /** Compare all three ordinary native body rows, excluding only the operation mark gutter. */
  const focusedBody = (frame: string) => {
    const lines = frame.split("\n");
    const title = lines.findIndex((line) => line.includes("G1"));
    expect(title, frame).toBeGreaterThanOrEqual(0);
    const row = lines[title - 1]?.includes("22222222") ? title - 1 : title;
    return { row, cells: lines.slice(row, row + 3).map((line) => line.slice(2, 8)) };
  };
  try {
    const ordinary = focusedBody(await f.key("down"));
    expect(ordinary.cells).toHaveLength(3);
    expect(ordinary.cells[2]).toContain("│");
    expect(ordinary.cells[2]).not.toContain("Test");
    await f.key("home");
    await f.key("R");
    await f.key("enter");
    let frame = await f.key("down");
    const current = focusedBody(frame);
    expect(current.cells).toEqual(ordinary.cells);
    expect(frame).toContain("PgUp/PgDn Messages");
    expect(frame).toContain("Enter Rebase");
    expect(frame).toContain("Esc Cancel");
    expect(current.row + 2).toBeLessThan(
      frame.split("\n").findIndex((line) => line.includes("PgUp/PgDn Messages")),
    );
    expect(f.applied).toHaveLength(0);
    await act(async () => f.setup.resize(33, 12));
    frame = await f.frame();
    expect(frame).toContain("Resize to continue.");
    expect(frame).toContain("Esc Cancel");
    expect(frame).not.toContain("Enter Rebase");
    expect(frame).not.toContain("Material native attention");
    await f.key("enter");
    expect(f.applied).toHaveLength(0);
    await act(async () => f.setup.resize(33, 18));
    frame = await f.frame();
    expect(focusedBody(frame).cells).toEqual(ordinary.cells);
    expect(frame).toContain("Enter Rebase");
    expect(f.applied).toHaveLength(0);
  } finally {
    await f.close();
  }
});

for (const width of [33, 80, 120])
  for (const native of [false, true])
    test(`Rebase honors selected graph row style native=${native} at ${width}`, async () => {
      const f = await createTestOperationHistory(width, 24, 3, false, 0, {
        sourceSubject: "Style source",
        graph: true,
        sourceGraph: native ? "│ ○  " : undefined,
      });
      /** Read the complete source entry without treating source membership as row content. */
      const entry = (frame: string) => {
        const lines = frame.split("\n");
        const id = lines.findIndex((line) => line.includes("11111111"));
        expect(id, frame).toBeGreaterThanOrEqual(0);
        return { lines, id };
      };
      try {
        const initial = entry(await f.frame());
        const before = initial.lines
          .slice(initial.id, initial.id + (native ? 3 : 2))
          .map((s) => s.slice(3));
        const assertStyle = (frame: string) => {
          const current = entry(frame);
          if (native) {
            expect(current.lines[current.id], frame).toContain("<< move >>");
            expect(current.lines[current.id]).not.toContain("Style source");
            expect(current.lines[current.id + 1]).toContain("Style source");
            expect(
              current.lines.slice(current.id, current.id + 3).every((line) => line.includes("│")),
            ).toBe(true);
          } else {
            expect(current.lines.slice(current.id, current.id + 2).map((s) => s.slice(3))).toEqual(
              before,
            );
          }
        };
        assertStyle(await f.key("R"));
        await f.key("enter");
        assertStyle(await f.key("down"));
        expect(f.controller.getSnapshot().graphStyle).toBe(native ? "native" : "default");
        expect(f.applied).toHaveLength(0);
        const restored = entry(await f.key("escape"));
        expect(
          restored.lines.slice(restored.id, restored.id + (native ? 3 : 2)).map((s) => s.slice(3)),
        ).toEqual(before);
      } finally {
        await f.close();
      }
    });
