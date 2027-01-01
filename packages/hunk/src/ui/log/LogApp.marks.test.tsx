import type { HistoryQueryTarget } from "../../core/history/queryReplacement";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestCleanSquashResult } from "../../../../../test/helpers/mutation-result";
import { describe, expect, jest, test } from "bun:test";
import {
  MouseButton,
  TextAttributes,
  KeyEvent,
  type Renderable,
  type MouseEvent as TuiMouseEvent,
} from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { capturedTestColorToHex } from "../../../../../test/helpers/test-color-helpers";
import { contrastRatio, raiseContrastInHue } from "../lib/color";
import { measureTextWidth } from "../lib/text";
import { createTestExtensionSession } from "../../../../../test/helpers/extension-session";
import {
  TEST_DARK_HISTORY_THEME,
  TEST_LIGHT_HISTORY_THEME,
} from "../../../../../test/helpers/history-theme";
import { persistedViewPreferencesFromOptions } from "../../core/run/config";
import { createInteractiveSessionInitialization } from "../../core/session/initialization";
import type {
  ExtensionVcsHistoryCommit,
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationResult,
} from "../../extension-api/types";
import type { InteractiveHistoryRuntime } from "../history/types";
import { ThemeController } from "../theme/controller";
import { LogApp, type LogAppOutcome } from "./LogApp";
import { LogController } from "./controller";
import type { HistoryMutationModalFrame } from "./mutationFlow";
import { HistoryMutationFlowController } from "./HistoryMutationFlowController";
import { squashDockLayout } from "./HistoryOperationView";
import { resolveTheme, THEMES } from "../themes";
import {
  resolveChangeIdColors,
  resolveInteractiveLogPalette,
  resolveOperationRolePalette,
} from "./colorPolicy";
import { planHistoryRowColors } from "./rowPalette";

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
    theme?: string;
    customThemes?: InteractiveHistoryRuntime["customThemes"];
    displayIds?: string[];
    uniqueLength?: number;
    /** Change one row's provider fields, such as its names or provider-drawn graph. */
    revise?: (commit: ExtensionVcsHistoryCommit, index: number) => ExtensionVcsHistoryCommit;
    /** Open in the provider's own graph, which jj style draws. */
    nativeGraph?: boolean;
    autoRefresh?: boolean;
    commits?: ExtensionVcsHistoryCommit[];
    graph?: boolean;
    /** Serve the history page by page, so a test can hold one back. */
    pages?: (call: number) => Promise<{ commits: ExtensionVcsHistoryCommit[]; done: boolean }>;
    watch?: Pick<InteractiveHistoryRuntime, "planHistoryWatch" | "historyWatchSignature">;
    /** The operations the provider offers; Squash and Rebase unless a test asks for more. */
    kinds?: ExtensionVcsMutationPrepared["request"]["kind"][];
  } = {},
) {
  const sourceIndex = options.sourceIndex ?? 0;
  let refreshFailure = false;
  let historyReadCount = 0;
  const generatedRevisionIds = Array.from({ length: count }, (_, index) =>
    index === sourceIndex && options.sourceRevisionId
      ? options.sourceRevisionId
      : `${String(index + 1).repeat(8)}${"a".repeat(32)}`,
  );
  let commits: ExtensionVcsHistoryCommit[] =
    options.commits ??
    Array.from({ length: count }, (_, index) => ({
      revisionId: generatedRevisionIds[index]!,
      displayId:
        options.displayIds?.[index] ??
        (options.divergentSource && index < 2 ? "sameid00" : String(index + 1).repeat(8)),
      displayIdUniqueLength: options.uniqueLength,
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
      parentRevisionIds: index + 1 < count ? [generatedRevisionIds[index + 1]!] : [],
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
  if (options.revise) commits = commits.map(options.revise);
  const originalIds = commits.map((commit) => commit.revisionId);
  // A `⧉` click copies the change ID when the provider has one.
  const changeIds = commits.map((commit) => commit.logicalId ?? commit.revisionId);
  const makeSource = () => {
    const entries = [...commits];
    return {
      ...(options.sourceGraph ? { graphStyle: "native" as const } : {}),
      ...(options.nativeGraph
        ? { graphStyle: "native" as const, graphSnapshotId: "snapshot" }
        : {}),
      ...(options.editableQuery ? { expression: "all()" } : {}),
      ...(options.boundedScope
        ? { scope: { kind: "bounded" as const, boundaryRevisionId: "boundary" } }
        : {}),
      read: async () => {
        historyReadCount++;
        return options.pages ? options.pages(historyReadCount) : { commits: entries, done: true };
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
    providerId: "test",
    initialGraphView: options.graph ?? (options.nativeGraph || Boolean(options.sourceGraph)),
    providerName: "Test",
    repoRoot: "test-repo",
    notices: [],
    customThemes: options.customThemes ?? [],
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
        kinds: options.kinds ?? ["squash", "rebase"],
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
      }}
      sessionViewPreferences={preferences}
      autoRefreshEnabled={options.autoRefresh ?? false}
      onAutoRefreshEnabledChange={() => {}}
      refreshOnMountGeneration={0}
      themeController={
        new ThemeController({
          initialTheme: options.theme ?? "nord",
          customThemes: runtime.customThemes,
        })
      }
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
  const click = async (
    text: string,
    x?: number,
    button = MouseButton.LEFT,
    options?: Parameters<typeof setup.mockMouse.click>[3],
  ) => {
    const lines = (await flushTestFrame(setup)).split("\n");
    const y = lines.findIndex((line) => line.includes(text));
    if (y < 0) throw new Error(`Missing ${text}:\n${lines.join("\n")}`);
    await act(async () => {
      await setup.mockMouse.click(
        x ?? lines[y]!.indexOf(text),
        y,
        button as Parameters<typeof setup.mockMouse.click>[2],
        options,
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
    changeIds,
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
    currentRevisionIds: () => commits.map((commit) => commit.revisionId),
    /** Give one row a new commit id, as `jj describe` does outside Hunk. */
    rewriteRevision: (index: number, revisionId: string) => {
      commits = commits.map((commit, at) => (at === index ? { ...commit, revisionId } : commit));
    },
    /** Change what the provider reports next, as another terminal would, and read history again. */
    changeHistory: async (
      revise: (commit: ExtensionVcsHistoryCommit, index: number) => ExtensionVcsHistoryCommit,
    ) => {
      commits = commits.map(revise);
      await act(async () => {
        await controller.refresh();
      });
      return flushTestFrame(setup);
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

/** Read the row of keys, the last line of ordinary history. */
function readTestFooter(frame: string) {
  return frame.trimEnd().split("\n").at(-1)!.trim();
}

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

test("a held Undo or Redo key opens one question and runs nothing, and still types in the search prompt", async () => {
  const f = await createTestOperationHistory();
  const mutations = f.runtime.mutations!;
  const prepare = mutations.prepare;
  const prepares: string[] = [];
  mutations.availability = async () => ({
    kind: "supported",
    providerVersion: "test",
    kinds: ["undo", "redo"],
  });
  mutations.prepare = async (request) => {
    prepares.push(request.kind);
    const ready = await prepare(request, new AbortController().signal);
    if (ready.kind === "ready")
      ready.prepared.projection = {
        headline: `${request.kind === "undo" ? "Undo" : "Redo"} test operation?`,
        named: [],
        notes: [],
        warnings: [],
      };
    return ready;
  };
  // The terminal's own repeat mark keeps these held however slowly the test runs.
  const heldU = "\x1b[117;1:2u";
  const heldR = "\x1b[114;1:2u";
  try {
    await f.key("u");
    for (let i = 0; i < 5; i++) {
      await f.key(heldU);
      await f.key(heldR);
    }
    await f.key("u");
    const frame = await f.frame();
    expect(frame).toContain("Undo test operation?");
    expect(frame).toContain("Enter Undo · Esc Cancel");
    // A key that got past the question would have been refused as busy.
    expect(frame).not.toContain("Another history change is still active.");
    expect(prepares).toEqual(["undo"]);
    expect(f.applied).toEqual([]);
    expect(f.flow.getSnapshot().phase).toBe("confirmation");
    // Esc leaves everything as it was, and the next `u` asks again.
    expect(await f.key("escape")).not.toContain("Undo test operation?");
    expect(f.applied).toEqual([]);
    await f.key("u");
    await f.key("enter");
    expect(prepares).toEqual(["undo", "undo"]);
    expect(f.applied).toEqual(["test-preview"]);
  } finally {
    await f.close();
  }
});

test("Commit, Undo while the question shows says why nothing new happens", async () => {
  const f = await createTestOperationHistory();
  const mutations = f.runtime.mutations!;
  const prepare = mutations.prepare;
  mutations.availability = async () => ({
    kind: "supported",
    providerVersion: "test",
    kinds: ["undo", "redo"],
  });
  mutations.prepare = async (request, signal) => {
    const ready = await prepare(request, signal);
    if (ready.kind === "ready")
      ready.prepared.projection = {
        headline: "Undo test operation?",
        named: [],
        notes: [],
        warnings: [],
      };
    return ready;
  };
  try {
    expect(await f.key("u")).toContain("Undo test operation?");
    await f.key("f10");
    await f.click("Commit");
    await clickTestOperationMenuItem(f, "Undo");
    const frame = await f.frame();
    const lines = frame.split("\n");
    const rowOf = (text: string) => lines.findIndex((line) => line.includes(text));
    expect(frame).toContain("Another history change is still active.");
    expect(rowOf("Another history change")).toBe(rowOf("Undo test operation?") + 1);
    expect(rowOf("Enter Undo · Esc Cancel")).toBe(rowOf("Another history change") + 1);
    const cancelled = await f.key("escape");
    expect(cancelled).not.toContain("Undo test operation?");
    expect(cancelled).not.toContain("Another history change is still active.");
  } finally {
    await f.close();
  }
});

test("an unrelated notice stays out of the question and returns with the status line", async () => {
  const f = await createTestOperationHistory();
  const mutations = f.runtime.mutations!;
  const prepare = mutations.prepare;
  mutations.availability = async () => ({
    kind: "supported",
    providerVersion: "test",
    kinds: ["undo"],
  });
  mutations.prepare = async (request, signal) => {
    const ready = await prepare(request, signal);
    if (ready.kind === "ready")
      ready.prepared.projection = {
        headline: "Undo test operation?",
        named: [],
        notes: [],
        warnings: [],
      };
    return ready;
  };
  try {
    await act(async () => f.controller.addStartupNotices(["Test startup notice."]));
    expect(await f.frame()).toContain("Test startup notice.");
    const asking = await f.key("u");
    expect(asking).toContain("Undo test operation?");
    expect(asking).not.toContain("Test startup notice.");
    expect(await f.key("escape")).toContain("Test startup notice.");
  } finally {
    await f.close();
  }
});

for (const themeId of ["nord", "github-light-default"] as const)
  test(`the question's lines sit on the band across the whole row, the key line on the plain footer (${themeId})`, async () => {
    const f = await createTestOperationHistory(80, 24, 12, false, 0, {
      color: true,
      theme: themeId,
    });
    const mutations = f.runtime.mutations!;
    const prepare = mutations.prepare;
    mutations.availability = async () => ({
      kind: "supported",
      providerVersion: "test",
      kinds: ["undo"],
    });
    mutations.prepare = async (request, signal) => {
      const ready = await prepare(request, signal);
      if (ready.kind === "ready")
        ready.prepared.projection = {
          headline: "Undo test operation?",
          named: [],
          notes: [],
          warnings: ["Warning: Test warning."],
        };
      return ready;
    };
    const theme = resolveTheme(themeId, null);
    try {
      await f.key("u");
      const rows = f.setup.captureSpans().lines;
      const rowFor = (text: string) =>
        rows.find((line) =>
          line.spans
            .map((s) => s.text)
            .join("")
            .includes(text),
        )!;
      const backgrounds = (line: (typeof rows)[number]) =>
        new Set(line.spans.map((span) => capturedTestColorToHex(span.bg)));
      expect(backgrounds(rowFor("Undo test operation?"))).toEqual(new Set([theme.questionBand]));
      expect(backgrounds(rowFor("Warning: Test warning."))).toEqual(new Set([theme.questionBand]));
      expect(backgrounds(rowFor("Enter"))).toEqual(new Set([theme.panel]));
      expect(theme.questionBand).not.toBe(theme.panel);
      expect(
        contrastRatio(
          capturedTestColorToHex(
            rowFor("Undo test operation?").spans.find((s) => s.text.includes("test operation"))!.fg,
          )!,
          theme.questionBand,
        ),
      ).toBeGreaterThanOrEqual(4.5);
    } finally {
      await f.close();
    }
  });

/** What Abandon asks about the first revision of the history `createTestOperationHistory` opens. */
const ABANDON_TEST_QUESTION = 'Abandon 11111111 "History subject 0"?';

/** Open history that can abandon, and read how its screen rows are drawn. */
async function createTestAbandonBand(
  themeId: string,
  width = 80,
  height = 24,
  color = true,
  source: { sourceSubject?: string; uniqueLength?: number } = {},
) {
  const f = await createTestOperationHistory(width, height, 12, false, 0, {
    ...source,
    color,
    theme: themeId,
  });
  f.runtime.mutations!.availability = async () => ({
    kind: "supported",
    providerVersion: "test",
    kinds: ["abandon"],
  });
  const theme = resolveTheme(themeId, null);
  const rows = () =>
    f.setup.captureSpans().lines.map((line) => ({
      text: line.spans
        .map((span) => span.text)
        .join("")
        .trim(),
      backgrounds: new Set(line.spans.map((span) => capturedTestColorToHex(span.bg)!)),
      attributes: new Set(line.spans.map((span) => span.attributes)),
    }));
  const rowOf = (text: string) => rows().find((row) => row.text.includes(text));
  return {
    ...f,
    theme,
    bandRows: () =>
      rows()
        .filter((row) => row.backgrounds.has(theme.questionBand))
        .map((row) => row.text),
    backgroundsOf: (text: string) => rowOf(text)?.backgrounds,
    attributesOf: (text: string) => rowOf(text)?.attributes,
  };
}

for (const themeId of ["nord", "github-light-default"] as const)
  test(`Abandon's question sits on the band, and no other state of its footer does (${themeId})`, async () => {
    const f = await createTestAbandonBand(themeId);
    const mutations = f.runtime.mutations!;
    const { prepare, apply } = mutations;
    let releasePrepare!: () => void;
    let releaseApply!: () => void;
    const prepareHeld = new Promise<void>((resolve) => (releasePrepare = resolve));
    const applyHeld = new Promise<void>((resolve) => (releaseApply = resolve));
    mutations.prepare = async (request, signal) => {
      await prepareHeld;
      return prepare(request, signal);
    };
    mutations.apply = async (...args) => {
      await applyHeld;
      return apply(...args);
    };
    const panel = new Set([f.theme.panel]);
    try {
      expect(f.theme.questionBand).not.toBe(f.theme.panel);
      await f.key("a");
      expect(f.flow.getSnapshot().phase).toBe("preparing");
      // `Preparing…` waits out a short delay, so a quick check never flashes it.
      await act(async () => {
        await Bun.sleep(450);
      });
      await f.frame();
      expect(f.backgroundsOf("Preparing…")).toEqual(panel);
      expect(f.backgroundsOf("Esc Cancel")).toEqual(panel);
      expect(f.bandRows()).toEqual([]);

      await act(async () => releasePrepare());
      await f.frame();
      expect(f.bandRows()).toEqual([ABANDON_TEST_QUESTION]);
      expect(f.backgroundsOf(ABANDON_TEST_QUESTION)).toEqual(new Set([f.theme.questionBand]));
      expect(f.backgroundsOf("Enter Abandon")).toEqual(panel);

      await f.key("enter");
      expect(f.flow.getSnapshot().phase).toBe("applying");
      expect(f.backgroundsOf("Running action")).toEqual(panel);
      expect(f.bandRows()).toEqual([]);

      await act(async () => releaseApply());
      await f.frame();
      expect(f.flow.getSnapshot().phase).toBe("result");
      expect(f.backgroundsOf("Test process did not start")).toEqual(panel);
      expect(f.bandRows()).toEqual([]);
    } finally {
      releasePrepare();
      releaseApply();
      await f.close();
    }
  });

test("Abandon's question keeps the band at 32x12 and has none a column or a row smaller", async () => {
  for (const [width, height, fits] of [
    [32, 12, true],
    [31, 12, false],
    [32, 11, false],
  ] as const) {
    const f = await createTestAbandonBand("nord", width, height);
    try {
      await f.key("a");
      if (fits) {
        expect(f.bandRows()).toEqual(['Abandon 11111111 "History', 'subject 0"?']);
        for (const row of f.bandRows())
          expect(f.backgroundsOf(row)).toEqual(new Set([f.theme.questionBand]));
        expect(f.backgroundsOf("Enter Abandon")).toEqual(new Set([f.theme.panel]));
      } else {
        expect(f.backgroundsOf("Resize to continue.")).toEqual(new Set([f.theme.panel]));
        expect(f.bandRows()).toEqual([]);
      }
    } finally {
      await f.close();
    }
  }
});

test("Abandon's question has no band with color off", async () => {
  const f = await createTestAbandonBand("github-light-default", 80, 24, false);
  try {
    await f.key("a");
    expect(f.backgroundsOf(ABANDON_TEST_QUESTION)).toEqual(f.backgroundsOf("Enter Abandon")!);
    expect(f.attributesOf(ABANDON_TEST_QUESTION)).toEqual(
      new Set([TextAttributes.NONE, TextAttributes.BOLD]),
    );
  } finally {
    await f.close();
  }
});

for (const [name, sourceSubject, lines] of [
  ["UTF-8 text", "café 東京", ['Abandon 11111111 "café 東京"?']],
  ["no description", "(no description set)", ["Abandon 11111111 (no description set)?"]],
  ["quotes in its title", 'say "hi"', ['Abandon 11111111 "say "hi""?']],
  [
    "a title wider than the window",
    "keep every line of the notes I wrote",
    ['Abandon 11111111 "keep every line of the', 'notes I wrote"?'],
  ],
] as const)
  test(`Abandon asks about a revision with ${name}`, async () => {
    const f = await createTestAbandonBand("nord", 44, 24, true, { sourceSubject });
    try {
      await f.key("a");
      expect(f.bandRows()).toEqual([...lines]);
    } finally {
      await f.close();
    }
  });

test("Abandon's question keeps its colors on its own text, and its band off the scroll hint", async () => {
  const f = await createTestAbandonBand("nord", 32, 12, true, {
    sourceSubject: `${"long words ".repeat(30)}end`,
    uniqueLength: 3,
  });
  /** Read the band's rows, and the text on them drawn in the change id's two styles or the verb's. */
  const read = () => {
    const rows = f.bandRows();
    const apart = [f.theme.questionVerb, readTestQuestionIds(f.theme).unique].map((color) =>
      color.toLowerCase(),
    );
    const styled = f.setup
      .captureSpans()
      .lines.filter((line) =>
        rows.includes(
          line.spans
            .map((span) => span.text)
            .join("")
            .trim(),
        ),
      )
      .flatMap((line) => line.spans)
      .filter((span) => span.text.trim() && apart.includes(capturedTestColorToHex(span.fg)!))
      .map((span) => span.text.trim());
    return { rows, styled };
  };
  try {
    await f.key("a");
    const top = read();
    expect(top.rows[0]).toContain("Abandon 11111111");
    expect(top.styled).toEqual(["Abandon", "111"]);
    const hint = (await f.frame()).split("\n").find((line) => line.includes("PgUp"))!;
    expect(hint).toBeDefined();
    expect(f.backgroundsOf(hint.trim())).toEqual(new Set([f.theme.panel]));

    await f.key("pagedown");
    const lower = read();
    expect(lower.rows.length).toBeGreaterThan(0);
    expect(lower.rows.join(" ")).not.toContain("Abandon");
    expect(lower.styled).toEqual([]);
  } finally {
    await f.close();
  }
});

/** Answer each Abandon preview with the next of these unsaved files and conflict warnings. */
function answerTestAbandon(
  f: Awaited<ReturnType<typeof createTestAbandonBand>>,
  answers: ReadonlyArray<{ paths?: string[]; warnings?: string[]; revisionId?: string }>,
) {
  const mutations = f.runtime.mutations!;
  const { prepare } = mutations;
  let next = 0;
  const answer = async (request: ExtensionVcsMutationRequest) => {
    const ready = await prepare(request, new AbortController().signal);
    if (ready.kind !== "ready" || request.kind !== "abandon") throw new Error("unreachable");
    const { paths, warnings = [], revisionId } = answers[Math.min(next++, answers.length - 1)]!;
    const source = {
      ...ready.prepared.facts.revisions[0]!,
      revisionId: revisionId ?? request.sources[0].revisionId,
      isWorkingCopy: request.sources[0].revisionId === f.originalIds[0],
    };
    return {
      ...ready,
      prepared: {
        ...ready.prepared,
        handleId: `answer-${next}`,
        facts: {
          ...ready.prepared.facts,
          revisions: [source],
          files: paths ? { kind: "pending" as const, paths } : { kind: "clean" as const },
        },
        projection: { ...ready.prepared.projection, warnings },
      },
    };
  };
  mutations.prepare = answer;
  /** Let Enter find that something changed, with the next answer as the new preview. */
  mutations.apply = async (handle) => {
    f.applied.push(handle);
    const { request } = f.flow.getSnapshot();
    return {
      kind: "not-run",
      reason: "changed",
      detail: "The captured revision could not be validated.",
      revisions: [],
      refreshed: await answer(request!),
    };
  };
}

for (const themeId of ["nord", "github-light-default"] as const)
  test(`Abandon says on the band what else goes, only where something does (${themeId})`, async () => {
    const f = await createTestAbandonBand(themeId);
    const conflict = "JJ will create conflicts in 2 descendants.";
    answerTestAbandon(f, [
      { paths: ["notes.txt", "src/app.ts"], warnings: [conflict] },
      { paths: ["notes.txt", "src/app.ts"] },
    ]);
    try {
      await f.key("a");
      const files = "Unsaved edits go with it: notes.txt, src/app.ts";
      expect(f.bandRows()).toEqual([ABANDON_TEST_QUESTION, files, conflict]);
      for (const row of [files, conflict])
        expect(f.backgroundsOf(row)).toEqual(new Set([f.theme.questionBand]));
      expect(f.backgroundsOf("Enter Abandon")).toEqual(new Set([f.theme.panel]));
      // Another revision leaves the unsaved files where they are.
      await f.key("down");
      await f.frame();
      expect(f.bandRows()).toEqual(['Abandon 22222222 "History subject 1"?']);
    } finally {
      await f.close();
    }
  });

test("what else an Abandon takes reads on the band in every theme", () => {
  const faint = THEMES.filter((theme) => contrastRatio(theme.text, theme.questionBand) < 4.5);
  expect(faint.map((theme) => theme.id)).toEqual([]);
});

test("Abandon asks again when what goes with it changed, and forgets that on another row", async () => {
  const f = await createTestAbandonBand("nord");
  answerTestAbandon(f, [
    { paths: ["a.txt", "b.txt", "c.txt"] },
    {
      paths: ["z.txt", "a.txt", "b.txt", "c.txt"],
      warnings: ["JJ will create conflicts in 1 descendant."],
    },
    {},
  ]);
  const changed = "This changed. Check again, then press Enter.";
  try {
    await f.key("a");
    expect(f.bandRows()).toEqual([
      ABANDON_TEST_QUESTION,
      "Unsaved edits go with it: a.txt, b.txt, c.txt",
    ]);
    await f.key("enter");
    await f.frame();
    expect(f.applied).toEqual(["answer-1"]);
    expect(f.flow.getSnapshot().phase).toBe("confirmation");
    expect(f.bandRows()).toEqual([
      ABANDON_TEST_QUESTION,
      "Unsaved edits go with it: z.txt, a.txt, b.txt and 1 more file",
      "JJ will create conflicts in 1 descendant.",
      changed,
    ]);
    expect(await f.frame()).toContain("Enter Abandon");
    // It says nothing about the next row, not even while that one is being checked.
    const mutations = f.runtime.mutations!;
    const { prepare } = mutations;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    mutations.prepare = async (...args) => {
      await held;
      return prepare(...args);
    };
    await f.key("down");
    expect(f.flow.getSnapshot().phase).not.toBe("applying");
    expect(await f.frame()).not.toContain(changed);
    await act(async () => release());
    await f.frame();
    expect(f.bandRows()).toEqual(['Abandon 22222222 "History subject 1"?']);
  } finally {
    await f.close();
  }
});

test("a highlight that moved while Enter was checking gets its own question", async () => {
  const f = await createTestAbandonBand("nord");
  answerTestAbandon(f, [{ paths: ["a.txt"] }, { paths: ["a.txt", "b.txt"] }, {}]);
  const mutations = f.runtime.mutations!;
  const { apply } = mutations;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  mutations.apply = async (...args) => {
    await held;
    return apply(...args);
  };
  try {
    await f.key("a");
    await f.key("enter");
    expect(f.flow.getSnapshot().phase).toBe("applying");
    await act(async () => {
      await f.controller.select(1, 20);
      release();
    });
    const text = await f.frame();
    expect(f.bandRows()).toEqual(['Abandon 22222222 "History subject 1"?']);
    expect(text).not.toContain("This changed.");
    expect(f.flow.getSnapshot().sources.map((commit) => commit.revisionId)).toEqual([
      f.originalIds[1]!,
    ]);
  } finally {
    await f.close();
  }
});

test("another key ends a held Enter, so the next row's Abandon takes a quick one", async () => {
  const f = await createTestAbandonBand("nord");
  answerTestAbandon(f, [{ paths: ["a.txt"] }, { paths: ["a.txt", "b.txt"] }, {}]);
  const reasons: string[] = [];
  const stop = f.flow.subscribe(() => {
    const { sources, reason } = f.flow.getSnapshot();
    if (sources[0]?.revisionId === f.originalIds[1]) reasons.push(reason);
  });
  try {
    await f.key("a");
    await f.key("enter");
    await f.frame();
    expect(f.bandRows()).toContain("This changed. Check again, then press Enter.");
    await f.key("down");
    await f.frame();
    expect(f.bandRows()).toEqual(['Abandon 22222222 "History subject 1"?']);
    // Not for one moment does the next row carry the last row's sentence.
    expect(reasons.filter(Boolean)).toEqual([]);
    await f.key("enter");
    expect(f.applied).toEqual(["answer-1", "answer-3"]);
  } finally {
    stop();
    await f.close();
  }
});

test("a held Enter doesn't answer Abandon's question when it comes again", async () => {
  const f = await createTestAbandonBand("nord");
  answerTestAbandon(f, [{ paths: ["a.txt"] }, { paths: ["a.txt", "b.txt"] }]);
  try {
    await f.key("a");
    await f.key("enter");
    // Many terminals send a held key as plain presses: the first after a longer wait, then fast.
    await act(async () => Bun.sleep(660));
    for (let press = 0; press < 20; press++) {
      await f.key("enter");
      await act(async () => Bun.sleep(30));
    }
    expect(f.applied).toEqual(["answer-1"]);
    expect(f.bandRows()).toContain("Unsaved edits go with it: a.txt, b.txt");
    await act(async () => Bun.sleep(1020));
    await f.key("enter");
    expect(f.applied).toEqual(["answer-1", "answer-2"]);
  } finally {
    await f.close();
  }
});

for (const by of ["PgDn", "wheel"] as const)
  test(`Abandon's lines start over when the window gets wider, so none is skipped (${by})`, async () => {
    const f = await createTestAbandonBand("nord", 32, 12);
    const down = () =>
      by === "PgDn"
        ? f.key("pagedown")
        : act(async () => {
            await f.setup.mockMouse.scroll(4, 9, "down");
          });
    answerTestAbandon(f, [
      {
        paths: ["first-file.txt", "second-file.txt", "third-file.txt"],
        warnings: ["JJ will create conflicts in 1 descendant."],
      },
    ]);
    try {
      await f.key("a");
      for (let page = 0; page < 3; page++) await down();
      expect(await f.frame()).not.toContain("Enter Abandon");
      await act(async () => f.setup.resize(60, 12));
      const text = await f.frame();
      expect(text).toContain(ABANDON_TEST_QUESTION);
      expect(text).not.toContain("Enter Abandon");
      for (let page = 0; page < 9; page++) await down();
      expect(await f.frame()).toContain("Enter Abandon");
    } finally {
      await f.close();
    }
  });

test("Abandon's Enter waits in a very small window until every line was on screen", async () => {
  const conflict = "JJ will create conflicts in 2 descendants.";
  for (const [width, warnings] of [
    [32, []],
    [80, [conflict, "One more."]],
  ] as const) {
    const f = await createTestAbandonBand("nord", width, 12);
    answerTestAbandon(f, [{ paths: ["a.txt"], warnings: [...warnings] }]);
    const last = warnings.at(-1) ?? "a.txt";
    try {
      await f.key("a");
      let text = await f.frame();
      let pages = 0;
      while (!text.includes(last)) {
        expect(text).toContain("PgUp/PgDn");
        expect(text).not.toContain("Enter Abandon");
        await f.key("enter");
        expect(f.applied).toEqual([]);
        await f.key("pagedown");
        text = await f.frame();
        if (++pages > 9) throw new Error(`Never showed ${last}`);
      }
      expect(pages).toBeGreaterThan(0);
      expect(text).toContain("Enter Abandon");
      await f.key("enter");
      expect(f.applied).toEqual(["answer-1"]);
    } finally {
      await f.close();
    }
  }
  // A question with nothing else to say keeps Enter, even when its title has to scroll.
  const f = await createTestAbandonBand("nord", 32, 12, true, {
    sourceSubject: "a title that is far too long for a window as small as this one is".repeat(2),
  });
  try {
    await f.key("a");
    const text = await f.frame();
    expect(text).toContain("PgUp/PgDn");
    expect(text).toContain("Enter Abandon");
  } finally {
    await f.close();
  }
});

test("Abandon ends when the change it would ask about is another revision", async () => {
  const f = await createTestAbandonBand("nord");
  answerTestAbandon(f, [{}, { revisionId: "f".repeat(40) }]);
  try {
    await f.key("a");
    await f.key("enter");
    const text = await f.frame();
    expect(f.flow.getSnapshot().phase).toBe("result");
    expect(text).toContain("The captured revision could not be validated.");
    expect(f.bandRows()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("Abandon's question names the captured revision while another one is highlighted", async () => {
  const f = await createTestAbandonBand("nord");
  try {
    await f.key("m");
    await f.key("down");
    await f.key("a");
    expect(f.controller.getSnapshot().selected).toBe(1);
    expect(f.bandRows()).toEqual([ABANDON_TEST_QUESTION]);
  } finally {
    await f.close();
  }
});

for (const [themeId, color] of [
  ["nord", true],
  ["github-light-default", true],
  ["github-light-default", false],
] as const)
  test(`Abandon's question draws its verb and change id as Undo's does (${themeId}, color ${color})`, async () => {
    const f = await createTestAbandonBand(themeId, 80, 24, color, { uniqueLength: 3 });
    try {
      await f.key("a");
      const line = f.setup.captureSpans().lines.find((row) =>
        row.spans
          .map((span) => span.text)
          .join("")
          .includes(ABANDON_TEST_QUESTION),
      )!;
      const plain = capturedTestColorToHex(line.spans.at(-1)!.fg)!;
      const drawn = line.spans
        .filter((span) => span.text.trim())
        .map((span) => ({
          text: span.text.trim(),
          fg: capturedTestColorToHex(span.fg),
          bold: Boolean(span.attributes & TextAttributes.BOLD),
        }));
      const ink = (hex: string) => (color ? hex.toLowerCase() : plain);
      expect(drawn).toEqual([
        { text: "Abandon", fg: ink(f.theme.questionVerb), bold: true },
        { text: "111", fg: ink(readTestQuestionIds(f.theme).unique), bold: true },
        // The rest of the id has the question's own color, so the screen gives both back as one span.
        { text: '11111 "History subject 0"?', fg: ink(f.theme.text), bold: false },
      ]);
    } finally {
      await f.close();
    }
  });

for (const [themeId, color] of [
  ["nord", true],
  ["github-light-default", true],
  ["github-light-default", false],
] as const)
  test(`the question draws its verb and change ids apart (${themeId}, color ${color})`, async () => {
    const f = await createTestOperationHistory(50, 24, 12, false, 0, { color, theme: themeId });
    const mutations = f.runtime.mutations!;
    const prepare = mutations.prepare;
    mutations.availability = async () => ({
      kind: "supported",
      providerVersion: "test",
      kinds: ["undo"],
    });
    const headline = 'Undo abandon commit zskonqns "sort dates newest first" and uynomktk "tidy"?';
    mutations.prepare = async (request, signal) => {
      const ready = await prepare(request, signal);
      if (ready.kind === "ready")
        ready.prepared.projection = {
          headline,
          changeIds: [
            { start: headline.indexOf("zskonqns"), length: 8, uniqueLength: 2 },
            { start: headline.indexOf("uynomktk"), length: 8, uniqueLength: 3 },
          ],
          named: [],
          notes: [],
          warnings: [],
        };
      return ready;
    };
    const theme = resolveTheme(themeId, null);
    try {
      await f.key("u");
      const spans = f.setup.captureSpans().lines.flatMap((line) => line.spans);
      // Unstyled neighbours share one span, so fall back to the span that holds the text.
      const drawn = (text: string) => {
        const span =
          spans.find((candidate) => candidate.text === text) ??
          spans.find((candidate) => candidate.text.includes(text));
        if (!span) throw new Error(`Missing ${JSON.stringify(text)}`);
        return {
          fg: capturedTestColorToHex(span.fg),
          bold: Boolean(span.attributes & TextAttributes.BOLD),
        };
      };
      // Without color every ink is the plain foreground, and bold alone sets them apart.
      const plain = drawn(" abandon commit ");
      const ink = (hex: string) => (color ? hex.toLowerCase() : plain.fg);
      expect(drawn("Undo")).toEqual({ fg: ink(theme.questionVerb), bold: true });
      for (const [unique, rest] of [
        ["zs", "konqns"],
        ["uyn", "omktk"],
      ] as const) {
        expect(drawn(unique)).toEqual({ fg: ink(readTestQuestionIds(theme).unique), bold: true });
        expect(drawn(rest)).toEqual({ fg: ink(readTestQuestionIds(theme).rest), bold: false });
      }
      expect(plain).toEqual({ fg: ink(theme.text), bold: false });
    } finally {
      await f.close();
    }
  });

test("u and r type into the search prompt without asking anything", async () => {
  const f = await createTestOperationHistory(80, 24, 12, false, 0, { editableQuery: true });
  const mutations = f.runtime.mutations!;
  const prepare = mutations.prepare;
  let prepares = 0;
  mutations.availability = async () => ({
    kind: "supported",
    providerVersion: "test",
    kinds: ["undo", "redo"],
  });
  mutations.prepare = async (request, signal) => {
    prepares++;
    return prepare(request, signal);
  };
  try {
    await f.key("/");
    await f.key("u");
    expect(await f.key("u")).toContain("/ uu");
    expect(prepares).toBe(0);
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
        expect(frame).toContain(width === 32 ? 'Abandon 11111111 "History' : ABANDON_TEST_QUESTION);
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
        expect(frame).toContain(
          width === 32 ? 'Abandon sameid00 "Same' : 'Abandon sameid00 "Same divergent title"?',
        );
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
        planHistoryWatch: () => ({ coverage: "poll-only", targets: [] }),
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
    // The period starts with one refresh, because nothing yet says that the rows are current.
    await waitFor(
      () => f.controller.acceptedRefreshes() === 1,
      "the refresh that starts the watch",
    );
    expect(f.historyReadCount()).toBe(2);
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
    expect(f.historyReadCount()).toBe(2);
    expect(readPhases).toEqual([]);

    await f.key("enter");
    expect(f.flow.getSnapshot().phase).toBe("applying");
    expect(f.applied).toHaveLength(1);
    expect(f.historyReadCount()).toBe(2);
    await act(async () => finishApply(actual));
    await waitFor(() => cleaning, "post-run refresh and held cleanup");
    expect(f.flow.getSnapshot().phase).toBe("applying");
    expect(f.flow.getSnapshot().visit).not.toBeNull();
    expect(f.historyReadCount()).toBe(3);
    expect(readPhases).toEqual(["applying"]);
    expect(await f.frame()).not.toContain("Abandon actual result");

    await act(async () => finishCleanup());
    await waitFor(() => f.historyReadCount() === 4, "deferred automatic refresh after the result");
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
    keybindings: { "hunk.history.refresh": "ctrl+l" },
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
    await f.key("\x0c");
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
    // Every operation refuses until history is refreshed, Undo too, so none is in the footer.
    expect(readTestFooter(await f.key("escape"))).toBe("M Clear · Enter Open · F10 Menu");
    await f.key("\x0c");
    expect(f.flow.getSnapshot().refreshFailed).toBe(true);
    await act(async () => {
      expect(await f.flow.beginSources("rebase")).toBe(false);
    });
    f.recoverRefresh();
    await f.key("\x0c");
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

test("R opens destination directly on single selected mark or highlight with source caption", async () => {
  const f = await createTestOperationHistory();
  try {
    const frame = await f.key("R");
    expect(frame).toContain("Rebase · 1 revision");
    expect(frame).toContain("This is the source. Pick another revision as the destination.");
    expect(frame).toContain("<< onto >> rebase revisions 11111111 onto 11111111");
    expect(f.flow.getSnapshot().phase).toBe("destination");
    expect(f.flow.indicator(f.originalIds[0]!)).toBe("✓");
    await f.key("escape");
    expect(f.flow.getSnapshot().visit).toBeNull();
  } finally {
    await f.close();
  }
});

test("Rebase of two marked revisions labels both, counts them, and Esc gives the marks back", async () => {
  const f = await createTestOperationHistory();
  try {
    await f.key("m");
    await f.key("down");
    await f.key("m");
    // Row 1 is highlighted; rows 0 and 1 are marked.
    const highlightedBefore = f.controller.getSelectedRow()!.commit.revisionId;
    const opened = await f.key("R");
    expect(opened).toContain("Rebase · 2 revisions");
    expect(opened.match(/<< move >>/g)).toHaveLength(2);
    expect(opened).toContain("This revision moves too. Pick another one as the destination.");
    expect(opened).not.toContain("Enter Rebase");
    await f.key("down");
    await f.key("down");
    const ids = f.flow.getSnapshot().sources.map((source) => source.displayId);
    expect((await f.frame()).replace(/\s+/g, " ")).toContain(
      `<< onto >> rebase revisions ${ids.join(" ")} onto`,
    );
    await f.key("escape");
    expect(f.flow.getSnapshot().visit).toBeNull();
    expect(f.controller.getSelectedRow()!.commit.revisionId).toBe(highlightedBefore);
    expect(f.controller.getSnapshot().marks).toHaveLength(2);
    expect(f.applied).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("menu entry starts selection even with remapped ordinary Rebase/Squash keys", async () => {
  const f = await createTestOperationHistory();
  try {
    f.runtime.keybindings = { "hunk.history.squash": "ctrl+s", "hunk.history.rebase": "ctrl+l" };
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

test("destination navigation never inherits visual-range extension", async () => {
  const f = await createTestOperationHistory();
  try {
    await f.key("R");
    expect(f.flow.getSnapshot().phase).toBe("destination");
    await f.key("down");
    expect(f.controller.getSelection()?.count).toBe(1);
    expect(f.controller.getSnapshot().visualSelectionActive).toBe(false);
    expect(f.controller.getSnapshot().selectionAnchor).toBeNull();
    await f.key("shift+down");
    expect(f.controller.getSnapshot().selected).toBe(1);
    expect(f.controller.getSnapshot().marks).toHaveLength(0);
    expect(await f.frame()).toContain(`<< onto >> rebase revisions 11111111 onto 22222222`);
  } finally {
    await f.close();
  }
});

test("a held n asks for one new revision, not one for every repeat", async () => {
  const f = await createTestOperationHistory();
  let created = 0;
  f.flow.createRevision = async () => {
    created++;
    return true;
  };
  try {
    for (const eventType of ["press", "repeat", "repeat"] as const)
      await act(async () => {
        f.setup.renderer.keyInput.emit(
          "keypress",
          new KeyEvent({
            name: "n",
            ctrl: false,
            meta: false,
            shift: false,
            option: false,
            sequence: "n",
            number: false,
            raw: "n",
            eventType,
            source: "kitty",
          }),
        );
      });
    expect(created).toBe(1);
  } finally {
    await f.close();
  }
});

for (const key of ["i", "D"])
  test(`${key} on an immutable revision answers in one line and opens nothing`, async () => {
    const f = await createTestOperationHistory(80, 24, 12, true);
    try {
      await f.key("m");
      await f.key("down");
      await f.key(key);
      expect(await f.frame()).toContain("This revision is immutable.");
      expect(f.flow.getSnapshot()).toMatchObject({ visit: null, phase: "idle" });
      expect(f.controller.getSnapshot().marks).toHaveLength(1);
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
      expect(selected).toContain("✓ ");
      expect(selected).toContain("11111111");
      expect(selected).toContain("1 selected");
      const keys = readTestFooter(selected);
      expect(keys).toStartWith("m Unselect · ");
      // At 28 columns Clear has no room; its key still works.
      if (width > 28) expect(keys).toContain(" · M Clear · ");
      await f.key("down");
      await f.key("m");
      const before = f.controller.getSnapshot().selected;
      await f.key("M");
      expect(f.controller.getSnapshot().selected).toBe(before);
      expect(f.controller.getSnapshot().marks).toHaveLength(0);
      expect(readTestFooter(await f.frame())).not.toContain("M Clear");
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
    expect(frame).toContain("✓ ");
    expect(readTestFooter(frame)).toBe("m Unselect · F10 Menu");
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

test("history redraws the summary operation after each key", async () => {
  const f = await createTestOperationHistory(100, 24, 3, false, 0, {
    sourceSubject: "Summary",
    sourceIndex: 1,
  });
  configureTestReadOnlySummary(f, "Summary");
  try {
    await f.key("down");
    await f.key("i");
    for (let i = 0; i < 20 && !f.flow.getSnapshot().summary?.draft; i++) await f.frame();
    expect(await f.key("x")).toContain("Summaryx");
    expect(await f.key("y")).toContain("Summaryxy");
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
      await f.click(width === 28 ? "Nav" : "Navigate");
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
      expect(readTestFooter(frame)).toStartWith("m Unselect · ");
      expect(readTestFooter(frame)).toEndWith(" · F10 Menu");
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

test("a chord too long for the footer is left out, and still clears", async () => {
  const f = await createTestOperationHistory(42, 14, 3, false, 0, {
    keybindings: { "hunk.history.clearRevisionSelection": "ctrl+alt+shift+m" },
  });
  try {
    const wide = await f.key("m");
    expect(readTestFooter(wide)).toBe("m Unselect · Ctrl+Alt+M Clear · F10 Menu");
    await f.click("Ctrl+Alt+M");
    expect(f.controller.getSnapshot().marks).toHaveLength(0);
    await f.key("m");
    await act(async () => f.setup.resize(28, 14));
    const narrow = await f.frame();
    expect(readTestFooter(narrow)).toBe("m Unselect · F10 Menu");
    expect(narrow).toContain("11111111");
    // Ctrl+Alt+Shift+M as a terminal with the kitty keyboard protocol sends it.
    await f.key("\x1b[109;8u");
    expect(f.controller.getSnapshot().marks).toHaveLength(0);
    expect(readTestFooter(await f.frame())).toBe("m Select · F10 Menu");
  } finally {
    await f.close();
  }
});

test("a click on a footer key runs that key's own command", async () => {
  for (const [label, operation] of [
    ["i Edit summary", "describe"],
    ["n New", "create"],
    ["S Squash", "squash"],
    ["R Rebase", "rebase"],
    ["a Abandon", "abandon"],
    ["u Undo", "undo"],
  ] as const) {
    const f = await createTestOperationHistory(140, 24, 4);
    try {
      const begun: string[] = [];
      f.flow.beginSources = async (kind) => {
        begun.push(kind);
        return true;
      };
      await f.click(label);
      expect(begun).toEqual([operation]);
    } finally {
      await f.close();
    }
  }
  const f = await createTestOperationHistory(140, 24, 4);
  try {
    await f.click("m Select");
    expect(f.controller.getSnapshot().marks).toHaveLength(1);
    await f.click("M Clear");
    expect(f.controller.getSnapshot().marks).toHaveLength(0);
    expect(await f.click("F10 Menu")).toContain("Refresh history");
    await f.key("escape");
    await f.click("Enter Open");
    expect(f.outcomes.at(-1)?.kind).toBe("open-review");
  } finally {
    await f.close();
  }
});

test("Edit summary refuses an immutable revision in the same words for a click and its key", async () => {
  const f = await createTestOperationHistory(140, 24, 4, true);
  try {
    const before = readTestFooter(await f.frame());
    // The highlight on a revision that can't change takes no key out of the row.
    expect(readTestFooter(await f.key("down"))).toBe(before);
    expect(await f.click("i Edit summary")).toContain("This revision is immutable.");
    await f.key("up");
    expect(await f.frame()).not.toContain("This revision is immutable.");
    await f.key("down");
    expect(await f.key("i")).toContain("This revision is immutable.");
    // Selected, it takes out the keys that would always refuse it.
    expect(readTestFooter(await f.key("m"))).toBe(
      "m Unselect · M Clear · n New · u Undo · Enter Open · F10 Menu",
    );
  } finally {
    await f.close();
  }
});

test("the footer leaves out Edit summary where its editor has no room", async () => {
  for (const [width, height, isThere] of [
    [60, 16, true],
    [59, 16, false],
    [60, 15, false],
  ] as const) {
    const f = await createTestOperationHistory(width, height, 4);
    try {
      expect(readTestFooter(await f.frame()).includes("i Edit summary")).toBe(isThere);
    } finally {
      await f.close();
    }
  }
});

/** Hold the next history reads until released, each ending as the fixture says by then. */
function holdTestRefresh(
  f: Awaited<ReturnType<typeof createTestOperationHistory>>,
  shouldApply?: () => boolean,
) {
  const reopen = f.runtime.reopenSource;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  f.runtime.reopenSource = async (...args) => {
    await held;
    return reopen(...args);
  };
  let finished!: Promise<boolean>;
  return {
    start: async () => {
      await act(async () => {
        finished = f.controller.refresh(shouldApply);
        await Promise.resolve();
      });
      expect(f.controller.getSnapshot().markStatus).toBe("checking");
    },
    end: async () => {
      release();
      await act(async () => void (await finished));
      f.runtime.reopenSource = reopen;
    },
  };
}

const TEST_ONE_SELECTED =
  "m Unselect · M Clear · n New · S Squash · R Rebase · a Abandon · u Undo · Enter Open · F10 Menu";
const TEST_NONE_SELECTED =
  "m Select · i Edit summary · n New · S Squash · R Rebase · a Abandon · u Undo · Enter Open · F10 Menu";
const TEST_BROKEN_SELECTION = "M Clear · u Undo · Enter Open · F10 Menu";

/** Let the fixture read one description, as Edit summary needs. */
function offerTestDescription(
  f: Awaited<ReturnType<typeof createTestOperationHistory>>,
  raw: string,
) {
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
}

const TEST_FOOTER_OPERATIONS: Record<string, string> = {
  i: "describe",
  n: "create",
  S: "squash",
  R: "rebase",
  a: "abandon",
  u: "undo",
};

/** Press one key and say whether Hunk took it, or the reason it gave for refusing. */
async function pressTestFooterKey(
  f: Awaited<ReturnType<typeof createTestOperationHistory>>,
  key: string,
) {
  const marks = f.controller.getSnapshot().marks.length;
  const operation = TEST_FOOTER_OPERATIONS[key];
  let opened = false;
  const stop = f.flow.subscribe(() => {
    const { visit, operation: current } = f.flow.getSnapshot();
    if (visit && current === operation) opened = true;
  });
  const frame = await f.key({ Enter: "enter", F10: "f10" }[key] ?? key);
  await f.frame();
  stop();
  if (key === "m") return f.controller.getSnapshot().marks.length !== marks || "no change";
  if (key === "M") return f.controller.getSnapshot().marks.length === 0 || "still selected";
  if (key === "Enter") return f.outcomes.at(-1)?.kind === "open-review" || "no review";
  if (key === "F10") return frame.includes("Refresh history") || "no menu";
  // Refused means it ended without running anything. New runs at once, the others wait for Enter.
  const { reason, phase } = f.flow.getSnapshot();
  const isTaken = opened && (phase !== "result" || f.applied.length > 0);
  return isTaken || reason || "never opened";
}

test("no key the footer shows is refused, and a range refuses the ones it leaves out", async () => {
  type Fixture = Awaited<ReturnType<typeof createTestOperationHistory>>;
  const states: [string, (f: Fixture) => Promise<unknown>, string[]][] = [
    ["nothing selected", async () => {}, []],
    ["one selected", (f) => f.key("m"), []],
    [
      "two selected",
      async (f) => {
        await f.key("m");
        await f.key("down");
        await f.key("down");
        await f.key("m");
      },
      ["a"],
    ],
    [
      "an immutable one selected",
      async (f) => {
        await f.key("down");
        await f.key("m");
      },
      ["S", "R", "a"],
    ],
    [
      "a range",
      async (f) => {
        await f.key("down");
        await f.key("down");
        await f.key("shift+down");
      },
      ["i", "n", "S", "a"],
    ],
    [
      "a range and one selected",
      async (f) => {
        await f.key("m");
        await f.key("down");
        await f.key("down");
        await f.key("shift+down");
      },
      ["R"],
    ],
    [
      "a failed refresh with one selected",
      async (f) => {
        await f.key("m");
        f.failRefresh();
        await act(async () => void (await f.controller.refresh()));
        f.recoverRefresh();
      },
      ["n", "S", "R", "a"],
    ],
  ];
  /** Open a fresh history in one state. */
  const open = async (arrange: (f: Fixture) => Promise<unknown>, width = 140) => {
    const f = await createTestOperationHistory(width, 24, 5, true, 0, {
      kinds: ["squash", "rebase", "create", "abandon", "undo", "describe"],
    });
    offerTestDescription(f, "History subject 0");
    await arrange(f);
    return f;
  };
  for (const [name, arrange, refused] of states) {
    const shown = await open(arrange);
    const keys = readTestFooter(await shown.frame())
      .split(" · ")
      .map((part) => part.split(" ")[0]!);
    await shown.close();
    for (const key of [...keys, ...refused]) {
      const f = await open(arrange);
      try {
        const answer = await pressTestFooterKey(f, key);
        if (refused.includes(key)) {
          expect(keys, `${name}: ${key}`).not.toContain(key);
          expect(answer, `${name}: ${key}`).not.toBe(true);
        } else expect(answer, `${name}: ${key}`).toBe(true);
      } finally {
        await f.close();
      }
    }
  }
  // A key without room in the footer works as it does in a wide window.
  for (const key of ["R", "a", "u"]) {
    const f = await open(async () => {}, 60);
    try {
      expect(readTestFooter(await f.frame())).not.toContain(` · ${key} `);
      expect(await pressTestFooterKey(f, key), key).toBe(true);
    } finally {
      await f.close();
    }
  }
}, 60_000);

test("a refresh that is put off or stopped leaves the footer as it was", async () => {
  for (const failedBefore of [false, true])
    for (const ending of ["put off", "stopped", "stopped and rejected"]) {
      const f = await createTestOperationHistory(140, 24, 4);
      try {
        await f.key("m");
        if (failedBefore) {
          f.failRefresh();
          await act(async () => void (await f.controller.refresh()));
          f.recoverRefresh();
        }
        const before = readTestFooter(await f.frame());
        expect(before).toBe(failedBefore ? TEST_BROKEN_SELECTION : TEST_ONE_SELECTED);
        let applies = true;
        const refresh = holdTestRefresh(f, () => applies);
        await refresh.start();
        if (ending === "put off") {
          applies = false;
          await refresh.end();
        } else {
          let paused!: Promise<void>;
          await act(async () => {
            paused = f.controller.quiesce();
          });
          if (ending === "stopped and rejected") f.failRefresh();
          await refresh.end();
          await act(async () => {
            await paused;
            f.controller.resume();
          });
        }
        const state = `${ending}, failed before: ${failedBefore}`;
        expect(readTestFooter(await f.frame()), state).toBe(before);
        const { markStatus, notice } = f.controller.getSnapshot();
        expect(markStatus, state).toBe(failedBefore ? "refresh-failed" : "ready");
        if (!failedBefore) expect(notice ?? "", state).not.toContain("Test refresh failure");
      } finally {
        await f.close();
      }
    }
});

test("a refresh that works keeps every footer key in place, and a key pressed meanwhile runs once", async () => {
  for (const [key, operation] of [
    ["n", "create"],
    ["S", "squash"],
    ["R", "rebase"],
    ["a", "abandon"],
  ] as const) {
    const f = await createTestOperationHistory(140, 24, 4, false, 0, {
      kinds: ["create", "squash", "rebase", "abandon"],
    });
    try {
      await f.key("m");
      const refresh = holdTestRefresh(f);
      await refresh.start();
      expect(readTestFooter(await f.frame())).toBe(TEST_ONE_SELECTED);
      const visits = new Map<symbol, string | null>();
      const stop = f.flow.subscribe(() => {
        const { operation: current, visit } = f.flow.getSnapshot();
        if (visit) visits.set(visit, current);
      });
      await f.key(key);
      await refresh.end();
      await f.frame();
      stop();
      expect([...visits.values()]).toEqual([operation]);
      // New has run by now, and the others wait for Enter: none was refused.
      if (key === "n") expect(f.applied).toHaveLength(1);
      else expect(f.flow.getSnapshot().phase).not.toBe("result");
    } finally {
      await f.close();
    }
  }
});

test("a failed refresh leaves the keys that still work until one succeeds or the selection goes", async () => {
  const f = await createTestOperationHistory(140, 24, 4, false, 0, { editableQuery: true });
  const refresh = async () => {
    await act(async () => void (await f.controller.refresh()));
    return readTestFooter(await f.frame());
  };
  try {
    await f.key("m");
    f.failRefresh();
    expect(await refresh()).toBe(TEST_BROKEN_SELECTION);
    // The next refresh changes nothing until it has succeeded.
    const next = holdTestRefresh(f);
    await next.start();
    expect(readTestFooter(await f.frame())).toBe(TEST_BROKEN_SELECTION);
    f.recoverRefresh();
    await next.end();
    expect(readTestFooter(await f.frame())).toBe(TEST_ONE_SELECTED);

    f.failRefresh();
    expect(await refresh()).toBe(TEST_BROKEN_SELECTION);
    await act(async () => {
      await f.controller.replaceQuery({ kind: "apply", expression: "other" });
    });
    expect(readTestFooter(await f.frame())).toBe(TEST_ONE_SELECTED);

    // Clear during a refresh that then fails too: nothing is left to distrust, so m works.
    expect(await refresh()).toBe(TEST_BROKEN_SELECTION);
    const last = holdTestRefresh(f);
    await last.start();
    await f.key("M");
    await last.end();
    expect(readTestFooter(await f.frame())).toBe(TEST_NONE_SELECTED);
    expect(readTestFooter(await f.key("m"))).toBe(TEST_ONE_SELECTED);

    await f.key("M");
    expect(await refresh()).toBe(TEST_NONE_SELECTED);
    expect(readTestFooter(await f.key("m"))).toBe(TEST_ONE_SELECTED);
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
        expect(frame).toContain("✓ ");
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
        // The remapped chord is too long for this window, so the key after Select is Menu.
        expect(readTestFooter(text)).toBe("m Select · F10 Menu");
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
          },
          {
            toggles: [
              {
                id: "early",
                label: "Early option",
                shortLabel: "early",
                key: "s",
                isOn: (r) => r.kind === "rebase" && r.placement === "before",
                apply: (r, on) =>
                  r.kind === "rebase" ? { ...r, placement: on ? "before" : "onto" } : r,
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
        expect(frame).toContain("s early: off");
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
    await f.key("m");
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
    const marksFrame = await f.key("y");
    expect(f.copied).toEqual([f.originalIds[0]!]);
    expect(marksFrame).toContain(`Copied commit ${f.originalIds[0]!.slice(0, 8)}`);
    await f.key("\x12");
    await f.key("R");
    expect(f.controller.getSnapshot().marks).toHaveLength(1);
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

/** Mount watched history whose next automatic read can be held, for Abandon-versus-watcher races. */
async function createTestWatchedAbandonHistory() {
  let signature = "before";
  const signatures: string[] = [];
  const f = await createTestOperationHistory(80, 24, 3, false, 0, {
    autoRefresh: true,
    watch: {
      planHistoryWatch: () => ({ coverage: "poll-only", targets: [] }),
      historyWatchSignature: () => {
        signatures.push(signature);
        return signature;
      },
    },
  });
  f.runtime.mutations!.availability = async () => ({
    kind: "supported",
    kinds: ["abandon"],
    providerVersion: "test",
  });
  const waitFor = async (predicate: () => boolean, description: string) => {
    const deadline = Date.now() + 15_000;
    while (!predicate()) {
      if (Date.now() > deadline)
        throw new Error(
          `Timed out waiting for ${description}: ${JSON.stringify({ signatures, phase: f.flow.getSnapshot().phase, markStatus: f.controller.getSnapshot().markStatus })}`,
        );
      await act(async () => {
        await Bun.sleep(10);
      });
      await f.frame();
    }
  };
  const markStatuses: string[] = [];
  const stopStatuses = f.controller.subscribe(() => {
    markStatuses.push(f.controller.getSnapshot().markStatus);
  });
  await waitFor(() => signatures.length >= 1, "the pre-watch baseline");
  let release = () => {};
  let reading = false;
  /** Hold every later history read until `release`, then change the watched signature. */
  const holdNextWatcherRead = async () => {
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = f.runtime.reopenSource!;
    f.runtime.reopenSource = async (signal) => {
      reading = true;
      await gate;
      return original(signal);
    };
    signature = "after";
    await waitFor(() => reading, "the watcher's refresh to start reading");
    expect(f.controller.getSnapshot().markStatus).toBe("checking");
  };
  return {
    ...f,
    waitFor,
    markStatuses,
    holdNextWatcherRead,
    changeSignature: (value: string) => {
      signature = value;
    },
    signatures,
    release: () => release(),
    close: async () => {
      release();
      stopStatuses();
      await f.close();
    },
  };
}

test.each(["refresh", "cleanup"] as const)(
  "a %s that keeps failing after Abandon is said once by auto-refresh, not at every check",
  async (failure) => {
    const previousPoll = process.env.HUNK_TEST_HISTORY_WATCH_POLL_MS;
    process.env.HUNK_TEST_HISTORY_WATCH_POLL_MS = "40";
    const f = await createTestWatchedAbandonHistory();
    try {
      await f.waitFor(() => f.controller.acceptedRefreshes() === 1, "the first refresh");
      let tries = 0;
      const fail = async () => {
        tries += 1;
        throw new Error("Revision `gone` doesn't exist");
      };
      if (failure === "refresh") f.runtime.reopenSource = fail;
      else f.runtime.mutations!.dispose = fail;
      let prepared!: ExtensionVcsMutationPrepared;
      const prepare = f.runtime.mutations!.prepare;
      f.runtime.mutations!.prepare = async (request, signal) => {
        const result = await prepare(request, signal);
        if (result.kind === "ready") prepared = result.prepared;
        return result;
      };
      f.runtime.mutations!.apply = async () => createTestCleanAbandonResult(prepared);
      await f.key("a");
      await f.waitFor(() => f.flow.getSnapshot().phase === "confirmation", "the question");
      f.changeSignature("after");
      await f.key("RETURN");
      await f.waitFor(() => f.flow.getSnapshot().refreshFailed, "the failed refresh");
      await f.key("ESCAPE");
      const said: string[] = [];
      const setNotice = f.controller.setNotice.bind(f.controller);
      f.controller.setNotice = (notice) => {
        if (notice) said.push(notice);
        setNotice(notice);
      };
      await f.waitFor(() => said.length > 0, "the notice");
      const checks = f.signatures.length;
      await f.waitFor(() => f.signatures.length >= checks + 5, "more checks");
      expect(said).toEqual([
        failure === "refresh"
          ? "Revision `gone` doesn't exist"
          : "Could not discard the preview: Revision `gone` doesn't exist",
      ]);
      if (failure === "cleanup") return;
      // Hunk's own refresh after the Abandon, then the two tries.
      expect(tries).toBe(3);
      expect(f.flow.getSnapshot().refreshFailed).toBe(true);
    } finally {
      if (previousPoll === undefined) delete process.env.HUNK_TEST_HISTORY_WATCH_POLL_MS;
      else process.env.HUNK_TEST_HISTORY_WATCH_POLL_MS = previousPoll;
      await f.close();
    }
  },
);

test("a watch check waits while Hunk's own action reads and writes history", async () => {
  const previousPoll = process.env.HUNK_TEST_HISTORY_WATCH_POLL_MS;
  process.env.HUNK_TEST_HISTORY_WATCH_POLL_MS = "40";
  const f = await createTestWatchedAbandonHistory();
  try {
    await f.waitFor(() => f.controller.acceptedRefreshes() === 1, "the first refresh");
    let unsettled = true;
    f.runtime.mutations!.hasUnsettledReads = () => unsettled;
    f.changeSignature("after");
    await act(async () => Bun.sleep(100));
    const checks = f.signatures.length;
    await act(async () => Bun.sleep(400));
    expect(f.signatures).toHaveLength(checks);
    expect(f.controller.getSnapshot().notice).not.toContain("Auto-refresh check failed");
    unsettled = false;
    await f.waitFor(() => f.controller.acceptedRefreshes() === 2, "the refresh after the action");
    // What never settles must not stop auto-refresh without a word.
    unsettled = true;
    const signature = f.runtime.historyWatchSignature!;
    f.runtime.historyWatchSignature = (signal) => {
      if (unsettled) throw new Error("History cleanup or another change is still pending.");
      return signature(signal);
    };
    await f.waitFor(
      () => f.controller.getSnapshot().notice.includes("Auto-refresh check failed"),
      "the check to say why it can't run",
    );
  } finally {
    if (previousPoll === undefined) delete process.env.HUNK_TEST_HISTORY_WATCH_POLL_MS;
    else process.env.HUNK_TEST_HISTORY_WATCH_POLL_MS = previousPoll;
    await f.close();
  }
});

test("Abandon joins a watcher refresh with one mark and never reports it failed", async () => {
  const f = await createTestWatchedAbandonHistory();
  try {
    await f.key("m");
    expect(f.controller.getSnapshot().marks).toHaveLength(1);
    await f.holdNextWatcherRead();
    await f.key("a");
    await act(async () => {
      await Bun.sleep(450);
    });
    expect(await f.frame()).toContain("Preparing…");
    await act(async () => f.release());
    await f.waitFor(() => f.flow.getSnapshot().phase === "confirmation", "the ready line");
    const frame = await f.frame();
    expect(frame).toContain(ABANDON_TEST_QUESTION);
    expect(frame).toContain("Enter Abandon · Esc Cancel");
    expect(frame).not.toContain("Cannot abandon");
    expect(frame).not.toContain("History refresh failed");
    expect(f.flow.getSnapshot().sources.map((source) => source.revisionId)).toEqual([
      f.originalIds[0]!,
    ]);
    expect(f.markStatuses).not.toContain("refresh-failed");
    expect(f.applied).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

test("Abandon still refuses when the watcher refresh it joined really fails", async () => {
  const f = await createTestWatchedAbandonHistory();
  try {
    await f.key("m");
    await f.holdNextWatcherRead();
    await f.key("a");
    f.failRefresh();
    await act(async () => f.release());
    await f.waitFor(() => f.flow.getSnapshot().phase === "result", "the refusal");
    expect(await f.frame()).toContain(
      "History refresh failed. Refresh before using this selection.",
    );
    expect(f.markStatuses).toContain("refresh-failed");
    expect(f.applied).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

test("Abandon refuses a marked revision rewritten while the watcher refresh is held", async () => {
  const f = await createTestWatchedAbandonHistory();
  try {
    const prepare = f.runtime.mutations!.prepare;
    f.runtime.mutations!.prepare = async (request, signal) =>
      request.kind !== "abandon" ||
      request.sources.every((source) => f.currentRevisionIds().includes(source.revisionId))
        ? prepare(request, signal)
        : {
            kind: "refused",
            reason:
              "A chosen revision changed after history was loaded. Refresh history, then try again.",
          };
    await f.key("m");
    await f.holdNextWatcherRead();
    await f.key("a");
    f.rewriteRevision(0, `changed${"b".repeat(33)}`);
    await act(async () => f.release());
    await f.waitFor(() => f.flow.getSnapshot().phase === "result", "preparation's refusal");
    const frame = await f.frame();
    expect(frame).toContain("A chosen revision changed after history was loaded.");
    expect(frame).not.toContain("Enter Abandon");
    expect(frame).not.toContain("History refresh failed");
    expect(f.markStatuses).not.toContain("refresh-failed");
    expect(f.applied).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

test("Abandon starts nothing while a graph switch stages, then captures the same highlight once", async () => {
  const f = await createTestOperationHistory(80, 24, 3);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      kinds: ["abandon"],
      providerVersion: "test",
    });
    const source = f.runtime.source as typeof f.runtime.source & {
      openGraph?: (style: string) => Promise<typeof f.runtime.source>;
    };
    const ids = f.currentRevisionIds();
    source.openGraph = async (style) => {
      await gate;
      return {
        graphStyle: style as "native",
        read: async () => ({
          commits: f.controller.getSnapshot().rows.map((row) => row.commit),
          done: true,
        }),
        close: async () => {},
      };
    };
    let switching!: Promise<boolean>;
    await act(async () => {
      switching = f.controller.stageGraph("native");
      await Bun.sleep(0);
    });
    expect(f.controller.getSnapshot().stagingGraph).toBe(true);
    await f.key("a");
    expect(f.flow.getSnapshot().visit).toBeNull();
    await f.key("f10");
    await f.click("Commit");
    await f.click("Abandon revision…");
    expect(f.flow.getSnapshot().visit).toBeNull();
    await f.key("escape");
    expect(f.flow.getSnapshot().visit).toBeNull();
    expect(f.controller.getSnapshot().stagingGraph).toBe(true);
    await act(async () => {
      release();
      await switching;
    });
    expect(f.controller.getSnapshot().stagingGraph).toBe(false);
    expect(f.controller.getSnapshot().graphStyle).toBe("native");
    await f.key("a");
    expect(f.flow.getSnapshot().phase).toBe("confirmation");
    expect(f.flow.getSnapshot().sources.map((entry) => entry.revisionId)).toEqual([ids[0]!]);
    expect(await f.frame()).toContain("Enter Abandon");
    await f.key("enter");
    await f.key("enter");
    expect(f.applied).toHaveLength(1);
  } finally {
    release();
    await f.close();
  }
});

test("automatic recovery after a failed post-run refresh waits for an open search before replacing rows", async () => {
  const f = await createTestWatchedAbandonHistory();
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
      return createTestCleanAbandonResult(prepared);
    };
    await f.key("a");
    f.failRefresh();
    await f.key("enter");
    await f.waitFor(() => f.flow.getSnapshot().refreshFailed, "the failed post-run refresh");
    await f.key("escape");
    f.recoverRefresh();
    // Hold the recovery's history read until a search is open.
    let release = () => {};
    let reading = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reopen = f.runtime.reopenSource!;
    f.runtime.reopenSource = async (signal) => {
      reading = true;
      await gate;
      return reopen(signal);
    };
    const rewritten = `rewritten${"c".repeat(31)}`;
    f.rewriteRevision(0, rewritten);
    f.changeSignature("after-recovery");
    await f.waitFor(() => reading, "the recovery to start reading");
    expect(await f.key("/")).toContain("/ search commits");
    const rows = f.controller.getSnapshot().rows;
    await act(async () => {
      release();
      await Bun.sleep(300);
    });
    expect(f.controller.getSnapshot().rows).toBe(rows);
    expect(f.flow.getSnapshot().refreshFailed).toBe(true);
    expect(await f.frame()).toContain("/ search commits");
    await f.key("escape");
    await f.waitFor(
      () => !f.flow.getSnapshot().refreshFailed,
      "the deferred recovery after the search closes",
    );
    expect(f.controller.getSnapshot().rows.map((row) => row.commit.revisionId)).toContain(
      rewritten,
    );
    expect(f.applied).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 30_000);

test("Abandon starts nothing while a revset query replacement is held, then works after it lands", async () => {
  const f = await createTestOperationHistory(80, 24, 3, false, 0, { editableQuery: true });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      kinds: ["abandon"],
      providerVersion: "test",
    });
    const replacement = f.runtime.queryReplacement!;
    const open = replacement.open;
    replacement.open = async (target, signal) => {
      await gate;
      return open(target, signal);
    };
    const ids = f.currentRevisionIds();
    let replacing!: Promise<unknown>;
    await act(async () => {
      replacing = f.controller.replaceQuery({ kind: "apply", expression: "all()" });
      await Bun.sleep(0);
    });
    expect(f.controller.getSnapshot().queryTransitionPending).toBe(true);
    await f.key("a");
    expect(f.flow.getSnapshot().visit).toBeNull();
    await act(async () => {
      release();
      await replacing;
    });
    expect(f.controller.getSnapshot().queryTransitionPending).toBe(false);
    await f.key("a");
    expect(f.flow.getSnapshot().phase).toBe("confirmation");
    expect(f.flow.getSnapshot().sources.map((entry) => entry.revisionId)).toEqual([ids[0]!]);
    await f.key("enter");
    await f.key("enter");
    expect(f.applied).toHaveLength(1);
  } finally {
    release();
    await f.close();
  }
});

/** Supply a verified clean Abandon read-back for the one captured source. */
function createTestCleanAbandonResult(
  prepared: ExtensionVcsMutationPrepared,
  operations: { isSnapshot: boolean }[] = [{ isSnapshot: false }],
): ExtensionVcsMutationResult {
  const { request } = prepared;
  if (request.kind !== "abandon") throw new Error("Expected abandon");
  const source = prepared.facts.revisions.find(
    (revision) => revision.revisionId === request.sources[0]?.revisionId,
  )!;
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
    change: {
      kind: "read",
      value: {
        operations: operations.map(({ isSnapshot }, index) => ({
          operationId: `operation-${index}`,
          description: isSnapshot ? "snapshot working copy" : "abandon commit",
          isOwn: true,
          isSnapshot,
        })),
        revisions: [{ logicalId: source.logicalId, before: [source], after: [] }],
        bookmarks: [],
      },
    },
    verdict: {
      outcome: "completed",
      headline: "1 revision was abandoned.",
      notes: [],
      warnings: [],
      named: [],
    },
    isWorkingCopyStale: false,
  };
}

test("F10 graph views stay unavailable while Abandon is ready or running, and it settles cleanly", async () => {
  const f = await createTestOperationHistory(80, 24, 3);
  let finishApply!: (result: ExtensionVcsMutationResult) => void;
  let prepared!: ExtensionVcsMutationPrepared;
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      kinds: ["abandon"],
      providerVersion: "test",
    });
    const prepare = f.runtime.mutations!.prepare;
    f.runtime.mutations!.prepare = async (request, signal) => {
      const result = await prepare(request, signal);
      if (result.kind === "ready") prepared = result.prepared;
      return result;
    };
    f.runtime.mutations!.apply = async (handle) => {
      f.applied.push(handle);
      return new Promise((resolve) => {
        finishApply = resolve;
      });
    };
    const before = f.controller.getSnapshot();
    /** Try every graph-view route the menu and keyboard offer. */
    const tryGraphSwitch = async () => {
      for (const item of ["Graph view (jj style)", "Graph view "]) {
        await f.key("f10");
        await f.click("View");
        await f.click(item);
        // A disabled item leaves its menu open; close it without touching the dock.
        if ((await f.frame()).includes("Graph view (jj style)")) await f.key("escape");
        expect(await f.frame()).not.toContain("Graph view (jj style)");
      }
      await f.key("\x07");
      const snapshot = f.controller.getSnapshot();
      expect(snapshot.stagingGraph).toBe(false);
      expect(snapshot.sourceTransitionPending).toBe(false);
      expect(snapshot.presentation.graph).toBe(before.presentation.graph);
      expect(snapshot.graphStyle).toBe(before.graphStyle);
    };
    await f.key("a");
    expect(f.flow.getSnapshot().phase).toBe("confirmation");
    await tryGraphSwitch();
    expect(f.flow.getSnapshot().phase).toBe("confirmation");
    await f.key("enter");
    expect(f.flow.getSnapshot().phase).toBe("applying");
    await tryGraphSwitch();
    expect(f.flow.getSnapshot().phase).toBe("applying");
    await act(async () => finishApply(createTestCleanAbandonResult(prepared)));
    const settled = await f.frame();
    expect(settled).toContain("1 revision was abandoned.");
    expect(settled).not.toContain("History refresh failed");
    expect(f.flow.getSnapshot().refreshFailed).toBe(false);
    expect(f.applied).toHaveLength(1);
  } finally {
    await act(async () => finishApply?.(createTestCleanAbandonResult(prepared)));
    await f.close();
  }
});

test("a later successful automatic refresh clears History out of date without rerunning Abandon", async () => {
  const f = await createTestWatchedAbandonHistory();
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
      return createTestCleanAbandonResult(prepared);
    };
    await f.key("a");
    expect(f.flow.getSnapshot().phase).toBe("confirmation");
    f.failRefresh();
    await f.key("enter");
    await f.waitFor(() => f.flow.getSnapshot().refreshFailed, "the failed post-run refresh");
    await f.key("escape");
    expect(f.flow.getSnapshot().refreshFailed).toBe(true);
    expect(await f.frame()).toContain("History out of date");
    f.recoverRefresh();
    f.changeSignature("after-recovery");
    await f.waitFor(
      () => !f.flow.getSnapshot().refreshFailed,
      "the automatic refresh to clear History out of date",
    );
    expect(await f.frame()).not.toContain("History out of date");
    await f.key("a");
    expect(f.flow.getSnapshot().phase).toBe("confirmation");
    expect(f.applied).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 30_000);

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

/** The colors a theme draws on its highlighted row. */
function highlightTestRow(id: string) {
  const theme = resolveTheme(id, null);
  const palette = resolveInteractiveLogPalette(theme);
  return planHistoryRowColors({
    theme,
    palette,
    graphColors: palette.graphLanes,
    band: "highlighted",
    color: true,
  });
}

/** The colors a question draws a change id in: its rows' own, readable on the question's band. */
const readTestQuestionIds = (theme: ReturnType<typeof resolveTheme>) =>
  resolveChangeIdColors(resolveInteractiveLogPalette(theme), theme.questionBand);

/** The colors of one rose-pine light and dark pair, and what each row state should draw. */
const TEST_CHANGE_ID_THEMES = [
  {
    theme: TEST_LIGHT_HISTORY_THEME,
    rows: {
      ordinary: ["#bc05bc", "#575279"],
      highlighted: ["#a509a5", "#575279"],
      marked: ["#b706b7", "#575279"],
      range: ["#bc05bc", "#575279"],
    },
  },
  {
    theme: TEST_DARK_HISTORY_THEME,
    rows: {
      ordinary: ["#d457d3", "#e0def4"],
      highlighted: ["#ff9dfc", "#e0def4"],
      marked: ["#e86be7", "#e0def4"],
      range: ["#de61dd", "#e0def4"],
    },
  },
] as const;

const TEST_CHANGE_IDS = ["uuwpsmww", "kkrstxyz", "qqzopnml", "mmnklrst"];

/** Read the ink, weight and strike of the history span whose text is exactly `text`. */
function readTestSpan(setup: Awaited<ReturnType<typeof testRender>>, text: string) {
  // The Abandon caption repeats the id above the rows.
  const spans = setup
    .captureSpans()
    .lines.filter((line) => !line.spans.some((span) => span.text.includes("Abandon ·")))
    .flatMap((line) => line.spans);
  const span = spans.find((candidate) => candidate.text === text);
  if (!span) throw new Error(`Missing ${JSON.stringify(text)}`);
  return {
    fg: capturedTestColorToHex(span.fg),
    bg: capturedTestColorToHex(span.bg),
    bold: Boolean(span.attributes & TextAttributes.BOLD),
    struck: Boolean(span.attributes & TextAttributes.STRIKETHROUGH),
  };
}

/** List the Abandon caption's characters with the ink and weight each is drawn in. */
function readTestCaption(setup: Awaited<ReturnType<typeof testRender>>) {
  const line = setup.captureSpans().lines.find((candidate) =>
    candidate.spans
      .map((span) => span.text)
      .join("")
      .startsWith(" Abandon ·"),
  );
  if (!line) throw new Error("Missing the Abandon caption");
  const cells = line.spans.flatMap((span) =>
    [...span.text].map((char) => ({
      char,
      fg: capturedTestColorToHex(span.fg),
      bold: Boolean(span.attributes & TextAttributes.BOLD),
    })),
  );
  const text = cells
    .map((cell) => cell.char)
    .join("")
    .trimEnd();
  return { text: text.slice(1), cells: cells.slice(1, text.length) };
}

for (const { theme, rows } of TEST_CHANGE_ID_THEMES)
  test(`rows mark and read each change id's unique letters (${theme.id})`, async () => {
    const f = await createTestOperationHistory(80, 24, 4, false, 0, {
      color: true,
      theme: theme.id,
      customThemes: [theme],
      displayIds: TEST_CHANGE_IDS,
      uniqueLength: 3,
    });
    try {
      // Row 0 stays marked, row 1 joins a range, and row 2 ends it under the highlight.
      await f.key("m");
      await f.key("down");
      await f.key("shift+down");
      for (const [index, state] of (
        ["marked", "range", "highlighted", "ordinary"] as const
      ).entries()) {
        const id = TEST_CHANGE_IDS[index]!;
        const [unique, rest] = rows[state];
        expect(readTestSpan(f.setup, id.slice(0, 3))).toMatchObject({ fg: unique, bold: true });
        expect(readTestSpan(f.setup, id.slice(3))).toMatchObject({ fg: rest, bold: false });
      }
    } finally {
      await f.close();
    }
  });

for (const { theme } of TEST_CHANGE_ID_THEMES)
  test(`a git id stays one readable color (${theme.id})`, async () => {
    const f = await createTestOperationHistory(80, 24, 2, false, 0, {
      color: true,
      theme: theme.id,
      customThemes: [theme],
      displayIds: ["0d5c0965", "7ab31f02"],
    });
    try {
      for (const id of ["0d5c0965", "7ab31f02"]) {
        const span = readTestSpan(f.setup, id);
        expect(span.bold).toBe(false);
        expect(contrastRatio(span.fg!, span.bg!)).toBeGreaterThanOrEqual(4.5);
      }
    } finally {
      await f.close();
    }
  });

test("a row keeps its unique letters under an abandon preview", async () => {
  const f = await createTestOperationHistory(80, 24, 3, false, 0, {
    displayIds: TEST_CHANGE_IDS,
    uniqueLength: 3,
  });
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      providerVersion: "test",
      kinds: ["abandon"],
    });
    await f.key("a");
    expect(f.flow.getSnapshot().phase).toBe("confirmation");
    expect(readTestSpan(f.setup, "uuw")).toMatchObject({ bold: true, struck: true });
    expect(readTestSpan(f.setup, "psmww")).toMatchObject({ bold: false, struck: true });
    expect(readTestSpan(f.setup, "kkr")).toMatchObject({ bold: true, struck: false });
  } finally {
    await f.close();
  }
});

for (const { theme, rows } of TEST_CHANGE_ID_THEMES)
  for (const [width, color] of [
    [80, true],
    [18, true],
    [80, false],
  ] as const)
    test(`the abandon caption marks its change id (${theme.id}, ${width} wide, color ${color})`, async () => {
      const f = await createTestOperationHistory(width, 24, 3, false, 0, {
        color,
        theme: theme.id,
        customThemes: [theme],
        displayIds: TEST_CHANGE_IDS,
        uniqueLength: 3,
        sourceRevisionId: `0d5c0965${"a".repeat(32)}`,
      });
      try {
        f.runtime.mutations!.availability = async () => ({
          kind: "supported",
          providerVersion: "test",
          kinds: ["abandon"],
        });
        await f.key("a");
        const { text, cells } = readTestCaption(f.setup);
        const full = "Abandon · uuwpsmww / 0d5c0965 · History subject 0";
        expect(text).toBe(width === 18 ? "Abandon · uuwps…" : full);
        // Without color every ink is the plain foreground, and bold alone marks the id.
        const plain = cells[0]!.fg;
        const ink = (hex: string) => (color ? hex : plain);
        const start = "Abandon · ".length;
        const [unique, rest] = rows.ordinary;
        expect(cells.map(({ fg, bold }) => ({ fg, bold }))).toEqual(
          cells.map(({ char }, at) => {
            if (at >= start && at < start + 3) return { fg: ink(unique), bold: true };
            if (at >= start + 3 && at < start + 8 && char !== "…")
              return { fg: ink(rest), bold: false };
            return { fg: ink(theme.text), bold: true };
          }),
        );
      } finally {
        await f.close();
      }
    });

const TEST_LONG_NAME = "a-workspace-name-long-enough-to-spill-onto-a-third-line-of-its-own-row";

/**
 * Give rows every kind of part history draws: names, a third line, a cut parent or JJ's elided
 * line, and an empty change.
 */
function reviseTestHistoryCommit(native: boolean) {
  return (commit: ExtensionVcsHistoryCommit, index: number): ExtensionVcsHistoryCommit => ({
    ...commit,
    decorations: [
      { kind: "ref", label: index === 1 ? TEST_LONG_NAME : `ws-${index}` },
      { kind: "tag", label: `v${index}` },
    ],
    ...(index === 3 ? { isEmpty: true, subject: "(no description set)" } : {}),
    ...(native
      ? {
          nativeGraph: {
            body: ["○  ", "│  ", "│  "] as [string, string, string],
            after: ["~  (elided revisions)"],
          },
        }
      : index === 1
        ? {
            parentRevisionIds: ["f".repeat(40)],
            graphParentRevisionIds: [],
            graphCutoffParentRevisionIds: ["f".repeat(40)],
          }
        : {}),
  });
}

/** Mount five rows of one theme and view, in color, with every history operation available. */
async function createTestThemedHistory(
  theme: string,
  view: "timeline" | "graph" | "jj style" = "timeline",
  width = 100,
) {
  const f = await createTestOperationHistory(width, 50, 5, false, 0, {
    color: true,
    theme,
    customThemes: [TEST_LIGHT_HISTORY_THEME, TEST_DARK_HISTORY_THEME],
    nativeGraph: view === "jj style",
    revise: reviseTestHistoryCommit(view === "jj style"),
  });
  f.runtime.mutations!.availability = async () => ({
    kind: "supported",
    providerVersion: "test",
    kinds: ["abandon", "squash", "rebase"],
  });
  if (view === "graph") await act(async () => f.controller.togglePresentation("graph"));
  await f.frame();
  return f;
}

/** Return the cells of the screen lines history draws, between the blank lines around them. */
function readTestHistory(setup: Awaited<ReturnType<typeof testRender>>) {
  const lines = setup.captureSpans().lines.map((line) =>
    line.spans.flatMap((span) =>
      [...span.text].map((char) => ({
        char,
        fg: capturedTestColorToHex(span.fg)!,
        bg: capturedTestColorToHex(span.bg)!,
        bold: Boolean(span.attributes & TextAttributes.BOLD),
        struck: Boolean(span.attributes & TextAttributes.STRIKETHROUGH),
      })),
    ),
  );
  const blank = (line: (typeof lines)[number]) => line.every((cell) => cell.char === " ");
  const start = lines.findIndex((line, y) => y > 0 && blank(line)) + 1;
  const end = lines.findIndex((line, y) => y > start && blank(line));
  return lines.slice(start, end).map((cells) => ({
    cells,
    text: cells.map((cell) => cell.char).join(""),
  }));
}

/** Return the ink of the first cell of `text` on one history line. */
function readTestInk(line: ReturnType<typeof readTestHistory>[number], text: string) {
  const at = line.text.indexOf(text);
  if (at < 0) throw new Error(`Missing ${JSON.stringify(text)} in ${JSON.stringify(line.text)}`);
  return line.cells[at]!.fg;
}

/** Return the history line that holds `text`, and its position. */
function findTestLine(history: ReturnType<typeof readTestHistory>, text: string) {
  const at = history.findIndex((line) => line.text.includes(text));
  if (at < 0) throw new Error(`Missing ${JSON.stringify(text)}`);
  return { line: history[at]!, at };
}

/** What each part draws on each kind of row, in the light and dark test themes. */
const TEST_ROW_INKS = [
  {
    theme: TEST_LIGHT_HISTORY_THEME.id,
    dayHeading: "#4e7a5a",
    elided: "#607376",
    /** JJ's own graph has the text color, on every row. */
    nativeGraph: "#575279",
    rows: {
      marked: {
        graph: "#75878b",
        name: "#467151",
        bookmark: "#b706b7",
        copy: "#89828d",
        time: "#696582",
      },
      range: {
        graph: "#7b8d91",
        name: "#4a7655",
        bookmark: "#bc05bc",
        copy: "#8d8791",
        time: "#6d6987",
        rail: "#54929d",
      },
      highlighted: {
        graph: "#697b7f",
        name: "#3a6646",
        bookmark: "#a509a5",
        copy: "#7c757f",
        time: "#5c5875",
        rail: "#42808b",
      },
      ordinary: {
        graph: "#7d9094",
        name: "#4e7a5a",
        bookmark: "#bc05bc",
        copy: "#928b96",
        time: "#706c8a",
      },
    },
  },
  {
    theme: TEST_DARK_HISTORY_THEME.id,
    dayHeading: "#9bced6",
    elided: "#7d8d90",
    /** JJ's own graph has the text color, on every row. */
    nativeGraph: "#e0def4",
    rows: {
      marked: {
        graph: "#718184",
        name: "#5cc1a3",
        bookmark: "#e86be7",
        copy: "#7e7c90",
        time: "#9d99b7",
      },
      range: {
        graph: "#67777a",
        name: "#5cc1a3",
        bookmark: "#de61dd",
        copy: "#757387",
        time: "#9490ae",
        rail: "#9bced6",
      },
      highlighted: {
        graph: "#8f9fa3",
        name: "#6dd1b3",
        bookmark: "#ff9dfc",
        copy: "#9c9aaf",
        time: "#c0bcdb",
        rail: "#9bced6",
      },
      ordinary: {
        graph: "#607073",
        name: "#5cc1a3",
        bookmark: "#d457d3",
        copy: "#6e6c80",
        time: "#8b87a4",
      },
    },
  },
] as const;

for (const inks of TEST_ROW_INKS)
  for (const view of ["timeline", "jj style"] as const)
    test(`each part takes its row's color (${inks.theme}, ${view})`, async () => {
      const f = await createTestThemedHistory(inks.theme, view);
      try {
        // Row 0 stays marked, row 2 starts a range, and row 3 ends it under the highlight.
        await f.key("m");
        await f.key("down");
        await f.key("down");
        await f.key("shift+down");
        const history = readTestHistory(f.setup);
        for (const [row, kind] of [
          [0, "marked"],
          [2, "range"],
          [3, "highlighted"],
          [4, "ordinary"],
        ] as const) {
          const expected: {
            graph: string;
            name: string;
            bookmark: string;
            copy: string;
            time: string;
            rail?: string;
          } = inks.rows[kind];
          const { line: top, at } = findTestLine(history, String(row + 1).repeat(8));
          const below = history[at + 1]!;
          // JJ style writes names, author and time on the first line, beside the change id.
          const meta = view === "jj style" ? top : below;
          const node = below.text.match(/[│|]/)![0];
          expect([kind, readTestInk(below, node)]).toEqual([
            kind,
            view === "jj style" ? inks.nativeGraph : expected.graph,
          ]);
          expect([
            kind,
            readTestInk(meta, `ws-${row}`),
            readTestInk(meta, `v${row}`),
            readTestInk(meta, "Test"),
          ]).toEqual([
            kind,
            expected.name,
            // JJ style prints bookmarks in their own magenta.
            view === "jj style" ? expected.bookmark : expected.name,
            expected.name,
          ]);
          expect([kind, readTestInk(meta, "·"), readTestInk(top, "⧉")]).toEqual([
            kind,
            expected.copy,
            expected.copy,
          ]);
          const time = meta.text.slice(meta.text.indexOf("· ") + 2).split(" ")[0]!;
          expect([kind, readTestInk(meta, time)]).toEqual([kind, expected.time]);
          if (expected.rail) expect([kind, readTestInk(top, "|")]).toEqual([kind, expected.rail]);
        }
        if (view === "timeline") {
          const { line } = findTestLine(history, "Commits on");
          expect(readTestInk(line, "Commits")).toBe(inks.dayHeading);
        } else {
          const { line } = findTestLine(history, "(elided revisions)");
          expect([readTestInk(line, "~"), readTestInk(line, "elided")]).toEqual([
            inks.nativeGraph,
            inks.elided,
          ]);
        }
      } finally {
        await f.close();
      }
    });

for (const inks of TEST_ROW_INKS)
  test(`a cutoff under the highlighted row keeps the ordinary graph color (${inks.theme})`, async () => {
    const f = await createTestThemedHistory(inks.theme);
    try {
      await f.key("down");
      const history = readTestHistory(f.setup);
      const { line, at } = findTestLine(history, TEST_LONG_NAME);
      expect(readTestInk(line, "│")).toBe(inks.rows.highlighted.graph);
      expect(readTestInk(history[at + 1]!, "~")).toBe(inks.rows.ordinary.graph);
    } finally {
      await f.close();
    }
  });

test("a lane joining under the highlighted row's cutoff keeps the ordinary graph colors", async () => {
  const id = (row: number) => `${String(row).repeat(8)}${"a".repeat(32)}`;
  const cut = "f".repeat(40);
  // Two lanes outlive the second row's cut parent, so both move left under it.
  const f = await createTestOperationHistory(100, 50, 4, false, 0, {
    color: true,
    theme: TEST_LIGHT_HISTORY_THEME.id,
    customThemes: [TEST_LIGHT_HISTORY_THEME],
    revise: (commit, index) =>
      index === 0
        ? { ...commit, parentRevisionIds: [id(2), id(3), id(4)] }
        : index === 1
          ? {
              ...commit,
              parentRevisionIds: [cut],
              graphParentRevisionIds: [],
              graphCutoffParentRevisionIds: [cut],
            }
          : commit,
  });
  try {
    await act(async () => f.controller.togglePresentation("graph"));
    await f.key("down");
    const history = readTestHistory(f.setup);
    // The cutoff `~` sits two lines under the row's first, and the joining line under that.
    const line = history[findTestLine(history, "22222222").at + 3]!;
    const at = line.text.indexOf("│╯│╯");
    expect(at).toBeGreaterThanOrEqual(0);
    // The second lane's theme color is too faint, and differs again on the highlight.
    expect([line.cells[at]!.fg, line.cells[at + 2]!.fg]).toEqual(["#56949f", "#6b9876"]);
  } finally {
    await f.close();
  }
});

for (const inks of TEST_ROW_INKS)
  test(`elided words cut short keep the text color (${inks.theme})`, async () => {
    const f = await createTestThemedHistory(inks.theme, "jj style", 40);
    try {
      const { line } = findTestLine(readTestHistory(f.setup), "(el");
      expect(line.text).not.toContain("(elided revisions)");
      expect([readTestInk(line, "~"), readTestInk(line, "(el")]).toEqual([
        inks.nativeGraph,
        inks.elided,
      ]);
    } finally {
      await f.close();
    }
  });

test("a refused destination's third-line names stay dimmed and readable", async () => {
  const f = await createTestThemedHistory(TEST_DARK_HISTORY_THEME.id);
  try {
    await f.key("down");
    await f.key("R");
    const { line } = findTestLine(readTestHistory(f.setup), TEST_LONG_NAME);
    expect(readTestInk(line, TEST_LONG_NAME)).toBe("#9d99b7");
  } finally {
    await f.close();
  }
});

test("operation labels read on the highlight and From and Into keep their colors", async () => {
  // Plain text is 3.90:1 on this theme's highlight.
  const theme = resolveTheme("poimandres", null);
  for (const [keys, label] of [
    [["m"], "✓"],
    [["a"], "Abandon"],
    [["R"], "<< move >>"],
    [["S"], "From"],
    [["S", "down"], "Into"],
  ] as const) {
    const f = await createTestThemedHistory(theme.id);
    try {
      await f.key("down");
      for (const key of keys) await f.key(key);
      const { line } = findTestLine(readTestHistory(f.setup), ` ${label} History`);
      const cell = line.cells[line.text.indexOf(label)]!;
      expect([label, contrastRatio(cell.fg, cell.bg) >= 4.5]).toEqual([label, true]);
      if (label === "From" || label === "Into")
        expect(cell.fg).toBe(
          resolveOperationRolePalette(
            theme,
            label === "From" ? "from" : "into",
            cell.bg,
          ).fg.toLowerCase(),
        );
    } finally {
      await f.close();
    }
  }
});

for (const id of ["poimandres", "everforest-light"])
  test(`the highlighted title reads (${id})`, async () => {
    const f = await createTestThemedHistory(id);
    try {
      const { line } = findTestLine(readTestHistory(f.setup), "History subject 0");
      const cell = line.cells[line.text.indexOf("History subject 0")]!;
      expect(cell.bg).toBe(resolveTheme(id, null).selectedHunk.toLowerCase());
      expect(contrastRatio(cell.fg, cell.bg)).toBeGreaterThanOrEqual(4.5);
    } finally {
      await f.close();
    }
  });

/** The keys that put each kind of row and each operation on screen. */
const TEST_HISTORY_STATES = [
  ["marked and range rows", ["m", "down", "down", "shift+down"]],
  ["Abandon", ["down", "a"]],
  ["Rebase destination on the source", ["down", "R"]],
  ["Rebase destination", ["down", "R", "down"]],
  ["Rebase after", ["down", "R", "down", "A"]],
  ["Rebase before", ["down", "R", "down", "B"]],
  ["Squash", ["down", "S"]],
  ["Squash destination", ["down", "S", "down"]],
] as const;

/** The states that highlight the long-named second row and refuse it, dimming its third line. */
const TEST_REFUSING_STATES: readonly (typeof TEST_HISTORY_STATES)[number][0][] = [
  "Rebase destination on the source",
  "Squash",
];

for (const theme of [TEST_LIGHT_HISTORY_THEME, TEST_DARK_HISTORY_THEME])
  for (const view of ["timeline", "graph", "jj style"] as const)
    test(`every cell of history reads (${theme.id}, ${view})`, async () => {
      const failures = new Set<string>();
      for (const [state, keys] of TEST_HISTORY_STATES) {
        const f = await createTestThemedHistory(theme.id, view);
        try {
          for (const key of keys) await f.key(key);
          // A key that does nothing would leave its placement unmeasured.
          const placement = /^Rebase (after|before)$/.exec(state)?.[1];
          if (placement) expect(await f.frame()).toContain(`<< ${placement} >>`);
          const history = readTestHistory(f.setup);
          findTestLine(history, "55555555");
          for (const { cells, text } of history) {
            const dimmed =
              TEST_REFUSING_STATES.includes(state) && text.includes(TEST_LONG_NAME.slice(0, 20));
            for (const { char, fg, bg } of cells) {
              if (char === " ") continue;
              const floor = /[\p{L}\p{N}]/u.test(char) && !dimmed ? 4.5 : 3;
              if (contrastRatio(fg, bg) < floor)
                failures.add(`${state}: ${fg} on ${bg} in ${JSON.stringify(text.trim())}`);
            }
          }
        } finally {
          await f.close();
        }
      }
      expect([...failures]).toEqual([]);
      // Each state mounts the app afresh, more states than the default budget covers.
    }, 30_000);

/** Mark one row as the working copy and name the others after workspaces of their own. */
function markTestWorkingCopy(at: number, names: readonly string[] = [], graph?: string) {
  return (commit: ExtensionVcsHistoryCommit, index: number): ExtensionVcsHistoryCommit => ({
    ...commit,
    decorations: [
      { kind: "ref", label: names[index] ?? `ws-${index}@` },
      ...(index === at ? [{ kind: "head" as const, label: "@" }] : []),
    ],
    ...(graph === undefined
      ? {}
      : {
          nativeGraph: {
            body: [index === at ? graph : "○  ", "│  ", "│  "] as [string, string, string],
            after: [],
          },
        }),
  });
}

/** Mount five rows whose second row is the working copy, in the graph JJ draws unless it is null. */
async function createTestWorkingCopyHistory(
  theme: string,
  {
    graph = "@  ",
    width = 100,
    color = true,
    names,
  }: { graph?: string | null; width?: number; color?: boolean; names?: readonly string[] } = {},
) {
  const f = await createTestOperationHistory(width, 50, 5, false, 0, {
    color,
    theme,
    customThemes: [TEST_LIGHT_HISTORY_THEME, TEST_DARK_HISTORY_THEME],
    nativeGraph: graph !== null,
    uniqueLength: 2,
    revise: markTestWorkingCopy(1, names, graph ?? undefined),
  });
  f.runtime.mutations!.availability = async () => ({
    kind: "supported",
    providerVersion: "test",
    kinds: ["abandon", "squash", "rebase"],
  });
  return f;
}

/** Return the drawn lines of the entry that holds `id`, up to the next entry. */
function readTestEntry(setup: Awaited<ReturnType<typeof testRender>>, id: string) {
  const history = readTestHistory(setup);
  // A caption can name the same id. Only the revision's own line has the copy mark after it.
  const { at } = findTestLine(history, `${id} ⧉`);
  const next = history.findIndex((line, y) => y > at && /\d{8} ⧉/u.test(line.text));
  return history.slice(at, next < 0 ? undefined : next);
}

/** Return an entry's bold and plain text, without its graph, copy mark and blank cells. */
function readTestWeights(entry: ReturnType<typeof readTestEntry>, graphWidth: number) {
  const cells = entry
    .flatMap((line) => line.cells.slice(graphWidth))
    .filter((cell) => cell.char !== " " && cell.char !== "⧉");
  const join = (bold: boolean) =>
    cells
      .filter((cell) => cell.bold === bold)
      .map((cell) => cell.char)
      .join("");
  return { bold: join(true), plain: join(false) };
}

/** Return the background of an entry's row, read inside the window's one-cell margin. */
function readTestBand(entry: ReturnType<typeof readTestEntry>) {
  return entry[0]!.cells.at(-2)!.bg;
}

/** Return the filled cells at the start of an entry's first line, with a dot for the others. */
function readTestBlock(entry: ReturnType<typeof readTestEntry>) {
  const band = readTestBand(entry);
  return entry[0]!.cells
    .slice(1, 14)
    .map((cell) => (cell.bg === band ? "." : cell.char === " " ? "_" : cell.char))
    .join("")
    .replace(/\.+$/u, "");
}

for (const theme of [TEST_LIGHT_HISTORY_THEME, TEST_DARK_HISTORY_THEME])
  for (const [length, names] of [
    ["short", []],
    ["long", ["ws-0@", TEST_LONG_NAME]],
  ] as const)
    test(`working copy row is bold, and no other row (${theme.id}, ${length} names)`, async () => {
      const f = await createTestWorkingCopyHistory(theme.id, { names });
      /** Return the ids of the rows whose every word is bold, checking the rest stayed plain. */
      const boldRows = () =>
        f.controller.getSnapshot().rows.flatMap(({ commit }) => {
          const entry = readTestEntry(f.setup, commit.displayId);
          const { bold, plain } = readTestWeights(entry, 6);
          if (plain === "") return [commit.displayId];
          expect(bold).toBe(commit.displayId.slice(0, 2));
          return [];
        });
      try {
        expect(boldRows()).toEqual(["22222222"]);
        const entry = readTestEntry(f.setup, "22222222");
        expect(readTestWeights(entry, 6).bold).toContain("Test·");
        expect(entry.map((line) => line.text).join("")).toContain(names[1] ?? "ws-1@");
        expect(entry[0]!.cells.find((cell) => cell.char === "⧉")!.bold).toBeFalse();

        await f.changeHistory(markTestWorkingCopy(3, names, "@  "));
        expect(boldRows()).toEqual(["44444444"]);
        expect(readTestBlock(readTestEntry(f.setup, "44444444"))).toBe("._@_");
        expect(readTestBlock(readTestEntry(f.setup, "22222222"))).toBe("");

        await f.changeHistory(markTestWorkingCopy(-1, names, "@  "));
        expect(boldRows()).toEqual([]);
      } finally {
        await f.close();
      }
    });

test("working copy block covers @ and the blank cell on each side", async () => {
  const theme = TEST_LIGHT_HISTORY_THEME.id;
  // Two focus cells come first, then the graph. Rebase takes no cells of its own.
  for (const [name, graph, keys, block] of [
    ["plain", "@  ", [], "._@_"],
    ["highlighted", "@  ", ["down"], "._@_"],
    ["marked", "@  ", ["down", "m", "down"], "._@_"],
    ["second column", "│ @  ", [], "..._@_"],
    ["third column", "│ │ @  ", [], "....._@_"],
    ["end of the graph", "@", [], "._@_"],
    ["range", "@  ", ["down", "shift+down"], "..@_"],
    ["range, second column", "│ @  ", ["down", "shift+down"], "..._@_"],
    ["Rebase before the source", "@  ", ["R"], "._@_"],
    ["Rebase on the source", "@  ", ["down", "R"], "._@_"],
    ["Rebase destination", "@  ", ["down", "R", "enter", "down"], "._@_"],
    ["cut after @", "@…", [], "._@"],
    ["cut after @ in the second column", "│ @…", [], "..._@"],
    ["a node with its own brackets", "[@]", [], "...@"],
    ["JJ's own node", "◉  ", [], ""],
    ["cut before @", "│ │…", [], ""],
  ] as const) {
    const f = await createTestWorkingCopyHistory(theme, { graph });
    try {
      for (const key of keys) await f.key(key);
      const entry = readTestEntry(f.setup, "22222222");
      expect([name, readTestBlock(entry)]).toEqual([name, block]);
      const below = entry.slice(1);
      expect([name, below.map((line) => readTestBlock([line]))]).toEqual([
        name,
        below.map(() => ""),
      ]);
      if (name === "range") {
        const rail = entry[0]!.cells[2]!;
        expect([rail.char, rail.fg]).toEqual(["|", TEST_ROW_INKS[0].rows.range.rail]);
      }
      if (name === "Rebase on the source") expect(entry[0]!.text).toContain("✓");
    } finally {
      await f.close();
    }
  }
});

test("working copy block covers nothing in Hunk's own views, whose row is still bold", async () => {
  for (const view of ["timeline", "graph"] as const) {
    const f = await createTestWorkingCopyHistory(TEST_LIGHT_HISTORY_THEME.id, { graph: null });
    try {
      if (view === "graph") await act(async () => f.controller.togglePresentation("graph"));
      await f.frame();
      const entry = readTestEntry(f.setup, "22222222");
      expect([view, readTestBlock(entry), readTestWeights(entry.slice(0, 2), 6).plain]).toEqual([
        view,
        "",
        "",
      ]);
    } finally {
      await f.close();
    }
  }
});

test("working copy block reads on every kind of row, in every theme", async () => {
  const failures: string[] = [];
  const ids = [...THEMES.map((theme) => theme.id), "test-dawn", "test-moon"];
  for (const id of ids) {
    for (const [kind, keys] of [
      ["plain", []],
      ["highlighted", ["down"]],
      ["marked", ["down", "m", "down"]],
      ["range", ["down", "shift+down"]],
    ] as const) {
      const f = await createTestWorkingCopyHistory(id);
      try {
        for (const key of keys) await f.key(key);
        const entry = readTestEntry(f.setup, "22222222");
        const node = entry[0]!.cells[entry[0]!.text.indexOf("@")]!;
        const row = readTestBand(entry);
        if (
          node.fg !== row ||
          node.bg !== readTestInk(entry[0]!, "ws-1@") ||
          contrastRatio(node.fg, node.bg) < 4.5
        )
          failures.push(`${id}, ${kind}: ${node.fg} on ${node.bg}, row ${row}`);
      } finally {
        await f.close();
      }
    }
  }
  expect(failures).toEqual([]);
}, 60_000);

test("working copy keeps its unique letters apart with color off", async () => {
  const f = await createTestWorkingCopyHistory("nord", { color: false });
  try {
    const entry = readTestEntry(f.setup, "22222222");
    expect(readTestBlock(entry)).toBe("._@_");
    const node = entry[0]!.cells[entry[0]!.text.indexOf("@")]!;
    const title = entry[1]!.cells[entry[1]!.text.indexOf("History subject 1")]!;
    expect([node.fg, node.bg]).toEqual([title.bg, title.fg]);
    expect(readTestWeights(entry, 6).plain).toBe("222222");
  } finally {
    await f.close();
  }
});

test("working copy keeps a whole bold id where no letters are unique, as in Git", async () => {
  for (const color of [true, false]) {
    const f = await createTestOperationHistory(100, 50, 3, false, 0, {
      color,
      theme: TEST_LIGHT_HISTORY_THEME.id,
      customThemes: [TEST_LIGHT_HISTORY_THEME],
      revise: (commit, index) => ({
        ...commit,
        decorations:
          index === 1 ? [{ kind: "head", label: "HEAD", attachedLocalBranch: "main" }] : [],
      }),
    });
    try {
      const weights = (id: string) => readTestWeights(readTestEntry(f.setup, id).slice(0, 2), 6);
      expect([color, weights("22222222").plain]).toEqual([color, ""]);
      expect([color, weights("11111111").bold]).toEqual([color, ""]);
    } finally {
      await f.close();
    }
  }
});

test("working copy keeps its weight while Abandon strikes it through", async () => {
  for (const color of [true, false]) {
    const f = await createTestWorkingCopyHistory(TEST_DARK_HISTORY_THEME.id, { color });
    /** Return the struck text of the working copy's row and whether its title is bold. */
    const read = () => {
      const [top, below] = readTestEntry(f.setup, "22222222");
      const struck = [...top!.cells, ...below!.cells]
        .filter((cell) => cell.struck && cell.char !== " ")
        .map((cell) => cell.char)
        .join("");
      return { struck, bold: below!.cells[below!.text.indexOf("History subject 1")]!.bold };
    };
    try {
      await f.key("down");
      await f.key("a");
      const asking = read();
      expect(asking.bold).toBeTrue();
      for (const text of ["Historysubject1", "22222222", "Test·", "ws-1@"])
        expect([color, asking.struck]).toEqual([color, expect.stringContaining(text)]);
      expect(readTestBlock(readTestEntry(f.setup, "22222222"))).toBe("._@_");
      await f.key("escape");
      expect([color, read()]).toEqual([color, { struck: "", bold: true }]);
    } finally {
      await f.close();
    }
  }
});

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
  offerTestDescription(f, raw);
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
      await f.key("i");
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
      /**
       * Read the edited row's ID line and the line holding its description: the 60-column native graph
       * draws the description under the ID, the other widths on the ID's own line.
       */
      const editingRow = (frame: string) => {
        const lines = frame.split("\n");
        const y = lines.findIndex((line) => line.includes("22222222/0"));
        return { id: lines[y]!, text: lines[width === 60 ? y + 1 : y]! };
      };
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
        await f.key("i");
        for (let i = 0; i < 20 && !f.flow.getSnapshot().summary?.draft; i++) await f.frame();
        expect(f.flow.getSnapshot().summary?.draft?.text).toBe("Summary");
        f.markSourceDivergent();
        await act(async () => {
          await f.controller.refresh();
        });
        const frame = await f.frame();
        expect(frame.split("\n").find((line) => line.includes("11111111"))).toContain("✓ ");
        const editing = editingRow(frame);
        expect(editing.text).toContain("(empty) (divergent) Summary");
        expect(editing.text).not.toContain("✓ ");
        if (width === 60) {
          // The ID line carries no description, so the markers start the second line exactly.
          expect(editing.id).toContain("22222222/0 ⧉");
          expect(editing.id).not.toContain("(empty)");
          expect(editing.id).not.toContain("Summary");
        }
        expect(background("11111111")).toBe(marked);
        expect(background("22222222/0")).toBe(focused);
        expect(f.controller.getSnapshot().selected).toBe(1);
        expect(f.controller.getSnapshot().marks).toEqual(marks);
        expect(f.flow.getSnapshot().sources[0]?.revisionId).toBe(f.originalIds[1]);
        await act(async () => {
          f.setup.mockInput.typeText("x");
        });
        expect(editingRow(await f.frame()).text).toContain("(empty) (divergent) Summaryx");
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

test("history and the summary editor preserve UTF-8 messages", async () => {
  const sourceSubject = "café 東京";
  const f = await createTestOperationHistory(100, 24, 3, false, 0, { sourceSubject });
  configureTestReadOnlySummary(f, `${sourceSubject}\n\nRésumé`);
  try {
    expect(await f.frame()).toContain(sourceSubject);
    await f.key("i");
    for (let i = 0; i < 20 && !f.flow.getSnapshot().summary?.draft; i++) await f.frame();
    expect(await f.key("x")).toContain(`${sourceSubject}x`);
    expect(f.flow.getSnapshot().summary?.draft?.suffix).toBe("\n\nRésumé");
  } finally {
    await f.close();
  }
});

test("highlight-only summary focus does not invent a mark", async () => {
  const f = await createTestOperationHistory(80, 24, 3);
  configureTestReadOnlySummary(f, "Summary\n\nbody");
  try {
    await f.key("i");
    for (let i = 0; i < 20 && !f.flow.getSnapshot().summary?.draft; i++) await f.frame();
    expect(f.flow.getSnapshot().summary?.draft?.text).toBe("Summary");
    expect((await f.frame()).split("\n").find((line) => line.includes("11111111"))).not.toContain(
      "✓ ",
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

test("the edited row keeps the highlight while browsing focus is on another row", async () => {
  const f = await createTestOperationHistory(80, 24, 3, false, 0, { color: true });
  configureTestReadOnlySummary(f, "Summary\n\nbody");
  const background = (id: string) => {
    const row = f.setup
      .captureSpans()
      .lines.find((line) => line.spans.some((span) => span.text.includes(id)))!;
    return capturedTestColorToHex(row.spans.find((span) => span.text.includes(id))!.bg);
  };
  try {
    await f.frame();
    const focused = background("11111111");
    const ordinary = background("22222222");
    expect(focused).not.toBe(ordinary);
    await f.key("i");
    for (let i = 0; i < 20 && !f.flow.getSnapshot().summary?.draft; i++) await f.frame();
    await act(async () => {
      await f.controller.select(1, 20);
    });
    await f.frame();
    expect(background("11111111")).toBe(focused);
    expect(background("22222222")).toBe(ordinary);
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
    await f.key("i");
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
    await f.key("i");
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
    test(`the ✓ stays at its column during ${kind} admission at ${width}`, async () => {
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
        expect(before).toContain("✓ ");
        const marks = f.controller.getSnapshot().marks;
        await f.key(kind === "describe" ? "i" : "D");
        expect(f.flow.getSnapshot().operation).toBe(kind);
        expect(f.flow.getSnapshot().phase).toBe("preparing");
        expect(f.flow.getSnapshot().summary?.draft ?? null).toBeNull();
        const during = (await f.frame()).split("\n").find((line) => line.includes("11111111"))!;
        expect(during).toContain("✓ ");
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
      expect(await f.frame()).not.toContain("✓ ");
      expect(f.controller.getSnapshot().marks).toHaveLength(marked ? 1 : 0);
      expect(f.applied).toEqual([]);
    } finally {
      release();
      await entry;
      await f.close();
    }
  });

/**
 * Compare a timeline or Hunk graph line 1 against ordinary history apart from the label region:
 * the graph and gap before it, the ID with `⧉` and decorations after it hold every cell, and the
 * subject between them is the ordinary one or its `.` cut, shorter by exactly the label's cells.
 */
function expectTestLabeledLine(active: string, ordinary: string, subject: string, id: string) {
  const label = "<< move >> ";
  const start = ordinary.indexOf(subject);
  const idColumn = ordinary.indexOf(id);
  expect(start, ordinary).toBeGreaterThanOrEqual(0);
  expect(active.length, active).toBe(ordinary.length);
  expect(active.slice(0, start), active).toBe(ordinary.slice(0, start));
  expect(active.slice(start, start + label.length), active).toBe(label);
  expect(active.indexOf(id), active).toBe(idColumn);
  expect(active.slice(idColumn), active).toBe(ordinary.slice(idColumn));
  const ordinaryTitle = ordinary.slice(start, idColumn).trimEnd();
  const activeTitle = active.slice(start + label.length, idColumn).trimEnd();
  if (activeTitle === ordinaryTitle) return;
  // History titles cut with fitText's `.` marker.
  expect(activeTitle, active).toEndWith(".");
  expect(ordinaryTitle.startsWith(activeTitle.slice(0, -1)), `${active}\n${ordinary}`).toBe(true);
}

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
          // The JJ view puts the metadata line above the description.
          const first = mode === "native" ? title - 1 : title;
          return lines
            .slice(first, first + (mode === "native" ? 3 : 2))
            .map((line) => line.slice(2));
        };
        const ordinaryBody = body(ordinary);
        expect(ordinaryBody[0]).toContain("11111111");
        expect(ordinaryBody[mode === "native" ? 0 : 1]).toContain("Test");
        const assertActiveBody = (frame: string) => {
          expect(frame).not.toContain("[source]");
          expect(frame).not.toContain("[destination]");
          if (mode !== "native") {
            const active = body(frame);
            expectTestLabeledLine(active[0]!, ordinaryBody[0]!, "History subject 0", "11111111");
            expect(active[1]).toBe(ordinaryBody[1]);
            return;
          }
          // Rebase adds only its label: the JJ view draws the same lines as ordinary history.
          const active = body(frame);
          expect(active[0]).toContain("<< move >>");
          expect(active[0]).not.toContain("History subject 0");
          expect(active[1]).toContain("History subject 0");
          // Only the label opening line 1 is dropped; one anywhere else stays and fails.
          const unlabeled = (line: string, index: number) =>
            (index === 0 ? line.replace(/^([\s│○●├─╯|]*)<< move >> /u, "$1") : line)
              .replace(/\s+/g, " ")
              .trim();
          expect(active.map(unlabeled)).toEqual(ordinaryBody.map(unlabeled));
          expect(active[0]).toMatch(/^[\s│○●├─╯|]*<< move >> /u);
        };
        await f.key("R");
        assertActiveBody(await f.frame());
        const sourceLine = (await f.frame())
          .split("\n")
          .find((line) => !line.includes("rebase revisions") && line.includes("11111111"))!;
        const matchText = mode === "native" ? "<< move >>" : "History subject 0";
        await f.click(matchText, sourceLine.indexOf("11111111") + 9);
        expect(f.copied).toEqual([f.changeIds[0]!]);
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

test("JJ view keeps markers in place: (@) and bookmarks on line 1, (empty) and the placeholder on line 2", async () => {
  const native = (index: number, fields: Partial<ExtensionVcsHistoryCommit>) => ({
    revisionId: `${String(index + 1).repeat(8)}${"a".repeat(32)}`,
    displayId: String(index + 1).repeat(8),
    logicalId: `change-${index}`,
    parentRevisionIds: [],
    subject: `History subject ${index}`,
    authorName: "Test",
    authoredAt: "2026-10-14T00:00:00Z",
    decorations: [],
    nativeGraph: { body: ["○  ", "│  ", "│  "] as [string, string, string], after: [] },
    ...fields,
  });
  const f = await createTestOperationHistory(100, 24, 3, false, 0, {
    sourceGraph: "○  ",
    commits: [
      native(0, {
        isEmpty: true,
        subject: "Working copy notes",
        decorations: [
          { kind: "head", label: "@" },
          { kind: "local-branch", label: "feature" },
        ],
      }),
      native(1, { subject: "(no description set)" }),
      native(2, { decorations: [{ kind: "local-branch", label: "main" }] }),
    ],
  });
  /** The row's three lines with graph glyphs and gutters stripped, so each starts at its own text. */
  const rowLines = (frame: string, id: string) => {
    const lines = frame.split("\n");
    const y = lines.findIndex((line) => line.includes(`${id} ⧉`));
    expect(y, frame).toBeGreaterThanOrEqual(0);
    return lines.slice(y, y + 3).map((line) => line.replace(/^[\s│├─╯○◆|]*/u, "").trimEnd());
  };
  try {
    const check = (frame: string, label: string) => {
      const [first, second] = rowLines(frame, "11111111");
      expect(first).toStartWith(`${label}11111111 ⧉`);
      expect(first).toContain("Test");
      expect(first).toEndWith("(@) feature");
      expect(first).not.toContain("(empty)");
      expect(second).toStartWith("(empty) Working copy notes");
      const [undescribedFirst, undescribedSecond] = rowLines(frame, "22222222");
      expect(undescribedFirst).not.toContain("(no description set)");
      expect(undescribedSecond).toStartWith("(no description set)");
      const [bookmarkFirst, bookmarkSecond] = rowLines(frame, "33333333");
      expect(bookmarkFirst).toEndWith("main");
      expect(bookmarkSecond).toStartWith("History subject 2");
    };
    check(await f.frame(), "");
    await f.key("m");
    check(await f.frame(), "✓ ");
  } finally {
    await f.close();
  }
});

test("JJ view clicks keep their meaning per element: ID and bookmarks open, subject and author select", async () => {
  const native = (index: number, decorations: ExtensionVcsHistoryCommit["decorations"]) => ({
    revisionId: `${String(index + 1).repeat(8)}${"a".repeat(32)}`,
    displayId: String(index + 1).repeat(8),
    logicalId: `change-${index}`,
    parentRevisionIds: [],
    subject: `History subject ${index}`,
    authorName: "Test",
    authoredAt: "2026-10-14T00:00:00Z",
    decorations,
    nativeGraph: { body: ["○  ", "│  ", "│  "] as [string, string, string], after: [] },
  });
  const f = await createTestOperationHistory(100, 24, 4, false, 0, {
    sourceGraph: "○  ",
    commits: [
      native(0, []),
      native(1, [{ kind: "local-branch", label: "main" }]),
      native(2, [{ kind: "local-branch", label: "topic" }]),
      native(3, []),
    ],
  });
  /** Click the first occurrence of `needle` on the first line of the row showing `id`. */
  const clickOnRow = async (id: string, needle: string) => {
    const line = (await f.frame()).split("\n").find((entry) => entry.includes(`${id} ⧉`))!;
    expect(line, id).toContain(needle);
    await f.click(`${id} ⧉`, line.indexOf(needle));
  };
  try {
    // A single click on the description or on author and time only selects the row.
    await f.click("History subject 1");
    expect(f.controller.getSnapshot().selected).toBe(1);
    await clickOnRow("33333333", "Test");
    expect(f.controller.getSnapshot().selected).toBe(2);
    expect(f.outcomes).toHaveLength(0);
    // A double click on the description opens it.
    await f.click("History subject 3");
    await f.click("History subject 3");
    expect(f.controller.getSnapshot().selected).toBe(3);
    expect(f.outcomes.map((outcome) => outcome.kind)).toEqual(["open-review"]);
    // A single click on the change ID opens the clicked row.
    await clickOnRow("11111111", "11111111");
    expect(f.controller.getSnapshot().selected).toBe(0);
    expect(f.outcomes).toHaveLength(2);
    // A single click on the bookmarks opens the clicked row, and never copies.
    await clickOnRow("22222222", "main");
    expect(f.controller.getSnapshot().selected).toBe(1);
    expect(f.outcomes).toHaveLength(3);
    expect(f.copied).toEqual([]);
    // `⧉` copies without opening.
    await clickOnRow("33333333", "⧉");
    expect(f.controller.getSnapshot().selected).toBe(2);
    expect(f.copied).toEqual([f.changeIds[2]!]);
    expect(f.outcomes).toHaveLength(3);
  } finally {
    await f.close();
  }
});

for (const [width, line] of [
  [100, "on the ID line"],
  [56, "in the spilled third line"],
  [45, "in the spilled third line, cut"],
] as const)
  test(`JJ view workspace refs keep the ordinary row click ${line}: select, double click opens, Shift extends`, async () => {
    const f = await createTestOperationHistory(width, 24, 3, false, 0, {
      sourceGraph: "○  ",
      commits: [
        nativeTestCommit(0, { parentRevisionIds: [`${"2".repeat(8)}${"a".repeat(32)}`] }),
        nativeTestCommit(1, {
          parentRevisionIds: [`${"3".repeat(8)}${"a".repeat(32)}`],
          decorations: [
            { kind: "head", label: "@" },
            { kind: "ref", label: "@default", workspaceName: "default" },
            {
              kind: "ref",
              label: "@peer-workspace-with-a-long-name",
              workspaceName: "peer-workspace-with-a-long-name",
            },
            { kind: "local-branch", label: "main" },
          ],
        }),
        nativeTestCommit(2),
      ],
    });
    /** Click `needle` wherever it sits in the row's three lines; `offset` moves inside it. */
    const clickAt = async (needle: string, offset = 0, shift = false, wanted?: number) => {
      const lines = (await f.frame()).split("\n");
      const first = lines.findIndex((entry) => entry.includes("22222222 ⧉"));
      const y = lines.findIndex((entry, index) => index >= first && entry.includes(needle));
      expect(y, needle).toBeGreaterThanOrEqual(first);
      expect(y - first, `${needle} is ${line}`).toBe(wanted ?? (width === 100 ? 0 : 2));
      await act(async () => {
        await f.setup.mockMouse.click(lines[y]!.indexOf(needle) + offset, y, MouseButton.LEFT, {
          modifiers: { shift },
        });
      });
      await f.frame();
    };
    try {
      const frame = await f.frame();
      // Two groups: the summary (`(@)` then the bare bookmark), then the bare workspace names.
      expect(frame).toContain("(@) main");
      expect(frame).toContain("@default, @peer-w");
      expect(frame).not.toContain("(@, @default");
      // One click on a ref, on the separator between refs, and on a cut ref's `…` selects only.
      await clickAt("@default");
      expect(f.controller.getSnapshot().selected).toBe(1);
      expect(f.outcomes).toHaveLength(0);
      await f.click("History subject 2");
      await clickAt("@default", "@default".length);
      expect(f.controller.getSnapshot().selected).toBe(1);
      expect(f.outcomes).toHaveLength(0);
      if (width === 45) {
        await f.click("History subject 2");
        await clickAt("…");
        expect(f.controller.getSnapshot().selected).toBe(1);
        expect(f.outcomes).toHaveLength(0);
      }
      // A second click inside the double-click window opens the review.
      await Bun.sleep(450);
      await clickAt("@default");
      await clickAt("@default");
      expect(f.outcomes.map((outcome) => outcome.kind)).toEqual(["open-review"]);
      // Shift-click on a ref extends the range from the selected row.
      await f.click("History subject 0");
      expect(f.controller.getSnapshot().selected).toBe(0);
      await Bun.sleep(450);
      await clickAt("@default", 0, true);
      expect(f.controller.getSnapshot().selected).toBe(1);
      expect(f.controller.getSnapshot().selectionAnchor).toBe(0);
      expect(f.outcomes).toHaveLength(1);
      // The summary beside the refs opens on one click and never copies.
      await f.key("escape");
      await f.click("History subject 0");
      await Bun.sleep(450);
      await clickAt("(@) main", 0, false, width === 45 ? 2 : 0);
      expect(f.controller.getSnapshot().selected).toBe(1);
      expect(f.outcomes).toHaveLength(2);
      expect(f.copied).toEqual([]);
    } finally {
      await f.close();
    }
  });

for (const graph of [false, true])
  test(`${graph ? "Hunk graph" : "timeline"} puts the ✓ at the start of the row's first line`, async () => {
    const f = await createTestOperationHistory(100, 24, 3, false, 0, { graph });
    try {
      await f.key("m");
      const lines = (await f.frame()).split("\n");
      const first = lines.find((line) => line.includes("History subject 0"))!;
      // Only the gutter and graph glyphs may stand before the label; the ID stays at the right.
      expect(first.replace(/^[\s│○●|o─*]*/u, "")).toStartWith("✓ History subject 0");
      expect(first).toContain("11111111 ⧉");
      expect(lines.filter((line) => line.includes("✓ History"))).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

/** Native-graph test commits for the JJ view, with the fields the header draws. */
function nativeTestCommit(index: number, fields: Partial<ExtensionVcsHistoryCommit> = {}) {
  return {
    revisionId: `${String(index + 1).repeat(8)}${"a".repeat(32)}`,
    displayId: String(index + 1).repeat(8),
    logicalId: `change-${index}`,
    parentRevisionIds: [],
    subject: `History subject ${index}`,
    authorName: "Test",
    authoredAt: "2026-10-14T00:00:00Z",
    decorations: [],
    nativeGraph: { body: ["○  ", "│  ", "│  "] as [string, string, string], after: [] },
    ...fields,
  };
}

for (const width of [100, 56])
  test(`JJ view Abandon preview strikes the row's text and not its blank third line at ${width} columns`, async () => {
    const f = await createTestOperationHistory(width, 24, 3, false, 0, {
      sourceGraph: "○  ",
      commits: [
        nativeTestCommit(0, {
          decorations: [{ kind: "local-branch", label: "preview-bookmark" }],
          // A joining graph line keeps the third row, with nothing beside it.
          nativeGraph: { body: ["○  ", "│  ", "├─╯"], after: [] },
        }),
        nativeTestCommit(1),
        nativeTestCommit(2),
      ],
    });
    const spans = () => f.setup.captureSpans().lines.flatMap((line) => line.spans);
    const struck = () => spans().filter((span) => span.attributes & TextAttributes.STRIKETHROUGH);
    try {
      f.runtime.mutations!.availability = async () => ({
        kind: "supported",
        providerVersion: "test",
        kinds: ["abandon"],
      });
      expect(struck()).toHaveLength(0);
      await f.key("a");
      await f.frame();
      const content = struck()
        .map((span) => span.text)
        .join("");
      // The ID, author and time, bookmarks and description of the abandoned row are struck ...
      expect(content).toContain("11111111");
      expect(content).toContain("Test");
      expect(content).toContain("preview-bookmark");
      expect(content).toContain("History subject 0");
      expect(content).not.toMatch(/Abandon|Enter|Esc|⧉|[│○@]/u);
      // ... and no struck span is only blanks: the placeholder line has nothing to cross out.
      expect(struck().filter((span) => span.text.trim() === "")).toEqual([]);
      // The other rows stay clean.
      expect(content).not.toContain("History subject 1");
      await f.key("escape");
      expect(struck()).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

for (const width of [100, 54])
  test(`JJ view header keeps the ordinary palette through Rebase at ${width} columns`, async () => {
    const f = await createTestOperationHistory(width, 24, 3, false, 0, {
      color: true,
      sourceGraph: "○  ",
      commits: [
        nativeTestCommit(0, { decorations: [{ kind: "local-branch", label: "source-branch" }] }),
        nativeTestCommit(1, {
          decorations: [
            { kind: "local-branch", label: "main" },
            { kind: "local-branch", label: "another-long-bookmark-name" },
            { kind: "ref", label: "@default", workspaceName: "default" },
          ],
        }),
        nativeTestCommit(2),
      ],
    });
    /** The foreground of each span after the change ID, across the row's three lines. */
    const headerColors = (id: string) => {
      const lines = f.setup.captureSpans().lines;
      const joined = lines.map((entry) => entry.spans.map((span) => span.text).join(""));
      const first = joined.findIndex((text) => text.includes(`${id} ⧉`));
      expect(first).toBeGreaterThanOrEqual(0);
      const colors: [string, string | null][] = [];
      for (const [index, line] of lines.slice(first, first + 3).entries()) {
        let offset = 0;
        for (const span of line.spans) {
          const after = index > 0 || offset >= joined[first]!.indexOf(`${id} ⧉`) + id.length + 2;
          // Line 2 is the description, which is not part of the header.
          if (after && index !== 1 && span.text.trim())
            colors.push([span.text, capturedTestColorToHex(span.fg)]);
          offset += span.text.length;
        }
      }
      return colors;
    };
    try {
      await f.frame();
      const ordinary = { source: headerColors("11111111"), other: headerColors("22222222") };
      // Author, separator, time and bookmarks each take their own palette token; the bookmarks
      // (line 1, or the spilled line 3) never take the muted gray.
      expect(ordinary.other.map(([text]) => text.trim()).join("")).toContain("Test");
      expect(new Set(ordinary.other.map(([, color]) => color)).size).toBeGreaterThan(1);
      const palette = resolveInteractiveLogPalette(resolveTheme("nord", null));
      const tokens = (id: string) => {
        const colors = headerColors(id);
        const of = (needle: string) =>
          colors.find(([text]) => text.includes(needle))?.[1]?.toLowerCase();
        return {
          author: of("Test"),
          time: of("ago"),
          summary: of("main"),
          refs: of("@default"),
        };
      };
      const expected = {
        author: palette.author.toLowerCase(),
        time: palette.relativeTime.toLowerCase(),
        summary: raiseContrastInHue(
          palette.bookmark,
          resolveTheme("nord", null).background,
        ).toLowerCase(),
        refs: palette.decoration.toLowerCase(),
      };
      expect(palette.bookmark.toLowerCase()).not.toBe(palette.decoration.toLowerCase());
      expect(palette.decoration.toLowerCase()).not.toBe(
        resolveTheme("nord", null).muted.toLowerCase(),
      );
      expect(tokens("22222222")).toEqual(expected);
      await f.key("R");
      await f.key("enter");
      await f.frame();
      expect(f.flow.getSnapshot().operation).toBe("rebase");
      expect(f.flow.getSnapshot().phase).toBe("destination");
      // The `<< move >>` source and a bystander keep every header color, bookmarks included.
      expect(headerColors("11111111")).toEqual(ordinary.source);
      expect(headerColors("22222222")).toEqual(ordinary.other);
      expect(tokens("22222222")).toEqual(expected);
      // As does the destination row once the highlight lands on it, spilled bookmarks included.
      await f.key("down");
      await f.frame();
      const raised = highlightTestRow("nord").palette;
      expect(tokens("22222222")).toEqual({
        author: raised.author.toLowerCase(),
        time: raised.relativeTime.toLowerCase(),
        summary: raised.bookmark.toLowerCase(),
        refs: raised.decoration.toLowerCase(),
      });
    } finally {
      await f.close();
    }
  });

for (const color of [false, true])
  test(`JJ view Squash labels are bold and carry the From and Into palette, color ${color}`, async () => {
    const f = await createTestOperationHistory(100, 24, 3, false, 0, {
      color,
      sourceGraph: "○  ",
      commits: [nativeTestCommit(0), nativeTestCommit(1), nativeTestCommit(2)],
    });
    try {
      await f.key("S");
      await f.key("enter");
      const frame = await f.key("down");
      const lines = frame.split("\n");
      // The labels open their rows' first lines, ahead of the change ID.
      expect(lines.find((line) => line.includes("11111111"))).toMatch(/From 11111111 ⧉/u);
      expect(lines.find((line) => line.includes("22222222"))).toMatch(/Into 22222222 ⧉/u);
      const spans = f.setup
        .captureSpans()
        .lines.flatMap((line) => line.spans)
        .filter((span) => span.text.trim() === "From" || span.text.trim() === "Into");
      expect(spans.map((span) => span.text.trim())).toEqual(["From", "Into"]);
      for (const span of spans) {
        expect(span.attributes & TextAttributes.BOLD).toBe(TextAttributes.BOLD);
        if (color)
          expect(
            contrastRatio(capturedTestColorToHex(span.fg)!, capturedTestColorToHex(span.bg)!),
          ).toBeGreaterThanOrEqual(4.5);
      }
      // Squash's two roles keep their own colors.
      if (color)
        expect(capturedTestColorToHex(spans[0]!.fg)).not.toBe(capturedTestColorToHex(spans[1]!.fg));
    } finally {
      await f.close();
    }
  });

for (const [width, native] of [
  [80, false],
  [60, true],
] as const)
  test(`editing a summary inline on a selected row keeps the label and fits the editor at ${width} columns${native ? " in the JJ view" : ""}`, async () => {
    const f = await createTestOperationHistory(width, 24, 3, false, 0, {
      summaryMarkers: true,
      sourceSubject: "Summary",
      sourceIndex: 0,
      sourceGraph: native ? "○  " : undefined,
      graph: native ? undefined : false,
    });
    configureTestReadOnlySummary(f, "Summary\r\n\r\nbody retained");
    try {
      await f.key("m");
      await f.key("i");
      for (let i = 0; i < 20 && !f.flow.getSnapshot().summary?.draft; i++) await f.frame();
      expect(f.flow.getSnapshot().summary?.draft?.text).toBe("Summary");
      // Typing past the editor's width scrolls it inside its cells: the row neither wraps nor
      // loses its label or its ID.
      await act(async () => {
        f.setup.mockInput.typeText("x".repeat(80));
      });
      const lines = (await f.frame()).split("\n");
      const y = lines.findIndex((line) => line.includes("11111111 ⧉"));
      expect(y).toBeGreaterThanOrEqual(0);
      for (const line of lines) expect(measureTextWidth(line)).toBeLessThanOrEqual(width);
      if (native) {
        // Label and ID on line 1; the editor holds line 2 inside the text area.
        expect(lines[y]).toMatch(/✓ 11111111 ⧉/u);
        expect(lines[y + 1]).toContain("x");
        expect(lines[y + 1]!.trimEnd().length).toBeLessThanOrEqual(width - 2);
      } else {
        // One line: label, editor, then the ID at the right edge.
        expect(lines[y]).toMatch(/✓ .*x+ +11111111 ⧉/u);
        expect(lines[y]!.trimEnd().endsWith("⧉")).toBe(true);
      }
      expect(f.flow.getSnapshot().summary?.draft?.text.length).toBe("Summary".length + 80);
    } finally {
      await f.close();
    }
  });

test("the jj view paints (@) in the decoration color and the bookmark run in the bookmark color", async () => {
  const f = await createTestOperationHistory(80, 24, 3, false, 0, {
    color: true,
    sourceGraph: "○  ",
    commits: [
      nativeTestCommit(0),
      {
        ...nativeTestCommit(1),
        decorations: [
          { kind: "head" as const, label: "@" },
          { kind: "local-branch" as const, label: "on-wc*" },
        ],
      },
      nativeTestCommit(2),
    ],
  });
  const palette = resolveInteractiveLogPalette(resolveTheme("nord", null));
  /** The foreground of the first span on screen whose text contains `needle`. */
  const colorOf = (needle: string) => {
    const span = f.setup
      .captureSpans()
      .lines.flatMap((entry) => entry.spans)
      .find((entry) => entry.text.includes(needle));
    expect(span, `${needle} is drawn`).toBeDefined();
    return capturedTestColorToHex(span!.fg)?.toLowerCase();
  };
  try {
    await f.frame();
    expect(colorOf("(@)")).toBe(palette.decoration.toLowerCase());
    const { background } = resolveTheme("nord", null);
    expect(colorOf("on-wc*")).toBe(raiseContrastInHue(palette.bookmark, background).toLowerCase());
    expect(palette.bookmark.toLowerCase()).not.toBe(palette.decoration.toLowerCase());
  } finally {
    await f.close();
  }
});

for (const view of ["timeline", "graph", "jj"] as const)
  test(`a refused destination dims its spilled workspace names in the ${view} view`, async () => {
    const decorations = [
      { kind: "local-branch" as const, label: "main" },
      { kind: "ref" as const, label: "@default", workspaceName: "default" },
      { kind: "ref" as const, label: "@peer", workspaceName: "peer" },
    ];
    const plain = (index: number) => {
      const { nativeGraph: _native, ...rest } = nativeTestCommit(index);
      return rest;
    };
    const commit = (index: number) => (view === "jj" ? nativeTestCommit(index) : plain(index));
    const f = await createTestOperationHistory(48, 24, 3, false, 0, {
      color: true,
      ...(view === "jj" ? { sourceGraph: "○  " } : { graph: view === "graph" }),
      commits: [commit(0), { ...commit(1), decorations }, commit(2)],
    });
    // Every color read here sits on the highlighted row.
    const row = highlightTestRow("nord");
    const summaryRole = (
      view === "jj" ? row.palette.bookmark : row.palette.decoration
    ).toLowerCase();
    /**
     * The color of the bookmark `main` in the summary, which a refusal leaves alone: the bookmark
     * color in the jj view, the decoration color in the timeline and the Hunk graph.
     */
    const summaryColor = () => {
      const line = f.setup
        .captureSpans()
        .lines.find((entry) => entry.spans.some((span) => span.text.includes("main")));
      expect(line, "the summary is drawn").toBeDefined();
      const span = line!.spans.find((entry) => entry.text.includes("main"))!;
      return capturedTestColorToHex(span.fg)?.toLowerCase();
    };
    /** The color of the spilled workspace names. */
    const spillColor = () => {
      const line = f.setup
        .captureSpans()
        .lines.find((entry) => entry.spans.some((span) => span.text.includes("@default")));
      expect(line, "the workspace names spill to their own line").toBeDefined();
      const span = line!.spans.find((entry) => entry.text.includes("@default"))!;
      return capturedTestColorToHex(span.fg)?.toLowerCase();
    };
    try {
      await f.key("down");
      expect(spillColor()).toBe(row.palette.decoration.toLowerCase());
      expect(summaryColor()).toBe(summaryRole);
      // Rebase with the source as the destination candidate: the refused row dims its spilled names.
      await f.key("R");
      await f.key("enter");
      await f.frame();
      expect(f.flow.getSnapshot().phase).toBe("destination");
      expect(spillColor()).toBe(row.muted.toLowerCase());
      expect(summaryColor()).toBe(summaryRole);
      await f.key("escape");
      expect(spillColor()).toBe(row.palette.decoration.toLowerCase());
    } finally {
      await f.close();
    }
  });

test("a menu navigation command that closes the inline editor restores nothing and moves from the docked view at full height", async () => {
  const f = await createTestOperationHistory(80, 16, 12, false, 0, {
    sourceGraph: "○  ",
    commits: Array.from({ length: 12 }, (_, index) => nativeTestCommit(index)),
  });
  configureTestReadOnlySummary(f, "History subject 7\r\n\r\nbody");
  try {
    for (let step = 0; step < 7; step++) await f.key("down");
    const opened = f.controller.getSnapshot().top;
    await f.key("i");
    for (let i = 0; i < 20 && !f.flow.getSnapshot().summary?.draft; i++) await f.frame();
    expect(f.flow.getSnapshot().summary?.draft).toBeTruthy();
    // The dock scrolled the list under the highlight, so restoring the opening view would show.
    const docked = f.controller.getSnapshot().top;
    expect(docked).toBeGreaterThan(opened);
    const dockedLines = (await f.frame()).split("\n");
    const dockedLine = dockedLines.findIndex((entry) => entry.includes("History subject 6"));
    await f.key("f10");
    await f.click("Navigate");
    await f.click("Previous commit");
    for (let i = 0; i < 10 && f.flow.getSnapshot().visit; i++) await f.frame();
    const landed = (await f.frame()).split("\n");
    expect(f.flow.getSnapshot().summary).toBeNull();
    expect(f.controller.getSelectedRow()?.commit.displayId).toBe("77777777");
    // Nothing was restored (the top is not the opening one), nothing scrolled in between (the top
    // is the docked one), and the previous commit stays on the line it was drawn on.
    expect(f.controller.getSnapshot().top).toBe(docked);
    expect(landed.findIndex((entry) => entry.includes("History subject 6"))).toBe(dockedLine);
  } finally {
    await f.close();
  }
});

test("while an operation key waits for in-flight navigation, keys belong to it: Ctrl+C cancels, nothing quits or opens", async () => {
  let release!: (page: { commits: ExtensionVcsHistoryCommit[]; done: boolean }) => void;
  const second = new Promise<{ commits: ExtensionVcsHistoryCommit[]; done: boolean }>(
    (resolve) => (release = resolve),
  );
  const row = (index: number) => nativeTestCommit(index, { nativeGraph: undefined });
  const f = await createTestOperationHistory(80, 24, 3, false, 0, {
    pages: async (call) =>
      call === 1 ? { commits: [row(0), row(1), row(2)], done: false } : second,
  });
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      kinds: ["abandon"],
      providerVersion: "test",
    });
    // `G` jumps to the last commit, which needs the held page: navigation is in flight.
    await f.key("G");
    expect(f.controller.hasPendingNavigation()).toBe(true);
    await f.key("a");
    expect(f.flow.isAdmitting()).toBe(true);
    // Typed keys and Enter fall on the pending operation, not on history.
    await f.key("enter");
    expect(f.outcomes).toHaveLength(0);
    // Ctrl+C drops the gesture instead of quitting Hunk.
    await f.key("\x03");
    expect(f.outcomes).toHaveLength(0);
    // The page is still held, yet the wait is over and the keyboard is history's again.
    expect(f.flow.isAdmitting()).toBe(false);
    expect(f.flow.getSnapshot().visit).toBeNull();
    // The next Ctrl+C is the ordinary quit.
    await f.key("\x03");
    expect(f.outcomes.length).toBeGreaterThan(0);
    release({ commits: [row(3), row(4)], done: true });
    await f.frame();
    expect(f.flow.getSnapshot().visit).toBeNull();
    expect(f.flow.getSnapshot().phase).toBe("idle");
  } finally {
    await f.close();
  }
});

test("closing the inline editor with a click on a row's ID lands that row under the pointer", async () => {
  const f = await createTestOperationHistory(80, 16, 12, false, 0, {
    sourceGraph: "○  ",
    commits: Array.from({ length: 12 }, (_, index) => nativeTestCommit(index)),
  });
  configureTestReadOnlySummary(f, "History subject 5\r\n\r\nbody");
  try {
    for (let step = 0; step < 5; step++) await f.key("down");
    const before = f.controller.getSnapshot().top;
    await f.key("i");
    for (let i = 0; i < 20 && !f.flow.getSnapshot().summary?.draft; i++) await f.frame();
    expect(f.flow.getSnapshot().summary?.draft).toBeTruthy();
    expect(f.controller.getSnapshot().top).not.toBe(before);
    const docked = (await f.frame()).split("\n");
    // Click the ID of the first row in view that is not the one being edited.
    const subject = docked.findIndex((entry) => /History subject [0-4]\b/u.test(entry));
    expect(subject).toBeGreaterThanOrEqual(0);
    // This fixture is the JJ view: a row's ID is on the line above its subject.
    const target = subject - 1;
    const id = docked[target]!.match(/(\d)\1{7}/u)![0];
    await f.click(docked[target]!.trim(), docked[target]!.indexOf(id));
    for (let i = 0; i < 10 && f.flow.getSnapshot().visit; i++) await f.frame();
    const landed = (await f.frame()).split("\n");
    expect(f.flow.getSnapshot().summary).toBeNull();
    expect(f.controller.getSelectedRow()?.commit.revisionId).toContain(id);
    // The list did not move under the pointer: the row is on the line it was clicked on.
    expect(landed.findIndex((entry) => entry.includes(id))).toBe(target);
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
        const id = lines.findIndex(
          (line) =>
            !line.includes("onto") &&
            !line.includes("revisions") &&
            line.trim() !== "11111111" &&
            line.includes("11111111"),
        );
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
            const lines = current.lines.slice(current.id, current.id + 2).map((s) => s.slice(3));
            expectTestLabeledLine(lines[0]!, before[0]!, "Style source", "11111111");
            expect(lines[1]).toBe(before[1]);
          }
        };
        assertStyle(await f.key("R"));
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

/** Read one captured line's text and spans, for checks by style rather than plain text. */
function captureTestLines(f: Awaited<ReturnType<typeof createTestOperationHistory>>) {
  return f.setup.captureSpans().lines.map((line) => ({
    text: line.spans.map((span) => span.text).join(""),
    spans: line.spans,
  }));
}

/** Split a frame's lines at the first operation dock line, so history checks never read the dock. */
function splitTestHistoryDock(lines: readonly string[]) {
  const dock = lines.findIndex((line) =>
    /This is the source\.|^ o \[?Onto|Find rebase destination|Rebased\./u.test(line),
  );
  return dock < 0
    ? { history: lines, dock: [] }
    : { history: lines.slice(0, dock), dock: lines.slice(dock) };
}

/**
 * Assert no history row draws `>` in its gutter and that every fixture row was read: Find's own
 * `>` cursor sits in the dock below, which this never reads.
 */
function expectNoTestHistoryGutterMark(
  f: Awaited<ReturnType<typeof createTestOperationHistory>>,
  ids: readonly string[],
  state: string,
) {
  const lines = captureTestLines(f).map((line) => line.text);
  const { history } = splitTestHistoryDock(lines);
  const read = new Set<string>();
  for (const line of history) {
    const id = ids.find((entry) => line.includes(`${entry} ⧉`));
    if (id) read.add(id);
    if (id || line.includes("rebase revisions"))
      expect(line.slice(0, 2), `${state}\n${lines.join("\n")}`).not.toContain(">");
  }
  expect([...read].sort(), `${state}: every fixture row read\n${lines.join("\n")}`).toEqual(
    [...ids].sort(),
  );
}

for (const color of [true, false])
  for (const theme of color ? (["nord", "github-light-default"] as const) : (["nord"] as const))
    for (const width of [40, 73, 120])
      for (const mode of ["timeline", "default", "native"] as const)
        test(`built-in Rebase reads like jjui in ${mode} at ${width}, ${theme}, color ${color}`, async () => {
          const f = await createTestOperationHistory(width, 30, 3, false, 0, {
            color,
            theme,
            graph: mode !== "timeline",
            ...(mode === "native"
              ? { commits: [nativeTestCommit(0), nativeTestCommit(1), nativeTestCommit(2)] }
              : {}),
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
          const palette = resolveTheme(theme, null);
          const hex = (value: Parameters<typeof capturedTestColorToHex>[0]) =>
            capturedTestColorToHex(value)?.toLowerCase();
          const bold = (span: { attributes: number }) =>
            (span.attributes & TextAttributes.BOLD) === TextAttributes.BOLD;
          const graphOnly = /^[\s│○●◆@├─╮╯╰|~]*$/u;
          const rowIds = ["11111111", "22222222", "33333333"];
          const expectNoGutterMark = (state: string) =>
            expectNoTestHistoryGutterMark(f, rowIds, state);
          /** The source row's first line and its line count, read between neighbouring ID lines. */
          const sourceEntry = (captionLines: readonly number[] = []) => {
            const lines = captureTestLines(f).map((line) => line.text);
            const first = lines.findIndex((line) => line.includes("11111111 ⧉"));
            const next = lines.findIndex((line) => line.includes("22222222 ⧉"));
            expect(first, lines.join("\n")).toBeGreaterThanOrEqual(0);
            expect(next, lines.join("\n")).toBeGreaterThan(first);
            const between = captionLines.filter((index) => index > first && index < next);
            return {
              height: next - first - between.length,
              idColumn: lines[first]!.indexOf("11111111"),
            };
          };
          const ordinaryEntry = mode === "native" ? undefined : sourceEntry();
          /** Rule (5): `<< move >>` costs the subject cells, never a line or the ID column. */
          const expectSourceEntryHolds = (state: string, captionLines: readonly number[]) => {
            if (!ordinaryEntry) return;
            expect(sourceEntry(captionLines), state).toEqual(ordinaryEntry);
          };
          /** Only the caption's two IDs take the accent and bold; its words stay plain text. */
          const expectCaption = (state: string, placement: string, ids: [string, string]) => {
            const lines = captureTestLines(f);
            const start = lines.findIndex((line) => line.text.includes(`<< ${placement} >>`));
            expect(start, state).toBeGreaterThanOrEqual(0);
            const expected = `<< ${placement} >> rebase revisions ${ids[0]} ${placement} ${ids[1]}`;
            let read = "";
            let captionEnd = start;
            const idSpans: string[] = [];
            for (const [offset, line] of lines.slice(start).entries()) {
              captionEnd = start + offset;
              const spans = line.spans.filter((span) => !graphOnly.test(span.text));
              for (const span of spans) {
                const text = span.text.trim();
                if (/^[123]{8}$/u.test(text)) {
                  idSpans.push(text);
                  expect(bold(span), `${state}: ${text} bold`).toBe(true);
                  if (color)
                    expect(hex(span.fg), `${state}: ${text}`).toBe(palette.accent.toLowerCase());
                } else {
                  expect(text, state).not.toMatch(/[123]{8}/u);
                  expect(bold(span), `${state}: "${text}" not bold`).toBe(false);
                  if (color)
                    expect(hex(span.fg), `${state}: "${text}"`).toBe(palette.text.toLowerCase());
                }
              }
              // Monochrome graph cells can share a span with the caption's first word.
              const lineText = spans
                .map((span) => span.text)
                .join("")
                .replace(/^[\s│○●◆@├─╮╯╰|~]+/u, "");
              read = `${read} ${lineText}`.replace(/\s+/gu, " ").trim();
              if (read.length >= expected.length) break;
            }
            expect(read, state).toBe(expected);
            expect(idSpans, state).toEqual(ids);
            return Array.from({ length: captionEnd - start + 1 }, (_, index) => start + index);
          };
          /** `<< move >>` opens the source's first line, bold and in a readable accent. */
          const expectMoveFirst = (state: string) => {
            const line = captureTestLines(f).find((entry) => entry.text.includes("<< move >>"));
            expect(line, state).toBeDefined();
            const index = line!.text.indexOf("<< move >>");
            expect(line!.text.slice(2, index), state).toMatch(graphOnly);
            expect(line!.text, state).toContain(
              mode === "native" ? "<< move >> 11111111 ⧉" : "<< move >> History s",
            );
            const span = line!.spans.find((entry) => entry.text.trim() === "<< move >>");
            expect(span, state).toBeDefined();
            expect(bold(span!), state).toBe(true);
            if (color) {
              expect(hex(span!.fg), state).not.toBe(palette.text.toLowerCase());
              expect(
                contrastRatio(hex(span!.fg)!, hex(span!.bg)!),
                `${state}: << move >> contrast`,
              ).toBeGreaterThanOrEqual(4.5);
            }
          };
          const expectNoRowMarkTags = (frame: string, state: string) => {
            expect(frame, state).not.toContain("[source]");
            expect(frame, state).not.toContain("[destination]");
          };
          try {
            let frame = await f.key("R");
            expect(frame.replace(/\s+/gu, " ")).toContain(
              "This is the source. Pick another revision as the destination.",
            );
            expectNoRowMarkTags(frame, "after R");
            expectNoGutterMark("after R");
            expectSourceEntryHolds(
              "after R",
              expectCaption("after R", "onto", ["11111111", "11111111"]),
            );
            expectMoveFirst("after R, source highlighted");
            await f.key("down");
            expect(await f.frame()).toContain("Enter Rebase");
            expectNoRowMarkTags(await f.frame(), "ready");
            expectNoGutterMark("ready");
            expectSourceEntryHolds(
              "ready",
              expectCaption("ready", "onto", ["11111111", "22222222"]),
            );
            expectMoveFirst("ready, destination highlighted");
            await f.key("B");
            expect(await f.frame()).toContain("<< before >>");
            expectNoGutterMark("Before");
            expectCaption("Before", "before", ["11111111", "22222222"]);
            frame = await f.key("F");
            expect(frame).toContain("Find rebase destination");
            expectNoRowMarkTags(frame, "Find");
            expectNoGutterMark("Find");
            expectMoveFirst("Find");
            await f.key("escape");
            await f.key("o");
            frame = await f.frame();
            expect(frame).toContain("Enter Rebase");
            frame = await f.key("enter");
            expect(f.applied).toHaveLength(1);
            expect(f.flow.getSnapshot().phase).toBe("result");
            expectNoRowMarkTags(await f.frame(), "inline result");
          } finally {
            await f.close();
          }
        });

/** Build the three-row Rebase fixture for one history view. */
function createTestRebaseViewHistory(
  mode: "timeline" | "default" | "native",
  options: Parameters<typeof createTestOperationHistory>[5] = {},
) {
  return createTestOperationHistory(80, 30, 3, false, 0, {
    graph: mode !== "timeline",
    ...(mode === "native"
      ? { commits: [nativeTestCommit(0), nativeTestCommit(1), nativeTestCommit(2)] }
      : {}),
    ...options,
  });
}

for (const mode of ["timeline", "default", "native"] as const)
  test(`Find matches keep their own > cursor while no history gutter draws one in ${mode}`, async () => {
    const found = (index: number) => ({
      revisionId: `found00${index}${"b".repeat(32)}`,
      displayId: `found00${index}`,
      subject: `Found target ${index}`,
      parentRevisionIds: [],
      authorName: "Test",
      authoredAt: "2026-10-27T00:00:00Z",
      decorations: [],
    });
    const f = await createTestRebaseViewHistory(mode, {
      destinationLookup: {
        expressions: () => ({ names: "names" }),
        query: {
          open: async () => ({
            read: async () => ({ commits: [found(1), found(2)], done: true }),
            close: async () => {},
          }),
          accept: async () => {
            throw new Error("Find must not replace history");
          },
        },
      },
    });
    try {
      await f.key("R");
      await f.key("down");
      expect(await f.frame()).toContain("Enter Rebase");
      await f.key("F");
      await f.key("found");
      await f.key("enter");
      const frame = await f.frame();
      expect(frame, frame).toContain("Found target 2");
      const { dock } = splitTestHistoryDock(frame.split("\n"));
      // Find draws its cursor as before this slice: `>` opens the selected match's line only.
      expect(
        dock.filter((line) => line.includes("Found target")).map((line) => line.trimEnd()),
      ).toEqual([" > found001  · Found target 1", "   found002  · Found target 2"]);
      expectNoTestHistoryGutterMark(f, ["11111111", "22222222", "33333333"], "Find with matches");
      await f.key("down");
      expect(
        splitTestHistoryDock((await f.frame()).split("\n"))
          .dock.filter((line) => line.includes("Found target"))
          .map((line) => line.trimEnd()),
      ).toEqual(["   found001  · Found target 1", " > found002  · Found target 2"]);
      expectNoTestHistoryGutterMark(f, ["11111111", "22222222", "33333333"], "Find moved");
      expect(f.applied).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

for (const mode of ["timeline", "default", "native"] as const)
  test(`a source selected with m opens Rebase with << move >> first and no ✓ label in ${mode}`, async () => {
    const f = await createTestRebaseViewHistory(mode);
    try {
      await f.key("m");
      expect(await f.frame()).toContain("✓ ");
      await f.key("down");
      await f.key("R");
      const frame = await f.frame();
      expect(f.flow.getSnapshot().phase).toBe("destination");
      expect(f.flow.getSnapshot().sources[0]?.revisionId).toBe(f.originalIds[0]!);
      const line = frame.split("\n").find((entry) => entry.includes("<< move >>"));
      expect(line, frame).toBeDefined();
      expect(line!.slice(2), frame).toMatch(
        mode === "native"
          ? /^[\s│○●◆@├─╮╯╰|~]*<< move >> 11111111 ⧉/u
          : /^[\s│○●◆@├─╮╯╰|~]*<< move >> History subject 0/u,
      );
      // Rebase draws a `✓` of its own beside the graph, so this one is looked for by its place.
      expect(frame, frame).not.toMatch(/✓ (?:11111111|History)/u);
      expect(frame, frame).not.toContain("[source]");
      expect(frame, frame).not.toContain("[destination]");
    } finally {
      await f.close();
    }
  });

for (const mode of ["timeline", "default", "native"] as const)
  test(`a Rebase refused for one immutable revision names it and keeps its ✓ bold in ${mode}`, async () => {
    const f = await createTestRebaseViewHistory(mode, { color: true, theme: "nord" });
    const palette = resolveTheme("nord", null);
    try {
      await f.key("m");
      await f.key("down");
      await f.key("m");
      const { commit } = f.controller.getSnapshot().rows[1]!;
      Object.assign(commit, { isImmutable: true });
      const frame = await f.key("R");
      expect(f.flow.getSnapshot().phase).toBe("result");
      expect(frame.replace(/\s+/gu, " ")).toContain(
        `Revision ${commit.displayId} is immutable. Nothing was moved.`,
      );
      const spans = f.setup
        .captureSpans()
        .lines.flatMap((line) => line.spans)
        .filter((span) => span.text.trim() === "✓");
      expect(spans, frame).toHaveLength(2);
      expect(palette.accent.toLowerCase()).not.toBe(palette.text.toLowerCase());
      for (const span of spans) {
        expect(span.attributes & TextAttributes.BOLD).toBe(TextAttributes.BOLD);
        const [fg, bg] = [span.fg, span.bg].map((color) => capturedTestColorToHex(color)!);
        expect(fg!.toLowerCase()).not.toBe(palette.text.toLowerCase());
        expect(contrastRatio(fg!, bg!)).toBeGreaterThanOrEqual(4.5);
      }
    } finally {
      await f.close();
    }
  });

for (const theme of [TEST_LIGHT_HISTORY_THEME, TEST_DARK_HISTORY_THEME])
  for (const view of ["timeline", "graph", "jj style"] as const)
    test(`the ✓ reads on every row it can stand on (${theme.id}, ${view})`, async () => {
      const backgrounds = new Set<string>();
      // Minimal has no `|` for a review range, so there the range's own background is under it.
      for (const [isMinimal, keys] of [
        [false, ["m"]],
        [false, ["m", "down"]],
        [true, ["m", "v", "down"]],
      ] as const) {
        const f = await createTestThemedHistory(theme.id, view);
        try {
          if (isMinimal) {
            await act(async () => f.controller.togglePresentation("minimal"));
            await f.frame();
          }
          for (const key of keys) await f.key(key);
          const signs = f.setup
            .captureSpans()
            .lines.flatMap(({ spans }) => spans)
            .filter(({ text }) => text.includes("✓"))
            .map((span) => ({
              fg: capturedTestColorToHex(span.fg)!.toLowerCase(),
              bg: capturedTestColorToHex(span.bg)!.toLowerCase(),
            }));
          expect([keys, signs.length]).toEqual([keys, 1]);
          expect(contrastRatio(signs[0]!.fg, signs[0]!.bg)).toBeGreaterThanOrEqual(4.5);
          expect(signs[0]!.fg).not.toBe(theme.text.toLowerCase());
          backgrounds.add(signs[0]!.bg);
        } finally {
          await f.close();
        }
      }
      expect(backgrounds.size).toBe(3);
    });

/** What stands around the list: the keys that bring it there, and words that prove it is. */
const TEST_LINES_AROUND: readonly (readonly [string, readonly string[], string])[] = [
  ["the keys", [], "Select"],
  ["a notice", ["y"], "commit"],
  ["Abandon's question", ["a"], "Enter Abandon"],
  ["a Squash destination", ["S", "down"], "Esc Cancel"],
  ["a Squash destination out of view", ["S", "down", "wheel"], "Into (not in view)"],
  ["a finished Squash", ["S", "down", "enter"], "Esc Dismiss"],
  ["a Rebase destination", ["R", "down"], "Esc Cancel"],
  ["Rebase's own search", ["R", "down", "F"], "Find rebase destination"],
  ["the places for a new revision", ["\x1bn"], "Esc Cancel"],
  ["the summary field", ["i"], "Old summary"],
  ["an editor that can't open", ["D"], "Test read ended"],
  ["the search line", ["/"], "/ search commits"],
  ["no commits", [], "No commits"],
];

for (const [state, keys, says] of TEST_LINES_AROUND)
  test(`every word around the list reads too, with ${state}`, async () => {
    // This theme's muted and accent are both too faint for its own background.
    const theme = TEST_LIGHT_HISTORY_THEME;
    for (const color of [theme.muted, theme.accent])
      expect(contrastRatio(color, theme.background)).toBeLessThan(4.5);
    // The second revision is taller than the window, so the wheel can hide its first line.
    const tall = Array.from({ length: 22 }, (_, index) => `hidden-${index}`);
    const f = await createTestOperationHistory(100, 24, 3, false, 0, {
      color: true,
      theme: theme.id,
      customThemes: [theme],
      destinationLookup: createTestOffViewLookup(),
      ...(state === "no commits" ? { commits: [] } : {}),
      ...(keys.includes("wheel")
        ? {
            commits: [0, 1, 2].map((index) =>
              nativeTestCommit(index, {
                nativeGraph: undefined,
                ...(index === 1
                  ? { parentRevisionIds: tall, graphCutoffParentRevisionIds: tall }
                  : {}),
              }),
            ),
          }
        : {}),
    });
    // These two only read a description, so they can't prepare anything else.
    if (keys.includes("i") || keys.includes("D")) configureTestReadOnlySummary(f, "Old summary\n");
    const mutations = f.runtime.mutations!;
    mutations.availability = async () => ({
      kind: "supported",
      providerVersion: "test",
      kinds: ["abandon", "squash", "rebase", "create", "describe", "describe-editor", "undo"],
    });
    if (keys.includes("D"))
      mutations.descriptions!.read = async () =>
        ({ kind: "refused", code: "description-stale", reason: "Test read ended" }) as never;
    const { prepare } = mutations;
    let prepared: ExtensionVcsMutationPrepared;
    mutations.prepare = async (request, signal) => {
      const result = await prepare(request, signal);
      if (result.kind === "ready") prepared = result.prepared;
      return result;
    };
    mutations.apply = async () => createTestCleanSquashResult(prepared);
    try {
      for (const key of keys)
        if (key === "wheel") await act(async () => f.setup.mockMouse.scroll(4, 3, "down"));
        else await f.key(key);
      let frame = await f.frame();
      for (let turn = 0; turn < 8 && !frame.includes(says); turn++) frame = await f.frame();
      expect(frame).toContain(says);
      const faint = f.setup
        .captureSpans()
        // The menu keeps its own colors.
        .lines.slice(1)
        .flatMap(({ spans }) => spans)
        .filter(({ text }) => /[\p{L}\p{N}]/u.test(text))
        .map(({ text, fg, bg }) => ({
          text: text.trim(),
          ratio: contrastRatio(capturedTestColorToHex(fg)!, capturedTestColorToHex(bg)!),
        }))
        .filter(({ ratio }) => ratio < 4.5);
      expect(faint).toEqual([]);
    } finally {
      await f.close();
    }
  });

test("Ctrl-click on row ID, row body, and secondary metadata is inert in ordinary history and in Rebase destination step", async () => {
  const commits: ExtensionVcsHistoryCommit[] = Array.from({ length: 5 }, (_, index) => ({
    revisionId: `${String(index + 1).repeat(8)}${"a".repeat(32)}`,
    displayId: String(index + 1).repeat(8),
    logicalId: `change-${index}`,
    isImmutable: false,
    parentRevisionIds: [],
    subject: `History subject ${index}`,
    authorName: "Test",
    authoredAt: "2026-10-14T00:00:00Z",
    decorations: [{ kind: "local-branch" as const, label: `branch-${index}` }],
  }));
  const f = await createTestOperationHistory(80, 24, 5, false, 0, { commits });
  try {
    const initialMarks = f.controller.getSnapshot().marks;
    expect(initialMarks).toHaveLength(0);
    const initialSelectedRow = f.controller.getSelectedRow()?.commit.revisionId;
    expect(initialSelectedRow?.startsWith("11111111")).toBe(true);

    // 1. Ordinary history
    // Ctrl-click on row 1's ID (exercises RevisionIdControl onMarkClick)
    await f.click("22222222", undefined, MouseButton.LEFT, { modifiers: { ctrl: true } });
    expect(f.controller.getSnapshot().marks).toEqual(initialMarks);
    expect(f.flow.getSnapshot().visit).toBeNull();
    expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(initialSelectedRow);

    // Ctrl-click on row 1's subject (exercises row box onMouseUp ~:2164)
    await f.click("History subject 1", undefined, MouseButton.LEFT, { modifiers: { ctrl: true } });
    expect(f.controller.getSnapshot().marks).toEqual(initialMarks);
    expect(f.flow.getSnapshot().visit).toBeNull();
    expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(initialSelectedRow);

    // Ctrl-click on row 1's branch decoration (exercises handleRevisionMouseUp ~:1921)
    await f.click("branch-1", undefined, MouseButton.LEFT, { modifiers: { ctrl: true } });
    expect(f.controller.getSnapshot().marks).toEqual(initialMarks);
    expect(f.flow.getSnapshot().visit).toBeNull();
    expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(initialSelectedRow);

    // 2. Open Rebase destination step
    await f.key("R");
    expect(f.flow.getSnapshot().phase).toBe("destination");

    // Capture the initial destination candidate
    const initialDest = f.flow.destinationCandidate(
      f.controller.getSelectedRow()?.commit ?? null,
    )?.revisionId;
    expect(initialDest).toBe(initialSelectedRow);

    // Ctrl-click on row 2's ID in Rebase destination step
    await f.click("33333333", undefined, MouseButton.LEFT, { modifiers: { ctrl: true } });
    expect(f.controller.getSnapshot().marks).toEqual(initialMarks);
    expect(f.flow.getSnapshot().phase).toBe("destination");
    expect(
      f.flow.destinationCandidate(f.controller.getSelectedRow()?.commit ?? null)?.revisionId,
    ).toBe(initialDest);
    expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(initialSelectedRow);

    // Ctrl-click on row 2's subject in Rebase destination step
    await f.click("History subject 2", undefined, MouseButton.LEFT, { modifiers: { ctrl: true } });
    expect(f.controller.getSnapshot().marks).toEqual(initialMarks);
    expect(f.flow.getSnapshot().phase).toBe("destination");
    expect(
      f.flow.destinationCandidate(f.controller.getSelectedRow()?.commit ?? null)?.revisionId,
    ).toBe(initialDest);
    expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(initialSelectedRow);

    // Ctrl-click on row 2's branch decoration in Rebase destination step
    await f.click("branch-2", undefined, MouseButton.LEFT, { modifiers: { ctrl: true } });
    expect(f.controller.getSnapshot().marks).toEqual(initialMarks);
    expect(f.flow.getSnapshot().phase).toBe("destination");
    expect(
      f.flow.destinationCandidate(f.controller.getSelectedRow()?.commit ?? null)?.revisionId,
    ).toBe(initialDest);
    expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(initialSelectedRow);

    await f.key("escape");
  } finally {
    await f.close();
  }
});

test("a 1-row range moves one revision, a 2-row range two, and a mark beside it refuses", async () => {
  const f = await createTestOperationHistory(80, 24, 5);
  try {
    // 1. 1-row range (v count 1) takes highlight as source
    await f.key("v");
    expect(f.controller.getSelection()?.count).toBe(1);
    await f.key("R");
    expect(f.flow.getSnapshot().phase).toBe("destination");
    expect(f.flow.getSnapshot().sources[0]?.revisionId).toBe(
      f.controller.getSelectedRow()?.commit.revisionId,
    );
    await f.key("escape");
    expect(f.flow.getSnapshot().phase).toBe("idle");

    // Clear range
    await f.key("escape");

    // 2. A 2-row range moves both, and Esc gives it back
    await f.key("v");
    await f.key("down");
    expect(f.controller.getSelection()?.count).toBe(2);
    let frame = await f.key("R");
    expect(f.flow.getSnapshot()).toMatchObject({ phase: "destination" });
    expect(f.flow.getSnapshot().sources).toHaveLength(2);
    expect(frame.match(/<< move >>/g)).toHaveLength(2);
    await f.key("escape");
    expect(f.controller.getSelection()?.count).toBe(2);
    expect(f.controller.getSnapshot().visualSelectionActive).toBe(true);

    // 3. A mark and a 2-row range refuse, naming M and Esc
    await f.key("escape");
    await f.key("m");
    expect(f.controller.getSnapshot().marks).toHaveLength(1);
    await f.key("down");
    await f.key("v");
    await f.key("down");
    expect(f.controller.getSelection()?.count).toBe(2);
    frame = await f.key("R");
    expect(f.flow.getSnapshot().phase).toBe("result");
    expect(frame).toContain("Clear the marks with M or the range with Esc first.");
    expect(frame).toContain("Esc Close");
    await f.key("escape");
  } finally {
    await f.close();
  }
});

/** Read the Rebase line above the history from a settled frame. */
function rebaseTestLine(frame: string) {
  return (
    frame
      .split("\n")
      .find((line) => line.trim().startsWith("Rebase · "))
      ?.trim() ?? ""
  );
}

/** Reach the built-in Rebase destination step with the second row as the prepared destination. */
async function startTestRebaseDestination(
  f: Awaited<ReturnType<typeof createTestOperationHistory>>,
) {
  await f.key("R");
  await f.key("down");
  const frame = await f.frame();
  expect(frame).toContain("Enter Rebase");
  return frame;
}

/** Find a row's change ID followed by its `⧉`, never by subject. */
function testCopyCell(frame: string, displayId: string) {
  const lines = frame.split("\n");
  const y = lines.findIndex((line) => /⧉/u.test(line) && line.includes(`${displayId} ⧉`));
  if (y < 0) throw new Error(`Missing ${displayId} ⧉:\n${frame}`);
  return { x: lines[y]!.indexOf(`${displayId} ⧉`) + displayId.length + 1, y };
}

test("HK-110.2 a full first line and a full title both paint up to the row's last cell", async () => {
  for (const width of [36, 40, 60]) {
    const f = await createTestOperationHistory(width, 24, 1, false, 0, {
      sourceGraph: "○  ",
      commits: [nativeTestCommit(0, { subject: "t".repeat(90), authorName: `${"a".repeat(90)}` })],
    });
    try {
      const lines = (await f.frame()).split("\n");
      const first = lines.findIndex((line) => line.includes("11111111 ⧉"));
      // Both lines end at the same cell: the title keeps its width, and line 1 fills its two more.
      const ends = lines.slice(first, first + 2).map((line) => line.trimEnd().length);
      expect(ends, lines.join("\n")).toEqual([width - 1, width - 1]);
    } finally {
      await f.close();
    }
  }
});

test("HK-110.2 a jj-style title sits indented under its revision, through Rebase and on narrow windows", async () => {
  // Focus and mark cells, then jj's `○  `: the ID starts two blanks after the node.
  const idColumn = 1 + 2 + 3;
  for (const width of [100, 40]) {
    const f = await createTestOperationHistory(width, 24, 3, false, 0, {
      sourceGraph: "○  ",
      commits: [0, 1, 2].map((index) => nativeTestCommit(index, { subject: `Title ${index}` })),
    });
    const column = (frame: string, text: string) => {
      const line = frame.split("\n").find((entry) => entry.includes(text));
      if (!line) throw new Error(`Missing ${text}:\n${frame}`);
      return line.indexOf(text);
    };
    try {
      const ordinary = await f.frame();
      for (const index of [0, 1, 2]) {
        expect(column(ordinary, `${String(index + 1).repeat(8)} ⧉`)).toBe(idColumn);
        expect(column(ordinary, `Title ${index}`)).toBe(idColumn + 2);
      }
      // The label and Rebase's caption start level with the IDs, and no title moves.
      const rebase = await startTestRebaseDestination(f);
      expect(column(rebase, "<< move >> 11111111 ⧉")).toBe(idColumn);
      expect(column(rebase, "<< onto >>")).toBe(idColumn);
      for (const index of [0, 1, 2]) expect(column(rebase, `Title ${index}`)).toBe(idColumn + 2);
      // The first letter of an ID is a click target at its new place.
      expect(f.controller.getSnapshot().selected).toBe(1);
      await f.click("33333333 ⧉", idColumn);
      expect(f.controller.getSnapshot().selected).toBe(2);
    } finally {
      await f.close();
    }
  }
});

for (const mode of ["timeline", "default", "native"] as const)
  test(`Rebase ${mode} row ⧉ copies without moving the destination and names the change ID`, async () => {
    const f = await createTestOperationHistory(80, 30, 4, false, 0, {
      color: true,
      graph: mode !== "timeline",
      ...(mode === "native" ? { sourceGraph: "│ ○  " } : {}),
    });
    try {
      const before = await startTestRebaseDestination(f);
      const caption = before.split("\n").find((line) => line.includes("rebase revisions"));
      expect(caption, before).toBeDefined();
      const selected = f.controller.getSnapshot().selected;
      const attempt = f.flow.getSnapshot().attempt;
      const destination = f.flow.getSnapshot().prepared?.request;
      // The source row is not highlighted: its `⧉` used to choose it as the destination.
      const cell = testCopyCell(before, "11111111");
      await act(async () => {
        await f.setup.mockMouse.click(cell.x, cell.y, MouseButton.LEFT);
      });
      const frame = await f.frame();
      expect(f.copied).toEqual([f.changeIds[0]!]);
      expect(f.controller.getSnapshot().selected).toBe(selected);
      expect(f.flow.getSnapshot().attempt).toBe(attempt);
      expect(f.flow.getSnapshot().prepared?.request).toBe(destination);
      expect(frame.split("\n").find((line) => line.includes("rebase revisions"))).toBe(caption);
      expect(frame).toContain("Enter Rebase");
      expect(frame).not.toContain("This is the source");
      expect(rebaseTestLine(frame)).toBe("Rebase · 1 revision · Copied 11111111");
      // The words sit in a muted, regular span after the bold base.
      const spans = f.setup.captureSpans().lines.flatMap((line) => line.spans);
      const suffix = spans.find((span) => span.text.includes(" · Copied 11111111"))!;
      expect(suffix.text.trim()).toBe("· Copied 11111111");
      expect(suffix.attributes & TextAttributes.BOLD).toBe(0);
      expect(capturedTestColorToHex(suffix.fg)).toBe(
        resolveTheme("nord", null).muted.toLowerCase(),
      );
      expect(f.applied).toEqual([]);
      // The next key clears the words, as in ordinary history.
      expect(rebaseTestLine(await f.key("o"))).toBe("Rebase · 1 revision");
    } finally {
      await f.close();
    }
  });

test("Rebase copy says when the terminal has no clipboard, on the Rebase line only", async () => {
  const f = await createTestOperationHistory(80, 30, 4);
  try {
    await startTestRebaseDestination(f);
    f.setup.renderer.isOsc52Supported = () => false;
    const frame = await f.key("y");
    expect(f.copied).toEqual([]);
    expect(rebaseTestLine(frame)).toBe("Rebase · 1 revision · Can't copy: no clipboard");
    expect(frame).not.toContain("Clipboard is unavailable");
  } finally {
    await f.close();
  }
});

test("Rebase y and the menu copy the destination and name it on the Rebase line", async () => {
  const f = await createTestOperationHistory(80, 30, 4);
  try {
    await startTestRebaseDestination(f);
    const selected = f.controller.getSnapshot().selected;
    const attempt = f.flow.getSnapshot().attempt;
    let frame = await f.key("y");
    expect(f.copied).toEqual([f.originalIds[1]!]);
    expect(rebaseTestLine(frame)).toBe("Rebase · 1 revision · Copied commit 22222222");
    for (const menu of ["File", "Commit"]) {
      await f.click(menu);
      frame = await f.clickMenuItem("Copy commit ID");
      expect(rebaseTestLine(frame), frame).toBe("Rebase · 1 revision · Copied commit 22222222");
    }
    expect(f.copied).toEqual([f.originalIds[1]!, f.originalIds[1]!, f.originalIds[1]!]);
    expect(f.controller.getSnapshot().selected).toBe(selected);
    expect(f.flow.getSnapshot().attempt).toBe(attempt);
    expect(frame).toContain("Enter Rebase");
  } finally {
    await f.close();
  }
});

for (const [width, fits] of [
  [46, true],
  [45, false],
] as const)
  test(`Rebase copy words show only whole after the whole base at ${width} columns`, async () => {
    const f = await createTestOperationHistory(width, 30, 4);
    try {
      await startTestRebaseDestination(f);
      const frame = await f.key("y");
      expect(f.copied).toEqual([f.originalIds[1]!]);
      expect(rebaseTestLine(frame)).toBe(
        `Rebase · 1 revision${fits ? " · Copied commit 22222222" : ""}`,
      );
    } finally {
      await f.close();
    }
  });

test("Rebase copy then a Cancel click leaves no copy words in ordinary history", async () => {
  const f = await createTestOperationHistory(80, 30, 4);
  try {
    await startTestRebaseDestination(f);
    expect(rebaseTestLine(await f.key("y"))).toContain("Copied commit 22222222");
    const frame = await f.click("Cancel");
    expect(f.flow.getSnapshot().visit).toBeNull();
    expect(rebaseTestLine(frame)).toBe("");
    expect(frame).not.toContain("Copied");
    // Leaving the visit ended the words: a new Rebase starts without them.
    await act(async () => {
      await f.flow.beginSources("rebase");
    });
    expect(rebaseTestLine(await f.frame())).toBe("Rebase · 1 revision");
  } finally {
    await f.close();
  }
});

test("Rebase Result line carries the copy words after a non-clean result", async () => {
  const f = await createTestOperationHistory(80, 30, 4);
  try {
    await startTestRebaseDestination(f);
    await f.key("enter");
    let frame = await f.frame();
    expect(f.flow.getSnapshot().phase, frame).toBe("result");
    expect(rebaseTestLine(frame), frame).toBe("Rebase · Result");
    const cell = testCopyCell(frame, "33333333");
    await act(async () => {
      await f.setup.mockMouse.click(cell.x, cell.y, MouseButton.LEFT);
    });
    frame = await f.frame();
    expect(f.copied).toEqual([f.changeIds[2]!]);
    expect(rebaseTestLine(frame)).toBe("Rebase · Result · Copied 33333333");
    expect(frame).not.toContain("Clipboard is unavailable");
  } finally {
    await f.close();
  }
});

/** Serve one off-view Find match whose change ID differs from its commit ID prefix. */
function createTestOffViewLookup(): InteractiveHistoryRuntime["destinationLookup"] {
  return {
    expressions: (text) => ({ names: text }),
    query: {
      open: async () => ({
        read: async () => ({
          commits: [
            {
              revisionId: "off-view",
              logicalId: "off-view-change",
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
      }),
      accept: async () => {
        throw new Error("Unexpected accept");
      },
    },
  };
}

for (const [edge, keys, away] of [
  ["first", ["up", "k", "pageup", "g", "home"], "down"],
  ["last", ["down", "j", "pagedown", "G", "end"], "up"],
] as const)
  test(`with the ${edge} revision highlighted, each key brings back a view the wheel scrolled away`, async () => {
    const f = await createTestOperationHistory(100, 20, 30, false, 0);
    try {
      if (edge === "last") await f.key("G");
      const home = await f.frame();
      const highlighted = f.controller.getSelectedRow()!.commit.revisionId;
      for (const key of keys) {
        for (let turn = 0; turn < 8; turn++)
          await act(async () => f.setup.mockMouse.scroll(4, 6, away));
        expect(await f.frame(), key).not.toBe(home);
        await f.key(key);
        expect(f.controller.getSelectedRow()!.commit.revisionId, key).toBe(highlighted);
        expect(f.controller.getSnapshot().detachedView, key).toBeNull();
        expect(
          f.controller.planViewport(f.controller.getSnapshot().rows.length).selectedRowOffset,
          key,
        ).not.toBeNull();
      }
    } finally {
      await f.close();
    }
  });

test("where Rebase's destination pin can't fit, the wheel does nothing during the destination step", async () => {
  // At 80x11 Rebase is ready, but its destination pin would not fit beside it.
  const f = await createTestOperationHistory(80, 11, 12, false, 0, {
    destinationLookup: createTestOffViewLookup(),
  });
  try {
    const ready = await startTestRebaseDestination(f);
    const destination = f.controller.getSelectedRow()!.commit.revisionId;
    let navigated = 0;
    const listener = f.controller.userNavigationListener;
    f.controller.userNavigationListener = () => {
      navigated++;
      listener?.();
    };
    for (const direction of ["down", "down", "up"] as const)
      await act(async () => f.setup.mockMouse.scroll(4, 3, direction));
    const after = await f.frame();
    expect(after).toBe(ready);
    expect(f.controller.getSnapshot().detachedView ?? null).toBeNull();
    expect(f.controller.getSelectedRow()!.commit.revisionId).toBe(destination);
    expect(after).toContain("Enter Rebase");
    expect(after).not.toContain("not in view");
    expect(navigated).toBe(0);
    // With Find open the wheel does nothing too: Find stays, typing reaches it, and Esc leaves
    // Find, not the Rebase.
    await f.key("F");
    const finding = await f.frame();
    expect(f.flow.getSnapshot().find).not.toBeNull();
    await act(async () => f.setup.mockMouse.scroll(4, 3, "down"));
    expect(await f.frame()).toBe(finding);
    expect(f.controller.getSnapshot().detachedView ?? null).toBeNull();
    await f.key("x");
    expect(f.flow.getSnapshot().find?.draft).toBe("x");
    await f.key("escape");
    expect(f.flow.getSnapshot().find).toBeNull();
    expect(f.flow.getSnapshot().visit).not.toBeNull();
    expect(await f.frame()).toContain("Enter Rebase");
  } finally {
    await f.close();
  }
});

test("where Rebase's destination pin fits, the wheel scrolls and the pin names the destination", async () => {
  const f = await createTestOperationHistory(80, 12, 12, false, 0, {
    destinationLookup: createTestOffViewLookup(),
  });
  try {
    await startTestRebaseDestination(f);
    const destination = f.controller.getSelectedRow()!.commit;
    let frame = "";
    for (let turn = 0; turn < 6 && !frame.includes("not in view"); turn++) {
      await act(async () => f.setup.mockMouse.scroll(4, 3, "down"));
      frame = await f.frame();
    }
    expect(f.controller.getSnapshot().detachedView).not.toBeNull();
    expect(frame).toContain(`Destination (not in view): ${destination.displayId} ⧉`);
    expect(frame).toContain("Enter Rebase");
    expect(f.controller.getSelectedRow()!.commit.revisionId).toBe(destination.revisionId);
  } finally {
    await f.close();
  }
});

test.each([
  [80, "Into (not in view): 22222222 ⧉ · History subject 1"],
  [32, "Into (not in view): 22222222 ⧉"],
  [28, "Into: 22222222 ⧉ · Histor…"],
] as const)(
  "at %i columns Squash names an Into revision taller than history once its ID scrolls away",
  async (width, pin) => {
    const tall = Array.from({ length: 22 }, (_, index) => `hidden-${index}`);
    const f = await createTestOperationHistory(width, 24, 3, false, 0, {
      commits: [
        nativeTestCommit(0, { nativeGraph: undefined }),
        nativeTestCommit(1, {
          nativeGraph: undefined,
          parentRevisionIds: tall,
          graphCutoffParentRevisionIds: tall,
        }),
        nativeTestCommit(2, { nativeGraph: undefined }),
      ],
    });
    try {
      await f.key("S");
      await f.key("down");
      let frame = await f.frame();
      const into = f.controller.getSelectedRow()!.commit;
      expect(into.subject).toBe("History subject 1");
      expect(frame).not.toContain(pin);
      await act(async () => f.setup.mockMouse.scroll(4, 3, "down"));
      frame = await f.frame();
      expect(f.controller.getSnapshot()).toMatchObject({ detachedView: null, selected: 1 });
      expect(f.controller.getSnapshot().entryScroll).toBeGreaterThan(0);
      // The whole ID shows, even in a narrow window.
      expect(frame.split("\n").map((line) => line.trim())).toContain(pin);
    } finally {
      await f.close();
    }
  },
);

test("Squash's dock keeps its height while the wheel scrolls over a tall Into revision", async () => {
  const tall = Array.from({ length: 22 }, (_, index) => `hidden-${index}`);
  const f = await createTestOperationHistory(32, 24, 3, false, 0, {
    commits: [
      nativeTestCommit(0, { nativeGraph: undefined }),
      nativeTestCommit(1, {
        nativeGraph: undefined,
        parentRevisionIds: tall,
        graphCutoffParentRevisionIds: tall,
      }),
      nativeTestCommit(2, { nativeGraph: undefined }),
    ],
  });
  try {
    await f.key("S");
    await f.key("down");
    await f.frame();
    const heights = new Set<number>();
    const setViewport = f.controller.setViewport.bind(f.controller);
    f.controller.setViewport = (width, height, rebase) => {
      heights.add(height);
      setViewport(width, height, rebase);
    };
    let scrolled = false;
    let atTop = false;
    for (const direction of ["down", "up", "up", "down", "down", "up"] as const) {
      await act(async () => f.setup.mockMouse.scroll(4, 3, direction));
      await f.frame();
      const { entryScroll, detachedView } = f.controller.getSnapshot();
      scrolled ||= entryScroll > 0;
      atTop ||= entryScroll === 0 && !detachedView;
    }
    expect({ scrolled, atTop, heights: heights.size }).toEqual({
      scrolled: true,
      atTop: true,
      heights: 1,
    });
  } finally {
    await f.close();
  }
});

test("Rebase scrolls a destination taller than history back to its ID, where no pin fits", async () => {
  const tall = Array.from({ length: 22 }, (_, index) => `hidden-${index}`);
  const f = await createTestOperationHistory(80, 24, 3, false, 0, {
    commits: [
      nativeTestCommit(0, { nativeGraph: undefined }),
      nativeTestCommit(1, {
        nativeGraph: undefined,
        parentRevisionIds: tall,
        graphCutoffParentRevisionIds: tall,
      }),
      nativeTestCommit(2, { nativeGraph: undefined }),
    ],
  });
  try {
    await f.key("R");
    await f.key("down");
    await f.frame();
    expect(f.controller.getSnapshot().selected).toBe(1);
    await act(async () => {
      expect(f.controller.scrollEntry(3, 10)).toBe(true);
    });
    const frame = await f.frame();
    expect(f.controller.getSnapshot()).toMatchObject({ selected: 1, entryScroll: 0 });
    expect(frame).toContain("22222222 ⧉");
  } finally {
    await f.close();
  }
});

/** Count the controller's user-navigation reports, keeping the flow's own listener. */
function countTestNavigation(f: Awaited<ReturnType<typeof createTestOperationHistory>>) {
  const counts = { reports: 0 };
  const listener = f.controller.userNavigationListener;
  f.controller.userNavigationListener = () => {
    counts.reports++;
    listener?.();
  };
  return counts;
}

/** Turn the wheel down until the chosen destination's off-view pin shows. */
async function scrollTestDestinationAway(
  f: Awaited<ReturnType<typeof createTestOperationHistory>>,
) {
  let frame = await f.frame();
  for (let turn = 0; turn < 8 && !frame.includes("not in view"); turn++) {
    await act(async () => f.setup.mockMouse.scroll(4, 3, "down"));
    frame = await f.frame();
  }
  expect(f.controller.getSnapshot().detachedView).not.toBeNull();
  expect(frame).toContain("Destination (not in view):");
  return frame;
}

/** Whether the destination's own row (not its pin) is painted. */
function testDestinationRowShown(frame: string, displayId: string) {
  return frame
    .split("\n")
    .some((line) => line.includes(`${displayId} ⧉`) && !line.includes("not in view"));
}

/** Give every Rebase preview `count` material message lines. */
function addTestRebaseMessages(
  f: Awaited<ReturnType<typeof createTestOperationHistory>>,
  count: number,
) {
  const prepare = f.runtime.mutations!.prepare;
  f.runtime.mutations!.prepare = async (request, signal) => {
    const result = await prepare(request, signal);
    if (result.kind === "ready" && request.kind === "rebase")
      result.prepared.projection.notes = Array.from(
        { length: count },
        (_, index) => `Material note ${index + 1}`,
      );
    return result;
  };
}

for (const messages of [2, 0])
  test(`a resize that takes the pin's room away rejoins a scrolled Rebase view, and one that makes room brings the wheel back (${messages} message lines)`, async () => {
    const f = await createTestOperationHistory(80, 12, 12, false, 0, {
      destinationLookup: createTestOffViewLookup(),
    });
    addTestRebaseMessages(f, messages);
    try {
      await startTestRebaseDestination(f);
      const destination = f.controller.getSelectedRow()!.commit;
      const navigation = countTestNavigation(f);
      await scrollTestDestinationAway(f);
      const reported = navigation.reports;
      await act(async () => f.setup.resize(80, 11));
      let frame = await f.frame();
      // History rejoins the highlight: the destination's row is on screen, nothing is pinned, and
      // Enter Rebase still names the same destination. The rejoin isn't the user's navigation.
      expect(f.controller.getSnapshot().detachedView ?? null).toBeNull();
      expect(testDestinationRowShown(frame, destination.displayId)).toBe(true);
      expect(frame).not.toContain("not in view");
      expect(frame).toContain("Enter Rebase");
      expect(f.controller.getSelectedRow()!.commit.revisionId).toBe(destination.revisionId);
      expect(f.flow.getSnapshot().prepared?.request).toMatchObject({
        destination: { revisionId: destination.revisionId },
      });
      expect(navigation.reports).toBe(reported);
      // Room again: the wheel scrolls and pins the destination, and Enter acts on it.
      await act(async () => f.setup.resize(80, 12));
      frame = await scrollTestDestinationAway(f);
      expect(frame).toContain(`Destination (not in view): ${destination.displayId} ⧉`);
      await f.key("enter");
      expect(f.applied).toHaveLength(1);
      expect(f.flow.getSnapshot().request).toMatchObject({
        destination: { revisionId: destination.revisionId },
      });
    } finally {
      await f.close();
    }
  });

test("R on an off-view highlight keeps the view where the pin can't fit, through admission, until a destination is chosen", async () => {
  const f = await createTestOperationHistory(80, 11, 12, false, 0, {
    destinationLookup: createTestOffViewLookup(),
  });
  let admit = () => {};
  try {
    // Scroll the highlight (the future source) off view in ordinary history.
    for (let turn = 0; turn < 3; turn++)
      await act(async () => f.setup.mockMouse.scroll(4, 3, "down"));
    const scrolled = f.controller.getSnapshot().detachedView;
    expect(scrolled).not.toBeNull();
    const source = f.controller.getSelectedRow()!.commit;
    // R while admission is held: the view keeps where it is.
    const availability = f.runtime.mutations!.availability;
    f.runtime.mutations!.availability = async (signal) => {
      await new Promise<void>((resolve) => (admit = resolve));
      return availability(signal);
    };
    await f.key("R");
    await f.frame();
    expect(f.flow.getSnapshot().phase).toBe("preparing");
    expect(f.flow.getSnapshot().sources).toEqual([]);
    expect(f.controller.getSnapshot().detachedView).toEqual(scrolled);
    // Admitted, with the source highlighted: still no destination chosen, so still no rejoin.
    await act(async () => admit());
    const opened = await f.frame();
    expect(opened).toContain("This is the source");
    expect(f.flow.getSnapshot().sources[0]?.revisionId).toBe(source.revisionId);
    expect(f.controller.getSnapshot().detachedView).toEqual(scrolled);
    // ↓ chooses a destination one step from the source and reveals it, as before.
    const frame = await f.key("down");
    const destination = f.controller.getSelectedRow()!.commit;
    expect(destination.revisionId).not.toBe(source.revisionId);
    expect(f.controller.getSnapshot().detachedView ?? null).toBeNull();
    expect(testDestinationRowShown(frame, destination.displayId)).toBe(true);
  } finally {
    // A held admission would keep close waiting.
    admit();
    await f.close();
  }
});

test("a placement that takes the pin's room away rejoins a scrolled Rebase view, and Esc still restores the opening view", async () => {
  // At 59x12 the Before caption wraps one row taller than Onto's, leaving no room for the pin.
  const f = await createTestOperationHistory(59, 12);
  try {
    const opening = await f.frame();
    const source = f.controller.getSelectedRow()!.commit.revisionId;
    await startTestRebaseDestination(f);
    const destination = f.controller.getSelectedRow()!.commit;
    const navigation = countTestNavigation(f);
    await scrollTestDestinationAway(f);
    const reported = navigation.reports;
    await f.key("B");
    const frame = await f.frame();
    expect(f.flow.getSnapshot().placement).toBe("before");
    expect(f.controller.getSnapshot().detachedView ?? null).toBeNull();
    expect(testDestinationRowShown(frame, destination.displayId)).toBe(true);
    expect(frame).not.toContain("not in view");
    expect(f.controller.getSelectedRow()!.commit.revisionId).toBe(destination.revisionId);
    expect(navigation.reports).toBe(reported);
    // The wheel now does nothing in this step.
    await act(async () => f.setup.mockMouse.scroll(4, 3, "down"));
    expect(f.controller.getSnapshot().detachedView ?? null).toBeNull();
    await f.key("escape");
    expect(f.flow.getSnapshot().visit).toBeNull();
    expect(f.controller.getSelectedRow()!.commit.revisionId).toBe(source);
    expect(await f.frame()).toBe(opening);
  } finally {
    await f.close();
  }
});

test("Rebase pinned copy and a row ⧉ keep the found destination and its preview", async () => {
  const f = await createTestOperationHistory(80, 30, 4, false, 0, {
    destinationLookup: createTestOffViewLookup(),
  });
  const prepare = f.runtime.mutations!.prepare;
  let prepares = 0;
  f.runtime.mutations!.prepare = async (request, signal) => {
    prepares++;
    return prepare(request, signal);
  };
  try {
    await startTestRebaseDestination(f);
    await f.key("F");
    await f.key("x");
    await f.key("enter");
    await f.key("enter");
    let frame = await f.frame();
    expect(frame).toContain("not in view");
    expect(frame).toContain("Enter Rebase");
    expect(f.flow.getSnapshot().foundDestination?.revisionId).toBe("off-view");
    const pinned = frame.split("\n").find((line) => line.includes("Destination (not in view):"))!;
    frame = await f.click("Destination (not in view):", pinned.indexOf("found ⧉") + 6);
    expect(f.copied).toEqual(["off-view-change"]);
    expect(rebaseTestLine(frame)).toBe("Rebase · 1 revision · Copied found");
    expect(frame).toContain("not in view");
    expect(frame).toContain("Enter Rebase");
    // An inert key clears the words, so they can only come back from the ID-text click.
    expect(rebaseTestLine(await f.key("s"))).toBe("Rebase · 1 revision");
    expect(f.flow.getSnapshot().foundDestination?.revisionId).toBe("off-view");
    frame = await f.click("Destination (not in view):", pinned.indexOf("found ⧉"));
    expect(f.copied).toEqual(["off-view-change", "off-view-change"]);
    expect(rebaseTestLine(frame)).toBe("Rebase · 1 revision · Copied found");
    const attempt = f.flow.getSnapshot().attempt;
    const preview = f.flow.getSnapshot().prepared;
    const preparesBefore = prepares;
    const selected = f.controller.getSnapshot().selected;
    const cell = testCopyCell(frame, "33333333");
    await act(async () => {
      await f.setup.mockMouse.click(cell.x, cell.y, MouseButton.LEFT);
    });
    frame = await f.frame();
    expect(f.copied).toEqual(["off-view-change", "off-view-change", f.changeIds[2]!]);
    expect(rebaseTestLine(frame)).toBe("Rebase · 1 revision · Copied 33333333");
    expect(frame).toContain("not in view");
    expect(frame).toContain("Enter Rebase");
    expect(f.flow.getSnapshot().foundDestination?.revisionId).toBe("off-view");
    expect(f.flow.getSnapshot().attempt).toBe(attempt);
    expect(f.flow.getSnapshot().prepared).toBe(preview);
    expect(f.controller.getSnapshot().selected).toBe(selected);
    expect(prepares).toBe(preparesBefore);
  } finally {
    await f.close();
  }
});

test("ordinary line-2 decorations under the ⧉ column select and open, never copy", async () => {
  const commits = Array.from({ length: 4 }, (_, index) => ({
    revisionId: `${String(index + 1).repeat(8)}${"a".repeat(32)}`,
    displayId: String(index + 1).repeat(8),
    logicalId: `change-${index}`,
    parentRevisionIds: [],
    subject: `History subject ${index}`,
    authorName: "Test",
    authoredAt: "2026-10-14T00:00:00Z",
    decorations: index === 0 ? [{ kind: "tag" as const, label: "v1" }] : [],
  }));
  const f = await createTestOperationHistory(80, 30, 4, false, 0, { commits });
  try {
    const frame = await f.frame();
    const lines = frame.split("\n");
    const idLine = lines.findIndex((line) => line.includes("11111111 ⧉"));
    const second = lines[idLine + 1]!;
    expect(second.trimEnd(), frame).toEndWith("(tag: v1)");
    expect(second.trimEnd().length - 1).toBe(lines[idLine]!.indexOf("⧉"));
    expect(f.controller.getSnapshot().selected).toBe(0);
    await act(async () => {
      await f.setup.mockMouse.click(second.trimEnd().length - 1, idLine + 1, MouseButton.LEFT);
    });
    await f.frame();
    expect(f.copied).toEqual([]);
    expect(f.controller.getSnapshot().selected).toBe(0);
    expect(f.outcomes.map((outcome) => outcome.kind)).toEqual(["open-review"]);
  } finally {
    await f.close();
  }
});

test("Rebase line-2 decorations under the ⧉ column choose the row and never copy", async () => {
  const commits = Array.from({ length: 4 }, (_, index) => ({
    revisionId: `${String(index + 1).repeat(8)}${"a".repeat(32)}`,
    displayId: String(index + 1).repeat(8),
    logicalId: `change-${index}`,
    parentRevisionIds: [],
    subject: `History subject ${index}`,
    authorName: "Test",
    authoredAt: "2026-10-14T00:00:00Z",
    decorations: index === 0 ? [{ kind: "tag" as const, label: "v1" }] : [],
  }));
  const f = await createTestOperationHistory(80, 30, 4, false, 0, { commits });
  try {
    const frame = await startTestRebaseDestination(f);
    const lines = frame.split("\n");
    const idLine = lines.findIndex((line) => line.includes("11111111 ⧉"));
    const second = lines[idLine + 1]!;
    expect(second.trimEnd(), frame).toEndWith("(tag: v1)");
    expect(f.controller.getSnapshot().selected).toBe(1);
    // The last cell of the line-2 decorations lies under line 1's `⧉` column; line 2 has no `⧉`.
    expect(second.indexOf("⧉")).toBe(-1);
    expect(second.trimEnd().length - 1).toBe(lines[idLine]!.indexOf("⧉"));
    await act(async () => {
      await f.setup.mockMouse.click(second.trimEnd().length - 1, idLine + 1, MouseButton.LEFT);
    });
    const after = await f.frame();
    expect(f.copied).toEqual([]);
    expect(f.controller.getSnapshot().selected).toBe(0);
    expect(rebaseTestLine(after)).toBe("Rebase · 1 revision");
  } finally {
    await f.close();
  }
});

/**
 * Fake the timers but keep real immediates, so terminal input and React still settle; returns a
 * settle step that reads the Rebase line after one gesture.
 */
function useTestFakeTimerFrames(f: Awaited<ReturnType<typeof createTestOperationHistory>>) {
  const realImmediate = globalThis.setImmediate;
  jest.useFakeTimers();
  globalThis.setImmediate = realImmediate;
  return async (gesture: () => unknown) => {
    const tick = () => new Promise<void>((resolve) => realImmediate(resolve));
    await act(async () => {
      await gesture();
      for (let i = 0; i < 3; i++) {
        jest.advanceTimersByTime(0);
        await tick();
        await f.setup.renderOnce();
      }
    });
    await act(async () => {
      await f.setup.renderOnce();
    });
    return rebaseTestLine(f.setup.captureCharFrame());
  };
}

test("Rebase repeat copy restarts the 2.5 s the words stay", async () => {
  const f = await createTestOperationHistory(80, 30, 4);
  try {
    await startTestRebaseDestination(f);
    const settled = useTestFakeTimerFrames(f);
    const copyAgain = () => settled(() => f.setup.mockInput.pressKey("y"));
    const advance = (ms: number) => settled(() => jest.advanceTimersByTime(ms));
    const copied = "Rebase · 1 revision · Copied commit 22222222";
    expect(await copyAgain()).toBe(copied);
    expect(await advance(2_000)).toBe(copied);
    // The same words again restart the timer: without it they would be gone 2.5 s after the first.
    expect(await copyAgain()).toBe(copied);
    expect(await advance(2_000)).toBe(copied);
    expect(await advance(400)).toBe(copied);
    expect(await advance(200)).toBe("Rebase · 1 revision");
    expect(f.copied).toEqual([f.originalIds[1]!, f.originalIds[1]!]);
  } finally {
    jest.useRealTimers();
    await f.close();
  }
});

test("Rebase pinned ⧉ repeat restarts the words without any clearing input", async () => {
  const f = await createTestOperationHistory(80, 30, 4, false, 0, {
    destinationLookup: createTestOffViewLookup(),
  });
  try {
    await startTestRebaseDestination(f);
    await f.key("F");
    await f.key("x");
    await f.key("enter");
    const frame = await f.key("enter");
    expect(frame).toContain("not in view");
    const lines = frame.split("\n");
    const y = lines.findIndex((line) => line.includes("Destination (not in view):"));
    const x = lines[y]!.indexOf("found ⧉") + 6;
    const settled = useTestFakeTimerFrames(f);
    // A plain press and release: the mock click waits on a timer the fake clock never fires.
    const copyPinned = () =>
      settled(async () => {
        await f.setup.mockMouse.pressDown(x, y, MouseButton.LEFT);
        await f.setup.mockMouse.release(x, y, MouseButton.LEFT);
      });
    const advance = (ms: number) => settled(() => jest.advanceTimersByTime(ms));
    const copied = "Rebase · 1 revision · Copied found";
    expect(await copyPinned()).toBe(copied);
    expect(await advance(2_000)).toBe(copied);
    expect(await copyPinned()).toBe(copied);
    expect(await advance(2_400)).toBe(copied);
    expect(await advance(200)).toBe("Rebase · 1 revision");
    expect(f.copied).toEqual(["off-view-change", "off-view-change"]);
  } finally {
    jest.useRealTimers();
    await f.close();
  }
});

/** Hold the provider's next preparation until the test settles it. */
function holdTestPreparation(f: Awaited<ReturnType<typeof createTestOperationHistory>>) {
  const prepare = f.runtime.mutations!.prepare;
  const held: Array<() => void> = [];
  f.runtime.mutations!.prepare = (request, signal) =>
    new Promise((resolve) => held.push(() => void prepare(request, signal).then(resolve)));
  return () => {
    f.runtime.mutations!.prepare = prepare;
    for (const release of held.splice(0)) release();
  };
}

test("Rebase row ⧉ while the preview prepares copies without moving the destination", async () => {
  const f = await createTestOperationHistory(80, 30, 4);
  const release = holdTestPreparation(f);
  try {
    await f.key("R");
    const before = await f.key("down");
    expect(f.flow.getSnapshot().phase).toBe("preparing");
    const caption = before.split("\n").find((line) => line.includes("rebase revisions"));
    expect(caption, before).toContain("11111111 onto 22222222");
    const cell = testCopyCell(before, "11111111");
    await act(async () => {
      await f.setup.mockMouse.click(cell.x, cell.y, MouseButton.LEFT);
    });
    const frame = await f.frame();
    expect(f.flow.getSnapshot().phase).toBe("preparing");
    expect(f.copied).toEqual([f.changeIds[0]!]);
    expect(f.controller.getSnapshot().selected).toBe(1);
    expect(frame.split("\n").find((line) => line.includes("rebase revisions"))).toBe(caption);
    expect(rebaseTestLine(frame)).toBe("Rebase · 1 revision · Copied 11111111");
  } finally {
    release();
    await f.close();
  }
});

test("Rebase row ⧉ while JJ applies copies and leaves the caption", async () => {
  const f = await createTestOperationHistory(80, 30, 4);
  const apply = f.runtime.mutations!.apply;
  let finish!: () => void;
  f.runtime.mutations!.apply = (handle, signal) =>
    new Promise((resolve) => (finish = () => void apply(handle, signal).then(resolve)));
  try {
    const ready = await startTestRebaseDestination(f);
    const caption = ready.split("\n").find((line) => line.includes("rebase revisions"));
    await f.key("enter");
    const applying = await f.frame();
    expect(f.flow.getSnapshot().phase, applying).toBe("applying");
    expect(applying.split("\n").find((line) => line.includes("rebase revisions"))).toBe(caption);
    const cell = testCopyCell(applying, "33333333");
    await act(async () => {
      await f.setup.mockMouse.click(cell.x, cell.y, MouseButton.LEFT);
    });
    const frame = await f.frame();
    expect(f.flow.getSnapshot().phase).toBe("applying");
    expect(f.copied).toEqual([f.changeIds[2]!]);
    expect(f.controller.getSnapshot().selected).toBe(1);
    expect(frame.split("\n").find((line) => line.includes("rebase revisions"))).toBe(caption);
    expect(rebaseTestLine(frame)).toBe("Rebase · 1 revision · Copied 33333333");
  } finally {
    finish?.();
    await f.close();
  }
});

test("Rebase Enter Rebase click after a copy leaves the Result line without the words", async () => {
  const f = await createTestOperationHistory(80, 30, 4);
  try {
    await startTestRebaseDestination(f);
    expect(rebaseTestLine(await f.key("y"))).toContain("Copied commit 22222222");
    const frame = await f.click("Enter Rebase");
    expect(f.flow.getSnapshot().phase, frame).toBe("result");
    expect(rebaseTestLine(frame)).toBe("Rebase · Result");
  } finally {
    await f.close();
  }
});

for (const [width, fits] of [
  [35, true],
  [34, false],
] as const)
  test(`Rebase Result line shows the words only whole at ${width} columns`, async () => {
    const f = await createTestOperationHistory(width, 30, 4);
    try {
      await startTestRebaseDestination(f);
      await f.key("enter");
      const result = await f.frame();
      expect(rebaseTestLine(result), result).toBe("Rebase · Result");
      const cell = testCopyCell(result, "33333333");
      await act(async () => {
        await f.setup.mockMouse.click(cell.x, cell.y, MouseButton.LEFT);
      });
      const frame = await f.frame();
      expect(f.copied).toEqual([f.changeIds[2]!]);
      expect(rebaseTestLine(frame)).toBe(`Rebase · Result${fits ? " · Copied 33333333" : ""}`);
    } finally {
      await f.close();
    }
  });

test("Rebase copy words follow the history notice lifetime override", async () => {
  const previous = process.env.HUNK_TEST_HISTORY_NOTICE_MS;
  let f: Awaited<ReturnType<typeof createTestOperationHistory>> | undefined;
  try {
    process.env.HUNK_TEST_HISTORY_NOTICE_MS = "60000";
    const app = await createTestOperationHistory(80, 30, 4);
    f = app;
    await startTestRebaseDestination(app);
    const settled = useTestFakeTimerFrames(app);
    const copied = "Rebase · 1 revision · Copied commit 22222222";
    expect(await settled(() => app.setup.mockInput.pressKey("y"))).toBe(copied);
    expect(await settled(() => jest.advanceTimersByTime(5_000))).toBe(copied);
    expect(await settled(() => jest.advanceTimersByTime(55_100))).toBe("Rebase · 1 revision");
  } finally {
    jest.useRealTimers();
    if (previous === undefined) delete process.env.HUNK_TEST_HISTORY_NOTICE_MS;
    else process.env.HUNK_TEST_HISTORY_NOTICE_MS = previous;
    await f?.close();
  }
});

/** Model JJ identities: a short change ID shown, a 32-character change ID and a commit ID. */
function createTestJjIdentityCommits(): ExtensionVcsHistoryCommit[] {
  return ["rzmyupyx", "kqtwsnlv", "vlskouto"].map((shortId, index) => ({
    revisionId: `${String(index + 1).repeat(8)}${"f".repeat(32)}`,
    displayId: shortId,
    logicalId: `${shortId}${"kvnwlrpmqtsoyzuwqxnvopls".slice(0, 24)}`,
    parentRevisionIds: [],
    subject: `History subject ${index}`,
    authorName: "Test",
    authoredAt: "2026-10-14T00:00:00Z",
    decorations: [],
  }));
}

test("a ⧉ click copies the full change ID its notice names, during Rebase and outside it", async () => {
  const commits = createTestJjIdentityCommits();
  const f = await createTestOperationHistory(80, 30, 3, false, 0, { commits });
  try {
    expect(commits[2]!.logicalId).toHaveLength(32);
    // Ordinary history: the footer names the short ID; the clipboard holds its full change ID.
    let cell = testCopyCell(await f.frame(), "vlskouto");
    await act(async () => {
      await f.setup.mockMouse.click(cell.x, cell.y, MouseButton.LEFT);
    });
    let frame = await f.frame();
    expect(f.copied).toEqual([commits[2]!.logicalId!]);
    expect(f.copied[0]!.startsWith("vlskouto")).toBe(true);
    expect(frame).toContain("Copied vlskouto");
    await f.key("up");
    await f.key("up");
    // Rebase: the Rebase line names the short ID; the clipboard holds its full change ID.
    await f.key("R");
    frame = await f.key("down");
    expect(frame).toContain("Enter Rebase");
    cell = testCopyCell(frame, "rzmyupyx");
    await act(async () => {
      await f.setup.mockMouse.click(cell.x, cell.y, MouseButton.LEFT);
    });
    frame = await f.frame();
    expect(f.copied.at(-1)).toBe(commits[0]!.logicalId!);
    expect(f.copied.at(-1)!.startsWith("rzmyupyx")).toBe(true);
    expect(rebaseTestLine(frame)).toBe("Rebase · 1 revision · Copied rzmyupyx");
    expect(frame).toContain("Enter Rebase");
  } finally {
    await f.close();
  }
});

test("a ⧉ click copies the commit ID when the provider has no change ID", async () => {
  const commits = createTestJjIdentityCommits().map(({ logicalId: _, ...commit }) => commit);
  const f = await createTestOperationHistory(80, 30, 3, false, 0, { commits });
  try {
    const cell = testCopyCell(await f.frame(), "kqtwsnlv");
    await act(async () => {
      await f.setup.mockMouse.click(cell.x, cell.y, MouseButton.LEFT);
    });
    await f.frame();
    expect(f.copied).toEqual([commits[1]!.revisionId]);
  } finally {
    await f.close();
  }
});

test("Rebase that empties its source offers no keep-or-drop choice, and e does nothing", async () => {
  const f = await createTestOperationHistory(80, 30, 4);
  const prepare = f.runtime.mutations!.prepare;
  const requests: ExtensionVcsMutationRequest[] = [];
  f.runtime.mutations!.prepare = async (request, signal) => {
    requests.push(request);
    const result = await prepare(request, signal);
    if (result.kind !== "ready") return result;
    const note = "11111111 will become empty and will stay in history.";
    return {
      ...result,
      prepared: {
        ...result.prepared,
        projection: { ...result.prepared.projection, notes: [note] },
      },
    };
  };
  try {
    const ready = await startTestRebaseDestination(f);
    expect(ready).toContain("will become empty and will stay in history.");
    expect(ready).not.toMatch(/leave history|Keep it in history|\be (Let|Keep)/);
    const attempt = f.flow.getSnapshot().attempt;
    const frame = await f.key("i");
    expect(f.flow.getSnapshot().attempt).toBe(attempt);
    expect(frame).toBe(ready);
    // A Cancel click right after `e` shows no summary refusal from ordinary history.
    const restored = await f.click("Cancel");
    expect(f.flow.getSnapshot().visit).toBeNull();
    expect(restored).not.toContain("Finish the current history action");
    expect(requests.every((request) => !("skipEmptied" in request))).toBe(true);
  } finally {
    await f.close();
  }
});

test("y and Copy commit ID copy the commit ID and say commit, in ordinary history", async () => {
  const commits = createTestJjIdentityCommits();
  const f = await createTestOperationHistory(80, 30, 3, false, 0, { commits });
  try {
    let frame = await f.key("y");
    expect(f.copied).toEqual([commits[0]!.revisionId]);
    expect(frame).toContain("Copied commit 11111111");
    expect(frame).not.toContain("Copied rzmyupyx");
    for (const menu of ["File", "Commit"]) {
      await f.key("escape");
      await f.click(menu);
      frame = await f.clickMenuItem("Copy commit ID");
      expect(frame).toContain("Copied commit 11111111");
    }
    expect(f.copied).toEqual([
      commits[0]!.revisionId,
      commits[0]!.revisionId,
      commits[0]!.revisionId,
    ]);
  } finally {
    await f.close();
  }
});

test("a divergent row's ⧉ copies the commit ID and says commit, since its change ID is ambiguous", async () => {
  const commits = createTestJjIdentityCommits().map((commit, index) =>
    index === 2 ? { ...commit, isDivergent: true, displayId: "vlskouto/0" } : commit,
  );
  const f = await createTestOperationHistory(80, 30, 3, false, 0, { commits });
  try {
    let cell = testCopyCell(await f.frame(), "vlskouto/0");
    await act(async () => {
      await f.setup.mockMouse.click(cell.x, cell.y, MouseButton.LEFT);
    });
    let frame = await f.frame();
    expect(f.copied).toEqual([commits[2]!.revisionId]);
    expect(frame).toContain("Copied commit 33333333");
    expect(frame).not.toContain("Copied vlskouto");
    await f.key("up");
    await f.key("up");
    await f.key("R");
    frame = await f.key("down");
    expect(frame).toContain("Enter Rebase");
    cell = testCopyCell(frame, "vlskouto/0");
    await act(async () => {
      await f.setup.mockMouse.click(cell.x, cell.y, MouseButton.LEFT);
    });
    frame = await f.frame();
    expect(f.copied).toEqual([commits[2]!.revisionId, commits[2]!.revisionId]);
    expect(rebaseTestLine(frame)).toBe("Rebase · 1 revision · Copied commit 33333333");
  } finally {
    await f.close();
  }
});

describe("keys pressed while an operation opens", () => {
  const DOWN = "\x1b[B";
  const SHIFT_DOWN = "\x1b[1;2B";
  /** Open history with every row operation on offer, and send one burst of keys. */
  async function burstTest(
    keys: string,
    prepare?: (f: Awaited<ReturnType<typeof createTestOperationHistory>>) => Promise<unknown>,
  ) {
    const f = await createTestOperationHistory(100, 30, 6);
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      kinds: ["rebase", "squash", "abandon", "create"],
      providerVersion: "test",
    });
    await prepare?.(f);
    await act(async () => f.setup.mockInput.pressKey(keys));
    for (let i = 0; i < 8; i++) await f.frame();
    const at = (index: number) => f.originalIds[index]!;
    const row = (id: string | undefined) => f.originalIds.indexOf(id ?? "");
    return { f, at, row };
  }
  const sourcesTest = (t: Awaited<ReturnType<typeof burstTest>>) =>
    t.f.flow.getSnapshot().sources.map((source) => t.row(source.revisionId));

  for (const [name, key] of [
    ["Rebase", "R"],
    ["Squash", "S"],
  ] as const) {
    test(`${name} takes the row at the key and the arrows after it choose the destination`, async () => {
      const t = await burstTest(`${DOWN}${key}${DOWN}${DOWN}`);
      try {
        expect(sourcesTest(t)).toEqual([1]);
        expect(t.row(t.f.controller.getSelectedRow()?.commit.revisionId)).toBe(3);
      } finally {
        await t.f.close();
      }
    });

    test(`${name} keeps the marks it was pressed with`, async () => {
      const cleared = await burstTest(`${key}M`, async (f) => {
        await f.key("m");
        await f.key("down");
      });
      try {
        expect(sourcesTest(cleared)).toEqual([0]);
      } finally {
        await cleared.f.close();
      }
      const added = await burstTest(`${DOWN}${key}${DOWN}m`);
      try {
        expect(sourcesTest(added)).toEqual([1]);
        expect(added.row(added.f.controller.getSelectedRow()?.commit.revisionId)).toBe(2);
      } finally {
        await added.f.close();
      }
    });
  }

  for (const key of ["S", "a", "n"])
    test(`${key} refuses the review range it was pressed on, even when an arrow follows`, async () => {
      const t = await burstTest(`${SHIFT_DOWN}${key}${DOWN}`);
      try {
        expect(t.f.flow.getSnapshot().phase).toBe("result");
        expect(t.f.flow.getSnapshot().reason).toContain("range");
        expect(t.f.applied).toEqual([]);
        // The arrow was meant for the operation, so the range is still there to look at.
        expect(t.f.controller.getSnapshot().selectionAnchor).toBe(0);
      } finally {
        await t.f.close();
      }
    });

  test("R takes the review range it was pressed on, and a following arrow chooses the destination", async () => {
    const t = await burstTest(`${SHIFT_DOWN}R${DOWN}${DOWN}`);
    try {
      expect(t.f.flow.getSnapshot().operation).toBe("rebase");
      expect(sourcesTest(t)).toEqual([0, 1]);
      expect(t.row(t.f.controller.getSelectedRow()?.commit.revisionId)).toBe(2);
      expect(t.f.applied).toEqual([]);
    } finally {
      await t.f.close();
    }
  });

  test("Abandon's target follows an arrow pressed in the same burst", async () => {
    const t = await burstTest(`${DOWN}a${DOWN}\r`);
    try {
      expect(sourcesTest(t)).toEqual([2]);
      expect(t.f.flow.abandonTargetReady()).toBe(true);
      expect(t.f.applied).toEqual([]);
    } finally {
      await t.f.close();
    }
  });

  for (const [name, key, operation] of [
    ["the summary", "i", "describe"],
    ["the full description", "D", "describe-editor"],
  ] as const)
    test(`editing ${name} waits for a jump and takes the row it lands on`, async () => {
      // The row the jump starts from can't be edited, so asking about that one shows.
      const row = (index: number) =>
        nativeTestCommit(index, { nativeGraph: undefined, isImmutable: index === 0 });
      let release!: (page: { commits: ExtensionVcsHistoryCommit[]; done: boolean }) => void;
      const second = new Promise<{ commits: ExtensionVcsHistoryCommit[]; done: boolean }>(
        (resolve) => (release = resolve),
      );
      const f = await createTestOperationHistory(100, 30, 3, false, 0, {
        pages: async (call) =>
          call === 1 ? { commits: [row(0), row(1), row(2)], done: false } : second,
      });
      const read: string[] = [];
      f.runtime.mutations!.availability = async () => ({
        kind: "supported",
        kinds: ["describe", "describe-editor", "undo"],
        providerVersion: "test",
      });
      f.runtime.mutations!.descriptions = {
        read: async (source: { revisionId: string }) => {
          read.push(source.revisionId);
          return { kind: "refused", code: "description-stale", reason: "Test read ended" } as never;
        },
        dispose: async () => {},
      } as never;
      try {
        await act(async () => f.setup.mockInput.pressKey(`G${key}`));
        await f.frame();
        expect(f.flow.isAdmitting()).toBe(true);
        release({ commits: [row(3), row(4)], done: true });
        for (let i = 0; i < 8; i++) await f.frame();
        expect(f.flow.getSnapshot().operation).toBe(operation);
        expect(read).toEqual([row(4).revisionId]);
      } finally {
        await f.close();
      }
    });

  test("an operation takes the row a jump lands on, not the one it started from", async () => {
    const row = (index: number) => nativeTestCommit(index, { nativeGraph: undefined });
    let release!: (page: { commits: ExtensionVcsHistoryCommit[]; done: boolean }) => void;
    const second = new Promise<{ commits: ExtensionVcsHistoryCommit[]; done: boolean }>(
      (resolve) => (release = resolve),
    );
    const f = await createTestOperationHistory(100, 30, 3, false, 0, {
      pages: async (call) =>
        call === 1 ? { commits: [row(0), row(1), row(2)], done: false } : second,
    });
    try {
      await act(async () => f.setup.mockInput.pressKey("GR\x1b[A"));
      await f.frame();
      expect(f.flow.isAdmitting()).toBe(true);
      release({ commits: [row(3), row(4)], done: true });
      for (let i = 0; i < 8; i++) await f.frame();
      expect(f.flow.getSnapshot().sources.map((source) => source.revisionId)).toEqual([
        row(4).revisionId,
      ]);
      expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(row(3).revisionId);
    } finally {
      await f.close();
    }
  });

  test("a second operation key in the burst leaves the keys after it to the first", async () => {
    const t = await burstTest(`${DOWN}RSa${DOWN}A`);
    try {
      expect(t.f.flow.getSnapshot()).toMatchObject({ operation: "rebase", placement: "after" });
      expect(sourcesTest(t)).toEqual([1]);
      expect(t.row(t.f.controller.getSelectedRow()?.commit.revisionId)).toBe(2);
    } finally {
      await t.f.close();
    }
  });

  test("clicks change nothing while an operation opens, and Ctrl+C drops it without quitting", async () => {
    const row = (index: number) => nativeTestCommit(index, { nativeGraph: undefined });
    const f = await createTestOperationHistory(100, 30, 3, false, 0, {
      pages: async (call) =>
        call === 1
          ? { commits: [row(0), row(1), row(2)], done: false }
          : new Promise<never>(() => {}),
    });
    try {
      const marks = f.controller.getSnapshot().marks;
      await act(async () => f.setup.mockInput.pressKey("GR"));
      await f.frame();
      expect(f.flow.isAdmitting()).toBe(true);
      for (const text of [row(1).displayId, row(1).subject, "Navigate", "⧉"]) await f.click(text);
      expect(await f.frame()).not.toContain("Next commit");
      expect(f.flow.isAdmitting()).toBe(true);
      expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(row(0).revisionId);
      expect(f.controller.getSnapshot().marks).toEqual(marks);
      expect(f.copied).toEqual([]);
      expect(f.outcomes).toHaveLength(0);
      await f.key("\x03");
      expect(f.flow.isAdmitting()).toBe(false);
      expect(f.outcomes).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  test.each(["subject", "displayId"] as const)(
    "a click on a row's %s while Rebase opens chooses the destination, never the source",
    async (cell) => {
      const row = (index: number) => nativeTestCommit(index, { nativeGraph: undefined });
      const release = Promise.withResolvers<void>();
      const f = await createTestOperationHistory(100, 30, 3, false, 0, {
        pages: async (call) => {
          if (call === 1) return { commits: [row(0), row(1), row(2)], done: false };
          await release.promise;
          return { commits: [row(3)], done: true };
        },
      });
      try {
        await act(async () => f.setup.mockInput.pressKey("GR"));
        await f.frame();
        await f.click(row(1)[cell]);
        // It waits: Rebase still has to read the row that G lands on.
        expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(row(0).revisionId);
        release.resolve();
        for (let i = 0; i < 8; i++) await f.frame();
        const { operation, sources } = f.flow.getSnapshot();
        expect(operation).toBe("rebase");
        expect(sources.map((source) => source.revisionId)).toEqual([row(3).revisionId]);
        expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(row(1).revisionId);
        expect(f.outcomes).toHaveLength(0);
      } finally {
        release.resolve();
        await f.close();
      }
    },
  );

  test.each([
    ["R on a revision that can't change", "GR", { immutable: true }],
    ["i, which opens the summary", "Gi", {}],
    ["D, which opens the editor", "GD", {}],
    ["D on a revision that can't change", "GD", { immutable: true }],
    ["u, which asks about the last operation", "Gu", {}],
    ["F, which opens Find", "GRF", {}],
    ["a with a marked revision", "mGa", {}],
  ] as const)("a click right after %s never moves the highlight late", async (_, keys, options) => {
    const row = (index: number) =>
      nativeTestCommit(index, {
        nativeGraph: undefined,
        isImmutable: index === 3 && "immutable" in options,
      });
    const release = Promise.withResolvers<void>();
    const f = await createTestOperationHistory(100, 30, 3, false, 0, {
      pages: async (call) => {
        if (call === 1) return { commits: [row(0), row(1), row(2)], done: false };
        await release.promise;
        return { commits: [row(3)], done: true };
      },
      destinationLookup: createTestOffViewLookup(),
    });
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      kinds: ["rebase", "abandon", "describe", "describe-editor", "undo"],
      providerVersion: "test",
    });
    if (keys === "Gi") configureTestReadOnlySummary(f, "Old summary\n");
    try {
      for (const key of keys) await act(async () => f.setup.mockInput.pressKey(key));
      await f.frame();
      expect(f.flow.isAdmitting()).toBe(true);
      await f.click(row(1).subject);
      release.resolve();
      for (let i = 0; i < 8; i++) await f.frame();
      expect(f.flow.isAdmitting()).toBe(false);
      expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(row(3).revisionId);
      // The summary that just opened stays open.
      if (keys === "Gi")
        expect(f.flow.getSnapshot()).toMatchObject({
          operation: "describe",
          summary: { hidden: false, discard: false },
        });
    } finally {
      release.resolve();
      await f.close();
    }
  });

  test("keys held for an operation that refuses never reach ordinary history", async () => {
    const t = await burstTest(`R\ra`, async (f) => {
      f.controller.getSnapshot().rows[0]!.commit.isImmutable = true;
    });
    try {
      expect(t.f.flow.getSnapshot()).toMatchObject({ phase: "result", operation: "rebase" });
      expect(t.f.outcomes).toHaveLength(0);
    } finally {
      await t.f.close();
    }
  });
});

for (const width of [42, 80, 120])
  test(`Split stays inline and locks keyboard, primary mouse and menu inspection at${width}`, async () => {
    const f = await createTestOperationHistory(width, 24, 3);
    try {
      f.runtime.mutations!.availability = async () => ({
        kind: "supported",
        providerVersion: "test",
        kinds: ["split"],
      });
      const prepare = f.runtime.mutations!.prepare;
      f.runtime.mutations!.prepare = async (request, signal) => {
        const result = await prepare(request, signal);
        if (result.kind === "ready")
          result.prepared.projection = {
            headline: "Split revision",
            named: [],
            warnings: [],
            notes: [
              "Creates an original first part and a new second part.",
              "Choose first-part content in your JJ editor.",
              "JJ also opens an editor for the descriptions.",
              "Descendants move onto the second part.",
            ],
          };
        return result;
      };
      await f.key("f10");
      await f.click("Commit");
      let text = await f.click("Split revision…");
      expect(text).toMatch(/\n Split\s*\n/);
      expect(text).toContain("11111111");
      expect(text).toContain("Enter Split");
      expect(text).toContain("Esc Cancel");
      expect(text).not.toMatch(/Details|Inspect|Apply|Confirm split/);
      for (const key of ["down", "i", "m", "tab"]) await f.key(key);
      await f.click("History subject 1");
      await f.click("22222222");
      await f.click("History subject 2");
      await f.click("History subject 2");
      expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(f.originalIds[0]);
      expect(f.controller.getSnapshot().marks).toHaveLength(0);
      expect(f.outcomes).toHaveLength(0);
      await f.key("f10");
      await f.click(width === 42 ? "Nav " : "Navigate");
      await f.key("escape");
      expect(f.outcomes).toHaveLength(0);
      await act(async () => f.setup.resize(28, 11));
      text = await f.frame();
      expect(text).toContain("Resize to continue.");
      expect(text).not.toContain("Enter Split");
      await f.key("enter");
      expect(f.applied).toHaveLength(0);
      await act(async () => f.setup.resize(width, 24));
      await f.frame();
      await f.click("Esc Cancel", undefined, MouseButton.RIGHT);
      expect(f.flow.getSnapshot().phase).toBe("confirmation");
      await f.click("Esc Cancel");
      expect(f.flow.getSnapshot()).toMatchObject({ phase: "idle", reason: "", result: null });
      expect(f.applied).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

test("Split clean completion immediately restores keyboard browsing and notice dismissal", async () => {
  const f = await createTestOperationHistory(80, 24, 3);
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      providerVersion: "test",
      kinds: ["split"],
    });
    f.runtime.mutations!.apply = async (handle) => {
      f.applied.push(handle);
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
        change: {
          kind: "read",
          value: {
            revisions: [],
            bookmarks: [],
            operations: [
              { operationId: "split", description: "split", isOwn: true, isSnapshot: false },
            ],
          },
        },
        verdict: {
          outcome: "completed",
          headline: "Split completed",
          notes: [],
          warnings: [],
          named: [],
          selectAfter: { revisionId: f.originalIds[0]! },
        },
        isWorkingCopyStale: false,
      };
    };
    await act(async () => {
      await f.flow.beginSplit();
    });
    await f.frame();
    await f.key("enter");
    expect(f.flow.getSnapshot()).toMatchObject({
      phase: "idle",
      modal: null,
      resultNotice: "1 revision was split.",
    });
    await f.key("escape");
    expect(f.flow.getSnapshot().resultNotice).toBeNull();
    await f.key("down");
    expect(f.controller.getSnapshot().selected).toBe(1);
    await f.key("enter");
    expect(f.outcomes.at(-1)?.kind).toBe("open-review");
  } finally {
    await f.close();
  }
});

test("Split brings back a source the wheel scrolled away, holds it there, and Cancel restores the scrolled view", async () => {
  const f = await createTestOperationHistory(80, 24, 40);
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      providerVersion: "test",
      kinds: ["split"],
    });
    for (let turn = 0; turn < 10; turn++)
      await act(async () => f.setup.mockMouse.scroll(4, 6, "down"));
    const before = f.controller.getSnapshot();
    const scrolled = await f.frame();
    expect(before.detachedView).not.toBeNull();
    expect(scrolled).not.toContain("History subject 0 ");
    await act(async () => {
      await f.flow.beginSplit();
    });
    const ready = await f.frame();
    expect(ready).toContain("Enter Split");
    expect(ready).toContain("History subject 0");
    await act(async () => f.setup.mockMouse.scroll(4, 6, "down"));
    expect(await f.frame()).toBe(ready);
    await f.key("escape");
    expect(f.controller.getSnapshot().detachedView).toEqual(before.detachedView);
    expect(await f.frame()).toBe(scrolled);
    expect(f.applied).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("Split reveals its offscreen marked source and Cancel restores the invocation viewport", async () => {
  const f = await createTestOperationHistory(80, 24, 40);
  try {
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      providerVersion: "test",
      kinds: ["split"],
    });
    await f.key("m");
    await f.key("end");
    const before = f.controller.getSnapshot();
    expect(before.selected).toBe(39);
    expect(await f.frame()).not.toContain("History subject 0 ");
    await act(async () => {
      await f.flow.beginSplit();
    });
    let text = await f.frame();
    expect(f.controller.getSelectedRow()?.commit.revisionId).toBe(f.originalIds[0]);
    expect(text).toContain("History subject 0");
    expect(text).not.toMatch(/\n Split ·|11111111 \/ 11111111/);
    await f.key("escape");
    text = await f.frame();
    expect(f.controller.getSnapshot()).toMatchObject({
      selected: before.selected,
      top: before.top,
      entryScroll: before.entryScroll,
      marks: before.marks,
    });
    expect(text).toContain("History subject 39");
    expect(f.applied).toHaveLength(0);
  } finally {
    await f.close();
  }
});

describe("fast mark bursts and Shift+Up while loading (#hk-178)", () => {
  const DOWN = "\x1b[B";
  const SHIFT_DOWN = "\x1b[1;2B";
  const SHIFT_UP = "\x1b[1;2A";

  test("marks three rows in one burst, toggles a double mark off, and honours M clear between marks", async () => {
    const f = await createTestOperationHistory(100, 30, 6);
    try {
      await act(async () => f.setup.mockInput.pressKey(`${DOWN}m${DOWN}m${DOWN}m`));
      for (let i = 0; i < 6; i++) await f.frame();
      expect(f.controller.getSnapshot().marks.map((entry) => entry.mark.revisionId)).toEqual([
        f.originalIds[1]!,
        f.originalIds[2]!,
        f.originalIds[3]!,
      ]);

      // Clear, then mark row 3 twice in one burst -> toggles on then off.
      await f.key("M");
      await act(async () => f.setup.mockInput.pressKey("mm"));
      for (let i = 0; i < 6; i++) await f.frame();
      expect(f.controller.getSnapshot().marks).toEqual([]);

      // Clear between two marks drops the earlier queued mark and keeps only the later one.
      await act(async () => f.setup.mockInput.pressKey(`mM${DOWN}m`));
      for (let i = 0; i < 6; i++) await f.frame();
      expect(f.controller.getSnapshot().marks.map((entry) => entry.mark.revisionId)).toEqual([
        f.originalIds[4]!,
      ]);
    } finally {
      await f.close();
    }
  });

  test("fast mark bursts wait out a refresh in the middle and still respect unresolved marks", async () => {
    const f = await createTestOperationHistory(100, 30, 6);
    try {
      let releaseRefresh!: () => void;
      const refreshGate = new Promise<void>((resolve) => (releaseRefresh = resolve));
      const reopen = f.runtime.reopenSource;
      f.runtime.reopenSource = async (signal) => {
        await refreshGate;
        return reopen(signal);
      };
      let refreshing!: Promise<boolean>;
      await act(async () => {
        refreshing = f.controller.refresh();
      });
      await act(async () => f.setup.mockInput.pressKey(`${DOWN}m${DOWN}m`));
      for (let i = 0; i < 4; i++) await f.frame();
      expect(f.controller.getSnapshot().marks).toEqual([]);
      await act(async () => {
        releaseRefresh();
        await refreshing;
        await f.controller.settleRevisionSelection();
      });
      expect(f.controller.getSnapshot().marks.map((entry) => entry.mark.revisionId)).toEqual([
        f.originalIds[1]!,
        f.originalIds[2]!,
      ]);
    } finally {
      await f.close();
    }
  });

  test("End + Shift+Up + R while page 2 is still loading keeps the 2-row range", async () => {
    const chain = Array.from({ length: 5 }, (_, index) =>
      nativeTestCommit(index, {
        nativeGraph: undefined,
        parentRevisionIds: index < 4 ? [nativeTestCommit(index + 1).revisionId] : [],
      }),
    );
    let release!: (page: { commits: ExtensionVcsHistoryCommit[]; done: boolean }) => void;
    const second = new Promise<{ commits: ExtensionVcsHistoryCommit[]; done: boolean }>(
      (resolve) => (release = resolve),
    );
    const f = await createTestOperationHistory(100, 30, 3, false, 0, {
      pages: async (call) =>
        call === 1 ? { commits: [chain[0]!, chain[1]!, chain[2]!], done: false } : second,
    });
    try {
      await act(async () => f.setup.mockInput.pressKey(`G${SHIFT_UP}R`));
      await f.frame();
      expect(f.flow.isAdmitting()).toBe(true);
      expect(f.controller.getSnapshot().rangeWaiting).toBe(true);
      release({ commits: [chain[3]!, chain[4]!], done: true });
      for (let i = 0; i < 8; i++) await f.frame();
      expect(f.flow.getSnapshot().operation).toBe("rebase");
      expect(f.flow.getSnapshot().sources.map((source) => source.revisionId)).toEqual([
        chain[3]!.revisionId,
        chain[4]!.revisionId,
      ]);
      await f.key("escape");
      expect(f.controller.getSelection()?.count).toBe(2);
    } finally {
      await f.close();
    }
  });

  test("R never falls back to a mark when a refresh takes away the range a jump was still making", async () => {
    const chain = Array.from({ length: 5 }, (_, index) =>
      nativeTestCommit(index, {
        nativeGraph: undefined,
        parentRevisionIds: index < 4 ? [nativeTestCommit(index + 1).revisionId] : [],
      }),
    );
    let release!: (page: { commits: ExtensionVcsHistoryCommit[]; done: boolean }) => void;
    const second = new Promise<{ commits: ExtensionVcsHistoryCommit[]; done: boolean }>(
      (resolve) => (release = resolve),
    );
    const f = await createTestOperationHistory(100, 30, 3, false, 0, {
      pages: async (call) =>
        call === 1 ? { commits: [chain[0]!, chain[1]!, chain[2]!], done: false } : second,
    });
    try {
      await f.key("m");
      f.runtime.reopenSource = async () => ({
        read: async () => ({
          commits: [...chain.slice(0, 3), { ...chain[3]!, parentRevisionIds: [] }],
          done: true,
        }),
        close: async () => {},
      });
      let refreshing!: Promise<boolean>;
      await act(async () => {
        f.setup.mockInput.pressKey(`G${SHIFT_UP}`);
        await Bun.sleep(5);
        refreshing = f.controller.refresh();
        await Bun.sleep(5);
        f.setup.mockInput.pressKey("R");
        await Bun.sleep(5);
      });
      expect(f.flow.isAdmitting()).toBe(true);
      await act(async () => {
        release({ commits: [chain[3]!, chain[4]!], done: true });
        await refreshing;
      });
      for (let i = 0; i < 8; i++) await f.frame();
      expect(f.flow.getSnapshot().sources).toEqual([]);
      expect(f.flow.getSnapshot().phase).toBe("result");
      expect(f.flow.getSnapshot().reason).toContain("The selected range changed");
    } finally {
      release({ commits: [], done: true });
      await f.close();
    }
  });

  /** Select rows 0 to 2 as a range, press R while a refresh reads, and let it bring other rows. */
  async function rangeRebaseDuringRefreshTest(
    change: (rows: ExtensionVcsHistoryCommit[]) => ExtensionVcsHistoryCommit[],
    mark = false,
  ) {
    const f = await createTestOperationHistory(100, 30, 6);
    const requests: ExtensionVcsMutationRequest[] = [];
    const prepare = f.runtime.mutations!.prepare;
    f.runtime.mutations!.prepare = async (request, signal) => {
      requests.push(request);
      return prepare(request, signal);
    };
    if (mark) {
      for (let i = 0; i < 4; i++) await f.key("down");
      await f.key("m");
      for (let i = 0; i < 4; i++) await f.key("up");
    }
    await act(async () => f.setup.mockInput.pressKey(`${SHIFT_DOWN}${SHIFT_DOWN}`));
    await f.frame();
    expect(f.controller.getSelection()?.count).toBe(3);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    f.runtime.reopenSource = async () => {
      await gate;
      const commits = change(f.controller.getSnapshot().rows.map((row) => row.commit));
      return { read: async () => ({ commits, done: true }), close: async () => {} };
    };
    let refreshing!: Promise<boolean>;
    await act(async () => {
      refreshing = f.controller.refresh();
    });
    await act(async () => f.setup.mockInput.pressKey("R"));
    await f.frame();
    expect(f.flow.isAdmitting()).toBe(true);
    await act(async () => {
      release();
      await refreshing;
    });
    for (let i = 0; i < 8; i++) await f.frame();
    return { f, requests };
  }
  const rewrittenTest = (
    commit: ExtensionVcsHistoryCommit,
    parentRevisionIds = commit.parentRevisionIds,
  ): ExtensionVcsHistoryCommit => ({
    ...commit,
    revisionId: `${commit.revisionId.slice(0, 8)}${"b".repeat(32)}`,
    parentRevisionIds,
  });

  for (const [name, change] of [
    ["lost its top revision", (rows) => rows.slice(1)],
    [
      "lost one in the middle",
      (rows) => [rewrittenTest(rows[0]!, [rows[2]!.revisionId]), ...rows.slice(2)],
    ],
    [
      "got one more in the middle",
      (rows) => {
        const added = nativeTestCommit(8, {
          nativeGraph: undefined,
          parentRevisionIds: [rows[1]!.revisionId],
        });
        return [rewrittenTest(rows[0]!, [added.revisionId]), added, ...rows.slice(1)];
      },
    ],
  ] satisfies [string, (rows: ExtensionVcsHistoryCommit[]) => ExtensionVcsHistoryCommit[]][])
    for (const mark of [false, true])
      test(`R during a refresh moves nothing when its range ${name}${mark ? ", with a mark beside it" : ""}`, async () => {
        const { f, requests } = await rangeRebaseDuringRefreshTest(change, mark);
        try {
          expect(f.flow.getSnapshot().sources).toEqual([]);
          expect(f.flow.getSnapshot().visit).toBeNull();
          expect(f.flow.getSnapshot().phase).toBe("result");
          expect(f.flow.getSnapshot().reason).toBe(
            "The selected range changed while history refreshed. Check your selection, then try again.",
          );
          expect(requests).toEqual([]);
          expect(f.applied).toEqual([]);
        } finally {
          await f.close();
        }
      });

  test("R during a refresh takes the whole range when its revisions were only rewritten", async () => {
    const { f } = await rangeRebaseDuringRefreshTest((rows) => {
      const middle = rewrittenTest(rows[1]!);
      return [rewrittenTest(rows[0]!, [middle.revisionId]), middle, ...rows.slice(2)];
    });
    try {
      expect(f.flow.getSnapshot().operation).toBe("rebase");
      expect(f.flow.getSnapshot().sources.map((source) => source.logicalId)).toEqual([
        "change-0",
        "change-1",
        "change-2",
      ]);
      expect(f.flow.getSnapshot().sources[0]!.revisionId).toEndWith("b".repeat(32));
    } finally {
      await f.close();
    }
  });

  test("letters and paste after i during a refresh enter the summary field without running as history commands, and drop when refused", async () => {
    for (const vanishes of [false, true]) {
      const f = await createTestOperationHistory(100, 30, 4);
      configureTestReadOnlySummary(f, "Original");
      let releaseRefresh!: () => void;
      const refreshGate = new Promise<void>((resolve) => (releaseRefresh = resolve));
      const reopen = f.runtime.reopenSource;
      f.runtime.reopenSource = async (signal) => {
        await refreshGate;
        if (vanishes) {
          const remaining = f.controller
            .getSnapshot()
            .rows.slice(1)
            .map((row) => row.commit);
          return {
            read: async () => ({ commits: remaining, done: true }),
            close: async () => {},
          };
        }
        return reopen(signal);
      };
      try {
        let refreshing!: Promise<boolean>;
        await act(async () => {
          refreshing = f.controller.refreshByHand(() => f.flow.getSnapshot().visit === null);
          await Bun.sleep(5);
        });
        await act(async () => {
          f.setup.mockInput.pressKey("iqRnS");
          f.setup.mockInput.pasteBracketedText("aGq");
        });
        await f.frame();
        await act(async () => {
          releaseRefresh();
          await refreshing;
        });
        for (let i = 0; i < 8; i++) await f.frame();
        expect(f.outcomes).toHaveLength(0);
        if (!vanishes) {
          expect(f.flow.getSnapshot().operation).toBe("describe");
          expect(f.flow.getSnapshot().summary?.draft?.text).toBe("OriginalqRnSaGq");
        } else {
          expect(f.flow.getSnapshot().visit).toBeNull();
          expect(f.flow.getSnapshot().phase).toBe("idle");
          expect(f.controller.getSnapshot().notice).toContain("The highlighted revision changed");
        }
      } finally {
        releaseRefresh();
        await f.close();
      }
    }
  });

  test("a jump with several m, Ctrl+R and New refuses instead of marking row 0 and creating on it", async () => {
    for (const keys of ["Gmm\x12n", "Gmmm\x12n"]) {
      const row = (index: number) => nativeTestCommit(index, { nativeGraph: undefined });
      let releasePage!: (page: { commits: ExtensionVcsHistoryCommit[]; done: boolean }) => void;
      const secondPage = new Promise<{ commits: ExtensionVcsHistoryCommit[]; done: boolean }>(
        (resolve) => (releasePage = resolve),
      );
      const f1 = await createTestOperationHistory(100, 30, 3, false, 0, {
        pages: async (call) =>
          call === 1 ? { commits: [row(0), row(1), row(2)], done: false } : secondPage,
      });
      const requests1: ExtensionVcsMutationRequest[] = [];
      f1.runtime.mutations!.availability = async () => ({
        kind: "supported",
        kinds: ["create", "squash", "rebase"],
        providerVersion: "test",
      });
      const prepare1 = f1.runtime.mutations!.prepare;
      f1.runtime.mutations!.prepare = async (request, signal) => {
        requests1.push(request);
        return prepare1(request, signal);
      };
      f1.runtime.reopenSource = async () => ({
        read: async () => {
          await Promise.resolve();
          return { commits: [row(0), row(1), row(2), row(3), row(4)], done: true };
        },
        close: async () => {},
      });
      try {
        await act(async () => f1.setup.mockInput.pressKey(keys));
        await f1.frame();
        releasePage({ commits: [row(3), row(4)], done: true });
        for (let i = 0; i < 12; i++) await f1.frame();
        expect(requests1).toEqual([]);
        expect(f1.applied).toEqual([]);
        expect(f1.controller.getSnapshot().marks.map((entry) => entry.mark.revisionId)).toEqual(
          keys === "Gmm\x12n" ? [] : [row(4).revisionId],
        );
      } finally {
        releasePage({ commits: [], done: true });
        await f1.close();
      }
    }
  });

  test("G, m, Shift+Up and New while a page loads marks the last row and creates on it", async () => {
    const chain = Array.from({ length: 5 }, (_, index) =>
      nativeTestCommit(index, {
        nativeGraph: undefined,
        parentRevisionIds: index < 4 ? [nativeTestCommit(index + 1).revisionId] : [],
      }),
    );
    let releasePage!: (page: { commits: ExtensionVcsHistoryCommit[]; done: boolean }) => void;
    const secondPage = new Promise<{ commits: ExtensionVcsHistoryCommit[]; done: boolean }>(
      (resolve) => (releasePage = resolve),
    );
    const f = await createTestOperationHistory(100, 30, 3, false, 0, {
      pages: async (call) =>
        call === 1 ? { commits: [chain[0]!, chain[1]!, chain[2]!], done: false } : secondPage,
    });
    const requests: ExtensionVcsMutationRequest[] = [];
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      kinds: ["create", "squash", "rebase"],
      providerVersion: "test",
    });
    const prepare = f.runtime.mutations!.prepare;
    f.runtime.mutations!.prepare = async (request, signal) => {
      requests.push(request);
      return prepare(request, signal);
    };
    try {
      await act(async () => f.setup.mockInput.pressKey(`Gm${SHIFT_UP}n`));
      await f.frame();
      releasePage({ commits: [chain[3]!, chain[4]!], done: true });
      for (let i = 0; i < 12; i++) await f.frame();
      expect(f.controller.getSnapshot().marks.map((entry) => entry.mark.revisionId)).toEqual([
        chain[4]!.revisionId,
      ]);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        kind: "create",
        mode: "on-top",
        parents: [{ revisionId: chain[4]!.revisionId }],
      });
    } finally {
      releasePage({ commits: [], done: true });
      await f.close();
    }
  });

  test("G, m, G and New while a page loads refuses because the superseded mark failed", async () => {
    const chain = Array.from({ length: 5 }, (_, index) =>
      nativeTestCommit(index, {
        nativeGraph: undefined,
        parentRevisionIds: index < 4 ? [nativeTestCommit(index + 1).revisionId] : [],
      }),
    );
    let releasePage!: (page: { commits: ExtensionVcsHistoryCommit[]; done: boolean }) => void;
    const secondPage = new Promise<{ commits: ExtensionVcsHistoryCommit[]; done: boolean }>(
      (resolve) => (releasePage = resolve),
    );
    const f = await createTestOperationHistory(100, 30, 3, false, 0, {
      pages: async (call) =>
        call === 1 ? { commits: [chain[0]!, chain[1]!, chain[2]!], done: false } : secondPage,
    });
    const requests: ExtensionVcsMutationRequest[] = [];
    f.runtime.mutations!.availability = async () => ({
      kind: "supported",
      kinds: ["create", "squash", "rebase"],
      providerVersion: "test",
    });
    const prepare = f.runtime.mutations!.prepare;
    f.runtime.mutations!.prepare = async (request, signal) => {
      requests.push(request);
      return prepare(request, signal);
    };
    try {
      await act(async () => f.setup.mockInput.pressKey("GmGn"));
      await f.frame();
      releasePage({ commits: [chain[3]!, chain[4]!], done: true });
      for (let i = 0; i < 12; i++) await f.frame();
      expect(f.controller.getSnapshot().marks).toEqual([]);
      expect(requests).toEqual([]);
      expect(f.applied).toEqual([]);
      expect(f.flow.getSnapshot().visit).toBeNull();
      expect(f.controller.getSnapshot().notice).toBe("Revision changed; selection unchanged.");
    } finally {
      releasePage({ commits: [], done: true });
      await f.close();
    }
  });

  test("an operation pressed after a queued m whose target vanishes during refresh refuses instead of falling back to the highlight", async () => {
    const f2 = await createTestOperationHistory(100, 30, 4);
    const requests2: ExtensionVcsMutationRequest[] = [];
    f2.runtime.mutations!.availability = async () => ({
      kind: "supported",
      kinds: ["create", "squash", "rebase"],
      providerVersion: "test",
    });
    const prepare2 = f2.runtime.mutations!.prepare;
    f2.runtime.mutations!.prepare = async (request, signal) => {
      requests2.push(request);
      return prepare2(request, signal);
    };
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => (releaseRefresh = resolve));
    f2.runtime.reopenSource = async () => {
      await refreshGate;
      const kept = f2.controller
        .getSnapshot()
        .rows.filter((_, idx) => idx !== 1)
        .map((entry) => entry.commit);
      return {
        read: async () => ({ commits: kept, done: true }),
        close: async () => {},
      };
    };
    try {
      await act(async () => {
        f2.setup.mockInput.pressKey(`\x12${DOWN}m${DOWN}n`);
        await Bun.sleep(10);
      });
      await f2.frame();
      await act(async () => releaseRefresh());
      for (let i = 0; i < 12; i++) await f2.frame();
      expect(requests2).toEqual([]);
      expect(f2.applied).toEqual([]);
      expect(await f2.frame()).toContain("Revision changed; selection unchanged.");
    } finally {
      releaseRefresh();
      await f2.close();
    }
  });
});

test("m during an automatic refresh that keeps re-running finishes instead of waiting forever", async () => {
  const previousPoll = process.env.HUNK_TEST_HISTORY_WATCH_POLL_MS;
  process.env.HUNK_TEST_HISTORY_WATCH_POLL_MS = "15";
  const f = await createTestWatchedAbandonHistory();
  let tick = 0;
  f.runtime.historyWatchSignature = async () => `always-changing-${++tick}`;
  try {
    await f.holdNextWatcherRead();
    let result: string | undefined;
    await act(async () => {
      f.setup.mockInput.pressKey("m");
      void f.controller.settleRevisionSelection().then(() => {
        result = "settled";
      });
    });
    await act(async () => f.release());
    await f.waitFor(
      () => result === "settled" && f.controller.getSnapshot().marks.length === 1,
      "m to finish while auto-refresh keeps re-running",
    );
    const refreshesAtMark = f.controller.acceptedRefreshes();
    await f.waitFor(
      () => f.controller.acceptedRefreshes() >= refreshesAtMark + 2,
      "auto-refresh to keep running afterwards",
    );
    expect(f.controller.getSnapshot().marks).toMatchObject([
      { kind: "resolved", revisionId: f.originalIds[0] },
    ]);
  } finally {
    if (previousPoll === undefined) delete process.env.HUNK_TEST_HISTORY_WATCH_POLL_MS;
    else process.env.HUNK_TEST_HISTORY_WATCH_POLL_MS = previousPoll;
    await f.close();
  }
}, 30_000);

test("Abandon redraws its target on each history step", async () => {
  const f = await createTestAbandonBand("nord");
  try {
    await f.key("a");
    expect(f.bandRows()).toEqual(['Abandon 11111111 "History subject 0"?']);
    await f.key("down");
    expect(f.bandRows()).toEqual(['Abandon 22222222 "History subject 1"?']);
    await f.key("up");
    expect(f.bandRows()).toEqual(['Abandon 11111111 "History subject 0"?']);
  } finally {
    await f.close();
  }
});
