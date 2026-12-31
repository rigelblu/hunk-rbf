import { afterEach, expect, test } from "bun:test";
import { KeyEvent, TextAttributes } from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { TEST_LIGHT_HISTORY_THEME } from "../../../../../test/helpers/history-theme";
import { createTestExtensionSession } from "../../../../../test/helpers/extension-session";
import { persistedViewPreferencesFromOptions } from "../../core/run/config";
import { createInteractiveSessionInitialization } from "../../core/session/initialization";
import type {
  ExtensionVcsHistoryChangedFiles,
  ExtensionVcsMutationPreparation,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationResult,
} from "../../extension-api/types";
import type { InteractiveHistoryRuntime } from "../history/types";
import { capturedTestColorToHex } from "../../../../../test/helpers/test-color-helpers";
import { BUNDLED_SHIKI_THEME_IDS } from "../../core/theme/catalog";
import { contrastRatio } from "../lib/color";
import { ThemeController } from "../theme/controller";
import { resolveHistoryTitlePalette } from "../history/titlePalette";
import { resolveTheme } from "../themes";
import { LogApp } from "./LogApp";
import { LogController } from "./controller";

type TestSetup = Awaited<ReturnType<typeof testRender>>;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** Mount history over three revisions; the second joins a side line, as JJ draws it. */
async function mountTestHistory({
  graphStyle = "native" as "native" | "default",
  graph = true,
  canList = true,
  width = 100,
  height = 26,
  keybindings = {} as InteractiveHistoryRuntime["keybindings"],
  mutations = undefined as InteractiveHistoryRuntime["mutations"],
  beforeReopen = async () => {},
  beforeOutcome = async () => {},
  theme = "",
  /** Rows of JJ's graph, and whether each revision has a conflict. */
  nodes = undefined as readonly { graph: string; hasConflict?: boolean }[] | undefined,
} = {}) {
  const bodies: [string, string, string][] = [
    ["@  ", "│  ", "│  "],
    ["│ ×  ", "├─╯  ", "│  "],
    ["◆  ", "│  ", "~  "],
  ];
  const lists: Record<string, Omit<ExtensionVcsHistoryChangedFiles, "revisionId">> = {
    r0: { total: 0, files: [] },
    r1: {
      total: 3,
      files: [
        { path: "src/added.ts", changeType: "new" },
        { path: "src/both.ts", changeType: "change", hasConflict: true },
        { path: "src/new.ts", previousPath: "src/old.ts", changeType: "rename-changed" },
      ],
    },
    r2: { total: 1, files: [{ path: "gone.ts", changeType: "deleted" }] },
  };
  const source = {
    graphStyle,
    graphSnapshotId: "snap",
    read: async () => ({
      commits: bodies.map((body, index) => ({
        revisionId: `r${index}`,
        displayId: `kkkkkkk${index}`,
        parentRevisionIds: index < 2 ? [`r${index + 1}`] : [],
        subject: `commit ${index}`,
        authorName: "Ada",
        authoredAt: "2026-10-11T00:00:00Z",
        decorations: [],
        ...(graphStyle === "native"
          ? {
              nativeGraph: {
                body: (nodes ? [nodes[index]!.graph, body[1], body[2]] : body) as [
                  string,
                  string,
                  string,
                ],
                after: [],
              },
            }
          : {}),
        ...(nodes?.[index]!.hasConflict ? { hasConflict: true } : {}),
      })),
      done: true,
    }),
    close: async () => {},
    ...(canList
      ? {
          readChangedFiles: async (ids: readonly string[]) =>
            ids.map((revisionId) => ({ revisionId, ...lists[revisionId]! })),
        }
      : {}),
  };
  const preferences = persistedViewPreferencesFromOptions({});
  const outcomes: unknown[] = [];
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
    source,
    providerId: "test-jj",
    providerName: "Jujutsu",
    repoRoot: "test-repo",
    notices: [],
    customThemes: [],
    keybindings,
    ...(mutations ? { mutations } : {}),
    initialGraphView: graph,
    initialViewPreferences: preferences,
    promptSaveViewPreferences: false,
    extensionSession: createTestExtensionSession(),
    initialization: createInteractiveSessionInitialization({
      theme: {},
      viewPreferences: preferences,
    }),
    planReview: async (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
    reopenSource: async () => {
      await beforeReopen();
      return source;
    },
    close: async () => {},
  };
  const controller = new LogController(runtime);
  await controller.loadMore();
  const setup = await testRender(
    <LogApp
      controller={controller}
      runtime={runtime}
      onOutcome={async (outcome) => {
        outcomes.push(outcome);
        await beforeOutcome();
      }}
      sessionViewPreferences={preferences}
      autoRefreshEnabled={false}
      onAutoRefreshEnabledChange={() => {}}
      refreshOnMountGeneration={0}
      themeController={
        new ThemeController(
          theme ? { initialTheme: theme, customThemes: [TEST_LIGHT_HISTORY_THEME] } : {},
        )
      }
      useColor={theme !== ""}
    />,
    { width, height },
  );
  cleanups.push(async () => {
    await act(async () => setup.renderer.destroy());
    await controller.close();
  });
  const frame = async () => {
    await act(async () => {
      for (let pass = 0; pass < 4; pass += 1) {
        await setup.renderOnce();
        await Bun.sleep(1);
      }
    });
    return setup
      .captureCharFrame()
      .split("\n")
      .map((text) => text.trimEnd());
  };
  const press = async (key: string) => {
    await act(async () => {
      if (key === "right" || key === "left") setup.mockInput.pressArrow(key);
      else if (key === "escape") setup.mockInput.pressEscape();
      else setup.mockInput.pressKey(key);
      // A terminal waits after a lone Esc, in case it starts a longer key.
      if (key === "escape") await Bun.sleep(60);
    });
    return frame();
  };
  await frame();
  return { controller, setup, frame, press, outcomes };
}

