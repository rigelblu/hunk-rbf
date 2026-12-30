import { afterEach, expect, test } from "bun:test";
import { createTestExtensionSession } from "../../../../../test/helpers/extension-session";
import { persistedViewPreferencesFromOptions } from "../../core/run/config";
import type { ExtensionVcsHistoryChangedFiles } from "../../extension-api/types";
import type { HistoryRuntime } from "../history/types";
import { LogController } from "./controller";

const controllers: LogController[] = [];
afterEach(async () => {
  for (const controller of controllers.splice(0)) await controller.close();
});

/** History over `versions` of one change each; `files` answers at once, or not at all. */
function createTestHistory({
  count = 60,
  files = (id: string) => (id.length % 2 ? 4 : 30),
  canList = true,
}: { count?: number; files?: (id: string) => number | null; canList?: boolean } = {}) {
  const state = { count, version: 1, asked: [] as string[][], signals: [] as AbortSignal[] };
  const source = (): HistoryRuntime["source"] => {
    const { version } = state;
    return {
      read: async () => ({
        commits: Array.from({ length: state.count }, (_, index) => ({
          revisionId: `c${index}v${version}`,
          logicalId: `c${index}`,
          displayId: `c${index}`.padEnd(8, "k"),
          parentRevisionIds: index + 1 < state.count ? [`c${index + 1}v${version}`] : [],
          subject: `commit ${index}`,
          authorName: "Ada",
          authoredAt: "2026-01-01T00:00:00Z",
          decorations: [],
        })),
        done: true,
      }),
      close: async () => {},
      ...(canList
        ? {
            readChangedFiles: (ids: readonly string[], { signal }: { signal?: AbortSignal }) => {
              state.asked.push([...ids]);
              if (signal) state.signals.push(signal);
              if (ids.some((id) => files(id) === null)) return new Promise<never>(() => {});
              return Promise.resolve(
                ids.map(
                  (revisionId): ExtensionVcsHistoryChangedFiles => ({
                    revisionId,
                    total: files(revisionId)!,
                    files: Array.from({ length: files(revisionId)! }, (_, index) => ({
                      path: `${revisionId}/${index}.ts`,
                      changeType: "change",
                    })),
                  }),
                ),
              );
            },
          }
        : {}),
    };
  };
  const runtime: HistoryRuntime = {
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
  };
  const controller = new LogController(runtime);
  controllers.push(controller);
  return { controller, state, source: runtime.source };
}

const settle = () => Bun.sleep(5);
const line = (controller: LogController) => controller.planViewport().selectedRowOffset;
const firstFile = (controller: LogController) => {
  const row = controller.getFileList()?.rows[0];
  return row?.kind === "file" ? row.path : row?.text;
};

test("shows the highlighted revision's files, follows it and reads ahead", async () => {
  const { controller, state } = createTestHistory();
  await controller.loadMore();
  controller.setViewport(100, 40);
  expect(controller.getFileList()).toBeNull();
  expect(state.asked).toEqual([]);
  controller.setFilesShown(true);
  await settle();
  expect(firstFile(controller)).toBe("c0v1/0.ts");
  expect(state.asked).toEqual([
    ["c0v1"],
    Array.from({ length: 10 }, (_, index) => `c${index + 1}v1`),
  ]);
  await controller.select(1, 40);
  // It was read ahead, so it's there in the same moment.
  expect(firstFile(controller)).toBe("c1v1/0.ts");
  controller.setFilesShown(false);
  expect(controller.getFileList()).toBeNull();
});

