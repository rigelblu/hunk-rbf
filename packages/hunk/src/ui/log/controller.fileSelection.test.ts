import { afterEach, expect, test } from "bun:test";
import { createTestExtensionSession } from "../../../../../test/helpers/extension-session";
import { persistedViewPreferencesFromOptions } from "../../core/run/config";
import type { ExtensionVcsHistoryChangedFiles } from "../../extension-api/types";
import type { HistoryRuntime } from "../history/types";
import { isHistoryCommandEnabled } from "./commands";
import { LogController } from "./controller";

const controllers: LogController[] = [];
afterEach(async () => {
  for (const controller of controllers.splice(0)) await controller.close();
});

type TestRevision = { change: string; version?: number; isDivergent?: boolean };
const HEIGHT = 30;

/** History whose files, versions and failures a test can change between refreshes. */
async function createTestHistory(changes = ["a", "b", "c", "d"], fileCount = 40) {
  const state = {
    revisions: changes.map((change): TestRevision => ({ change })),
    files: {} as Record<string, string[]>,
    inherited: {} as Record<string, string[]>,
    asked: [] as { ids: readonly string[]; limit: number }[],
    fails: false,
    hold: null as Promise<void> | null,
  };
  const idOf = ({ change, version = 1 }: TestRevision) => `${change}${version}`;
  const names = (id: string) =>
    state.files[id] ??
    Array.from({ length: fileCount }, (_, index) => `${id[0]}/${String(index).padStart(5, "0")}`);
  const source = (): HistoryRuntime["source"] => ({
    read: async () => ({
      commits: state.revisions.map((revision, index) => ({
        revisionId: idOf(revision),
        logicalId: revision.change,
        ...(revision.isDivergent ? { isDivergent: true } : {}),
        displayId: revision.change.repeat(8),
        parentRevisionIds: state.revisions[index + 1] ? [idOf(state.revisions[index + 1]!)] : [],
        subject: `commit ${revision.change}`,
        authorName: "Ada",
        authoredAt: "2026-01-01T00:00:00Z",
        decorations: [],
      })),
      done: true,
    }),
    close: async () => {},
    readChangedFiles: async (ids, { limitPerRevision }) => {
      state.asked.push({ ids: [...ids], limit: limitPerRevision });
      await state.hold;
      if (state.fails) throw new Error("no");
      return ids.map(
        (revisionId): ExtensionVcsHistoryChangedFiles => ({
          revisionId,
          total: names(revisionId).length,
          files: names(revisionId)
            .slice(0, limitPerRevision)
            .map((path) => ({ path, changeType: "change" })),
          inheritedConflicts: {
            total: state.inherited[revisionId]?.length ?? 0,
            paths: state.inherited[revisionId] ?? [],
          },
        }),
      );
    },
  });
  const controller = new LogController({
    input: {
      kind: "history",
      color: "never",
      format: "compact",
      ascii: false,
      static: false,
      extensionsEnabled: false,
      extensionPaths: [],
    },
    source: source(),
    extensionSession: createTestExtensionSession(),
    providerId: "test",
    providerName: "Test",
    repoRoot: "/repo",
    notices: [],
    customThemes: [],
    keybindings: {},
    initialGraphView: true,
    initialViewPreferences: persistedViewPreferencesFromOptions({}),
    promptSaveViewPreferences: true,
    planReview: async (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
    reopenSource: async () => source(),
    acceptSource: async () => {},
    close: async () => {},
  });
  controllers.push(controller);
  await controller.loadMore();
  controller.setViewport(100, HEIGHT);
  return { controller, state };
}

const settle = () => Bun.sleep(5);
const focus = (controller: LogController) => controller.getSnapshot().fileSelection?.focusPath;
const inside = (controller: LogController) => controller.getSnapshot().insideFiles;
const marked = (controller: LogController) => [
  ...(controller.getSnapshot().fileSelection?.selected.keys() ?? []),
];
const revision = (controller: LogController) => controller.getSelectedRow()!.commit.revisionId;

/** Open the highlighted revision's list, go in and select the files at these places. */
async function selectTestFiles(controller: LogController, ...places: number[]) {
  controller.setFilesShown(true);
  await settle();
  controller.enterFiles();
  await settle();
  for (const place of places) {
    await controller.first(HEIGHT);
    await controller.move(place, HEIGHT);
    controller.toggleFile();
  }
}

test("a second l that comes before the files waits for them, and a move takes it back", async () => {
  const { controller } = await createTestHistory();
  controller.setFilesShown(true);
  controller.enterFiles();
  expect(inside(controller)).toBe(false);
  await settle();
  expect(inside(controller)).toBe(true);

  const other = (await createTestHistory()).controller;
  other.setFilesShown(true);
  other.enterFiles();
  await other.move(1, HEIGHT);
  await settle();
  expect(inside(other)).toBe(false);
  expect(revision(other)).toBe("b1");
});

test("every movement key stays in the files, on the first and the last revision too", async () => {
  for (const place of [0, 1, 3]) {
    const { controller } = await createTestHistory();
    await controller.select(place, HEIGHT);
    await selectTestFiles(controller);
    const id = revision(controller);
    const line = controller.planViewport().selectedRowOffset;
    for (const command of [
      "hunk.history.previousCommit",
      "hunk.history.nextCommit",
      "hunk.history.pageUp",
      "hunk.history.halfPageUp",
      "hunk.history.jumpToFirst",
      "hunk.history.jumpToLast",
      "hunk.history.toggleRevisionSelection",
    ] as const)
      expect(isHistoryCommandEnabled(command, controller.getSnapshot())).toBe(true);
    await controller.move(-1, HEIGHT);
    expect(focus(controller)).toEndWith("/00000");
    await controller.move(1, HEIGHT);
    expect(focus(controller)).toEndWith("/00001");
    await controller.last(HEIGHT);
    expect(focus(controller)).toEndWith("/00039");
    await controller.move(1, HEIGHT);
    expect(focus(controller)).toEndWith("/00039");
    await controller.halfPage(-1, HEIGHT);
    await controller.page(-1, HEIGHT);
    expect(Number(focus(controller)!.split("/")[1])).toBeLessThan(30);
    await controller.first(HEIGHT);
    expect(focus(controller)).toEndWith("/00000");
    expect(revision(controller)).toBe(id);
    expect(controller.planViewport().selectedRowOffset).toBe(line);
  }
});

test("reads every file once he goes in, and never asks the same again", async () => {
  const { controller, state } = await createTestHistory(["a", "b"], 12_000);
  await selectTestFiles(controller);
  await controller.last(HEIGHT);
  expect(focus(controller)).toBe("a/09999");
  expect(controller.getFileList()!.rows.at(-1)).toEqual({ kind: "note", text: "… and 2000 more" });
  await settle();
  expect(state.asked.filter(({ ids }) => ids[0] === "a1").map(({ limit }) => limit)).toEqual([
    100, 10_000,
  ]);
  const start = performance.now();
  for (let step = 0; step < 50; step += 1) await controller.move(-1, HEIGHT);
  expect((performance.now() - start) / 50).toBeLessThan(16);
});

test("a full read that fails puts him outside and isn't repeated", async () => {
  const { controller, state } = await createTestHistory(["a"], 200);
  controller.setFilesShown(true);
  await settle();
  state.fails = true;
  controller.enterFiles();
  await settle();
  expect(inside(controller)).toBe(false);
  await settle();
  expect(state.asked).toHaveLength(2);
});

test("the selection outlives going out and closing, and ends where another list opens", async () => {
  const { controller } = await createTestHistory();
  await selectTestFiles(controller, 1, 3);
  expect(marked(controller)).toEqual(["a/00001", "a/00003"]);
  expect(controller.leaveFiles()).toBe(true);
  expect(controller.leaveFiles()).toBe(false);
  controller.setFilesShown(false);
  await controller.move(1, HEIGHT);
  await controller.move(-1, HEIGHT);
  expect(marked(controller)).toEqual(["a/00001", "a/00003"]);
  controller.setFilesShown(true);
  expect(marked(controller)).toHaveLength(2);
  controller.enterFiles();
  expect(focus(controller)).toBe("a/00003");
  controller.leaveFiles();
  await controller.move(1, HEIGHT);
  expect(controller.getSnapshot().fileSelection).toBeNull();
});

test("a new version keeps the marks, past the hundredth file and while the list is closed", async () => {
  const { controller, state } = await createTestHistory(["a", "b"], 300);
  await selectTestFiles(controller, 2, 250);
  controller.leaveFiles();
  controller.setFilesShown(false);
  state.revisions[0]!.version = 2;
  state.files.a2 = Array.from({ length: 300 }, (_, i) => `a/${String(i).padStart(5, "0")}`).filter(
    (path) => path !== "a/00002",
  );
  await controller.refresh();
  expect(controller.getFileSelection().kind).toBe("checking");
  await settle();
  expect(marked(controller)).toEqual(["a/00250"]);
  expect(controller.getSnapshot().notice).toContain(
    "1 selected file is no longer in this revision.",
  );
  expect(controller.getFileSelection()).toMatchObject({
    kind: "ready",
    commit: { revisionId: "a2" },
    files: [{ path: "a/00250" }],
    changedCount: 299,
  });
});

test("while the new version is read he stays inside, and nothing is marked or handed out", async () => {
  const { controller, state } = await createTestHistory();
  await selectTestFiles(controller, 1);
  state.revisions[0]!.version = 2;
  let release!: () => void;
  state.hold = new Promise((done) => (release = done));
  await controller.refresh();
  await controller.move(1, HEIGHT);
  expect([inside(controller), focus(controller), revision(controller)]).toEqual([
    true,
    "a/00002",
    "a2",
  ]);
  controller.toggleFile();
  expect(marked(controller)).toEqual(["a/00001"]);
  expect(controller.getFileSelection()).toEqual({ kind: "checking" });
  release();
  await settle();
  controller.toggleFile();
  expect(marked(controller)).toEqual(["a/00001", "a/00002"]);
});

test("marks of another revision stay frozen while the highlight is elsewhere", async () => {
  const { controller, state } = await createTestHistory();
  state.files.b1 = ["a/00001"];
  await selectTestFiles(controller, 1, 2);
  controller.leaveFiles();
  controller.setFilesShown(false);
  await controller.move(1, HEIGHT);
  state.revisions[1]!.version = 2;
  state.files.b2 = ["a/00001"];
  await controller.refresh();
  await settle();
  expect(marked(controller)).toEqual(["a/00001", "a/00002"]);
  expect(controller.getFileSelection()).toEqual({ kind: "none" });
});

test("marks end with their revision, and between divergent versions", async () => {
  const { controller, state } = await createTestHistory();
  await selectTestFiles(controller, 1);
  state.revisions.shift();
  await controller.refresh();
  await settle();
  expect(controller.getSnapshot().fileSelection).toBeNull();
  expect(controller.getSnapshot().notice).toContain(
    "The selected files' revision is no longer shown.",
  );

  const divergent = await createTestHistory();
  divergent.state.revisions = [
    { change: "a", version: 1, isDivergent: true },
    { change: "a", version: 2, isDivergent: true },
  ];
  await divergent.controller.refresh();
  await selectTestFiles(divergent.controller, 1);
  divergent.controller.leaveFiles();
  await divergent.controller.move(1, HEIGHT);
  expect(divergent.controller.getSnapshot().fileSelection).toBeNull();
});

test("an action takes the keys at once, moves freely, and Esc gives everything back", async () => {
  const { controller } = await createTestHistory();
  await selectTestFiles(controller, 1, 3);
  controller.beginOperationView();
  // Nothing has been drawn yet, and the next key already belongs to the action.
  await controller.move(1, HEIGHT);
  expect(revision(controller)).toBe("b1");
  controller.setViewport(100, HEIGHT - 5, null, true);
  await controller.move(1, HEIGHT - 5);
  expect(marked(controller)).toHaveLength(2);
  controller.restoreOperationView();
  controller.resumeFiles();
  controller.setViewport(100, HEIGHT, null, false);
  expect([revision(controller), inside(controller), focus(controller)]).toEqual([
    "a1",
    true,
    "a/00003",
  ]);
  expect(marked(controller)).toHaveLength(2);
});

test("an action that ended on another revision ends the selection once its list shows", async () => {
  const { controller } = await createTestHistory();
  await selectTestFiles(controller, 1);
  controller.beginOperationView();
  controller.setViewport(100, HEIGHT, null, true);
  await controller.move(1, HEIGHT);
  controller.endOperationView();
  controller.resumeFiles();
  controller.setViewport(100, HEIGHT, null, false);
  expect(controller.getSnapshot().fileSelection).toBeNull();
});

test("a small window hides the list, and growing it checks whose list opens", async () => {
  const { controller } = await createTestHistory();
  await selectTestFiles(controller, 1);
  controller.setViewport(100, 6);
  expect(inside(controller)).toBe(false);
  controller.setViewport(100, HEIGHT);
  expect(inside(controller)).toBe(true);
  controller.setViewport(100, 6);
  await controller.move(1, 6);
  controller.setViewport(100, HEIGHT);
  expect(controller.getSnapshot().fileSelection).toBeNull();
});

test("a range, and the wheel, and a conflict from below", async () => {
  const { controller, state } = await createTestHistory(["a", "b", "c", "d", "e", "f", "g", "h"]);
  state.inherited.a1 = ["below"];
  controller.beginVisualSelection();
  await selectTestFiles(controller);
  expect(controller.getSnapshot().selectionAnchor).toBeNull();
  controller.scrollView(25, HEIGHT);
  expect(controller.getSnapshot().detachedView).not.toBeNull();
  await controller.last(HEIGHT);
  expect(controller.getSnapshot().detachedView).toBeNull();
  expect(focus(controller)).toBe("below");
  controller.toggleFile();
  expect(marked(controller)).toEqual([]);
  expect(controller.getSnapshot().notice).toBe("This revision doesn't change that file.");
  await controller.move(1, HEIGHT, { extend: true });
  expect(inside(controller)).toBe(false);
  expect(controller.getSnapshot().selectionAnchor).toBe(0);
});

test("an earlier look at a version, cut at a hundred files, never costs a mark past them", async () => {
  const { controller, state } = await createTestHistory(["a"], 300);
  state.revisions[0]!.version = 2;
  await controller.refresh();
  controller.setFilesShown(true);
  await settle();
  // As after an Undo, a mark, and a Redo.
  state.revisions[0]!.version = 1;
  await controller.refresh();
  await selectTestFiles(controller, 250);
  state.revisions[0]!.version = 2;
  await controller.refresh();
  await settle();
  expect(marked(controller)).toEqual(["a/00250"]);
  expect(controller.getFileSelection().kind).toBe("ready");
});

test("going in never signs old marks over to a version they weren't checked against", async () => {
  // The new version is known only up to its hundredth file when he goes in.
  const { controller, state } = await createTestHistory(["a"], 300);
  await selectTestFiles(controller, 1, 2);
  controller.leaveFiles();
  state.revisions[0]!.version = 2;
  state.files.a2 = Array.from({ length: 299 }, (_, i) => `a/${String(i + 2).padStart(5, "0")}`);
  let release!: () => void;
  state.hold = new Promise((done) => (release = done));
  await controller.refresh();
  controller.enterFiles();
  expect(controller.getFileSelection()).toEqual({ kind: "checking" });
  release();
  await settle();
  expect(inside(controller)).toBe(true);
  expect(marked(controller)).toEqual(["a/00002"]);
  expect(controller.getSnapshot().notice).toContain("1 selected file is no longer");

  const partial = await createTestHistory(["a"], 300);
  partial.state.revisions[0]!.version = 2;
  partial.state.files.a2 = state.files.a2;
  await partial.controller.refresh();
  partial.controller.setFilesShown(true);
  await settle();
  partial.controller.setFilesShown(false);
  partial.state.revisions[0]!.version = 1;
  await partial.controller.refresh();
  await selectTestFiles(partial.controller, 1);
  partial.controller.leaveFiles();
  partial.state.revisions[0]!.version = 2;
  partial.state.hold = new Promise((done) => (release = done));
  await partial.controller.refresh();
  partial.controller.enterFiles();
  expect(partial.controller.getFileSelection()).toEqual({ kind: "checking" });
  release();
  await settle();
  expect(marked(partial.controller)).toEqual([]);
});

test("hands out nothing from a list he left, that isn't on screen, or that can't be read", async () => {
  const { controller, state } = await createTestHistory(["a", "b"], 300);
  await selectTestFiles(controller);
  expect(controller.getFileSelection()).toMatchObject({
    kind: "ready",
    files: [],
    highlightedFile: { path: "a/00000" },
  });
  controller.setViewport(100, 6);
  expect(controller.getFileSelection()).toEqual({ kind: "none" });
  controller.setViewport(100, HEIGHT);
  controller.leaveFiles();
  expect(controller.getFileSelection()).toEqual({ kind: "none" });
  controller.enterFiles();
  controller.toggleFile();
  state.revisions[0]!.version = 2;
  state.fails = true;
  await controller.refresh();
  await settle();
  expect(controller.getFileSelection()).toEqual({ kind: "failed" });
  expect(marked(controller)).toEqual(["a/00000"]);
});

test("tells the screen when a resize takes him out of the files", async () => {
  const { controller } = await createTestHistory();
  await selectTestFiles(controller);
  const seen: (boolean | undefined)[] = [];
  controller.subscribe(() => seen.push(inside(controller)));
  controller.setViewport(100, 6);
  expect(seen.at(-1)).toBe(false);
  controller.setViewport(100, HEIGHT);
  expect(seen.at(-1)).toBe(true);
});

test("a range or an action takes back a second l that still waits", async () => {
  for (const interrupt of [
    (controller: LogController) => {
      controller.leaveFiles();
      controller.beginVisualSelection();
    },
    (controller: LogController) => controller.beginOperationView(),
  ]) {
    const { controller, state } = await createTestHistory();
    let release!: () => void;
    state.hold = new Promise((done) => (release = done));
    controller.setFilesShown(true);
    controller.enterFiles();
    interrupt(controller);
    controller.resumeFiles();
    release();
    await settle();
    expect(inside(controller)).toBe(false);
  }
});