/** The drawn lines from the one with `first` on. */
function linesFrom(lines: readonly string[], first: string, count: number) {
  const start = lines.findIndex((text) => text.includes(first));
  return lines.slice(start, start + count).map((text) => text.trim());
}

const click = (setup: TestSetup, x: number, y: number) =>
  act(async () => setup.mockMouse.click(x, y));

test("draws the files beside the lanes in jj style, and follows the highlight", async () => {
  const { press } = await mountTestHistory();
  expect(linesFrom(await press("l"), "commit 0", 2)).toEqual([
    "│    commit 0",
    "│      No changed files",
  ]);
  const second = await press("j");
  expect(second.join("\n")).not.toContain("No changed files");
  expect(linesFrom(second, "commit 1", 5)).toEqual([
    "├─╯    commit 1",
    "│        A src/added.ts",
    "│        M src/both.ts conflict",
    "│        R src/old.ts -> src/new.ts",
    expect.stringContaining("◆"),
  ]);
  // The `~` for older history stands below the files, not between them and their title.
  expect(linesFrom(await press("j"), "commit 2", 3)).toEqual([
    "│    commit 2",
    "│      D gone.ts",
    "~",
  ]);
  expect((await press("h")).join("\n")).not.toContain("gone.ts");
});

test.each([
  { view: "Graph view", graph: true },
  { view: "the timeline", graph: false },
])("draws them in $view too, with the arrow keys", async ({ graph }) => {
  const { press } = await mountTestHistory({ graphStyle: "default", graph });
  await press("j");
  const open = await press("right");
  expect(linesFrom(open, "commit 1", 5)).toEqual([
    expect.stringContaining("commit 1"),
    expect.stringContaining("Ada"),
    "│    A src/added.ts",
    "│    M src/both.ts conflict",
    "│    R src/old.ts -> src/new.ts",
  ]);
  expect((await press("left")).join("\n")).not.toContain("src/added.ts");
});

test("Esc hides the files first, and then clears a review range", async () => {
  const { controller, press } = await mountTestHistory();
  await press("v");
  await press("l");
  await press("j");
  expect(controller.getSnapshot().selectionAnchor).toBe(0);
  expect((await press("escape")).join("\n")).not.toContain("src/added.ts");
  expect(controller.getSnapshot()).toMatchObject({ filesShown: false, selectionAnchor: 0 });
  await press("escape");
  expect(controller.getSnapshot().selectionAnchor).toBeNull();
  // With nothing left to close, it leaves the list closed.
  await press("escape");
  expect(controller.getSnapshot().filesShown).toBe(false);
});

test("a held Esc hides the files and leaves the range behind them", async () => {
  const { controller, setup, frame, press } = await mountTestHistory();
  await press("v");
  await press("l");
  await press("j");
  await press("escape");
  await act(async () => {
    for (let count = 0; count < 5; count += 1)
      setup.renderer.keyInput.emit(
        "keypress",
        new KeyEvent({
          name: "escape",
          ctrl: false,
          meta: false,
          shift: false,
          option: false,
          sequence: "",
          number: false,
          raw: "",
          eventType: "press",
          source: "kitty",
          repeated: true,
        }),
      );
  });
  await frame();
  expect(controller.getSnapshot()).toMatchObject({ filesShown: false, selectionAnchor: 0 });
});