test("keeps the highlight's line while lists come, go and arrive late", async () => {
  const { controller } = createTestHistory();
  await controller.loadMore();
  controller.setViewport(100, 40);
  await controller.select(5, 40);
  const before = line(controller);
  controller.setFilesShown(true);
  expect(line(controller)).toBe(before);
  await settle();
  expect(line(controller)).toBe(before);
  controller.setFilesShown(false);
  expect(line(controller)).toBe(before);

  // From the lower half it moves up once, to make room, and closing leaves it there.
  await controller.select(17, 40);
  // A window that changed its size remembers the line, and closing must not go back to it.
  controller.setViewport(100, 38);
  controller.setViewport(100, 40);
  expect(line(controller)).toBeGreaterThan(20);
  controller.setFilesShown(true);
  const raised = line(controller)!;
  expect(raised).toBeLessThanOrEqual(20);
  await settle();
  expect(line(controller)).toBe(raised);
  controller.setFilesShown(false);
  expect(line(controller)).toBe(raised);
});

test("a held key moves as if there were no list", async () => {
  const { controller, state } = createTestHistory({ files: () => null });
  await controller.loadMore();
  controller.setViewport(100, 40);
  controller.setFilesShown(true);
  for (let index = 1; index <= 40; index += 1) await controller.move(1, 40);
  expect(controller.getSnapshot().selected).toBe(40);
  expect(state.asked).toHaveLength(1);
  expect(controller.getFileList()?.rows).toEqual([]);
});

test("a page moves on without leaving out a revision", async () => {
  const { controller } = createTestHistory();
  await controller.loadMore();
  controller.setViewport(100, 40);
  controller.setFilesShown(true);
  await settle();
  const seen = new Set<number>();
  const look = () => {
    for (const entry of controller.planViewport().entries) seen.add(entry.index);
  };
  look();
  while (controller.getSnapshot().selected < 59) {
    await controller.page(1, 40);
    await settle();
    look();
  }
  expect(seen.size).toBe(60);
});

test("a refresh keeps the old files until the new version's are read", async () => {
  const { controller, state } = createTestHistory();
  await controller.loadMore();
  controller.setViewport(100, 40);
  await controller.select(3, 40);
  controller.setFilesShown(true);
  await settle();
  state.version = 2;
  const frames: (string | undefined)[] = [];
  controller.subscribe(() => frames.push(firstFile(controller)));
  await controller.refresh();
  await settle();
  expect(controller.getSelectedRow()!.commit.revisionId).toBe("c3v2");
  expect(firstFile(controller)).toBe("c3v2/0.ts");
  expect(new Set(frames)).toEqual(new Set(["c3v1/0.ts", "c3v2/0.ts"]));
});

test("a refresh near the end of history leaves the highlight on its line", async () => {
  const { controller, state } = createTestHistory({ files: () => 1 });
  await controller.loadMore();
  controller.setViewport(100, 40);
  controller.setFilesShown(true);
  await controller.select(52, 40);
  await controller.select(45, 40);
  await settle();
  const before = line(controller);
  // The rows of a full list stay free, so history doesn't reach the bottom.
  expect(before).toBeLessThan(8);
  expect(controller.planViewport().usedHeight).toBeLessThan(40);
  state.version = 2;
  await controller.refresh();
  expect(controller.getSelectedRow()!.commit.revisionId).toBe("c45v2");
  expect(line(controller)).toBe(before);
  await settle();
  expect(line(controller)).toBe(before);
});

test("an action takes the rows, and doesn't wait for a question", async () => {
  const { controller, state } = createTestHistory({ files: (id) => (id === "c0v1" ? 3 : null) });
  await controller.loadMore();
  controller.setViewport(100, 40);
  controller.setFilesShown(true);
  await settle();
  expect(state.signals.at(-1)!.aborted).toBe(false);
  const before = line(controller);
  controller.setViewport(100, 30, null, true);
  expect(controller.getFileList()).toBeNull();
  expect(state.signals.at(-1)!.aborted).toBe(true);
  expect(line(controller)).toBe(before);
  controller.setViewport(100, 40, null, false);
  expect(firstFile(controller)).toBe("c0v1/0.ts");
  expect(line(controller)).toBe(before);
});

