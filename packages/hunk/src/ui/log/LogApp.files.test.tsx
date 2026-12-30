import { afterEach, expect, test } from "bun:test";
import { KeyEvent } from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { createTestExtensionSession } from "../../../../../test/helpers/extension-session";
import { persistedViewPreferencesFromOptions } from "../../core/run/config";
import { createInteractiveSessionInitialization } from "../../core/session/initialization";
import type { ExtensionVcsHistoryChangedFiles } from "../../extension-api/types";
import type { InteractiveHistoryRuntime } from "../history/types";
import { ThemeController } from "../theme/controller";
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
        ...(graphStyle === "native" ? { nativeGraph: { body, after: [] } } : {}),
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
    initialGraphView: graph,
    initialViewPreferences: preferences,
    promptSaveViewPreferences: false,
    extensionSession: createTestExtensionSession(),
    initialization: createInteractiveSessionInitialization({
      theme: {},
      viewPreferences: preferences,
    }),
    planReview: async (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
    reopenSource: async () => source,
    close: async () => {},
  };
  const controller = new LogController(runtime);
  await controller.loadMore();
  const setup = await testRender(
    <LogApp
      controller={controller}
      runtime={runtime}
      onOutcome={async (outcome) => void outcomes.push(outcome)}
      sessionViewPreferences={preferences}
      autoRefreshEnabled={false}
      onAutoRefreshEnabledChange={() => {}}
      refreshOnMountGeneration={0}
      themeController={new ThemeController({})}
      useColor={false}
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
  const { controller, press } = await mountTestHistory();
  await press("j");
  await press("l");
  const entered = await press("l");
  expect(entered.join("\n")).toContain("m Select file · h Back");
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