test("Esc hides the files whatever keys hide them in the config", async () => {
  const { controller, press } = await mountTestHistory({
    keybindings: { "hunk.history.hideFiles": "x", "hunk.history.clearSelection": "c" },
  });
  await press("l");
  await press("escape");
  expect(controller.getSnapshot().filesShown).toBe(false);
  await press("l");
  await press("x");
  expect(controller.getSnapshot().filesShown).toBe(false);
});

test("Esc clears a range at once while the window is too small to draw the files", async () => {
  const { controller, setup, frame, press } = await mountTestHistory();
  await press("v");
  await press("l");
  await act(async () => setup.resize(100, 10));
  await frame();
  expect(controller.getFileList()).toBeNull();
  await press("escape");
  expect(controller.getSnapshot()).toMatchObject({ filesShown: true, selectionAnchor: null });
});

test("a click on a file chooses its revision, and a second one opens the review", async () => {
  const { controller, setup, press, outcomes } = await mountTestHistory();
  await press("l");
  const open = await press("j");
  const row = open.findIndex((text) => text.includes("src/both.ts"));
  await click(setup, 30, row);
  expect(controller.getSnapshot().selected).toBe(1);
  await click(setup, 30, row);
  await act(async () => void (await Bun.sleep(5)));
  expect(outcomes).toMatchObject([{ kind: "open-review" }]);
});

test("a second l goes into the files, where j, m and h mean files", async () => {
  const { controller, press } = await mountTestHistory({
    mutations: createTestSplitProvider().mutations,
  });
  await press("j");
  await press("l");
  const entered = await press("l");
  expect(entered.join("\n")).toContain("m Select file · s Split · h Back");
  await press("j");
  const marked = await press("m");
  expect(linesFrom(marked, "commit 1", 4)).toEqual([
    "├─╯    commit 1",
    "│        A src/added.ts",
    "│      ✓ M src/both.ts conflict",
    "│        R src/old.ts -> src/new.ts",
  ]);
  expect(marked.join("\n")).toContain("m Unselect file");
  expect(controller.getSnapshot().marks).toEqual([]);
  // Out, then closed, then open again: the mark is still there.
  expect((await press("escape")).join("\n")).toContain("✓ M src/both.ts");
  expect((await press("h")).join("\n")).not.toContain("src/both.ts");
  expect((await press("l")).join("\n")).toContain("✓ M src/both.ts");
  expect((await press("k")).join("\n")).not.toContain("✓");
});

test("the menu names what keys do inside, and its check closes the list from there", async () => {
  const { controller, setup, press } = await mountTestHistory();
  await press("j");
  await press("l");
  await press("l");
  await press("F10");
  await press("right");
  expect((await press("right")).join("\n")).toMatch(/Next file/);
  await press("escape");
  await press("F10");
  const view = await press("right");
  const row = view.findIndex((text) => text.includes("[x] Changed files"));
  expect(row).toBeGreaterThan(0);
  await click(setup, view[row]!.indexOf("Changed"), row);
  expect(controller.getSnapshot().filesShown).toBe(false);
});

test("the mouse highlights a file, selects it at its mark, and opens only on the same file twice", async () => {
  const { controller, setup, frame, press, outcomes } = await mountTestHistory();
  await press("j");
  const open = await press("l");
  const row = open.findIndex((text) => text.includes("src/both.ts"));
  const mark = open[row]!.indexOf("M src/both.ts") - 2;
  await click(setup, mark, row);
  await click(setup, mark, row);
  await click(setup, mark, row);
  expect((await frame())[row]).toContain("✓ M src/both.ts");
  await click(setup, mark + 6, row - 1);
  await click(setup, mark + 6, row);
  expect(controller.getSnapshot().fileSelection!.focusPath).toBe("src/both.ts");
  await act(async () => void (await Bun.sleep(5)));
  expect(outcomes).toEqual([]);
  await click(setup, mark + 6, row);
  await act(async () => void (await Bun.sleep(5)));
  expect(outcomes).toMatchObject([{ kind: "open-review" }]);
});