test("an answer doesn't count as a change to what an action would act on", async () => {
  const { controller } = createTestHistory();
  await controller.loadMore();
  controller.setViewport(100, 40);
  controller.setFilesShown(true);
  const before = controller.getOperationTargets();
  let paints = 0;
  controller.subscribe(() => (paints += 1));
  await settle();
  expect(paints).toBe(1);
  expect(controller.getOperationTargets()).toEqual(before);
});

test("opens at the highlight after the wheel moved the view away", async () => {
  const { controller } = createTestHistory();
  await controller.loadMore();
  controller.setViewport(100, 40);
  controller.scrollView(30, 40);
  expect(line(controller)).toBeNull();
  controller.setFilesShown(true);
  expect(controller.getSnapshot().detachedView).toBeNull();
  expect(line(controller)).toBe(0);
});

/** The history row at the top of the screen, counted in rows from the newest revision. */
const topRow = (controller: LogController) => {
  const { top, topClip } = controller.planViewport();
  return top * 2 + topClip;
};

test("the wheel moves by its rows and never into more blank ones", async () => {
  const { controller } = createTestHistory({ count: 30, files: () => 2 });
  await controller.loadMore();
  controller.setViewport(100, 40);
  controller.setFilesShown(true);
  await controller.select(28, 40);
  await settle();
  const start = topRow(controller);
  const blank = 40 - controller.planViewport().usedHeight;
  expect(blank).toBeGreaterThan(5);
  controller.scrollView(3, 40);
  expect(topRow(controller)).toBe(start);
  controller.scrollView(-3, 40);
  expect(topRow(controller)).toBe(start - 3);
  expect(40 - controller.planViewport().usedHeight).toBe(blank - 3);
  controller.scrollView(1, 40);
  expect(topRow(controller)).toBe(start - 3);
  // Once history fills the window, the wheel goes through it as ever.
  controller.scrollView(-20, 40);
  expect(controller.planViewport().usedHeight).toBe(40);
  controller.scrollView(50, 40);
  expect(controller.planViewport().usedHeight).toBe(40);
});

/** Scroll up three rows near the end, which leaves a scrolled view with blank rows below. */
async function scrollWithBlankRows(files: (id: string) => number | null = () => 2) {
  const history = createTestHistory({ count: 30, files });
  const { controller } = history;
  await controller.loadMore();
  controller.setViewport(100, 40);
  controller.setFilesShown(true);
  await controller.select(28, 40);
  await settle();
  controller.scrollView(-3, 40);
  expect(blankRows(controller)).toBeGreaterThan(5);
  return history;
}
const blankRows = (controller: LogController, height = 40) =>
  height - controller.planViewport().usedHeight;

test("blank rows below a scrolled view don't come back once a smaller window had none", async () => {
  const { controller } = await scrollWithBlankRows();
  controller.setViewport(100, 24);
  expect(blankRows(controller, 24)).toBe(0);
  controller.setViewport(100, 40);
  expect(blankRows(controller)).toBe(0);
});

test("a late answer uses up the blank rows below a scrolled view for good", async () => {
  const { controller, source } = createTestHistory({ count: 30, files: () => 30 });
  await controller.loadMore();
  controller.setViewport(100, 40);
  await controller.select(28, 40);
  const read = source.readChangedFiles!;
  let answer!: () => void;
  source.readChangedFiles = (...args) =>
    new Promise((resolve) => (answer = () => void resolve(read(...args))));
  controller.setFilesShown(true);
  await settle();
  controller.scrollView(-3, 40);
  expect(blankRows(controller)).toBeGreaterThan(5);
  answer();
  await settle();
  expect(blankRows(controller)).toBe(0);
  controller.setViewport(100, 50);
  expect(blankRows(controller, 50)).toBe(0);
});

test("a refresh uses up the blank rows below a scrolled view for good", async () => {
  const { controller, state } = await scrollWithBlankRows();
  state.count = 50;
  await controller.refresh();
  expect(blankRows(controller)).toBe(0);
  state.count = 32;
  await controller.refresh();
  await settle();
  expect(blankRows(controller)).toBe(0);
});