test("the View menu shows whether files show, and is off where history can't list them", async () => {
  const listed = await mountTestHistory();
  await listed.press("l");
  await listed.press("F10");
  expect((await listed.press("right")).join("\n")).toMatch(/\[x\] Changed files +h \/ /);

  const unlisted = await mountTestHistory({ canList: false });
  expect((await unlisted.press("l")).join("\n")).toContain(
    "This history can't list a revision's files.",
  );
  await unlisted.press("F10");
  expect((await unlisted.press("right")).join("\n")).toMatch(/\[ \] Changed files/);
});

test("cuts paths, not the status or the conflict, in a narrow window", async () => {
  const { press } = await mountTestHistory({ width: 30 });
  await press("l");
  const lines = await press("j");
  expect(lines.join("\n")).toMatch(/M …\/both\.ts conflict/);
  for (const text of lines) expect(text.length).toBeLessThanOrEqual(30);
});

/** Stand in for a provider that can split by files, and keep what it was asked. */
function createTestSplitProvider({
  refusal = "",
  warnings = [] as string[],
  offers = true,
  outcome = "completed" as "completed" | "failed",
} = {}) {
  const requests: ExtensionVcsMutationRequest[] = [];
  const applied: string[] = [];
  const mutations: NonNullable<InteractiveHistoryRuntime["mutations"]> = {
    availability: async () => ({
      kind: "supported",
      kinds: ["split"],
      ...(offers ? { splitScopes: ["files"] as const } : {}),
      providerVersion: "test",
    }),
    prepare: async (request): Promise<ExtensionVcsMutationPreparation> => {
      requests.push(request);
      if (refusal) return { kind: "refused", reason: refusal };
      return {
        kind: "ready",
        prepared: {
          handleId: `handle-${requests.length}`,
          request,
          facts: {
            providerVersion: "test",
            operationId: "op",
            revisions: [],
            files: { kind: "pending", paths: ["src/unsaved.ts"] },
          },
          projection: {
            headline: "Split revision",
            notes: ["The provider's own words."],
            warnings,
            named: [],
          },
          isInteractive: false,
        },
      };
    },
    apply: async (handleId): Promise<ExtensionVcsMutationResult> => {
      applied.push(handleId);
      const isDone = outcome === "completed";
      return {
        kind: "ran",
        process: {
          started: true,
          exitCode: isDone ? 0 : 1,
          signal: null,
          wasInterrupted: false,
          terminal: "captured",
          terminalRestored: true,
          text: "",
        },
        change: {
          kind: "read",
          value: {
            operations: isDone
              ? [{ operationId: "op2", description: "split", isSnapshot: false, isOwn: true }]
              : [],
            revisions: [],
            bookmarks: [],
          },
        },
        verdict: {
          outcome,
          headline: isDone ? "Split completed" : "Split did not complete",
          notes: [],
          warnings: isDone ? warnings : [],
          named: [],
          ...(isDone ? { selectAfter: { revisionId: "r1" } } : {}),
        },
        isWorkingCopyStale: false,
      };
    },
    dispose: async () => {},
  };
  return { mutations, requests, applied };
}

/** Wait for the action's own reads, which end some turns after the key. */
async function framesUntil(frame: () => Promise<string[]>, text: string) {
  for (let turn = 0; turn < 60; turn += 1) {
    const lines = await frame();
    if (lines.join("\n").includes(text)) return lines;
    await act(async () => Bun.sleep(5));
  }
  throw new Error(`Never saw ${text}:\n${(await frame()).join("\n")}`);
}

/** Open the files of `commit 1`, and select its first and third one. */
async function selectTestFiles(press: (key: string) => Promise<string[]>) {
  for (const key of ["j", "l", "l", "m", "j", "j", "m"]) await press(key);
}

test.each([
  { view: "jj style", options: {} },
  { view: "Graph view", options: { graphStyle: "default" as const } },
  { view: "the timeline", options: { graphStyle: "default" as const, graph: false } },
])("s asks about the selected files with the list on screen, in $view", async ({ options }) => {
  const provider = createTestSplitProvider({ warnings: ["Read this first."] });
  const { controller, setup, press, frame, outcomes } = await mountTestHistory({
    ...options,
    mutations: provider.mutations,
  });
  await selectTestFiles(press);
  const before = await frame();
  await press("s");
  const asking = await framesUntil(frame, "Enter Split");
  const text = asking.join("\n");
  expect(text).toMatch(
    /Read this first\.\n *2 selected files stay in the original revision\.\n *Pending changes:\n *src\/unsaved\.ts\n *Enter Split · Esc Cancel/,
  );
  expect(text).not.toContain("The provider's own words.");
  const list = (lines: string[]) => lines.filter((line) => /src\/(added|both|new)/.test(line));
  expect(list(asking)).toEqual(list(before));
  expect(list(asking)).toHaveLength(3);
  const rows = JSON.stringify(controller.getFileList()?.rows);
  expect(rows).toContain('"isHighlighted":true');
  expect(provider.requests).toEqual([
    {
      kind: "split",
      source: { revisionId: "r1" },
      files: [{ path: "src/added.ts" }, { path: "src/new.ts", previousPath: "src/old.ts" }],
    },
  ]);
  expect(controller.getSnapshot().insideFiles).toBe(false);
  // Neither a key nor a click reaches the files or another revision.
  for (const key of ["j", "k", "m", "l", "h", "g", "G", "s", "a", "R"]) await press(key);
  for (const [index, line] of asking.entries())
    if (/commit \d|src\/(added|both|new)/.test(line)) {
      const mark = line.indexOf("✓");
      for (const x of [mark, line.search(/commit|src/)]) if (x >= 0) await click(setup, x, index);
    }
  expect(await frame()).toEqual(asking);
  expect(JSON.stringify(controller.getFileList()?.rows)).toBe(rows);
  expect([provider.requests.length, provider.applied, outcomes]).toEqual([1, [], []]);
  // Esc goes back into the files, at the same one, with the same marks.
  await press("escape");
  expect(await framesUntil(frame, "s Split")).toEqual(before);
  await press("m");
  expect(controller.getSnapshot().fileSelection?.selected.size).toBe(1);
});

test("Enter splits once, and then nothing is selected any more", async () => {
  const provider = createTestSplitProvider();
  const { controller, press, frame } = await mountTestHistory({ mutations: provider.mutations });
  await selectTestFiles(press);
  await press("s");
  await framesUntil(frame, "Enter Split");
  await press("\r");
  await framesUntil(frame, "1 revision was split.");
  expect(provider.applied).toEqual(["handle-1"]);
  expect(controller.getSnapshot().fileSelection).toBeNull();
  expect(controller.getSnapshot()).toMatchObject({ filesShown: true, insideFiles: false });
  expect((await frame()).join("\n")).not.toContain("✓");
});

test("a split with a warning keeps its message open, and the list comes back after it", async () => {
  const provider = createTestSplitProvider({ warnings: ["This revision has a conflict."] });
  const { controller, press, frame } = await mountTestHistory({ mutations: provider.mutations });
  await selectTestFiles(press);
  await press("s");
  await framesUntil(frame, "Enter Split");
  await press("\r");
  const result = (await framesUntil(frame, "Esc Close")).join("\n");
  expect(result).toContain("1 revision was split.");
  expect(result).toContain("This revision has a conflict.");
  expect(result).not.toContain("src/added.ts");
  expect(controller.getSnapshot().fileSelection).toBeNull();
  await press("escape");
  const closed = (await framesUntil(frame, "src/added.ts")).join("\n");
  expect(closed).not.toContain("✓");
});

test.each(["refused", "failed"] as const)(
  "a %s split leaves the list and its marks on screen, its message open or not",
  async (kind) => {
    const provider = createTestSplitProvider(
      kind === "refused" ? { refusal: "Leave at least one file out." } : { outcome: "failed" },
    );
    const { controller, press, frame } = await mountTestHistory({ mutations: provider.mutations });
    await selectTestFiles(press);
    const before = await frame();
    await press("s");
    if (kind === "failed") {
      await framesUntil(frame, "Enter Split");
      await press("\r");
    }
    const said = await framesUntil(
      frame,
      kind === "refused" ? "Leave at least one file out." : "Split failed.",
    );
    expect(said.filter((line) => line.includes("✓"))).toHaveLength(2);
    await press("escape");
    const after = await framesUntil(frame, "s Split");
    expect(after.map((line) => line.replace(" History refreshed.", ""))).toEqual(before);
    expect(controller.getSnapshot().fileSelection?.selected.size).toBe(2);
  },
);

test("without a selected file, s is about the highlighted one", async () => {
  const provider = createTestSplitProvider();
  const { press, frame } = await mountTestHistory({ mutations: provider.mutations });
  for (const key of ["j", "l", "l", "j", "s"]) await press(key);
  const asking = (await framesUntil(frame, "Enter Split")).join("\n");
  expect(asking).toContain("src/both.ts stays in the original revision.");
  expect(asking).not.toContain("✓");
  expect(provider.requests).toMatchObject([{ files: [{ path: "src/both.ts" }] }]);
});