test("closing the list fills the blank rows below a scrolled view", async () => {
  const { controller } = await scrollWithBlankRows();
  controller.setFilesShown(false);
  expect(controller.getSnapshot().detachedView).not.toBeNull();
  expect(blankRows(controller)).toBe(0);
});

test("the wheel leaves a history alone that is all on screen", async () => {
  const { controller } = createTestHistory({ count: 7, files: () => 1 });
  await controller.loadMore();
  controller.setViewport(100, 20);
  controller.setFilesShown(true);
  await settle();
  expect(controller.planViewport()).toMatchObject({ top: 0, usedHeight: 15 });
  expect(controller.scrollView(3, 20)).toBe(false);
  expect(controller.planViewport()).toMatchObject({ top: 0, usedHeight: 15 });
});

test("a late answer doesn't move a view the wheel scrolled past the highlight", async () => {
  let answer!: () => void;
  const { controller, source } = createTestHistory({ count: 15 });
  await controller.loadMore();
  controller.setViewport(100, 18);
  await controller.select(5, 18);
  // The list of the highlighted revision is asked for, and its answer waits.
  const read = source.readChangedFiles!;
  source.readChangedFiles = (...args) =>
    new Promise((resolve) => (answer = () => void resolve(read(...args))));
  controller.setFilesShown(true);
  await settle();
  controller.scrollView(30, 18);
  const { top, topClip } = controller.planViewport();
  expect(top).toBeGreaterThan(5);
  answer();
  await settle();
  expect(controller.getFileList()!.rows.length).toBeGreaterThan(0);
  expect(controller.planViewport()).toMatchObject({ top, topClip });
});

test("closing an action near the end gives the highlight its line back", async () => {
  const { controller } = createTestHistory({ count: 45, files: () => 1 });
  await controller.loadMore();
  controller.setViewport(100, 40);
  controller.setFilesShown(true);
  await controller.select(38, 40);
  await controller.select(33, 40);
  await settle();
  const before = line(controller);
  expect(before).toBeLessThan(10);
  controller.beginOperationView();
  controller.setViewport(100, 30, null, true);
  // As Esc does it: the view first, then the screen without the action.
  controller.restoreOperationView();
  controller.setViewport(100, 40, null, false);
  expect(line(controller)).toBe(before);
});

test("reads again after a pause, which waits until the old question has ended", async () => {
  const { controller, state, source } = createTestHistory();
  await controller.loadMore();
  controller.setViewport(100, 40);
  const read = source.readChangedFiles!;
  let ended = false;
  source.readChangedFiles = (_ids, { signal }) =>
    new Promise((_resolve, reject) =>
      signal!.addEventListener("abort", () =>
        setTimeout(() => {
          ended = true;
          reject(new Error("stopped"));
        }, 20),
      ),
    );
  controller.setFilesShown(true);
  await settle();
  await controller.quiesce();
  expect(ended).toBe(true);
  await controller.select(1, 40);
  expect(state.asked).toEqual([]);
  source.readChangedFiles = read;
  controller.resume();
  await settle();
  expect(firstFile(controller)).toBe("c0v1/0.ts");
});

test("says why it can't show a list", async () => {
  const { controller } = createTestHistory({ canList: false });
  await controller.loadMore();
  controller.setViewport(100, 40);
  controller.setFilesShown(true);
  expect(controller.getSnapshot().notice).toBe("This history can't list a revision's files.");
  expect(controller.getSnapshot().filesShown).toBeFalsy();

  const small = createTestHistory().controller;
  await small.loadMore();
  small.setViewport(100, 7);
  small.setFilesShown(true);
  expect(small.getSnapshot().notice).toBe("The window is too small for a file list.");
  expect(small.getSnapshot().filesShown).toBeFalsy();
  // An open list waits for its room.
  small.setViewport(100, 20);
  small.setFilesShown(true);
  small.setViewport(100, 7);
  expect(small.getFileList()).toBeNull();
  small.setViewport(100, 20);
  expect(small.getFileList()).not.toBeNull();
});