test("one selected file, outside the list and beside a selected revision", async () => {
  const provider = createTestSplitProvider();
  const { press, frame } = await mountTestHistory({ mutations: provider.mutations });
  await press("m");
  for (const key of ["j", "l", "l", "m", "h", "s"]) await press(key);
  const asking = (await framesUntil(frame, "Enter Split")).join("\n");
  expect(asking).toContain("1 selected file stays in the original revision.");
  expect(provider.requests).toMatchObject([
    { source: { revisionId: "r1" }, files: [{ path: "src/added.ts" }] },
  ]);
});

test("s says what's missing, and asks nobody", async () => {
  const provider = createTestSplitProvider();
  const { press, frame } = await mountTestHistory({ mutations: provider.mutations });
  const hint = "Choose files first: press l twice.";
  await press("j");
  await press("s");
  await framesUntil(frame, hint);
  await press("l");
  expect((await frame()).join("\n")).not.toContain(hint);
  await press("s");
  await framesUntil(frame, hint);
  // Files selected in a list that is closed again aren't on screen, so they don't count.
  for (const key of ["l", "m", "h", "h", "s"]) await press(key);
  const closed = (await framesUntil(frame, hint)).join("\n");
  expect(closed).not.toContain("src/added.ts");
  expect(provider.requests).toEqual([]);

  const mute = await mountTestHistory({ canList: false, mutations: provider.mutations });
  await mute.press("s");
  await framesUntil(mute.frame, "This history can't split by files.");
  const old = createTestSplitProvider({ offers: false });
  const other = await mountTestHistory({ mutations: old.mutations });
  for (const key of ["j", "l", "l", "s"]) await other.press(key);
  await framesUntil(other.frame, "This history can't split by files.");
  expect(old.requests).toEqual([]);
});

test("q quits while Split asks, and other keys still don't", async () => {
  const provider = createTestSplitProvider();
  const { press, frame, outcomes } = await mountTestHistory({ mutations: provider.mutations });
  await selectTestFiles(press);
  await press("s");
  await framesUntil(frame, "Enter Split");
  await press("x");
  expect(outcomes).toEqual([]);
  await press("q");
  await frame();
  expect(outcomes).toEqual([{ kind: "quit" }]);
  expect(provider.applied).toEqual([]);
});

test("a review range beside selected files steps back, and Esc returns it", async () => {
  const provider = createTestSplitProvider();
  const { controller, press, frame } = await mountTestHistory({ mutations: provider.mutations });
  for (const key of ["j", "l", "l", "m", "h", "v", "s"]) await press(key);
  const asking = (await framesUntil(frame, "Enter Split")).join("\n");
  expect(asking).toContain("1 selected file stays in the original revision.");
  expect(controller.getSnapshot().selectionAnchor).toBeNull();
  await press("escape");
  await framesUntil(frame, "✓ A src/added.ts");
  expect(controller.getSnapshot().selectionAnchor).toBe(1);
});

test("only a Split by files keeps the file highlighted instead of the revision", async () => {
  const provider = createTestSplitProvider();
  const { controller, press, frame } = await mountTestHistory({ mutations: provider.mutations });
  for (const key of ["j", "l", "l"]) await press(key);
  expect(controller.hasHighlightedFile()).toBe(true);
  // This opens an action that has the list's rows, though the provider doesn't offer it.
  await act(async () => {
    controller.beginOperationView();
    controller.setViewport(99, 20, undefined, true);
  });
  expect(controller.hasHighlightedFile()).toBe(false);
  await act(async () => controller.setViewport(99, 20, undefined, false));
  expect(controller.hasHighlightedFile()).toBe(true);
  await act(async () => controller.select(0, 20));
  expect(controller.hasHighlightedFile()).toBe(false);
  await act(async () => controller.resumeFiles());
  await frame();
});

test("the files are back with the action's end, before history is drawn again", async () => {
  const { controller, press, frame } = await mountTestHistory();
  for (const key of ["j", "l", "l"]) await press(key);
  await act(async () => {
    controller.beginOperationView();
    controller.setViewport(99, 20, undefined, true);
    expect(controller.getFileSelection().kind).toBe("none");
    controller.resumeFiles();
    expect(controller.hasFileList()).toBe(true);
    expect(controller.getFileSelection()).toMatchObject({
      kind: "ready",
      highlightedFile: { path: "src/added.ts" },
    });
  });
  await frame();
});

test("a click on another revision's copy sign leaves a refused split and its marks alone", async () => {
  const provider = createTestSplitProvider({ refusal: "Leave at least one file out." });
  const { controller, setup, press, frame } = await mountTestHistory({
    mutations: provider.mutations,
  });
  await selectTestFiles(press);
  await press("s");
  const lines = await framesUntil(frame, "Leave at least one file out.");
  const y = lines.findIndex((line) => line.includes("kkkkkkk0"));
  await click(setup, lines[y]!.indexOf("⧉"), y);
  await frame();
  expect(controller.getSnapshot().selected).toBe(1);
  await press("escape");
  await framesUntil(frame, "s Split");
  expect(controller.getSnapshot().fileSelection?.selected.size).toBe(2);
});

test.each(
  [12, 13, 14, 15, 16, 17, 18, 20, 26, 40].flatMap((height) => [
    [height, 0],
    [height, 30],
  ]),
)("the question never closes its list, %i rows high with %i warnings", async (height, count) => {
  const warnings = Array.from({ length: count }, (_, index) => `Warning ${index}.`);
  const provider = createTestSplitProvider({ warnings });
  const { controller, setup, press, frame } = await mountTestHistory({
    height,
    mutations: provider.mutations,
  });
  for (const key of ["j", "l", "l"]) await press(key);
  if (!controller.getSnapshot().insideFiles) return expect(height).toBeLessThan(13);
  await press("m");
  await press("s");
  const text = (await framesUntil(frame, "Esc Cancel")).join("\n");
  if (text.includes("Enter Split")) expect(text).toContain("✓ A src/added.ts");
  else {
    expect(height).toBeLessThan(18);
    expect(text).toContain("Resize to continue.");
    await press("\r");
    expect(provider.applied).toEqual([]);
  }
  // Too small to go on is only that: a larger window asks at once.
  await act(async () => setup.resize(100, 30));
  const larger = (await framesUntil(frame, "Enter Split")).join("\n");
  expect(larger).toContain("✓ A src/added.ts");
});

test.each([[], ["h", "v"]])(
  "s waits for a refresh that is on its way, after %p",
  async (...keys) => {
    const provider = createTestSplitProvider();
    let finish = () => {};
    const { controller, press, frame } = await mountTestHistory({
      mutations: provider.mutations,
      beforeReopen: () => new Promise((resolve) => (finish = () => resolve())),
    });
    await selectTestFiles(press);
    for (const key of keys) await press(key);
    await act(async () => void controller.refresh());
    expect(controller.isRefreshing()).toBe(true);
    await press("s");
    expect((await frame()).join("\n")).not.toContain("Split\n");
    expect(provider.requests).toEqual([]);
    await act(async () => finish());
    expect((await framesUntil(frame, "Enter Split")).join("\n")).toContain("2 selected files stay");
    expect(provider.requests).toHaveLength(1);
  },
);

test("a file that the revision deleted is named as one", async () => {
  const provider = createTestSplitProvider();
  const { press, frame } = await mountTestHistory({ mutations: provider.mutations });
  for (const key of ["j", "j", "l", "l", "s"]) await press(key);
  await framesUntil(frame, "Enter Split");
  expect(provider.requests).toMatchObject([{ files: [{ path: "gone.ts", isDeleted: true }] }]);
});

test.each([...BUNDLED_SHIKI_THEME_IDS])("a file's ✓ reads in %s", async (theme) => {
  const { press, setup, frame } = await mountTestHistory({ theme });
  for (const key of ["j", "l", "l", "m", "j", "m", "j"]) await press(key);
  await press("k");
  await frame();
  const signs = setup
    .captureSpans()
    .lines.flatMap(({ spans }) => spans)
    .filter(({ text }) => text.startsWith("✓"));
  expect(signs).toHaveLength(2);
  const colors = signs.map(({ fg, bg }) => [fg, bg].map((color) => capturedTestColorToHex(color)!));
  // One of them is on the highlighted row.
  expect(new Set(colors.map(([, bg]) => bg)).size).toBe(2);
  for (const [fg, bg] of colors) expect(contrastRatio(fg!, bg!)).toBeGreaterThanOrEqual(4.5);
  const { accent, text } = resolveTheme(theme, null);
  // A theme whose accent is its text color can't tell the two apart.
  if (accent.toLowerCase() !== text.toLowerCase()) {
    const names = setup
      .captureSpans()
      .lines.flatMap(({ spans }) => spans)
      .filter(({ text: drawn }) => /src\/(?:added|both)\.ts/.test(drawn));
    expect(names).toHaveLength(2);
    for (const [index, name] of names.entries())
      expect(colors[index]![0]).not.toBe(capturedTestColorToHex(name.fg)!);
  }
});

test("only the sign JJ gives a conflicted revision is red, wherever it stands", async () => {
  for (const [graph, sign] of [
    ["×  ", "×"],
    ["│ × ", "×"],
    ["x  ", "x"],
    ["@  ", ""],
    ["◆  ", ""],
    ["C  ", ""],
    ["mix", ""],
    ["mix×", ""],
    ["│ …", ""],
  ] as const)
    for (const [hasConflict, theme] of [
      [true, "nord"],
      [false, "nord"],
      [true, ""],
    ] as const) {
      const { setup } = await mountTestHistory({
        theme,
        nodes: [{ graph: "○  " }, { graph, hasConflict }, { graph: "×  " }],
      });
      const { lines } = setup.captureSpans();
      const row = lines.find(({ spans }) =>
        spans
          .map(({ text }) => text)
          .join("")
          .includes("kkkkkkk1"),
      )!;
      const red = resolveHistoryTitlePalette(resolveTheme("nord", null)).conflict.toLowerCase();
      const isRed = (span: (typeof row.spans)[number]) =>
        capturedTestColorToHex(span.fg)?.toLowerCase() === red;
      const signs = row.spans.filter((span) => isRed(span) && !span.text.includes("conflict"));
      const where = `${graph} ${hasConflict} ${theme}`;
      expect(
        signs.map(({ text }) => text),
        where,
      ).toEqual(hasConflict && theme && sign ? [sign] : []);
      for (const { attributes } of signs) expect(attributes & TextAttributes.BOLD).toBeTruthy();
      // Without color, a bold sign would be the one thing that changed.
      if (!theme && sign)
        for (const span of row.spans.filter(({ text }) => text.includes(sign)))
          expect(span.attributes & TextAttributes.BOLD, where).toBe(0);
      // The last revision's `×` comes from a template of the user's: it has no conflict.
      expect(
        lines.flatMap(({ spans }) => spans).filter((s) => isRed(s) && s.text === "×").length,
      ).toBe(hasConflict && theme && sign === "×" ? 1 : 0);
    }
});

test.each(["rose-pine-dawn", "rose-pine-moon", "github-light-default", "dracula"])(
  "the lines below the list read in %s",
  async (theme) => {
    const { press, setup, frame } = await mountTestHistory({ theme });
    await press("m");
    await frame();
    const base = resolveTheme(theme, null);
    const spans = setup
      .captureSpans()
      .lines.slice(-4)
      .flatMap((line) => line.spans);
    const words = spans.filter(({ text }) => /[a-z]/i.test(text));
    expect(words.map(({ text }) => text).join(" ")).toContain("Unselect");
    for (const { text, fg } of words)
      expect(
        [text, contrastRatio(capturedTestColorToHex(fg)!, base.background) >= 4.5],
        theme,
      ).toEqual([text, true]);
  },
);

test("the words while a review opens read, in a theme that draws them too faint", async () => {
  const faint = resolveTheme(TEST_LIGHT_HISTORY_THEME.id, null, [TEST_LIGHT_HISTORY_THEME]);
  for (const color of [faint.muted, faint.accent])
    expect(contrastRatio(color, faint.background)).toBeLessThan(4.5);
  let finish = () => {};
  const { press, setup, frame } = await mountTestHistory({
    theme: faint.id,
    beforeOutcome: () => new Promise((resolve) => (finish = () => resolve())),
  });
  await press("\r");
  await framesUntil(frame, "Preparing review…");
  const words = setup
    .captureSpans()
    .lines.flatMap(({ spans }) => spans)
    .filter(({ text }) => /Preparing review|commit 0/.test(text));
  expect(words).toHaveLength(2);
  for (const { text, fg } of words)
    expect([text, contrastRatio(capturedTestColorToHex(fg)!, faint.background) >= 4.5]).toEqual([
      text,
      true,
    ]);
  await act(async () => finish());
});

test("a revision without files says so in words that read", async () => {
  const theme = resolveTheme(TEST_LIGHT_HISTORY_THEME.id, null, [TEST_LIGHT_HISTORY_THEME]);
  const { press, setup, frame } = await mountTestHistory({ theme: theme.id });
  await press("l");
  await framesUntil(frame, "No changed files");
  const note = setup
    .captureSpans()
    .lines.flatMap(({ spans }) => spans)
    .find(({ text }) => text.includes("No changed files"))!;
  expect(contrastRatio(capturedTestColorToHex(note.fg)!, theme.background)).toBeGreaterThanOrEqual(
    4.5,
  );
});
