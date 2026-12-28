import { describe, expect, test } from "bun:test";
import { createTestExtensionSession } from "../../../../../test/helpers/extension-session";
import { persistedViewPreferencesFromOptions } from "../../core/run/config";
import type { HistoryRuntime } from "../history/types";
import { LogController } from "./controller";
import type { HistoryCommit } from "../../core/history/types";
import { isHistoryCommandEnabled } from "./commands";
import { planLogViewportGeometry } from "./geometry";

type TestHistoryEntry =
  | string
  | {
      revisionId: string;
      subject?: string;
      logicalId?: string;
      authoredAt?: string;
      decorations?: HistoryCommit["decorations"];
      isDivergent?: boolean;
      parentRevisionIds?: readonly string[];
      graphCutoffParentRevisionIds?: readonly string[];
    };

function createTestRuntime(
  subjects: TestHistoryEntry[] = ["first", "second", "third"],
  notices: readonly string[] = [],
  pageSize = 2,
) {
  let historyEntries = subjects;
  let closeCount = 0;
  const makeSource = () => {
    const entries = [...historyEntries];
    let cursor = 0;
    return {
      async read({ limit }: { limit: number; signal?: AbortSignal }) {
        const start = cursor;
        const selected = entries.slice(cursor, cursor + Math.min(limit, pageSize));
        cursor += selected.length;
        return {
          commits: selected.map((entry, offset) => {
            const commit =
              typeof entry === "string"
                ? {
                    revisionId: entry,
                    subject: entry,
                    authoredAt: undefined,
                    decorations: undefined,
                    parentRevisionIds: undefined,
                  }
                : entry;
            const nextEntry = entries[start + offset + 1];
            const nextRevisionId =
              typeof nextEntry === "string" ? nextEntry : nextEntry?.revisionId;
            return {
              revisionId: commit.revisionId,
              displayId: commit.revisionId.slice(0, 8),
              parentRevisionIds:
                commit.parentRevisionIds !== undefined
                  ? [...commit.parentRevisionIds]
                  : nextRevisionId
                    ? [nextRevisionId]
                    : [],
              subject: commit.subject ?? commit.revisionId,
              ...(commit.logicalId ? { logicalId: commit.logicalId } : {}),
              ...(commit.isDivergent ? { isDivergent: true } : {}),
              ...("graphCutoffParentRevisionIds" in commit && commit.graphCutoffParentRevisionIds
                ? { graphCutoffParentRevisionIds: [...commit.graphCutoffParentRevisionIds] }
                : {}),
              authorName: "Ada",
              authoredAt: commit.authoredAt ?? "2026-01-01T00:00:00Z",
              decorations: commit.decorations ?? [],
            };
          }),
          done: cursor >= entries.length,
        };
      },
      async close() {},
    };
  };
  let source: HistoryRuntime["source"] = makeSource();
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
    source,
    extensionSession: createTestExtensionSession(),
    providerId: "test",
    providerName: "Test",
    repoRoot: "/repo",
    notices,
    customThemes: [],
    keybindings: {},
    initialViewPreferences: persistedViewPreferencesFromOptions({}),
    promptSaveViewPreferences: true,
    async planReview(commit) {
      return { kind: "revision-show", revisionId: commit.revisionId };
    },
    async reopenSource() {
      return makeSource();
    },
    async acceptSource(nextSource) {
      source = nextSource;
      runtime.source = nextSource;
    },
    async close() {
      closeCount += 1;
    },
  };
  return {
    runtime,
    closeCount: () => closeCount,
    setHistory(entries: TestHistoryEntry[]) {
      historyEntries = entries;
    },
  };
}

describe("LogController", () => {
  test.each([true, false])(
    "HK-94.4 initializes author %s and keeps session changes through refresh",
    async (author) => {
      const { runtime } = createTestRuntime();
      runtime.initialShowAuthor = author;
      const c = new LogController(runtime);
      try {
        await c.loadMore();
        const ids = c.getSnapshot().rows.map((row) => row.commit.revisionId);
        expect(c.getSnapshot().presentation.author).toBe(author);
        c.togglePresentation("author");
        expect(c.getSnapshot().presentation.author).toBe(!author);
        await c.refresh();
        expect(c.getSnapshot().presentation.author).toBe(!author);
        expect(c.getSnapshot().rows.map((row) => row.commit.revisionId)).toEqual(ids);
        expect(c.getSnapshot().presentation).toMatchObject({ date: true, decorations: true });
        await c.close();

        // HK-94.5: the two others start from the config in the same way.
        const other = createTestRuntime().runtime;
        other.initialShowDate = author;
        other.initialShowDecorations = !author;
        const second = new LogController(other);
        await second.loadMore();
        const shown = { author: true, date: author, decorations: !author };
        expect(second.getSnapshot().presentation).toMatchObject(shown);
        second.togglePresentation("date");
        await second.refresh();
        expect(second.getSnapshot().presentation).toMatchObject({ ...shown, date: !author });
        await second.close();
      } finally {
        await c.close();
      }
    },
  );

  test("preserves bootstrap notices when keymap diagnostics arrive after mount", async () => {
    const { runtime } = createTestRuntime(undefined, [
      "Configured VCS is unavailable.",
      "Extension registration was skipped.",
    ]);
    const controller = new LogController(runtime);

    controller.addStartupNotices(["Unknown history command."]);
    controller.addStartupNotices(["Unknown history command."]);

    expect(controller.getSnapshot().notice).toBe(
      "Configured VCS is unavailable. • Extension registration was skipped. • Unknown history command.",
    );
    await controller.close();
  });

  test("loads bounded pages and retains navigation/search state", async () => {
    const { runtime } = createTestRuntime();
    const controller = new LogController(runtime);
    expect(controller.getSnapshot().presentation.graph).toBe(false);
    await controller.loadMore();
    expect(controller.getSnapshot().rows.map((row) => row.commit.subject)).toEqual([
      "first",
      "second",
    ]);
    controller.move(1, 1);
    expect(controller.getSnapshot().selected).toBe(1);
    await controller.search("third");
    expect(controller.getSnapshot().search).toBe("third");
    expect(controller.getSnapshot().rows).toHaveLength(3);
    expect(controller.getSnapshot().selected).toBe(2);
    // The query stays repeatable after the prompt closes.
    await controller.findMatch(1);
    expect(controller.getSnapshot().selected).toBe(2);
    expect(controller.getSnapshot().notice).toBe("");
    await controller.close();
  });

  test("forces ASCII graph presentation for TERM=dumb", async () => {
    const previous = process.env.TERM;
    process.env.TERM = "dumb";
    try {
      const { runtime } = createTestRuntime();
      const controller = new LogController(runtime);
      expect(controller.getSnapshot().presentation.unicode).toBe(false);
      await controller.close();
    } finally {
      if (previous === undefined) delete process.env.TERM;
      else process.env.TERM = previous;
    }
  });

  test("loads enough bounded pages for responsive navigation", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three", "four", "five"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.page(1, 16);
    expect(controller.getSnapshot().selected).toBe(2);
    await controller.page(1, 16);
    expect(controller.getSnapshot().selected).toBe(4);
    expect(controller.getSnapshot().historyDone).toBe(true);
    await controller.close();
  });

  test("moves by half of the visible commit rows", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three", "four", "five"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.loadMore();
    await controller.halfPage(1, 10);
    expect(controller.getSnapshot().selected).toBe(2);
    await controller.halfPage(1, 10);
    expect(controller.getSnapshot().selected).toBe(4);
    await controller.halfPage(-1, 10);
    expect(controller.getSnapshot().selected).toBe(2);
    await controller.close();
  });

  test("moves the selection on every page and wheel step when the body is shorter than one entry", async () => {
    for (const bodyHeight of [1, 2]) {
      const { runtime } = createTestRuntime(["one", "two", "three", "four", "five"]);
      const controller = new LogController(runtime);
      await controller.loadMore();
      await controller.loadMore();
      controller.clampViewport(bodyHeight);
      await controller.page(1, bodyHeight);
      expect(controller.getSnapshot().selected).toBe(1);
      await controller.page(1, bodyHeight);
      expect(controller.getSnapshot().selected).toBe(2);
      await controller.halfPage(1, bodyHeight);
      expect(controller.getSnapshot().selected).toBe(3);
      await controller.page(-1, bodyHeight);
      expect(controller.getSnapshot().selected).toBe(2);
      // The entry declines the scroll; the wheel then scrolls the view and never the selection.
      expect(controller.scrollEntry(3, bodyHeight)).toBe(false);
      expect(controller.scrollEntry(-3, bodyHeight)).toBe(false);
      expect(controller.getSnapshot().entryScroll).toBe(0);
      controller.scrollView(3, bodyHeight);
      controller.scrollView(3, bodyHeight);
      expect(controller.getSnapshot().selected).toBe(2);
      if (bodyHeight === 2) expect(controller.getSnapshot().detachedView).not.toBeNull();
      controller.scrollView(-3, bodyHeight);
      expect(controller.getSnapshot().selected).toBe(2);
      await controller.close();
    }
  });

  test("the wheel scrolls without moving the selection, loads more and stops at both ends", async () => {
    const subjects = Array.from({ length: 12 }, (_, index) => `c${String(index).padStart(2, "0")}`);
    const { runtime } = createTestRuntime(subjects);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.loadMore();
    controller.clampViewport(6);
    const loaded = controller.getSnapshot().rows.length;
    let moves = 0;
    while (controller.scrollView(3, 6)) {
      moves += 1;
      await Bun.sleep(0);
      expect(controller.getSnapshot().selected).toBe(0);
      expect(moves).toBeLessThan(40);
    }
    // The view passed the first loaded page and stopped at the end of history.
    expect(controller.getSnapshot().historyDone).toBe(true);
    expect(controller.getSnapshot().rows.length).toBeGreaterThan(loaded);
    const atEnd = controller.planViewport(6);
    expect(atEnd.entries.at(-1)?.index).toBe(subjects.length - 1);
    expect(atEnd.usedHeight).toBe(6);
    const endSnapshot = controller.getSnapshot();
    expect(controller.scrollView(3, 6)).toBe(false);
    expect(controller.getSnapshot()).toBe(endSnapshot);
    while (controller.scrollView(-3, 6)) expect(controller.getSnapshot().selected).toBe(0);
    expect(controller.planViewport(6)).toMatchObject({ top: 0, topClip: 0 });
    expect(controller.getSnapshot().selected).toBe(0);
    // An arrow moves from where the selection is and brings it back into view.
    for (let turn = 0; turn < 4; turn += 1) controller.scrollView(3, 6);
    expect(controller.planViewport(6).selectedRowOffset).toBeNull();
    await controller.move(1, 6);
    expect(controller.getSnapshot()).toMatchObject({ selected: 1, detachedView: null });
    expect(controller.planViewport(6).selectedRowOffset).not.toBeNull();
    await controller.close();
  });

  test("a scrolled view keeps its top revision through refresh and resize, and follows the selection when that revision is gone", async () => {
    const subjects = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const { runtime, setHistory } = createTestRuntime(subjects);
    const controller = new LogController(runtime);
    for (let page = 0; page < 4; page += 1) await controller.loadMore();
    controller.clampViewport(6);
    controller.scrollView(3, 6);
    controller.scrollView(3, 6);
    const scrolled = controller.getSnapshot().detachedView!;
    expect(scrolled.revisionId).not.toBe("a");
    expect(await controller.refresh()).toBe(true);
    expect(controller.getSnapshot().detachedView).toEqual(scrolled);
    expect(controller.getSnapshot().selected).toBe(0);
    // A taller body keeps the view on its revision where it fits, and never leaves rows empty.
    for (let turn = 0; turn < 40; turn += 1) {
      if (!controller.scrollView(3, 6) && controller.getSnapshot().historyDone) break;
      await Bun.sleep(0);
    }
    controller.clampViewport(12);
    const resized = controller.planViewport(12);
    expect(resized.usedHeight).toBe(12);
    expect(controller.getSnapshot().detachedView?.revisionId).toBe(
      controller.getSnapshot().rows[resized.top]!.commit.revisionId,
    );
    const top = controller.getSnapshot().detachedView!.revisionId;
    setHistory(subjects.filter((subject) => subject !== top));
    expect(await controller.refresh()).toBe(true);
    expect(controller.getSnapshot().detachedView).toBeNull();
    expect(controller.planViewport(12).selectedRowOffset).not.toBeNull();
    await controller.close();
  });

  test.each(["last page", "failed page"] as const)(
    "a scrolled view holds still when the %s ends loading",
    async (ending) => {
      const subjects = Array.from({ length: 24 }, (_, index) => `r${index}`);
      const { runtime } = createTestRuntime(subjects, [], 12);
      const source = runtime.source;
      const read = source.read.bind(source);
      let reads = 0;
      source.read = async (options) => {
        reads += 1;
        if (ending === "failed page" && reads === 2) throw new Error("Disk read failure.");
        return read(options);
      };
      const controller = new LogController(runtime);
      await controller.loadMore();
      controller.clampViewport(6);
      controller.scrollView(3, 6);
      controller.scrollView(3, 6);
      const before = controller.getSnapshot();
      const lines = controller.planViewport(6);
      expect(before.detachedView).not.toBeNull();
      expect(before.historyDone).toBe(false);
      await controller.loadMore();
      const after = controller.getSnapshot();
      expect(after.historyDone).toBe(true);
      expect(after.rows).toHaveLength(ending === "last page" ? 24 : 12);
      expect(after).toMatchObject({
        detachedView: before.detachedView,
        top: before.top,
        selected: 0,
      });
      expect(controller.planViewport(6)).toMatchObject({
        top: lines.top,
        topClip: lines.topClip,
        usedHeight: 6,
      });
      await controller.close();
    },
  );

  test("a wheel turn that moves the view reports user navigation once, and one at a bound reports nothing", async () => {
    const { runtime } = createTestRuntime(["a", "b", "c", "d", "e", "f", "g", "h"]);
    const controller = new LogController(runtime);
    for (let page = 0; page < 4; page += 1) await controller.loadMore();
    controller.clampViewport(6);
    let reports = 0;
    controller.userNavigationListener = () => {
      reports += 1;
    };
    // At the top, a turn up scrolls nothing.
    expect(controller.scrollView(-3, 6)).toBe(false);
    expect(reports).toBe(0);
    let moved = 0;
    for (let turn = 0; turn < 40; turn += 1) {
      if (!controller.scrollView(3, 6)) break;
      moved += 1;
      expect(reports).toBe(moved);
    }
    expect(moved).toBeGreaterThan(0);
    expect(controller.getSnapshot().historyDone).toBe(true);
    // At the bottom, more turns down scroll nothing and report nothing.
    expect(controller.scrollView(3, 6)).toBe(false);
    expect(controller.scrollView(3, 6)).toBe(false);
    expect(reports).toBe(moved);
    await controller.close();
  });

  test("a refresh keeps a scrolled view whose top revision was rewritten, without reading every page", async () => {
    const entry = (name: string, revisionId = name) => ({
      revisionId,
      logicalId: `change-${name}`,
    });
    const names = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"];
    const { runtime, setHistory } = createTestRuntime(names.map((name) => entry(name)));
    const reopen = runtime.reopenSource.bind(runtime);
    let reads = 0;
    runtime.reopenSource = async (signal) => {
      const source = await reopen(signal);
      const read = source.read.bind(source);
      return { ...source, read: (options) => ((reads += 1), read(options)) };
    };
    const controller = new LogController(runtime);
    for (let page = 0; page < 2; page += 1) await controller.loadMore();
    controller.clampViewport(6);
    controller.scrollView(3, 6);
    controller.scrollView(3, 6);
    const scrolled = controller.getSnapshot().detachedView!;
    const top = names.find((name) => name === scrolled.revisionId)!;
    expect(top).not.toBe("a");
    expect(scrolled.logicalId).toBe(`change-${top}`);
    // A describe rewrites the top revision: a new commit ID under the same change ID.
    setHistory(
      names.map((name) => (name === top ? entry(name, `${name}-rewritten`) : entry(name))),
    );
    expect(await controller.refresh()).toBe(true);
    expect(controller.getSnapshot().detachedView).toEqual({
      revisionId: `${top}-rewritten`,
      logicalId: `change-${top}`,
      offset: scrolled.offset,
    });
    expect(controller.getSnapshot().rows[controller.getSnapshot().top]!.commit.revisionId).toBe(
      `${top}-rewritten`,
    );
    // Its change ID was on an early page, so the refresh stopped there.
    expect(controller.getSnapshot().historyDone).toBe(false);
    expect(reads).toBeLessThan(names.length / 2);
    await controller.close();
  });

  test("preserves rapid navigation targets while bounded continuation is loading", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three", "four"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await Promise.all([controller.move(1, 1), controller.move(1, 1), controller.move(1, 1)]);
    expect(controller.getSnapshot().selected).toBe(3);
    await controller.close();
  });

  test("extends, shrinks, reverses, and collapses an inclusive range", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three", "four"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.move(1, 1);
    await Promise.all([
      controller.move(1, 1, { extend: true }),
      controller.move(1, 1, { extend: true }),
    ]);
    expect(controller.getSelection()).toMatchObject({
      newestIndex: 1,
      oldestIndex: 3,
      count: 3,
    });
    await controller.move(-2, 1, { extend: true });
    expect(controller.getSelection()?.count).toBe(1);
    await controller.move(-1, 1, { extend: true });
    expect(controller.getSelection()).toMatchObject({ newestIndex: 0, oldestIndex: 1, count: 2 });
    expect(controller.getSelection()?.focus.commit.revisionId).toBe("one");
    await controller.move(1, 1);
    expect(controller.getSnapshot().selectionAnchor).toBeNull();
    expect(controller.getSelection()?.count).toBe(1);
    await controller.close();
  });

  test("keeps visual selection active while plain movement extends and reverses a range", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three", "four"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.move(1, 1);

    controller.beginVisualSelection();
    expect(controller.getSnapshot()).toMatchObject({
      selected: 1,
      selectionAnchor: 1,
      visualSelectionActive: true,
    });
    await controller.move(2, 1, { extend: controller.getSnapshot().visualSelectionActive });
    expect(controller.getSelection()).toMatchObject({ newestIndex: 1, oldestIndex: 3, count: 3 });
    await controller.move(-2, 1, { extend: controller.getSnapshot().visualSelectionActive });
    expect(controller.getSnapshot()).toMatchObject({
      selected: 1,
      selectionAnchor: 1,
      visualSelectionActive: true,
    });
    await controller.move(-1, 1, { extend: controller.getSnapshot().visualSelectionActive });
    expect(controller.getSelection()).toMatchObject({ newestIndex: 0, oldestIndex: 1, count: 2 });
    expect(controller.clearSelection()).toBeTrue();
    expect(controller.getSnapshot()).toMatchObject({
      selected: 0,
      selectionAnchor: null,
      visualSelectionActive: false,
    });
    await controller.close();
  });

  test("rejects ranges when traversal options can hide or interleave commits", async () => {
    for (const input of [{ grep: "matching" }, { all: true }]) {
      const { runtime } = createTestRuntime(["one", "two", "three"]);
      runtime.input = { ...runtime.input, ...input };
      const controller = new LogController(runtime);
      await controller.loadMore();
      controller.beginVisualSelection();
      await controller.move(1, 1, { extend: true });

      expect(controller.getSnapshot().visualSelectionActive).toBeFalse();
      expect(controller.getSelection()?.count).toBe(1);
      expect(controller.getSnapshot().notice).toBe(
        "Multi-commit selection is unavailable when history traversal can hide or interleave commits.",
      );
      await controller.close();
    }
  });

  test("Escape-style clearing wins over a deferred visual selection move", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three"]);
    const originalRead = runtime.source.read.bind(runtime.source);
    let readCount = 0;
    let release!: () => void;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.source.read = async (options) => {
      readCount += 1;
      if (readCount === 2) await deferred;
      return originalRead(options);
    };
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.select(1, 1);
    controller.beginVisualSelection();
    const pendingMove = controller.move(1, 1, { extend: true });

    expect(controller.clearSelection()).toBeTrue();
    release();
    await pendingMove;

    expect(controller.getSnapshot()).toMatchObject({
      selected: 1,
      selectionAnchor: null,
      visualSelectionActive: false,
    });
    await controller.close();
  });

  test("settles deferred navigation and prevents stale selection overwrite", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three"]);
    const originalRead = runtime.source.read.bind(runtime.source);
    let readCount = 0;
    let release!: () => void;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.source.read = async (options) => {
      readCount += 1;
      if (readCount === 2) await deferred;
      return originalRead(options);
    };
    const controller = new LogController(runtime);
    await controller.loadMore();
    const staleExtension = controller.move(2, 1, { extend: true });
    const latestSelection = controller.select(0, 1);
    release();
    await Promise.all([staleExtension, latestSelection, controller.settleNavigation()]);
    expect(controller.getSnapshot()).toMatchObject({ selected: 0, selectionAnchor: null });
    await controller.close();
  });

  test("refresh reconciles both range endpoints by immutable revision id", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three", "four"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.move(2, 2, { extend: true });
    expect(controller.getSelection()?.count).toBe(3);
    await controller.refresh();
    expect(controller.getSelection()?.newest.commit.revisionId).toBe("one");
    expect(controller.getSelection()?.oldest.commit.revisionId).toBe("three");
    expect(controller.getSelection()?.count).toBe(3);
    await controller.close();
  });

  test("refresh restores a rewritten revision through its unique logical id", async () => {
    const { runtime, setHistory } = createTestRuntime([
      { revisionId: "old-head", logicalId: "head", subject: "head" },
      { revisionId: "old-selected", logicalId: "change", subject: "selected" },
    ]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.select(1, 5);

    setHistory([
      { revisionId: "new-head", logicalId: "head", subject: "head" },
      { revisionId: "new-selected", logicalId: "change", subject: "selected" },
    ]);
    await controller.refresh();

    expect(
      controller.getSnapshot().rows[controller.getSnapshot().selected]?.commit.revisionId,
    ).toBe("new-selected");
    expect(controller.getSnapshot().notice).toBe("History refreshed.");
    await controller.close();
  });

  test("refresh announces fallback to a surviving range anchor", async () => {
    const { runtime, setHistory } = createTestRuntime([
      { revisionId: "anchor", logicalId: "anchor", subject: "anchor" },
      { revisionId: "selected", logicalId: "selected", subject: "selected" },
    ]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.select(0, 5);
    controller.beginVisualSelection();
    await controller.move(1, 5, { extend: true });

    setHistory([{ revisionId: "anchor-rewritten", logicalId: "anchor", subject: "anchor" }]);
    await controller.refresh();

    expect(
      controller.getSnapshot().rows[controller.getSnapshot().selected]?.commit.revisionId,
    ).toBe("anchor-rewritten");
    expect(controller.getSnapshot()).toMatchObject({
      selectionAnchor: null,
      visualSelectionActive: false,
      notice: "Couldn’t uniquely identify selected change; moved to range anchor.",
    });
    await controller.close();
  });

  test("refresh says so when only one end of a selected range is left", async () => {
    const { runtime, setHistory } = createTestRuntime([
      { revisionId: "anchor", logicalId: "anchor", subject: "anchor" },
      { revisionId: "selected", logicalId: "selected", subject: "selected" },
      { revisionId: "base", logicalId: "base", subject: "base" },
    ]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.loadMore();
    await controller.select(0, 5);
    controller.beginVisualSelection();
    await controller.move(1, 5, { extend: true });

    setHistory([
      { revisionId: "selected-rewritten", logicalId: "selected", subject: "selected" },
      { revisionId: "base", logicalId: "base", subject: "base" },
    ]);
    // Also for a refresh that keeps its successes to itself.
    await controller.refresh(undefined, undefined, "problems-only");
    const { rows, selected, selectionAnchor, notice } = controller.getSnapshot();
    expect(rows[selected]?.commit.revisionId).toBe("selected-rewritten");
    expect(selectionAnchor).toBeNull();
    expect(notice).toBe("Couldn’t keep the selected range; kept only the selected change.");
    await controller.close();
  });

  for (const [name, logicalId, expectedReads] of [
    ["stops at a parent of a vanished selection", undefined, 1],
    ["reads on for a logical id that could still come", "change", 4],
  ] as const)
    test(`refresh ${name}`, async () => {
      const commits = Array.from({ length: 400 }, (_, index) => ({
        revisionId: `r${index}`,
        ...(logicalId && index === 3 ? { logicalId } : {}),
      }));
      const { runtime, setHistory } = createTestRuntime(commits, [], 100);
      const controller = new LogController(runtime);
      await controller.loadMore();
      await controller.select(3, 5);

      let reads = 0;
      const reopenSource = runtime.reopenSource.bind(runtime);
      runtime.reopenSource = async (signal) => {
        const source = await reopenSource(signal);
        return {
          read(options) {
            reads += 1;
            return source.read(options);
          },
          close: () => source.close(),
        };
      };
      setHistory(
        commits.map((commit, index) => (index === 3 ? { revisionId: "amended" } : commit)),
      );
      expect(await controller.refresh()).toBe(true);
      expect(reads).toBe(expectedReads);
      expect(controller.getSnapshot().notice).toContain("moved to newest change");
      await controller.close();
    });

  test("a refresh hands its error to the caller that asked for it", async () => {
    const { runtime } = createTestRuntime();
    const controller = new LogController(runtime);
    await controller.loadMore();
    expect(controller.acceptedRefreshes()).toBe(0);
    await controller.refresh();
    expect(controller.acceptedRefreshes()).toBe(1);
    runtime.reopenSource = async () => {
      throw new Error("no such bookmark");
    };
    const failures: unknown[] = [];
    const onFailure = (error: unknown) => failures.push(error);
    await controller.refreshAfterMutation(() => true, [], undefined, "all", undefined, onFailure);
    expect(failures).toMatchObject([{ message: "no such bookmark" }]);
    expect(controller.getSnapshot().notice).not.toContain("bookmark");
    await controller.refresh();
    expect(controller.getSnapshot().notice).toBe("no such bookmark");
    expect(controller.acceptedRefreshes()).toBe(1);
    await controller.close();
  });

  test("an empty history keeps saying so, whatever was refreshed or announced", async () => {
    const lifetime = process.env.HUNK_TEST_HISTORY_NOTICE_MS;
    process.env.HUNK_TEST_HISTORY_NOTICE_MS = "5";
    const { runtime } = createTestRuntime([]);
    const controller = new LogController(runtime);
    const notice = () => controller.getSnapshot().notice;
    try {
      await controller.loadMore();
      expect(notice()).toBe("No commits found.");
      for (const policy of ["problems-only", "all"] as const) {
        await controller.refresh(undefined, undefined, policy);
        expect(notice(), policy).toBe("No commits found.");
      }
      controller.setNotice("Copied");
      expect(notice()).toBe("Copied");
      await Bun.sleep(30);
      expect(notice()).toBe("No commits found.");
    } finally {
      if (lifetime === undefined) delete process.env.HUNK_TEST_HISTORY_NOTICE_MS;
      else process.env.HUNK_TEST_HISTORY_NOTICE_MS = lifetime;
      await controller.close();
    }
  });

  test("closing tells its listeners before it touches a source", async () => {
    const { runtime, closeCount } = createTestRuntime();
    const controller = new LogController(runtime);
    const seen: string[] = [];
    controller.onBeforeClose(() => seen.push(`closed ${closeCount()}`));
    controller.onBeforeClose(() => seen.push("taken back"))();
    await controller.close();
    expect(seen).toEqual(["closed 0"]);
    expect(closeCount()).toBe(1);
  });

  test("refresh refuses an ambiguous logical id and announces newest-row fallback", async () => {
    const { runtime, setHistory } = createTestRuntime([
      { revisionId: "old-head", logicalId: "head", subject: "head" },
      { revisionId: "old-selected", logicalId: "change", subject: "selected" },
    ]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.select(1, 5);

    setHistory([
      { revisionId: "new-head", logicalId: "head", subject: "head" },
      { revisionId: "split-a", logicalId: "change", subject: "split a" },
      { revisionId: "middle", logicalId: "middle", subject: "middle" },
      { revisionId: "split-b", logicalId: "change", subject: "split b" },
    ]);
    await controller.refresh();

    expect(
      controller.getSnapshot().rows[controller.getSnapshot().selected]?.commit.revisionId,
    ).toBe("new-head");
    expect(controller.getSnapshot().notice).toBe(
      "Couldn’t uniquely identify selected change; moved to newest change.",
    );
    await controller.close();
  });

  test("entering visual selection during refresh preserves the new mode", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three"]);
    const reopenSource = runtime.reopenSource.bind(runtime);
    let release!: () => void;
    let markStarted!: () => void;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    runtime.reopenSource = async (signal) => {
      markStarted();
      await deferred;
      return reopenSource(signal);
    };
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.move(1, 2);

    const refresh = controller.refresh();
    await started;
    controller.beginVisualSelection();
    release();
    await refresh;

    expect(controller.getSnapshot()).toMatchObject({
      selected: 1,
      selectionAnchor: 1,
      visualSelectionActive: true,
    });
    await controller.close();
  });

  test("problems-only recovery refresh adds nothing, and an empty history still says that it is", async () => {
    for (const entries of [["one", "two"], []]) {
      const { runtime, setHistory } = createTestRuntime(entries);
      const controller = new LogController(runtime);
      await controller.loadMore();
      setHistory(entries);
      expect(
        await controller.refreshAfterMutation(() => true, [], undefined, "problems-only"),
      ).toBe(true);
      expect(controller.getSnapshot().notice).toBe(entries.length ? "" : "No commits found.");
      await controller.close();
    }
  });

  test("a refresh that keeps the notice line leaves an unread notice, and no stale one", async () => {
    const { runtime, setHistory } = createTestRuntime([]);
    const controller = new LogController(runtime);
    const refresh = () => controller.refreshAfterMutation(() => true, [], undefined, "keep-notice");
    await controller.loadMore();
    expect(controller.getSnapshot().notice).toBe("No commits found.");
    setHistory(["one"]);
    await refresh();
    expect(controller.getSnapshot().notice).toBe("");
    controller.setNotice("Selected newest; previous not loaded.");
    await refresh();
    expect(controller.getSnapshot().notice).toBe("Selected newest; previous not loaded.");
    // What the user must know now wins over what was there.
    setHistory(["another"]);
    await refresh();
    expect(controller.getSnapshot().notice).toContain("Couldn’t uniquely identify");
    await controller.close();
  });

  test("a refresh that keeps the notice line drops the parts that new rows make untrue", async () => {
    const { runtime, setHistory } = createTestRuntime([]);
    runtime.notices = ["Ignored history_view: use a view."];
    const controller = new LogController(runtime);
    const refresh = () => controller.refreshAfterMutation(() => true, [], undefined, "keep-notice");
    await controller.loadMore();
    const both = "Ignored history_view: use a view. • No commits found.";
    expect(controller.getSnapshot().notice).toBe(both);
    await refresh();
    expect(controller.getSnapshot().notice).toBe(both);
    setHistory(["one"]);
    await refresh();
    expect(controller.getSnapshot().notice).toBe("Ignored history_view: use a view.");
    await controller.close();

    const failing = createTestRuntime(["one"]);
    failing.runtime.source.read = async () => {
      throw new Error("transient lock error");
    };
    const second = new LogController(failing.runtime);
    await second.loadMore();
    expect(second.getSnapshot().notice).toBe("transient lock error");
    // Nobody knows whether this history is empty, so nothing may say so later.
    second.setNotice("Copied.");
    second.setNotice("");
    expect(second.getSnapshot()).toMatchObject({ rows: [], historyDone: true, notice: "" });
    await second.refreshAfterMutation(() => true, [], undefined, "keep-notice");
    expect(second.getSnapshot()).toMatchObject({ notice: "", historyDone: true });
    expect(second.getSnapshot().rows).toHaveLength(1);
    await second.close();
  });

  test("problems-only recovery refresh preserves actual errors and selection uncertainty", async () => {
    const { runtime, setHistory } = createTestRuntime(["one", "two"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    setHistory(["replacement"]);
    expect(await controller.refreshAfterMutation(() => true, [], undefined, "problems-only")).toBe(
      true,
    );
    expect(controller.getSnapshot().notice).toContain("Couldn’t uniquely identify selected change");
    runtime.reopenSource = async () => {
      throw new Error("history unreadable");
    };
    expect(await controller.refreshAfterMutation(() => true, [], undefined, "problems-only")).toBe(
      false,
    );
    expect(controller.getSnapshot().notice).toContain("history unreadable");
    await controller.close();
  });

  test("a refresh after a mutation reads again when a refresh was already in flight", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three"]);
    const reopenSource = runtime.reopenSource.bind(runtime);
    let reads = 0;
    let release!: () => void;
    let markStarted!: () => void;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    runtime.reopenSource = async (signal) => {
      reads += 1;
      markStarted();
      if (reads === 1) await deferred;
      return reopenSource(signal);
    };
    const controller = new LogController(runtime);
    await controller.loadMore();

    const inFlight = controller.refresh();
    await started;
    // A plain refresh joins the read in flight; the mutation's refresh must begin a new one.
    const joined = controller.refresh();
    const afterMutation = controller.refreshAfterMutation();
    release();
    await Promise.all([inFlight, joined, afterMutation]);

    expect(reads).toBe(2);
    await controller.close();
  });

  test("a refresh by hand records the working copy first, and starts after a read in flight", async () => {
    const { runtime } = createTestRuntime(["one", "two"]);
    const reopenSource = runtime.reopenSource.bind(runtime);
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const { promise: started, resolve: markStarted } = Promise.withResolvers<void>();
    const steps: string[] = [];
    runtime.recordWorkingCopy = async () => {
      steps.push("record");
    };
    runtime.reopenSource = async (signal) => {
      steps.push("read");
      if (steps.length === 1) {
        markStarted();
        await held;
      }
      return reopenSource(signal);
    };
    const controller = new LogController(runtime);
    await controller.loadMore();

    // An automatic refresh reads only. Ctrl+R during it can't join it, and a held key adds nothing.
    const automatic = controller.refreshAfterMutation();
    await started;
    const byHand = [controller.refreshByHand(), controller.refreshByHand()];
    release();
    expect(await Promise.all([automatic, ...byHand])).toEqual([true, true, true]);
    expect(steps).toEqual(["read", "record", "read"]);
    expect(controller.getSnapshot().notice).toBe("History refreshed.");

    expect(await controller.refreshByHand()).toBe(true);
    expect(steps.slice(3)).toEqual(["record", "read"]);
    await controller.close();
  });

  test("a refresh by hand that had to wait leaves what was opened meanwhile alone", async () => {
    const { runtime } = createTestRuntime(["one", "two"]);
    const reopenSource = runtime.reopenSource.bind(runtime);
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    let recorded = 0;
    runtime.recordWorkingCopy = async () => {
      recorded += 1;
    };
    runtime.reopenSource = async (signal) => {
      await held;
      return reopenSource(signal);
    };
    const controller = new LogController(runtime);
    await controller.loadMore();
    const automatic = controller.refreshAfterMutation();
    let previewOpen = false;
    const byHand = controller.refreshByHand(() => !previewOpen);
    previewOpen = true;
    release();
    expect(await Promise.all([automatic, byHand])).toEqual([true, false]);
    expect(recorded).toBe(0);
    await controller.close();
  });

  test("a working copy that can't be recorded doesn't keep history from refreshing", async () => {
    const { runtime } = createTestRuntime(["one", "two"]);
    runtime.recordWorkingCopy = async () => {
      throw new Error("The working copy is stale");
    };
    const controller = new LogController(runtime);
    await controller.loadMore();
    expect(await controller.refreshByHand()).toBe(true);
    expect(controller.getSnapshot().notice).toBe(
      "History refreshed without your latest edits: The working copy is stale",
    );
    expect(controller.getSnapshot().rows.length).toBeGreaterThan(0);
    await controller.close();
  });

  test("entering visual selection while refreshed rows load preserves the new mode", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three"]);
    const reopenSource = runtime.reopenSource.bind(runtime);
    let release!: () => void;
    let markStarted!: () => void;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    runtime.reopenSource = async (signal) => {
      const replacement = await reopenSource(signal);
      return {
        async read(options) {
          markStarted();
          await deferred;
          return replacement.read(options);
        },
        close: () => replacement.close(),
      };
    };
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.move(1, 2);

    const refresh = controller.refresh();
    await started;
    expect(controller.getSnapshot().rows).toHaveLength(3);
    controller.beginVisualSelection();
    release();
    await refresh;

    expect(controller.getSnapshot()).toMatchObject({
      selected: 1,
      selectionAnchor: 1,
      visualSelectionActive: true,
    });
    await controller.close();
  });

  test("visual selection entered during refresh clears when history becomes empty", async () => {
    const { runtime } = createTestRuntime(["one"]);
    let release!: () => void;
    let markStarted!: () => void;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    runtime.reopenSource = async () => ({
      async read() {
        markStarted();
        await deferred;
        return { commits: [], done: true };
      },
      async close() {},
    });
    const controller = new LogController(runtime);
    await controller.loadMore();

    const refresh = controller.refresh();
    await started;
    controller.beginVisualSelection();
    release();
    await refresh;

    expect(controller.getSnapshot()).toMatchObject({
      rows: [],
      selected: 0,
      selectionAnchor: null,
      visualSelectionActive: false,
    });
    await controller.close();
  });

  test("clearing visual selection during refresh prevents range restoration", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three"]);
    const reopenSource = runtime.reopenSource.bind(runtime);
    let release!: () => void;
    let markStarted!: () => void;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    runtime.reopenSource = async (signal) => {
      markStarted();
      await deferred;
      return reopenSource(signal);
    };
    const controller = new LogController(runtime);
    await controller.loadMore();
    controller.beginVisualSelection();
    await controller.move(1, 2, { extend: true });

    const refresh = controller.refresh();
    await started;
    expect(controller.clearSelection()).toBeTrue();
    release();
    await refresh;

    expect(controller.getSnapshot()).toMatchObject({
      selected: 1,
      selectionAnchor: null,
      visualSelectionActive: false,
    });
    await controller.close();
  });

  test("search reveals its match and refresh preserves immutable selection viewport offset", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three", "four"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.select(2, 6);
    expect(controller.getSnapshot().top).toBe(1);
    controller.setSearch("four");
    await controller.findMatch(1, 6);
    expect(controller.getSnapshot()).toMatchObject({ selected: 3, top: 2 });
    await controller.refresh();
    expect(
      controller.getSnapshot().rows[controller.getSnapshot().selected]?.commit.revisionId,
    ).toBe("four");
    expect(controller.getSnapshot().selected - controller.getSnapshot().top).toBe(1);
    await controller.close();
  });

  test("refresh preserves the selected terminal row when rewritten day groups change", async () => {
    const entries = Array.from({ length: 50 }, (_, index) => ({
      revisionId: `revision-${index}`,
      logicalId: `logical-${index}`,
      authoredAt: new Date(2026, 8, 20, 12).toISOString(),
    }));
    const { runtime, setHistory } = createTestRuntime(entries);
    const controller = new LogController(runtime);
    while (!controller.getSnapshot().historyDone) await controller.loadMore();
    await controller.select(8, 23);
    controller.clampViewport(40);
    const measure = () => {
      const snapshot = controller.getSnapshot();
      return planLogViewportGeometry({
        rows: snapshot.rows,
        selected: snapshot.selected,
        requestedTop: snapshot.top,
        bodyHeight: 40,
        groupByDay: true,
      }).selectedRowOffset;
    };
    const before = measure();
    setHistory(
      entries.map((entry, index) => ({
        ...entry,
        revisionId: `rewritten-${index}`,
        authoredAt: new Date(
          2026,
          8,
          index < 3 ? 20 : index < 7 ? index + 18 : 25,
          12,
        ).toISOString(),
      })),
    );
    expect(await controller.refresh()).toBeTrue();
    expect(controller.getSelectedRow()?.commit.revisionId).toBe("rewritten-8");
    expect(measure()).toBe(20);
    expect(Math.abs(measure()! - before!)).toBe(2);
    expect(before).toBe(18);
    expect(controller.getSnapshot().notice).toBe("History refreshed.");
    await controller.close();
  });

  test("closes a replacement cursor when quit wins a refresh race", async () => {
    let resolveReplacement!: (source: HistoryRuntime["source"]) => void;
    let replacementCloseCount = 0;
    let reopenSignal: AbortSignal | undefined;
    const { runtime } = createTestRuntime(["one"]);
    runtime.reopenSource = (signal) => {
      reopenSignal = signal;
      return new Promise((resolve) => {
        resolveReplacement = resolve;
      });
    };
    const controller = new LogController(runtime);
    await controller.loadMore();
    const refresh = controller.refresh();
    await Promise.resolve();
    const close = controller.close();
    resolveReplacement({
      async read() {
        return { commits: [], done: true };
      },
      async close() {
        replacementCloseCount += 1;
      },
    });
    await Promise.all([refresh, close]);
    expect(reopenSignal?.aborted).toBe(true);
    expect(replacementCloseCount).toBe(1);
  });

  test("closing while replacement rows load settles the pending refresh", async () => {
    const { runtime } = createTestRuntime(["one", "two"]);
    const reopenSource = runtime.reopenSource.bind(runtime);
    let release!: () => void;
    let markStarted!: () => void;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    runtime.reopenSource = async (signal) => {
      const replacement = await reopenSource(signal);
      return {
        async read(options) {
          markStarted();
          await deferred;
          return replacement.read(options);
        },
        close: () => replacement.close(),
      };
    };
    const controller = new LogController(runtime);
    await controller.loadMore();

    const refresh = controller.refresh();
    await started;
    const close = controller.close();
    release();
    await Promise.all([refresh, close]);
  });

  test("refreshes through the provider-owned cursor factory and closes once", async () => {
    const { runtime, closeCount } = createTestRuntime(["first"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.refresh();
    expect(controller.getSnapshot().rows).toHaveLength(1);
    await controller.close();
    await controller.close();
    expect(closeCount()).toBe(1);
  });

  test("stages deep selection pages before publishing the replacement", async () => {
    const entries = ["one", "two", "three", "four", "five"];
    const { runtime, setHistory } = createTestRuntime(entries);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.loadMore();
    await controller.loadMore();
    await controller.select(4, 3);
    const originalRows = controller.getSnapshot().rows;
    setHistory(["new-head", "new-two", "new-three", "new-four", "five"]);

    const reopenSource = runtime.reopenSource.bind(runtime);
    let release!: () => void;
    let markSecondRead!: () => void;
    const secondReadStarted = new Promise<void>((resolve) => {
      markSecondRead = resolve;
    });
    const secondReadGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.reopenSource = async (signal) => {
      const source = await reopenSource(signal);
      let reads = 0;
      return {
        async read(options) {
          reads += 1;
          if (reads === 2) {
            markSecondRead();
            await secondReadGate;
          }
          return source.read(options);
        },
        close: () => source.close(),
      };
    };

    const refreshing = controller.refresh();
    await secondReadStarted;
    expect(controller.getSnapshot().rows).toEqual(originalRows);
    release();
    expect(await refreshing).toBeTrue();
    expect(controller.getSnapshot().rows.map((row) => row.commit.revisionId)).toEqual([
      "new-head",
      "new-two",
      "new-three",
      "new-four",
      "five",
    ]);
    expect(
      controller.getSnapshot().rows[controller.getSnapshot().selected]?.commit.revisionId,
    ).toBe("five");
    await controller.close();
  });

  test("defers when an interaction starts during deep selection staging", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three", "four", "five"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.loadMore();
    await controller.loadMore();
    await controller.select(4, 3);
    const originalRows = controller.getSnapshot().rows;
    const originalSource = runtime.source;
    const reopenSource = runtime.reopenSource.bind(runtime);
    let release!: () => void;
    let markSecondRead!: () => void;
    const secondReadStarted = new Promise<void>((resolve) => {
      markSecondRead = resolve;
    });
    const secondReadGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.reopenSource = async (signal) => {
      const source = await reopenSource(signal);
      let reads = 0;
      return {
        async read(options) {
          reads += 1;
          if (reads === 2) {
            markSecondRead();
            await secondReadGate;
          }
          return source.read(options);
        },
        close: () => source.close(),
      };
    };
    let interactionActive = false;

    const refreshing = controller.refresh(() => !interactionActive);
    await secondReadStarted;
    interactionActive = true;
    release();

    expect(await refreshing).toBeFalse();
    expect(controller.getSnapshot().rows).toEqual(originalRows);
    expect(runtime.source).toBe(originalSource);
    await controller.close();
  });

  test("keeps the previous source and rows when a later staged page fails", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three", "four", "five"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.loadMore();
    await controller.loadMore();
    await controller.select(4, 3);
    const originalRows = controller.getSnapshot().rows;
    const originalSource = runtime.source;
    const reopenSource = runtime.reopenSource.bind(runtime);
    runtime.reopenSource = async (signal) => {
      const source = await reopenSource(signal);
      let reads = 0;
      return {
        async read(options) {
          reads += 1;
          if (reads === 2) throw new Error("second replacement page failed");
          return source.read(options);
        },
        close: () => source.close(),
      };
    };

    expect(await controller.refresh()).toBeFalse();
    expect(controller.getSnapshot().rows).toEqual(originalRows);
    expect(controller.getSnapshot().notice).toBe("second replacement page failed");
    expect(runtime.source).toBe(originalSource);
    await controller.close();
  });

  test("clears a canceled page indicator when replacement refresh fails", async () => {
    const { runtime } = createTestRuntime(["one", "two", "three", "four"]);
    const originalSource = runtime.source;
    let release!: () => void;
    let markStarted!: () => void;
    let reads = 0;
    const readStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const readGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.source = {
      async read(options) {
        reads += 1;
        if (reads === 2) {
          markStarted();
          await readGate;
        }
        return originalSource.read(options);
      },
      close: () => originalSource.close(),
    };
    runtime.reopenSource = async () => {
      throw new Error("replacement unavailable");
    };
    const controller = new LogController(runtime);
    await controller.loadMore();

    const loading = controller.loadMore();
    await readStarted;
    const refreshing = controller.refresh();
    release();
    await Promise.all([loading, refreshing]);

    expect(controller.getSnapshot()).toMatchObject({
      loading: false,
      notice: "replacement unavailable",
    });
    await controller.close();
  });

  test("keeps the current rows and source when a replacement page fails", async () => {
    const { runtime } = createTestRuntime(["first", "second"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    const previousSource = controller.getSnapshot().rows;
    runtime.reopenSource = async () => ({
      async read() {
        throw new Error("replacement read failed");
      },
      async close() {},
    });

    expect(await controller.refresh()).toBeFalse();
    expect(controller.getSnapshot().rows).toEqual(previousSource);
    expect(controller.getSnapshot().notice).toBe("replacement read failed");
    await controller.close();
  });

  test("does not apply a replacement when an interaction starts during its read", async () => {
    const { runtime } = createTestRuntime(["first", "second"]);
    const reopenSource = runtime.reopenSource.bind(runtime);
    let release!: () => void;
    let markStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const readGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = new LogController(runtime);
    await controller.loadMore();
    const originalRows = controller.getSnapshot().rows;
    runtime.reopenSource = async (signal) => {
      const replacement = await reopenSource(signal);
      return {
        async read(options) {
          markStarted();
          await readGate;
          return replacement.read(options);
        },
        close: () => replacement.close(),
      };
    };
    let interactionActive = false;
    const refreshing = controller.refresh(() => !interactionActive);
    await readStarted;
    interactionActive = true;
    release();

    expect(await refreshing).toBeFalse();
    expect(controller.getSnapshot().rows).toEqual(originalRows);
    await controller.close();
  });
});

/** Release deterministic source reads without relying on timer ordering. */
function createTestGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** Pause one cursor page and expose its started/close ownership to the test. */
function createTestPausedSource(source: HistoryRuntime["source"], pageNumber = 1) {
  const started = createTestGate();
  const gate = createTestGate();
  let reads = 0;
  let closes = 0;
  return {
    source: {
      async read(options: { limit: number; signal?: AbortSignal }) {
        if (++reads === pageNumber) {
          started.release();
          await gate.promise;
        }
        options.signal?.throwIfAborted();
        return source.read(options);
      },
      async close() {
        closes++;
        gate.release();
        await source.close();
      },
    },
    started: started.promise,
    release: gate.release,
    closes: () => closes,
  };
}

describe("refresh source and navigation ownership", () => {
  for (const endpoint of ["focus", "anchor"] as const) {
    test(`finds a late exact ${endpoint} after duplicate logical matches`, async () => {
      const { runtime, setHistory } = createTestRuntime([
        { revisionId: "anchor", logicalId: "A" },
        { revisionId: "focus", logicalId: "F" },
      ]);
      const controller = new LogController(runtime);
      await controller.loadMore();
      if (endpoint === "anchor") await controller.select(1, 1, { extend: true });
      const logicalId = "A";
      setHistory([
        { revisionId: "duplicate-one", logicalId },
        { revisionId: "duplicate-two", logicalId },
        { revisionId: "focus", logicalId: "F" },
        { revisionId: "anchor", logicalId: "A" },
      ]);
      expect(await controller.refresh()).toBeTrue();
      expect(controller.getSelectedRow()?.commit.revisionId).toBe(
        endpoint === "focus" ? "anchor" : "focus",
      );
      if (endpoint === "anchor")
        expect(controller.getSelection()?.oldest.commit.revisionId).toBe("anchor");
      expect(controller.getSnapshot().notice).toBe("History refreshed.");
      await controller.close();
    });
  }

  for (const failure of ["open", "first page", "later page", "guard"] as const) {
    test(`retains consumed and unread active pages after candidate ${failure} failure`, async () => {
      const { runtime } = createTestRuntime(["a", "b", "c", "d", "e", "f"]);
      const active = createTestPausedSource(runtime.source, 2);
      runtime.source = active.source;
      const reopen = runtime.reopenSource.bind(runtime);
      runtime.reopenSource = async (signal) => {
        if (failure === "open") throw new Error("replacement failed");
        const source = await reopen(signal);
        let reads = 0;
        return {
          async read(options) {
            if (++reads === (failure === "first page" ? 1 : 2) && failure !== "guard")
              throw new Error("replacement failed");
            const page = await source.read(options);
            return {
              ...page,
              commits: page.commits.map((c) => ({ ...c, revisionId: "new-" + c.revisionId })),
            };
          },
          close: () => source.close(),
        };
      };
      const controller = new LogController(runtime);
      await controller.loadMore();
      const pending = controller.loadMore();
      await active.started;
      let allowed = true;
      const refreshing = controller.refresh(() => allowed);
      if (failure === "guard") allowed = false;
      expect(await refreshing).toBeFalse();
      expect(active.closes()).toBe(0);
      expect(controller.getSnapshot()).toMatchObject({ loading: true, historyDone: false });
      active.release();
      expect(await pending).toBeTrue();
      await controller.loadMore();
      expect(controller.getSnapshot().rows.map((r) => r.commit.revisionId)).toEqual([
        "a",
        "b",
        "c",
        "d",
        "e",
        "f",
      ]);
      expect(controller.getSnapshot().historyDone).toBeTrue();
      await controller.close();
    });
  }

  for (const action of ["select", "search", "last", "rapid", "clear range"] as const) {
    test(`keeps latest ${action}, viewport and presentation using one staged candidate`, async () => {
      const { runtime, setHistory } = createTestRuntime(["a", "b", "c", "d", "e", "f"]);
      const controller = new LogController(runtime);
      await controller.last(3);
      await controller.select(1, 3);
      setHistory(["new", "a", "b", "c", "d", "e", "f"]);
      const reopen = runtime.reopenSource.bind(runtime);
      let opens = 0;
      let candidate!: ReturnType<typeof createTestPausedSource>;
      runtime.reopenSource = async (signal) => {
        opens++;
        candidate = createTestPausedSource(await reopen(signal));
        return candidate.source;
      };
      const refreshing = controller.refresh();
      const coalesced = controller.refresh();
      await Promise.resolve();
      await candidate.started;
      if (action === "search") await controller.search("f", 1, 3);
      else if (action === "last") await controller.last(3);
      else {
        if (action === "rapid") await controller.select(4, 3);
        if (action === "clear range") controller.beginVisualSelection();
        await controller.select(2, 3, { extend: action === "clear range" });
        if (action === "clear range") controller.clearSelection();
      }
      controller.togglePresentation("graph");
      controller.clampViewport(6);
      const before = controller.getSnapshot();
      const focused = controller.getSelectedRow()?.commit.revisionId;
      candidate.release();
      expect(await refreshing).toBeTrue();
      expect(await coalesced).toBeTrue();
      expect(opens).toBe(1);
      expect(controller.getSelectedRow()?.commit.revisionId).toBe(focused);
      expect(controller.getSnapshot().selected - controller.getSnapshot().top).toBe(
        before.selected - before.top,
      );
      expect(controller.getSnapshot()).toMatchObject({
        selectionAnchor: null,
        visualSelectionActive: false,
        presentation: { graph: true },
      });
      await controller.close();
    });
  }

  test("a graph switch during a refresh waits for it, and the latest of two wins", async () => {
    const { runtime, setHistory } = createTestRuntime(["a", "b"]);
    const styles: string[] = [];
    const withGraph = (source: typeof runtime.source): typeof runtime.source => ({
      ...source,
      read: (options) => source.read(options),
      close: () => source.close(),
      openGraph: async (style) => {
        styles.push(style);
        return { ...withGraph(await reopen()), graphStyle: style };
      },
    });
    const reopen = runtime.reopenSource.bind(runtime);
    runtime.source = withGraph(runtime.source);
    let candidate!: ReturnType<typeof createTestPausedSource>;
    runtime.reopenSource = async (signal) => {
      candidate = createTestPausedSource(await reopen(signal));
      return withGraph(candidate.source);
    };
    const controller = new LogController(runtime);
    await controller.loadMore();
    for (const names of [
      ["new", "a", "b"],
      ["newer", "new", "a", "b"],
    ]) {
      setHistory(names);
      const refreshing = controller.refresh();
      await Promise.resolve();
      await candidate.started;
      const first = controller.stageGraph("native");
      const second = controller.stageGraph("native");
      expect(controller.getSnapshot().graphStyle ?? "default").toBe("default");
      candidate.release();
      expect(await refreshing).toBeTrue();
      expect(await first).toBeFalse();
      expect(await second).toBeTrue();
      expect(controller.getSnapshot()).toMatchObject({ graphStyle: "native", stagingGraph: false });
      expect(controller.getSnapshot().rows[0]?.commit.revisionId).toBe(names[0]);
      await controller.stageGraph("default");
    }
    expect(styles).toEqual(["native", "default", "native", "default"]);
    await controller.close();
  });

  test("awaits latest pending row target before accepting candidate pages", async () => {
    const { runtime, setHistory } = createTestRuntime(["a", "b", "c", "d", "e", "f"]);
    const active = createTestPausedSource(runtime.source, 2);
    runtime.source = active.source;
    const controller = new LogController(runtime);
    await controller.loadMore();
    setHistory(["new", "a", "b", "c", "d", "e", "f"]);
    const reopen = runtime.reopenSource.bind(runtime);
    let candidate!: ReturnType<typeof createTestPausedSource>;
    runtime.reopenSource = async (signal) => {
      candidate = createTestPausedSource(await reopen(signal));
      return candidate.source;
    };
    const refreshing = controller.refresh();
    await Promise.resolve();
    await candidate.started;
    const navigation = controller.select(4, 3);
    await active.started;
    candidate.release();
    await Promise.resolve();
    expect(runtime.source).toBe(active.source);
    controller.clampViewport(3);
    active.release();
    await navigation;
    expect(await refreshing).toBeTrue();
    expect(controller.getSelectedRow()?.commit.revisionId).toBe("e");
    expect(controller.getSnapshot().selected).toBe(controller.getSnapshot().top);
    await controller.close();
  });

  test("ignores old read completion without clearing a replacement load", async () => {
    const { runtime, setHistory } = createTestRuntime(["a", "b", "c", "d", "e", "f"]);
    const active = createTestPausedSource(runtime.source, 2);
    runtime.source = active.source;
    const controller = new LogController(runtime);
    await controller.loadMore();
    const oldLoad = controller.loadMore();
    await active.started;
    setHistory(["new", "a", "b", "c", "d"]);
    const reopen = runtime.reopenSource.bind(runtime);
    let candidate!: ReturnType<typeof createTestPausedSource>;
    runtime.reopenSource = async (signal) => {
      candidate = createTestPausedSource(await reopen(signal), 2);
      return candidate.source;
    };
    expect(await controller.refresh()).toBeTrue();
    const newLoad = controller.loadMore();
    await candidate.started;
    active.release();
    expect(await oldLoad).toBeFalse();
    expect(controller.getSnapshot().loading).toBeTrue();
    expect(controller.getSnapshot().rows.map((r) => r.commit.revisionId)).toEqual(["new", "a"]);
    candidate.release();
    expect(await newLoad).toBeTrue();
    expect(controller.getSnapshot().rows.map((r) => r.commit.revisionId)).toEqual([
      "new",
      "a",
      "b",
      "c",
    ]);
    await controller.close();
  });

  for (const request of ["search", "last"] as const) {
    test(`new loaded selection supersedes a pending ${request}`, async () => {
      const { runtime } = createTestRuntime(["a", "b", "c", "d", "e", "f"]);
      const active = createTestPausedSource(runtime.source, 2);
      runtime.source = active.source;
      const controller = new LogController(runtime);
      await controller.loadMore();
      const stale = request === "search" ? controller.search("f") : controller.last(3);
      await active.started;
      await controller.select(0, 3);
      active.release();
      await stale;
      expect(controller.getSelectedRow()?.commit.revisionId).toBe("a");
      await controller.close();
    });
  }

  test("keeps accepted replacement when old cleanup rejects", async () => {
    const { runtime } = createTestRuntime(["a", "b"]);
    const accept = runtime.acceptSource!.bind(runtime);
    runtime.acceptSource = async (source) => {
      await accept(source);
      throw new Error("old cleanup failed");
    };
    const controller = new LogController(runtime);
    await controller.loadMore();
    expect(await controller.refresh()).toBeTrue();
    await Promise.resolve();
    expect(controller.getSnapshot().notice).toBe("old cleanup failed");
    expect(controller.getSelectedRow()?.commit.revisionId).toBe("a");
    await controller.close();
  });

  test("quit closes a blocked unaccepted candidate once without later publication", async () => {
    const { runtime } = createTestRuntime(["a", "b"]);
    const reopen = runtime.reopenSource.bind(runtime);
    let candidate!: ReturnType<typeof createTestPausedSource>;
    runtime.reopenSource = async (signal) => {
      candidate = createTestPausedSource(await reopen(signal));
      return candidate.source;
    };
    const controller = new LogController(runtime);
    await controller.loadMore();
    const refreshing = controller.refresh();
    await Promise.resolve();
    await candidate.started;
    const before = controller.getSnapshot();
    await controller.close();
    expect(await refreshing).toBeFalse();
    expect(candidate.closes()).toBe(1);
    expect(controller.getSnapshot()).toBe(before);
  });
});

for (const request of ["search", "last"] as const) {
  test(`refresh awaits a pending ${request} and resolves its latest focus`, async () => {
    const { runtime, setHistory } = createTestRuntime(["a", "b", "c", "d", "e", "f"]);
    const active = createTestPausedSource(runtime.source, 2);
    runtime.source = active.source;
    const controller = new LogController(runtime);
    await controller.loadMore();
    setHistory(["new", "a", "b", "c", "d", "e", "f"]);
    const reopen = runtime.reopenSource.bind(runtime);
    let candidate!: ReturnType<typeof createTestPausedSource>;
    runtime.reopenSource = async (signal) => {
      candidate = createTestPausedSource(await reopen(signal));
      return candidate.source;
    };
    const refreshing = controller.refresh();
    await Promise.resolve();
    await candidate.started;
    const navigation = request === "search" ? controller.search("f", 1, 6) : controller.last(6);
    await active.started;
    candidate.release();
    await Promise.resolve();
    expect(runtime.source).toBe(active.source);
    active.release();
    await navigation;
    expect(await refreshing).toBeTrue();
    expect(controller.getSelectedRow()?.commit.revisionId).toBe("f");
    expect(controller.isNavigating()).toBeFalse();
    await controller.close();
  });
}

test("an empty submitted search cancels a pending match and stays canceled through refresh", async () => {
  const { runtime } = createTestRuntime(["a", "b", "c", "d"]);
  const active = createTestPausedSource(runtime.source, 2);
  runtime.source = active.source;
  const controller = new LogController(runtime);
  await controller.loadMore();
  const stale = controller.search("d");
  await active.started;
  await controller.search("");
  expect(await controller.refresh()).toBeTrue();
  active.release();
  await stale;
  expect(controller.getSelectedRow()?.commit.revisionId).toBe("a");
  expect(controller.getSnapshot().search).toBe("");
  await controller.close();
});

for (const request of ["search", "last"] as const) {
  for (const cancellation of ["selection", "empty search", "range clear"] as const) {
    test(`ready refresh stops awaiting ${request} superseded by ${cancellation}`, async () => {
      const { runtime } = createTestRuntime(["a", "b", "c", "d"]);
      const active = createTestPausedSource(runtime.source, 2);
      runtime.source = active.source;
      const controller = new LogController(runtime);
      await controller.loadMore();
      controller.beginVisualSelection();
      const stale = request === "search" ? controller.search("d") : controller.last(3);
      await active.started;
      const settling = createTestGate();
      const settle = controller.settleNavigation.bind(controller);
      controller.settleNavigation = async () => {
        settling.release();
        await settle();
      };
      const accepted = createTestGate();
      const accept = runtime.acceptSource!.bind(runtime);
      runtime.acceptSource = async (source) => {
        await accept(source);
        accepted.release();
      };
      const refreshing = controller.refresh();
      try {
        await settling.promise;
        if (cancellation === "selection") await controller.select(0, 3);
        else if (cancellation === "empty search") await controller.search("");
        else expect(controller.clearSelection()).toBeTrue();
        expect(
          await Promise.race([accepted.promise.then(() => true), Bun.sleep(250).then(() => false)]),
        ).toBeTrue();
        expect(await refreshing).toBeTrue();
        expect(controller.getSelectedRow()?.commit.revisionId).toBe("a");
        expect(controller.isNavigating()).toBeFalse();
      } finally {
        active.release();
        await Promise.all([stale, refreshing]);
        await controller.close();
      }
    });
  }
}

test("HK-93 scope refresh keeps fallback with active pages and switches scope only at acceptance", async () => {
  const { runtime } = createTestRuntime(["first", "second", "third"]);
  runtime.source = { ...runtime.source, scope: { kind: "fallback", reason: "unavailable" } };
  const controller = new LogController(runtime);
  await controller.loadMore();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = runtime.reopenSource!;
  runtime.reopenSource = async () => {
    const source = await original();
    await waiting;
    return { ...source, scope: { kind: "bounded", boundaryRevisionId: "main" } };
  };
  const refresh = controller.refresh();
  await controller.loadMore();
  controller.setNotice("ordinary transient notice");
  expect(controller.getSnapshot().rows).toHaveLength(3);
  expect(controller.getSnapshot().scope).toEqual({ kind: "fallback", reason: "unavailable" });
  release();
  expect(await refresh).toBe(true);
  expect(controller.getSnapshot().scope).toEqual({ kind: "bounded", boundaryRevisionId: "main" });
  runtime.reopenSource = async () => {
    throw new Error("replacement failed");
  };
  expect(await controller.refresh()).toBe(false);
  expect(controller.getSnapshot().scope).toEqual({ kind: "bounded", boundaryRevisionId: "main" });
  await controller.close();
});

test("HK-93 accepts initial scope only with a valid first page, including empty EOF", async () => {
  for (const failure of [false, true]) {
    const { runtime } = createTestRuntime([]);
    runtime.source = {
      ...runtime.source,
      scope: { kind: "fallback", reason: "unavailable" },
      read: async () => {
        if (failure) throw new Error("invalid machine record");
        return { commits: [], done: true };
      },
    };
    const controller = new LogController(runtime);
    expect(controller.getSnapshot().scope).toBeUndefined();
    expect(await controller.loadMore()).toBe(!failure);
    expect(controller.getSnapshot().scope).toEqual(
      failure ? undefined : { kind: "fallback", reason: "unavailable" },
    );
    expect(controller.getSnapshot().notice).toBe(
      failure ? "invalid machine record" : "No commits found.",
    );
    await controller.close();
  }
});

test("HK-93 page and wheel scrolling reach every oversized cutoff while preserving commit selection", async () => {
  const { runtime } = createTestRuntime([]);
  const parents = Array.from({ length: 22 }, (_, index) => `hidden-${index}`);
  runtime.source = {
    read: async () => ({
      commits: [
        {
          revisionId: "cut",
          displayId: "cut",
          parentRevisionIds: parents,
          graphCutoffParentRevisionIds: parents,
          subject: "cut",
          authorName: "Test",
          authoredAt: "2026-01-01",
          decorations: [],
        },
      ],
      done: true,
    }),
    async close() {},
  };
  const controller = new LogController(runtime);
  await controller.loadMore();
  controller.clampViewport(20);
  await controller.page(1, 20);
  expect(controller.getSnapshot().selected).toBe(0);
  expect(controller.getSnapshot().entryScroll).toBe(4);
  expect(controller.scrollEntry(-3, 20)).toBe(true);
  expect(controller.getSnapshot().entryScroll).toBe(1);
  await controller.page(-1, 20);
  expect(controller.getSnapshot().entryScroll).toBe(0);
  // The wheel reaches the same cutoff through `scrollView`, stops at both ends, and keeps the
  // selection; one in-entry scroll owns the oversized entry, so no detached view appears.
  expect(controller.scrollView(3, 20)).toBe(true);
  expect(controller.scrollView(3, 20)).toBe(true);
  expect(controller.getSnapshot().entryScroll).toBe(4);
  expect(controller.scrollView(3, 20)).toBe(false);
  expect(controller.getSnapshot()).toMatchObject({ entryScroll: 4, selected: 0 });
  expect(controller.getSnapshot().detachedView ?? null).toBeNull();
  expect(controller.scrollView(-3, 20)).toBe(true);
  expect(controller.scrollView(-3, 20)).toBe(true);
  expect(controller.scrollView(-3, 20)).toBe(false);
  expect(controller.getSnapshot()).toMatchObject({ entryScroll: 0, selected: 0 });
  controller.clampViewport(30);
  expect(controller.getSnapshot().entryScroll).toBe(0);
  await controller.close();
});

test("hk-105 a scrolled view that reaches the selected oversized entry hands its rows to the entry's scroll", async () => {
  const { runtime } = createTestRuntime([]);
  runtime.source = {
    read: async () => ({
      commits: [
        {
          revisionId: "top",
          displayId: "top",
          parentRevisionIds: [],
          subject: "top",
          authorName: "Test",
          authoredAt: "2026-01-01",
          decorations: [],
        },
        createTestCutoffCommit("cut"),
      ],
      done: true,
    }),
    async close() {},
  };
  const controller = new LogController(runtime);
  await controller.loadMore();
  controller.clampViewport(20);
  await controller.select(1, 20);
  // Scroll above the oversized selection into the row before it: the view detaches.
  expect(controller.scrollView(-3, 20)).toBe(true);
  expect(controller.getSnapshot().detachedView?.revisionId).toBe("top");
  // Scrolling back reaches the selected entry: one in-entry scroll owns it from there.
  expect(controller.scrollView(3, 20)).toBe(true);
  expect(controller.scrollView(3, 20)).toBe(true);
  expect(controller.getSnapshot()).toMatchObject({ detachedView: null, selected: 1 });
  expect(controller.getSnapshot().entryScroll).toBeGreaterThan(0);
  await controller.close();
});

test("a wheel turn over a tall row leaves a jump that is still loading alone", async () => {
  const { runtime } = createTestRuntime([]);
  const release = Promise.withResolvers<void>();
  let reads = 0;
  runtime.source = {
    read: async () => {
      reads += 1;
      if (reads === 1) return { commits: [createTestCutoffCommit("tall")], done: false };
      await release.promise;
      return { commits: [createTestCutoffCommit("target")], done: true };
    },
    async close() {},
  };
  const controller = new LogController(runtime);
  await controller.loadMore();
  controller.clampViewport(10);
  const jump = controller.move(1, 10);
  expect(controller.hasPendingNavigation()).toBe(true);
  expect(controller.scrollView(3, 10)).toBe(true);
  expect(controller.getSnapshot().entryScroll).toBe(3);
  // The jump is still on its way, so an operation still waits for the row it lands on.
  expect(controller.hasPendingNavigation()).toBe(true);
  release.resolve();
  await jump;
  expect(controller.getSelectedRow()?.commit.revisionId).toBe("target");
  // The row it lands on shows from its first line, not scrolled like the row before it.
  expect(controller.getSnapshot()).toMatchObject({ entryScroll: 0, detachedView: null });

  // An operation's result on this same tall row shows its first line again too.
  controller.scrollView(3, 10);
  expect(controller.getSnapshot().entryScroll).toBe(3);
  expect(controller.highlightLoadedRevision("target")).toBe(true);
  expect(controller.getSnapshot().entryScroll).toBe(0);
  await controller.close();
});

describe("a scrolled view", () => {
  const names = Array.from({ length: 12 }, (_, index) => `r${index}`);
  const entry = (name: string, fields: Partial<Exclude<TestHistoryEntry, string>> = {}) => ({
    revisionId: name,
    logicalId: `change-${name}`,
    ...fields,
  });

  /** Load `pages` pages and scroll until `top` is the view's top revision. */
  async function scrolledTest(
    entries: TestHistoryEntry[],
    top: string,
    { pages = 6, pageSize = 2 } = {},
  ) {
    const { runtime, setHistory } = createTestRuntime(entries, [], pageSize);
    const controller = new LogController(runtime);
    for (let page = 0; page < pages; page += 1) await controller.loadMore();
    controller.clampViewport(6);
    for (let turn = 0; turn < 60; turn += 1) {
      if (controller.getSnapshot().detachedView?.revisionId === top) break;
      controller.scrollView(1, 6);
    }
    expect(controller.getSnapshot().detachedView?.revisionId).toBe(top);
    return { controller, setHistory };
  }

  test("survives a window too short to show a row", async () => {
    const { controller } = await scrolledTest(names, "r4");
    const scrolled = controller.getSnapshot().detachedView;
    controller.clampViewport(1);
    expect(controller.getSnapshot().detachedView).toEqual(scrolled);
    controller.clampViewport(6);
    expect(controller.getSnapshot().detachedView).toEqual(scrolled);
    await controller.close();
  });

  test.each(["rewritten", "gone"] as const)(
    "comes back on Esc when its top revision was %s while the operation was open",
    async (change) => {
      const { controller, setHistory } = await scrolledTest(
        names.map((name) => entry(name)),
        "r4",
      );
      controller.beginOperationView();
      setHistory(
        names.flatMap((name) =>
          name !== "r4"
            ? [entry(name)]
            : change === "gone"
              ? []
              : [entry(name, { revisionId: "r4-rewritten" })],
        ),
      );
      expect(await controller.refresh()).toBe(true);
      expect(controller.restoreOperationView()).toBe(true);
      const { detachedView, rows, selected } = controller.getSnapshot();
      expect(selected).toBe(0);
      expect(detachedView?.revisionId ?? null).toBe(change === "gone" ? null : "r4-rewritten");
      // The view never names a revision that isn't listed.
      if (detachedView)
        expect(rows.some((row) => row.commit.revisionId === detachedView.revisionId)).toBe(true);
      await controller.close();
    },
  );

  test("stays put through a refresh when its last rows are on the next page", async () => {
    const { controller } = await scrolledTest(names, "r3", { pageSize: 4, pages: 3 });
    const scrolled = controller.getSnapshot().detachedView;
    expect(await controller.refresh()).toBe(true);
    expect(controller.getSnapshot().detachedView).toEqual(scrolled);
    controller.clampViewport(6);
    expect(controller.getSnapshot().detachedView).toEqual(scrolled);
    await controller.close();
  });

  test("never jumps to another version of its divergent top revision", async () => {
    const entries = names.map((name) =>
      name === "r1" || name === "r7"
        ? entry(name, { logicalId: "change-divergent", isDivergent: true })
        : entry(name),
    );
    const { controller } = await scrolledTest(entries, "r7");
    expect(await controller.refresh()).toBe(true);
    expect(controller.getSnapshot().detachedView?.revisionId).toBe("r7");
    await controller.close();
  });

  test("follows a jump that finishes loading after the wheel turned", async () => {
    const { runtime } = createTestRuntime(names, [], 6);
    const controller = new LogController(runtime);
    await controller.loadMore();
    controller.clampViewport(6);
    const jump = controller.select(8, 6);
    expect(controller.hasPendingNavigation()).toBe(true);
    expect(controller.scrollView(3, 6)).toBe(true);
    await jump;
    expect(controller.getSnapshot()).toMatchObject({ selected: 8, detachedView: null });
    expect(controller.planViewport(6).selectedRowOffset).not.toBeNull();
    await controller.close();
  });

  test("goes back to the highlight when an operation's result lands on the same row", async () => {
    const { controller } = await scrolledTest(names, "r4");
    expect(controller.highlightLoadedRevision("r0")).toBe(true);
    expect(controller.getSnapshot().detachedView).toBeNull();
    expect(controller.planViewport(6).selectedRowOffset).not.toBeNull();
    await controller.close();
  });
});

/** Create an oversized row for cutoff scrolling and navigation ownership checks. */
function createTestCutoffCommit(id: string) {
  const parents = Array.from({ length: 22 }, (_, index) => `hidden-${index}`);
  return {
    revisionId: id,
    displayId: id,
    parentRevisionIds: parents,
    graphCutoffParentRevisionIds: parents,
    subject: id,
    authorName: "Test",
    authoredAt: "2026-01-01",
    decorations: [],
  };
}

test("HK-93 tail offsets follow reconciled identity and reset on search or refresh fallback", async () => {
  const { runtime } = createTestRuntime([]);
  runtime.source = {
    async read() {
      return {
        commits: [createTestCutoffCommit("one"), createTestCutoffCommit("two")],
        done: true,
      };
    },
    async close() {},
  };
  const controller = new LogController(runtime);
  await controller.loadMore();
  controller.clampViewport(20);
  controller.scrollEntry(5, 20);
  await controller.search("two", 1, 20);
  expect(controller.getSelectedRow()?.commit.revisionId).toBe("two");
  expect(controller.getSnapshot().entryScroll).toBe(0);
  controller.scrollEntry(5, 20);
  runtime.reopenSource = async () => ({
    async read() {
      return { commits: [createTestCutoffCommit("two")], done: true };
    },
    async close() {},
  });
  expect(await controller.refresh()).toBe(true);
  expect(controller.getSnapshot().entryScroll).toBe(4);
  runtime.reopenSource = async () => ({
    async read() {
      return { commits: [createTestCutoffCommit("unrelated")], done: true };
    },
    async close() {},
  });
  expect(await controller.refresh()).toBe(true);
  expect(controller.getSelectedRow()?.commit.revisionId).toBe("unrelated");
  expect(controller.getSnapshot().entryScroll).toBe(0);
  await controller.close();
});

test("HK-93 latest tail scrolling cancels older pending End navigation", async () => {
  const { runtime } = createTestRuntime([]);
  let reads = 0;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  runtime.source = {
    async read() {
      if (reads++ === 0) return { commits: [createTestCutoffCommit("one")], done: false };
      await waiting;
      return { commits: [createTestCutoffCommit("last")], done: true };
    },
    async close() {},
  };
  const controller = new LogController(runtime);
  await controller.loadMore();
  controller.clampViewport(20);
  const end = controller.last(20);
  expect(controller.scrollEntry(3, 20)).toBe(true);
  expect(controller.isNavigating()).toBe(false);
  release();
  await end;
  expect(controller.getSelectedRow()?.commit.revisionId).toBe("one");
  expect(controller.getSnapshot().entryScroll).toBe(3);
  await controller.close();
});

test("HK-92.2 a navigation that swaps one notice for another leaves the next resize anchored", async () => {
  const { runtime } = createTestRuntime(
    Array.from({ length: 40 }, (_, index) => ({
      revisionId: `commit-${index}`,
      parentRevisionIds: [],
    })),
  );
  const controller = new LogController(runtime);
  while (!controller.getSnapshot().historyDone) await controller.loadMore();
  controller.setViewport(70, 21);
  await controller.select(20, 21);
  controller.setNotice("A notice");
  // The rows share no parent chain, so extending is refused with a notice of the same height.
  await controller.select(22, 21, { extend: true });
  expect(controller.getSnapshot().notice).not.toBe("");
  const before = controller.planViewport();
  // A real terminal grow, with enough history below to fill it: the reader's row holds.
  controller.setViewport(70, 37);
  expect(controller.planViewport().selectedRowOffset).toBe(before.selectedRowOffset);
  await controller.close();
});

test("HK-92.2 End fills the body its own notice gives back, then later grows hold the row", async () => {
  const { runtime } = createTestRuntime(
    Array.from({ length: 40 }, (_, index) => `commit-${index}`),
  );
  const controller = new LogController(runtime);
  while (!controller.getSnapshot().historyDone) await controller.loadMore();
  // A startup notice takes two rows until the first navigation clears it.
  controller.setViewport(70, 18);
  controller.setNotice("A startup notice");
  await controller.last(18);
  // The cleared notice hands its rows back in the same frame as End: End plans unanchored.
  expect(controller.planViewport(20, 70).selectedRowOffset).toBe(18);
  controller.setViewport(70, 20);
  const end = controller.planViewport();
  expect(end.selectedRowOffset).toBe(18);
  expect(end.usedHeight).toBe(20);
  // A later grow at the end of history fills too, keeping the last commit at the bottom.
  controller.setViewport(70, 36);
  expect(controller.planViewport().selectedRowOffset).toBe(34);
  await controller.close();
});

test("HK-92.2 a resize round trip without navigation restores the frame", async () => {
  const { runtime } = createTestRuntime(
    Array.from({ length: 40 }, (_, index) => `commit-${index}`),
  );
  const controller = new LogController(runtime);
  while (!controller.getSnapshot().historyDone) await controller.loadMore();
  controller.setViewport(80, 21);
  await controller.select(5, 21);
  const before = controller.planViewport();
  expect(before.selectedRowOffset).toBeGreaterThan(0);
  // A four-row body can't keep the selection's row; growing back restores it.
  controller.setViewport(28, 4);
  expect(controller.planViewport().selectedRowOffset).toBeLessThan(before.selectedRowOffset!);
  expect(controller.planViewport(21, 80)).toEqual(before);
  controller.setViewport(80, 21);
  expect(controller.planViewport()).toEqual(before);
  expect(controller.getSnapshot().top).toBe(before.top);
  await controller.close();
});

test("HK-92.2 plans one viewport after a grow at the end of history", async () => {
  const { runtime } = createTestRuntime(
    Array.from({ length: 40 }, (_, index) => `commit-${index}`),
  );
  const controller = new LogController(runtime);
  while (!controller.getSnapshot().historyDone) await controller.loadMore();
  controller.setViewport(70, 21);
  await controller.last(21);
  const before = controller.planViewport();
  // LogApp plans the grown body during render, before its layout effect stores the new size.
  const rendered = controller.planViewport(37, 70);
  controller.setViewport(70, 37);
  const stored = controller.planViewport();
  // Render's plan backfilled to the top the controller then stored: the same frame.
  expect({ ...rendered, backfilled: false }).toEqual(stored);
  // The end of history fills the grown body: no empty rows below the oldest commit.
  expect(rendered.backfilled).toBe(true);
  expect(stored.usedHeight).toBeGreaterThan(37 - 2);
  expect(stored.selectedRowOffset).toBeGreaterThan(before.selectedRowOffset!);
  // A redraw that isn't navigation draws the same plan.
  controller.setNotice("A notice");
  expect(controller.planViewport(37, 70)).toEqual(stored);
  const selected = controller.getSnapshot().selected;
  await controller.page(-1, 37);
  expect(controller.getSnapshot().selected).toBe(selected - stored.entries.length);
  await controller.close();
});

test("compact toggles and resize retain focused identity at the nearest whole-entry row", async () => {
  const entries = Array.from({ length: 20 }, (_, index) => ({
    revisionId: `revision-${index}`,
    decorations: [
      {
        kind: "ref" as const,
        label: `@workspace-with-a-long-recorded-name-${index}`,
        workspaceName: `workspace-${index}`,
      },
    ],
  }));
  const { runtime } = createTestRuntime(entries);
  const controller = new LogController(runtime);
  while (!controller.getSnapshot().historyDone) await controller.loadMore();
  controller.setViewport(70, 13);
  controller.togglePresentation("graph");
  await controller.select(8, 13);
  const before = controller.planViewport().selectedRowOffset!;
  expect(before).toBe(9);
  controller.togglePresentation("workspaceNames");
  const hidden = controller.planViewport().selectedRowOffset!;
  expect(controller.getSelectedRow()?.commit.revisionId).toBe("revision-8");
  expect(Math.abs(hidden - before)).toBe(1);
  expect(controller.planViewport().usedHeight).toBeLessThanOrEqual(13);
  controller.togglePresentation("workspaceNames");
  expect(controller.planViewport().selectedRowOffset).toBe(9);
  controller.setViewport(120, 13);
  expect(Math.abs(controller.planViewport().selectedRowOffset! - 9)).toBe(1);
  controller.setViewport(70, 13);
  expect(controller.planViewport().selectedRowOffset).toBe(9);
  controller.beginVisualSelection();
  await controller.move(1, 13, { extend: true });
  const selection = controller.getSelection();
  controller.togglePresentation("workspaceNames");
  expect(controller.getSelection()?.focus.commit.revisionId).toBe(
    selection?.focus.commit.revisionId,
  );
  expect(controller.getSelection()?.oldest.commit.revisionId).toBe(
    selection?.oldest.commit.revisionId,
  );
  await controller.close();
});

test("compact pointer-only label refresh keeps the old focus instead of following a new head", async () => {
  const entries = Array.from({ length: 20 }, (_, index) => ({
    revisionId: `revision-${index}`,
    decorations: [
      {
        kind: "ref" as const,
        label: `@workspace-with-a-long-recorded-name-${index}`,
        workspaceName: `workspace-${index}`,
      },
    ],
  }));
  const { runtime, setHistory } = createTestRuntime(entries);
  const controller = new LogController(runtime);
  while (!controller.getSnapshot().historyDone) await controller.loadMore();
  controller.setViewport(70, 13);
  controller.togglePresentation("graph");
  await controller.select(8, 13);
  const before = controller.planViewport().selectedRowOffset!;
  setHistory(
    entries.map((entry, index) => ({
      ...entry,
      decorations:
        index === 8
          ? []
          : index === 12
            ? [...entry.decorations, entries[8]!.decorations[0]!]
            : entry.decorations,
    })),
  );
  expect(await controller.refresh()).toBe(true);
  expect(controller.getSelectedRow()?.commit.revisionId).toBe("revision-8");
  expect(controller.getSelectedRow()?.commit.decorations).toHaveLength(0);
  expect(Math.abs(controller.planViewport().selectedRowOffset! - before)).toBeLessThanOrEqual(1);
  await controller.close();
});

describe("exact revision marks", () => {
  test("separates exact provider-ordered operation membership from focused and ranged review", async () => {
    const { runtime } = createTestRuntime(["A", "B", "C"]);
    const controller = new LogController(runtime);
    expect(controller.getOperationTargets()).toEqual({ kind: "empty" });
    await controller.last(20);
    controller.toggleMark();
    await controller.first(20);
    controller.toggleMark();
    expect(controller.getSnapshot().selected).toBe(0);
    expect(controller.getOperationTargets()).toMatchObject({
      kind: "ready",
      source: "marks",
      revisionIds: ["A", "C"],
    });
    await controller.select(1, 20);
    expect(controller.getSelectedRows().map((r) => r.commit.revisionId)).toEqual(["B"]);
    expect(controller.getOperationTargets()).toMatchObject({ revisionIds: ["A", "C"] });
    await controller.select(0, 20);
    await controller.select(2, 20, { extend: true });
    expect(controller.getSelectedRows().map((r) => r.commit.revisionId)).toEqual(["A", "B", "C"]);
    const targets = controller.getOperationTargets();
    expect(targets).toMatchObject({ revisionIds: ["A", "C"] });
    expect(Object.isFrozen(targets)).toBe(true);
    if (targets.kind === "ready")
      expect(() => (targets.revisionIds as string[]).push("B")).toThrow();
    controller.toggleMark(0);
    controller.toggleMark(0);
    expect(controller.getSnapshot().selected).toBe(2);
    const top = controller.getSnapshot().top;
    controller.clearSelection();
    expect(controller.getSnapshot()).toMatchObject({
      marks: [],
      selectionAnchor: null,
      visualSelectionActive: false,
      selected: 2,
      top,
    });
    expect(controller.getOperationTargets()).toMatchObject({
      source: "highlight",
      revisionIds: ["C"],
    });
    controller.clearSelection();
    await controller.close();
  });

  test("preserves membership through search, paging, presentation, and exact refresh", async () => {
    const { runtime, setHistory } = createTestRuntime(["A", "B", "C"]);
    const controller = new LogController(runtime);
    await controller.last(8);
    controller.toggleMark();
    await controller.first(8);
    controller.toggleMark();
    await controller.search("B");
    await controller.findMatch(1, 8);
    await controller.page(1, 8);
    controller.togglePresentation("graph");
    setHistory(["X", "A", "B", "C"]);
    expect(await controller.refresh()).toBe(true);
    expect(controller.getOperationTargets()).toMatchObject({ revisionIds: ["A", "C"] });
    await controller.close();
  });

  test("reserves a later exact match before considering duplicate logical identities", async () => {
    const { runtime, setHistory } = createTestRuntime([{ revisionId: "old", logicalId: "change" }]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    controller.toggleMark();
    setHistory([
      { revisionId: "new", logicalId: "change" },
      ...Array.from({ length: 257 }, (_, i) => ({ revisionId: "filler" + i })),
      { revisionId: "old", logicalId: "change" },
    ]);
    expect(await controller.refresh()).toBe(true);
    expect(controller.getOperationTargets()).toMatchObject({ revisionIds: ["old"] });
    expect(controller.getSnapshot().rows.length).toBe(259);
    await controller.close();
  });

  test("only accepts a unique logical rewrite in a complete unchanged eligible stream", async () => {
    for (const filter of [
      undefined,
      { maxCount: 1 },
      { author: "Ada" },
      { grep: "x" },
      { since: "y" },
      { until: "z" },
      { pathspecs: ["file"] },
    ]) {
      const { runtime, setHistory } = createTestRuntime([
        { revisionId: "old", logicalId: "change", subject: "Original subject" },
      ]);
      Object.assign(runtime.input, filter ?? {});
      const controller = new LogController(runtime);
      await controller.loadMore();
      controller.toggleMark();
      setHistory([{ revisionId: "new", logicalId: "change" }]);
      expect(await controller.refresh()).toBe(true);
      if (!filter) expect(controller.getOperationTargets()).toMatchObject({ revisionIds: ["new"] });
      else {
        expect(controller.getSnapshot().marks).toMatchObject([
          {
            kind: "unresolved",
            reason: "incomplete",
            mark: { revisionId: "old", subject: "Original subject" },
          },
        ]);
        expect(controller.getOperationTargets()).toMatchObject({
          kind: "blocked",
          reason: "unresolved",
        });
      }
      await controller.close();
    }
  });

  test("retains ambiguous and missing marks and never publishes partial operation IDs", async () => {
    const { runtime, setHistory } = createTestRuntime([
      { revisionId: "A", logicalId: "a" },
      { revisionId: "C", logicalId: "c", subject: "Retained C" },
    ]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    controller.toggleMark(0);
    controller.toggleMark(1);
    setHistory([
      { revisionId: "A", logicalId: "a" },
      { revisionId: "C1", logicalId: "c" },
      { revisionId: "C2", logicalId: "c" },
    ]);
    await controller.refresh();
    expect(controller.getSnapshot().marks[1]).toMatchObject({
      kind: "unresolved",
      reason: "ambiguous",
      mark: { revisionId: "C", subject: "Retained C" },
    });
    expect(controller.getOperationTargets()).toMatchObject({
      kind: "blocked",
      reason: "unresolved",
    });
    expect(controller.getOperationTargets()).not.toHaveProperty("revisionIds");
    setHistory(["A"]);
    await controller.refresh();
    expect(controller.getSnapshot().marks[1]).toMatchObject({
      kind: "unresolved",
      reason: "missing",
    });
    controller.removeUnresolvedMarks();
    expect(controller.getOperationTargets()).toMatchObject({ revisionIds: ["A"] });
    await controller.close();
  });

  test("blocks logical collision with an exact mark and duplicate mark claims", async () => {
    for (const exact of [true, false]) {
      const { runtime, setHistory } = createTestRuntime([
        { revisionId: "A", logicalId: "same" },
        { revisionId: "B", logicalId: "same" },
      ]);
      const controller = new LogController(runtime);
      await controller.loadMore();
      controller.toggleMark(0);
      controller.toggleMark(1);
      setHistory([{ revisionId: exact ? "A" : "new", logicalId: "same" }]);
      await controller.refresh();
      expect(controller.getOperationTargets()).toMatchObject({ kind: "blocked" });
      expect(controller.getSnapshot().marks.at(-1)).toMatchObject({
        kind: "unresolved",
        reason: "ambiguous",
      });
      await controller.close();
    }
  });

  test("clearing during deferred refresh never restores stale intent", async () => {
    const { runtime } = createTestRuntime(["A", "B", "C"]);
    const controller = new LogController(runtime);
    await controller.last(20);
    controller.toggleMark();
    const original = runtime.reopenSource.bind(runtime);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    runtime.reopenSource = async (signal) => {
      await gate;
      return original(signal);
    };
    const refreshing = controller.refresh();
    expect(controller.getOperationTargets()).toMatchObject({ kind: "blocked", reason: "checking" });
    controller.clearSelection();
    release();
    expect(await refreshing).toBe(true);
    expect(controller.getSnapshot().marks).toEqual([]);
    expect(controller.getOperationTargets()).toMatchObject({
      source: "highlight",
      revisionIds: ["C"],
    });
    await controller.close();
  });

  test("keeps active rows and marks blocked on reopen, read, and synchronous acceptance failure; retry recovers", async () => {
    for (const stage of ["reopen", "read", "accept"]) {
      const { runtime } = createTestRuntime(["A", "B"]);
      const controller = new LogController(runtime);
      await controller.loadMore();
      controller.toggleMark();
      const rows = controller.getSnapshot().rows;
      const reopen = runtime.reopenSource.bind(runtime);
      const accept = runtime.acceptSource;
      if (stage === "reopen")
        runtime.reopenSource = async () => {
          throw new Error("reopen failed");
        };
      if (stage === "read")
        runtime.reopenSource = async () => ({
          read: async () => {
            throw new Error("read failed");
          },
          close: async () => {},
        });
      if (stage === "accept")
        runtime.acceptSource = () => {
          throw new Error("accept failed");
        };
      expect(await controller.refresh()).toBe(false);
      expect(controller.getSnapshot().rows).toBe(rows);
      expect(controller.getSnapshot().marks).toHaveLength(1);
      expect(controller.getOperationTargets()).toMatchObject({
        kind: "blocked",
        reason: "refresh-failed",
      });
      runtime.reopenSource = reopen;
      runtime.acceptSource = accept;
      expect(await controller.refresh()).toBe(true);
      expect(controller.getOperationTargets()).toMatchObject({ kind: "ready", revisionIds: ["A"] });
      await controller.close();
    }
  });
});

test("refresh disables new marks before and after clearing and a guard refusal defers without failing marks", async () => {
  const { runtime } = createTestRuntime(["A", "B"]);
  const controller = new LogController(runtime);
  await controller.loadMore();
  const original = runtime.reopenSource.bind(runtime);
  let release!: () => void;
  let gate = new Promise<void>((resolve) => (release = resolve));
  runtime.reopenSource = async (signal) => {
    await gate;
    return original(signal);
  };
  let refreshing = controller.refresh();
  expect(controller.getSnapshot().markStatus).toBe("checking");
  expect(controller.toggleMark()).toBe(false);
  release();
  await refreshing;
  controller.toggleMark();
  gate = new Promise<void>((resolve) => (release = resolve));
  refreshing = controller.refresh();
  controller.clearSelection();
  expect(controller.toggleMark()).toBe(false);
  expect(controller.getOperationTargets()).toMatchObject({ source: "highlight" });
  release();
  await refreshing;
  controller.toggleMark();
  gate = new Promise<void>((resolve) => (release = resolve));
  let allowed = true;
  refreshing = controller.refresh(() => allowed);
  allowed = false;
  release();
  expect(await refreshing).toBe(false);
  // The caller deferred this read; preparation still checks the marks at the current operation.
  expect(controller.getSnapshot().markStatus).toBe("ready");
  expect(controller.getOperationTargets()).toMatchObject({ kind: "ready", source: "marks" });
  expect(await controller.refresh(() => false)).toBe(false);
  expect(controller.getSnapshot().markStatus).toBe("ready");
  runtime.reopenSource = async () => {
    throw new Error("Test read failure");
  };
  expect(await controller.refresh()).toBe(false);
  expect(controller.getOperationTargets()).toMatchObject({
    kind: "blocked",
    reason: "refresh-failed",
  });
  await controller.close();
});

test("checking recovery cannot remove unresolved marks; an explicit revision scope never follows a logical rewrite", async () => {
  const { runtime, setHistory } = createTestRuntime([{ revisionId: "old", logicalId: "logical" }]);
  runtime.input.revision = "explicit-scope";
  runtime.input.firstParent = true;
  const controller = new LogController(runtime);
  await controller.loadMore();
  controller.toggleMark();
  setHistory([]);
  await controller.refresh();
  const original = runtime.reopenSource.bind(runtime);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  runtime.reopenSource = async (signal) => {
    await gate;
    return original(signal);
  };
  setHistory([{ revisionId: "rewritten", logicalId: "logical" }]);
  const refreshing = controller.refresh();
  expect(controller.removeUnresolvedMarks()).toBe(false);
  expect(controller.getSnapshot().marks).toHaveLength(1);
  release();
  await refreshing;
  expect(controller.getSnapshot().marks).toMatchObject([
    { kind: "unresolved", reason: "incomplete", mark: { revisionId: "old" } },
  ]);
  expect(controller.getOperationTargets()).toMatchObject({ kind: "blocked", reason: "unresolved" });
  setHistory([{ revisionId: "another", logicalId: "logical" }]);
  runtime.input.revision = "different-scope";
  await controller.refresh();
  expect(controller.getSnapshot().marks).toMatchObject([
    { kind: "unresolved", reason: "incomplete" },
  ]);
  await controller.close();
});

type TestHistoryScope = HistoryRuntime["source"]["scope"];

/** Give the mounted source and every reopened source a history scope that tests can move. */
function scopeTestRuntime(runtime: HistoryRuntime, initial: TestHistoryScope) {
  let scope = initial;
  const withScope = (source: HistoryRuntime["source"]): HistoryRuntime["source"] => ({
    read: (options) => source.read(options),
    close: () => source.close(),
    ...(scope ? { scope } : {}),
  });
  const reopen = runtime.reopenSource.bind(runtime);
  runtime.source = withScope(runtime.source);
  runtime.reopenSource = async (signal) => withScope(await reopen(signal));
  return (next: TestHistoryScope) => {
    scope = next;
  };
}

describe("revision marks across history scopes", () => {
  const boundedAt = (boundaryRevisionId: string): TestHistoryScope => ({
    kind: "bounded",
    boundaryRevisionId,
  });
  const fallback: TestHistoryScope = { kind: "fallback", reason: "unavailable" };

  for (const scenario of [
    {
      name: "main advances past an unchanged marked revision",
      before: { scope: boundedAt("T1"), history: ["A", "B", "T1"] },
      mark: "B",
      after: { scope: boundedAt("T2"), history: ["A", "T2"] },
    },
    {
      name: "a divergent copy stays visible while the marked copy leaves the bound",
      before: {
        scope: boundedAt("T1"),
        history: [{ revisionId: "c1", logicalId: "k" }, { revisionId: "c3", logicalId: "k" }, "T1"],
      },
      mark: "c1",
      after: { scope: boundedAt("T2"), history: [{ revisionId: "c3", logicalId: "k" }, "T2"] },
    },
    {
      name: "fallback history becomes bounded",
      before: { scope: fallback, history: ["A", "T1", "OLD"] },
      mark: "OLD",
      after: { scope: boundedAt("T1"), history: ["A", "T1"] },
    },
    {
      name: "bounded history falls back and a logical sibling appears",
      before: { scope: boundedAt("T1"), history: [{ revisionId: "c1", logicalId: "k" }, "T1"] },
      mark: "c1",
      after: { scope: fallback, history: [{ revisionId: "c3", logicalId: "k" }, "T1", "OLD"] },
    },
    {
      name: "the fallback reason changes",
      before: { scope: fallback, history: [{ revisionId: "c1", logicalId: "k" }] },
      mark: "c1",
      after: {
        scope: { kind: "fallback", reason: "ambiguous" } as TestHistoryScope,
        history: [{ revisionId: "c3", logicalId: "k" }],
      },
    },
    {
      name: "an unscoped history gains a bound",
      before: { scope: undefined, history: [{ revisionId: "c1", logicalId: "k" }, "T1"] },
      mark: "c1",
      after: { scope: boundedAt("T1"), history: [{ revisionId: "c3", logicalId: "k" }, "T1"] },
    },
  ] satisfies Array<{
    name: string;
    before: { scope: TestHistoryScope; history: TestHistoryEntry[] };
    mark: string;
    after: { scope: TestHistoryScope; history: TestHistoryEntry[] };
  }>)
    test(`keeps an absent mark unchecked, never re-targeted or missing, when ${scenario.name}`, async () => {
      const { runtime, setHistory } = createTestRuntime(scenario.before.history);
      const setScope = scopeTestRuntime(runtime, scenario.before.scope);
      const controller = new LogController(runtime);
      await controller.last(20);
      const index = controller
        .getSnapshot()
        .rows.findIndex((row) => row.commit.revisionId === scenario.mark);
      expect(controller.toggleMark(index)).toBe(true);
      expect(controller.getOperationTargets()).toMatchObject({ revisionIds: [scenario.mark] });

      setHistory(scenario.after.history);
      setScope(scenario.after.scope);
      expect(await controller.refresh()).toBe(true);

      expect(controller.getSnapshot().scope).toEqual(scenario.after.scope);
      expect(controller.getSnapshot().markStatus).toBe("ready");
      expect(controller.getSnapshot().marks).toMatchObject([
        { kind: "unresolved", reason: "incomplete", mark: { revisionId: scenario.mark } },
      ]);
      expect(controller.getOperationTargets()).toMatchObject({
        kind: "blocked",
        reason: "unresolved",
        unresolved: [{ revisionId: scenario.mark }],
      });
      await controller.close();
    });

  test("keeps an exact match resolved when the bound moves", async () => {
    const { runtime, setHistory } = createTestRuntime(["A", "B", "T1"]);
    const setScope = scopeTestRuntime(runtime, boundedAt("T1"));
    const controller = new LogController(runtime);
    await controller.last(20);
    controller.toggleMark(0);
    setHistory(["A", "T2"]);
    setScope(boundedAt("T2"));
    expect(await controller.refresh()).toBe(true);
    expect(controller.getSnapshot().marks).toMatchObject([{ kind: "resolved", revisionId: "A" }]);
    expect(controller.getOperationTargets()).toMatchObject({ kind: "ready", revisionIds: ["A"] });
    await controller.close();
  });

  for (const scope of [boundedAt("T1"), fallback, undefined])
    test(`follows a unique logical rewrite and reports a vanished revision as missing when ${scope ? `${scope.kind} scope` : "unscoped history"} is unchanged`, async () => {
      const { runtime, setHistory } = createTestRuntime([
        { revisionId: "old", logicalId: "change" },
        { revisionId: "gone", logicalId: "gone-change" },
        "T1",
      ]);
      scopeTestRuntime(runtime, scope);
      const controller = new LogController(runtime);
      await controller.last(20);
      controller.toggleMark(0);
      controller.toggleMark(1);
      setHistory([{ revisionId: "new", logicalId: "change" }, "T1"]);
      expect(await controller.refresh()).toBe(true);
      expect(controller.getSnapshot().scope).toEqual(scope);
      expect(controller.getSnapshot().marks).toMatchObject([
        { kind: "resolved", revisionId: "new" },
        { kind: "unresolved", reason: "missing", mark: { revisionId: "gone" } },
      ]);
      await controller.close();
    });

  test("still reports a limited unscoped history as unchecked", async () => {
    const { runtime, setHistory } = createTestRuntime([
      { revisionId: "c1", logicalId: "k" },
      { revisionId: "c3", logicalId: "k" },
    ]);
    runtime.input.maxCount = 50;
    scopeTestRuntime(runtime, undefined);
    const controller = new LogController(runtime);
    await controller.last(20);
    controller.toggleMark(0);
    setHistory([{ revisionId: "c3", logicalId: "k" }]);
    expect(await controller.refresh()).toBe(true);
    expect(controller.getSnapshot().marks).toMatchObject([
      { kind: "unresolved", reason: "incomplete", mark: { revisionId: "c1" } },
    ]);
    await controller.close();
  });
});

describe("revision marks across repeated refreshes", () => {
  const boundedAt = (boundaryRevisionId: string): TestHistoryScope => ({
    kind: "bounded",
    boundaryRevisionId,
  });
  const change = (revisionId: string, logicalId = "k") => ({ revisionId, logicalId });

  /** Summarize every mark as `state:original->target` so a sequence reads as one line per refresh. */
  function describeTestMarks(controller: LogController) {
    return controller
      .getSnapshot()
      .marks.map((entry) =>
        entry.kind === "resolved"
          ? `resolved:${entry.revisionId}`
          : `${entry.reason}:${entry.mark.revisionId}`,
      );
  }

  /** Mount a scoped history, load every row, and mark the named revisions. */
  async function createTestScopedMarks(
    history: TestHistoryEntry[],
    scope: TestHistoryScope,
    marked: string[],
  ) {
    const { runtime, setHistory } = createTestRuntime(history);
    const setScope = scopeTestRuntime(runtime, scope);
    const controller = new LogController(runtime);
    await controller.last(20);
    for (const revisionId of marked)
      expect(
        controller.toggleMark(
          controller.getSnapshot().rows.findIndex((row) => row.commit.revisionId === revisionId),
        ),
      ).toBe(true);
    /** Replace the provider's history and scope, refresh once, and report the marks. */
    const refreshTo = async (
      next: TestHistoryEntry[],
      nextScope: TestHistoryScope,
      shouldApply?: () => boolean,
    ) => {
      setHistory(next);
      setScope(nextScope);
      expect(await controller.refresh(shouldApply)).toBe(true);
      expect(controller.getSnapshot().markStatus).toBe("ready");
      return describeTestMarks(controller);
    };
    return { runtime, controller, refreshTo };
  }

  for (const [name, shouldApply] of [
    ["manual refresh", undefined],
    ["the guarded refresh auto-refresh runs", () => true],
  ] as const)
    test(`never re-targets a mark to a divergent copy on any later refresh under the moved bound, through ${name}`, async () => {
      const { controller, refreshTo } = await createTestScopedMarks(
        [change("c1"), change("c3"), "T1"],
        boundedAt("T1"),
        ["c1"],
      );
      for (let refresh = 0; refresh < 4; refresh += 1) {
        expect(await refreshTo([change("c3"), "T2"], boundedAt("T2"), shouldApply)).toEqual([
          "incomplete:c1",
        ]);
        expect(controller.getOperationTargets()).toMatchObject({
          kind: "blocked",
          reason: "unresolved",
          unresolved: [{ revisionId: "c1" }],
        });
      }
      await controller.close();
    });

  test("never calls an unchanged revision missing on any later refresh under the moved bound", async () => {
    const { controller, refreshTo } = await createTestScopedMarks(
      ["A", "B", "T1"],
      boundedAt("T1"),
      ["B"],
    );
    for (let refresh = 0; refresh < 4; refresh += 1)
      expect(await refreshTo(["A", "T2"], boundedAt("T2"))).toEqual(["incomplete:B"]);
    await controller.close();
  });

  test("resolves the mark when the bound moves back and its revision is visible again, then follows a later rewrite there", async () => {
    const { controller, refreshTo } = await createTestScopedMarks(
      [change("c1"), "T1"],
      boundedAt("T1"),
      ["c1"],
    );
    expect(await refreshTo(["T2"], boundedAt("T2"))).toEqual(["incomplete:c1"]);
    expect(await refreshTo(["T2"], boundedAt("T2"))).toEqual(["incomplete:c1"]);
    expect(await refreshTo([change("c1"), "T1"], boundedAt("T1"))).toEqual(["resolved:c1"]);
    expect(await refreshTo([change("c2"), "T1"], boundedAt("T1"))).toEqual(["resolved:c2"]);
    expect(controller.getOperationTargets()).toMatchObject({ kind: "ready", revisionIds: ["c2"] });
    await controller.close();
  });

  test("moves a mark's record to the new bound once its revision is seen there", async () => {
    const { controller, refreshTo } = await createTestScopedMarks(
      [change("c1"), "T1"],
      boundedAt("T1"),
      ["c1"],
    );
    expect(await refreshTo(["T2"], boundedAt("T2"))).toEqual(["incomplete:c1"]);
    expect(await refreshTo([change("c1"), "T2"], boundedAt("T2"))).toEqual(["resolved:c1"]);
    // Seen under T2 now: a rewrite under T2 follows, and the old bound proves nothing any more.
    expect(await refreshTo([change("c2"), "T2"], boundedAt("T2"))).toEqual(["resolved:c2"]);
    expect(await refreshTo([change("c9"), "T1"], boundedAt("T1"))).toEqual(["incomplete:c2"]);
    expect(await refreshTo([change("c9"), "T1"], boundedAt("T1"))).toEqual(["incomplete:c2"]);
    await controller.close();
  });

  test("decides each mark by its own record when only one was left behind by the moved bound", async () => {
    const { controller, refreshTo } = await createTestScopedMarks(
      [change("kept", "kept-change"), change("c1"), change("c3"), "T1"],
      boundedAt("T1"),
      ["kept", "c1"],
    );
    expect(await refreshTo([change("kept", "kept-change"), change("c3"), "T2"], boundedAt("T2")))
      // `kept` was seen under T2, `c1` was not.
      .toEqual(["resolved:kept", "incomplete:c1"]);
    expect(
      await refreshTo([change("kept2", "kept-change"), change("c3"), "T2"], boundedAt("T2")),
    ).toEqual(["resolved:kept2", "incomplete:c1"]);
    await controller.close();
  });

  test("keeps following rewrites across refreshes while the scope is unchanged", async () => {
    for (const scope of [boundedAt("T1"), undefined]) {
      const { controller, refreshTo } = await createTestScopedMarks([change("c1"), "T1"], scope, [
        "c1",
      ]);
      expect(await refreshTo([change("c2"), "T1"], scope)).toEqual(["resolved:c2"]);
      expect(await refreshTo([change("c3"), "T1"], scope)).toEqual(["resolved:c3"]);
      expect(await refreshTo(["T1"], scope)).toEqual(["missing:c3"]);
      expect(await refreshTo([change("c4"), "T1"], scope)).toEqual(["resolved:c4"]);
      await controller.close();
    }
  });

  test("keeps a mark unchecked on every refresh after the traversal input changes", async () => {
    const { runtime, controller, refreshTo } = await createTestScopedMarks(
      [change("old")],
      undefined,
      ["old"],
    );
    runtime.input.revision = "other-revset";
    for (let refresh = 0; refresh < 3; refresh += 1)
      expect(await refreshTo([change("another")], undefined)).toEqual(["incomplete:old"]);
    delete runtime.input.revision;
    expect(await refreshTo([change("rewritten")], undefined)).toEqual(["resolved:rewritten"]);
    await controller.close();
  });

  test("records the rows on screen, not a pending input or bound, when a mark is made", async () => {
    const { runtime, controller, refreshTo } = await createTestScopedMarks(
      [change("old"), "T1"],
      boundedAt("T1"),
      [],
    );
    // The input changes before any refresh: the rows on screen still come from the old one.
    // `all` changes the traversal without filtering it, so a later rewrite can still follow.
    runtime.input.all = true;
    controller.toggleMark(0);
    expect(await refreshTo([change("another"), "T1"], boundedAt("T1"))).toEqual(["incomplete:old"]);
    // A mark made on the refreshed rows records them, so a rewrite there follows.
    controller.toggleMark(0);
    expect(await refreshTo([change("later"), "T1"], boundedAt("T1"))).toEqual([
      "incomplete:old",
      "resolved:later",
    ]);
    await controller.close();
  });
});

describe("revision marks under a revision or first-parent filter", () => {
  const change = (revisionId: string, logicalId = "k") => ({ revisionId, logicalId });

  /** Mount a history under the given input, load every row, and mark the named revision. */
  async function createTestFilteredMark(
    input: Partial<HistoryRuntime["input"]>,
    history: TestHistoryEntry[],
    marked: string,
  ) {
    const { runtime, setHistory } = createTestRuntime(history);
    Object.assign(runtime.input, input);
    const controller = new LogController(runtime);
    await controller.last(20);
    expect(
      controller.toggleMark(
        controller.getSnapshot().rows.findIndex((row) => row.commit.revisionId === marked),
      ),
    ).toBe(true);
    /** Replace the provider's history, refresh once, and report the mark as `state:revision`. */
    const refreshTo = async (next: TestHistoryEntry[]) => {
      setHistory(next);
      expect(await controller.refresh()).toBe(true);
      expect(controller.getSnapshot().markStatus).toBe("ready");
      return controller
        .getSnapshot()
        .marks.map((entry) =>
          entry.kind === "resolved"
            ? `resolved:${entry.revisionId}`
            : `${entry.reason}:${entry.mark.revisionId}`,
        );
    };
    return { controller, refreshTo };
  }

  for (const [name, input] of [
    ["a revision", { revision: "@" }],
    ["first-parent", { firstParent: true }],
    ["a revision and first-parent", { revision: "@", firstParent: true }],
  ] as const) {
    test(`never re-targets a mark to a divergent copy that enters the rows under ${name}`, async () => {
      // `jj edit <other copy>` moves `@` only: the marked copy is still visible, outside the rows.
      const { controller, refreshTo } = await createTestFilteredMark(
        input,
        [change("c1"), "base"],
        "c1",
      );
      for (let refresh = 0; refresh < 3; refresh += 1) {
        expect(await refreshTo([change("c2"), "base"])).toEqual(["incomplete:c1"]);
        expect(controller.getOperationTargets()).toMatchObject({
          kind: "blocked",
          reason: "unresolved",
          unresolved: [{ revisionId: "c1" }],
        });
      }
      await controller.close();
    });

    test(`never calls an unchanged revision missing when it leaves the rows under ${name}`, async () => {
      // `jj new main` moves `@` elsewhere: the marked revision is unchanged, outside the rows.
      const { controller, refreshTo } = await createTestFilteredMark(
        input,
        [change("Y", "y-change"), "base"],
        "Y",
      );
      for (let refresh = 0; refresh < 3; refresh += 1)
        expect(await refreshTo(["elsewhere", "base"])).toEqual(["incomplete:Y"]);
      await controller.close();
    });

    test(`keeps an exact match resolved under ${name}`, async () => {
      const { controller, refreshTo } = await createTestFilteredMark(
        input,
        [change("c1"), "base"],
        "c1",
      );
      expect(await refreshTo(["newer", change("c1"), "base"])).toEqual(["resolved:c1"]);
      expect(await refreshTo([change("c2"), "base"])).toEqual(["incomplete:c1"]);
      expect(await refreshTo([change("c1"), "base"])).toEqual(["resolved:c1"]);
      await controller.close();
    });
  }

  for (const [name, input] of [
    ["the default view", {}],
    ["--all", { all: true }],
  ] as const)
    test(`still follows a rewrite across two refreshes in ${name}`, async () => {
      const { controller, refreshTo } = await createTestFilteredMark(
        input,
        [change("c1"), "base"],
        "c1",
      );
      expect(await refreshTo([change("c2"), "base"])).toEqual(["resolved:c2"]);
      expect(await refreshTo([change("c3"), "base"])).toEqual(["resolved:c3"]);
      expect(controller.getOperationTargets()).toMatchObject({
        kind: "ready",
        revisionIds: ["c3"],
      });
      await controller.close();
    });

  test("mark-only cleanup preserves review range and waits for queued navigation", async () => {
    const { runtime } = createTestRuntime(["A", "B", "C"]);
    const read = runtime.source.read.bind(runtime.source);
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.source.read = async (options) => {
      if (++reads === 2) await gate;
      return read(options);
    };
    const controller = new LogController(runtime);
    await controller.loadMore();
    await controller.select(1, 1);
    controller.beginVisualSelection();
    controller.toggleMark(1);
    const moving = controller.move(1, 1, { extend: true });
    let settled = false;
    const settlement = controller.settleNavigation().then(() => {
      settled = true;
    });
    expect(controller.clearRevisionMarks()).toBeTrue();
    await Promise.resolve();
    expect(settled).toBeFalse();
    expect(controller.getSnapshot()).toMatchObject({
      selected: 1,
      selectionAnchor: 1,
      visualSelectionActive: true,
    });
    release();
    await Promise.all([moving, settlement]);
    expect(controller.getSnapshot()).toMatchObject({
      selected: 2,
      selectionAnchor: 1,
      visualSelectionActive: true,
      marks: [],
    });
    await controller.close();
  });

  test("mark-only cleanup during refresh cannot resurrect source intent", async () => {
    const { runtime } = createTestRuntime(["A", "B"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    controller.toggleMark(0);
    const reopen = runtime.reopenSource.bind(runtime);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.reopenSource = async (signal) => {
      await gate;
      return reopen(signal);
    };
    const refreshing = controller.refresh();
    expect(controller.toggleMark(0)).toBeFalse();
    expect(controller.clearRevisionMarks()).toBeTrue();
    release();
    expect(await refreshing).toBeTrue();
    expect(controller.getSnapshot().marks).toEqual([]);
    expect(controller.getOperationTargets()).toMatchObject({
      kind: "ready",
      source: "highlight",
    });
    expect(controller.clearRevisionMarks()).toBeFalse();
    await controller.close();
  });
});

test("operation endpoint highlighting retains range and current geometry without logical retargeting", async () => {
  const { runtime } = createTestRuntime([
    { revisionId: "A", logicalId: "same" },
    { revisionId: "B", logicalId: "same" },
    { revisionId: "C", logicalId: "other" },
  ]);
  const controller = new LogController(runtime);
  try {
    await controller.loadMore();
    await controller.loadMore();
    await controller.select(2, 10);
    await controller.select(1, 10, { extend: true });
    const anchor = controller.getSnapshot().selectionAnchor;
    expect(controller.highlightLoadedRevision("A")).toBe(true);
    expect(controller.getSnapshot().selected).toBe(0);
    expect(controller.getSnapshot().selectionAnchor).toBe(anchor);
    expect(controller.highlightLoadedRevision("absent")).toBe(false);
    expect(controller.getSnapshot().selected).toBe(0);
  } finally {
    await controller.close();
  }
});

describe("operation endpoint highlighting and reading anchors", () => {
  const rebase = {
    sourceRevisionIds: ["first"],
    sourceLabels: ["first"],
    placement: "onto" as const,
  };
  test("a jump to another row fills from the top instead of keeping the old row's screen line", async () => {
    const { runtime } = createTestRuntime(["first", "second", "third", "fourth"]);
    const controller = new LogController(runtime);
    try {
      while (!controller.getSnapshot().historyDone) await controller.loadMore();
      controller.setViewport(120, 30);
      await controller.select(0, 30);
      // A presentation change records the highlighted row's screen line as a reading anchor.
      controller.setViewport(120, 30, rebase);
      expect(controller.highlightLoadedRevision("third")).toBe(true);
      const plan = controller.planViewport();
      expect(controller.getSnapshot().selected).toBe(2);
      expect(controller.getSnapshot().top).toBe(0);
      expect(plan.top).toBe(0);
      expect(plan.entries.map((entry) => entry.row.commit.revisionId)).toEqual([
        "first",
        "second",
        "third",
        "fourth",
      ]);
      expect(plan.usedHeight).toBeLessThan(30);
    } finally {
      await controller.close();
    }
  });
  test("highlighting the row already highlighted keeps its reading anchor", async () => {
    const entries = Array.from({ length: 60 }, (_, index) => `revision-${index}`);
    const { runtime } = createTestRuntime(entries);
    const controller = new LogController(runtime);
    try {
      while (!controller.getSnapshot().historyDone) await controller.loadMore();
      controller.setViewport(120, 13);
      await controller.select(14, 13);
      const offset = controller.planViewport().selectedRowOffset!;
      controller.setViewport(120, 13, rebase);
      expect(controller.highlightLoadedRevision("revision-14")).toBe(true);
      // A shorter body pushes the row up; only a kept anchor brings it back to its line.
      controller.clampViewport(6);
      expect(controller.planViewport(6).selectedRowOffset).toBeLessThan(offset);
      controller.clampViewport(13);
      expect(controller.planViewport(13).selectedRowOffset).toBe(offset);
    } finally {
      await controller.close();
    }
  });
});

test("proved removal keeps clamped row position through two filtered mutations without an ambiguity warning", async () => {
  const { runtime, setHistory } = createTestRuntime(["A", "B", "C", "D"]);
  const controller = new LogController(runtime);
  try {
    await controller.loadMore();
    await controller.select(1, 10);
    controller.toggleMark(1);
    controller.toggleMark(3);
    setHistory(["A", "C", "D"]);
    expect(await controller.refreshAfterMutation(() => true, ["B"])).toBe(true);
    expect(controller.getSelectedRow()?.commit.revisionId).toBe("C");
    expect(controller.getSnapshot().notice).not.toContain("uniquely identify");
    expect(controller.getSnapshot().marks.map((m) => m.mark.revisionId)).toEqual(["D"]);
    setHistory(["A", "D"]);
    expect(await controller.refreshAfterMutation(() => true, ["C"])).toBe(true);
    expect(controller.getSelectedRow()?.commit.revisionId).toBe("D");
    expect(controller.getSnapshot().marks.map((m) => m.mark.revisionId)).toEqual(["D"]);
    expect(controller.getSnapshot().notice).not.toContain("uniquely identify");
  } finally {
    await controller.close();
  }
});

test("actual removed pre-refresh identities cannot survive as logical replacements", async () => {
  const { runtime, setHistory } = createTestRuntime([
    { revisionId: "A", logicalId: "a" },
    { revisionId: "B", logicalId: "b" },
  ]);
  const controller = new LogController(runtime);
  try {
    await controller.loadMore();
    controller.toggleMark(0);
    controller.toggleMark(1);
    setHistory([
      { revisionId: "A2", logicalId: "a" },
      { revisionId: "B2", logicalId: "b" },
    ]);
    expect(await controller.refreshAfterMutation(() => true, ["A"])).toBe(true);
    expect(controller.getSnapshot().marks.map((m) => m.mark.revisionId)).toEqual(["B2"]);
  } finally {
    await controller.close();
  }
});

describe("LogController native graph switching", () => {
  test("shows notice on a provider that does not support openGraph", async () => {
    const { runtime } = createTestRuntime(["c1", "c2"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    expect(controller.getSnapshot().supportsNativeGraph).toBeFalse();
    controller.toggleNativeGraph();
    expect(controller.getSnapshot().notice).toBe(
      "Graph view (jj style) is available only for JJ history.",
    );
    await controller.close();
  });

  test("stages and adopts native graph style", async () => {
    const { runtime } = createTestRuntime(["c1", "c2"]);
    (runtime.source as any).graphStyle = "default";
    (runtime.source as any).graphSnapshotId = "snap-1";
    (runtime.source as any).openGraph = async (style: string) => {
      expect(style).toBe("native");
      return {
        graphStyle: "native",
        graphSnapshotId: "snap-1",
        async read() {
          return {
            commits: [
              {
                revisionId: "c1",
                displayId: "c1",
                parentRevisionIds: [],
                subject: "c1",
                authorName: "Ada",
                authoredAt: "2026-01-01T00:00:00Z",
                decorations: [],
                nativeGraph: { body: ["@  ", "│  ", "│  "], after: [] },
              },
              {
                revisionId: "c2",
                displayId: "c2",
                parentRevisionIds: [],
                subject: "c2",
                authorName: "Ada",
                authoredAt: "2026-01-01T00:00:00Z",
                decorations: [],
                nativeGraph: { body: ["○  ", "│  ", "│  "], after: [] },
              },
            ],
            done: true,
          };
        },
        async close() {},
      };
    };

    const controller = new LogController(runtime);
    controller.togglePresentation("graph");
    await controller.loadMore();
    expect(controller.getSnapshot().supportsNativeGraph).toBeTrue();
    expect(controller.getSnapshot().graphStyle).toBe("default");

    controller.toggleNativeGraph();
    expect(controller.getSnapshot().stagingGraph).toBeTrue();
    expect(controller.getSnapshot().notice).toBe("Switching graph… Esc cancel");

    // Wait for staging to complete
    await new Promise((r) => setTimeout(r, 20));

    expect(controller.getSnapshot().stagingGraph).toBeFalse();
    expect(controller.getSnapshot().graphStyle).toBe("native");
    expect(controller.getSnapshot().graphPreference).toBe("native");
    expect(controller.getSnapshot().rows[0]!.commit.nativeGraph).toBeDefined();

    await controller.close();
  });

  test("canceling staging with cancelStagingGraph restores state", async () => {
    const { runtime } = createTestRuntime(["c1", "c2"]);
    let releaseCandidate!: () => void;
    const gate = new Promise<void>((resolve) => (releaseCandidate = resolve));
    (runtime.source as any).graphStyle = "default";
    (runtime.source as any).graphSnapshotId = "snap-1";
    (runtime.source as any).openGraph = async () => {
      await gate;
      return {
        graphStyle: "native",
        graphSnapshotId: "snap-1",
        async read() {
          return { commits: [], done: true };
        },
        async close() {},
      };
    };

    const controller = new LogController(runtime);
    controller.togglePresentation("graph");
    await controller.loadMore();

    controller.toggleNativeGraph();
    expect(controller.getSnapshot().stagingGraph).toBeTrue();
    expect(controller.getSnapshot().notice).toBe("Switching graph… Esc cancel");

    controller.cancelStagingGraph();
    expect(controller.getSnapshot().stagingGraph).toBeFalse();
    expect(controller.getSnapshot().graphStyle).toBe("default");
    expect(controller.getSnapshot().graphPreference).toBe("default");

    releaseCandidate();
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.getSnapshot().graphStyle).toBe("default");

    await controller.close();
  });

  test("refuses graph switch when selection is outside limit", async () => {
    const { runtime } = createTestRuntime(["c1", "c2", "c3"]);
    (runtime.source as any).graphStyle = "default";
    (runtime.source as any).graphSnapshotId = "snap-1";
    (runtime.source as any).openGraph = async () => ({
      graphStyle: "native",
      graphSnapshotId: "snap-1",
      async read() {
        return {
          commits: [
            {
              revisionId: "c1",
              displayId: "c1",
              parentRevisionIds: [],
              subject: "c1",
              authorName: "Ada",
              authoredAt: "2026-01-01T00:00:00Z",
              decorations: [],
              nativeGraph: { body: ["@  ", "│  ", "│  "], after: [] },
            },
          ],
          done: true,
        };
      },
      async close() {},
    });

    const controller = new LogController(runtime);
    controller.togglePresentation("graph");
    await controller.loadMore();
    await controller.select(2, 20);
    expect(controller.getSnapshot().selected).toBe(2);

    controller.toggleNativeGraph();
    await new Promise((r) => setTimeout(r, 20));

    expect(controller.getSnapshot().stagingGraph).toBeFalse();
    expect(controller.getSnapshot().graphStyle).toBe("default");
    expect(controller.getSnapshot().notice).toBe(
      "Cannot switch graph: selection is outside the history limit. Reopen with a higher --max-count.",
    );

    await controller.close();
  });

  test("refuses graph switch when marked revision is outside limit", async () => {
    const { runtime } = createTestRuntime(["c1", "c2", "c3"]);
    (runtime.source as any).graphStyle = "default";
    (runtime.source as any).graphSnapshotId = "snap-1";
    (runtime.source as any).openGraph = async () => ({
      graphStyle: "native",
      graphSnapshotId: "snap-1",
      async read() {
        return {
          commits: [
            {
              revisionId: "c1",
              displayId: "c1",
              parentRevisionIds: [],
              subject: "c1",
              authorName: "Ada",
              authoredAt: "2026-01-01T00:00:00Z",
              decorations: [],
              nativeGraph: { body: ["@  ", "│  ", "│  "], after: [] },
            },
          ],
          done: true,
        };
      },
      async close() {},
    });

    const controller = new LogController(runtime);
    controller.togglePresentation("graph");
    await controller.loadMore();
    await controller.loadMore();
    controller.toggleMark(2);
    expect(controller.getSnapshot().marks).toHaveLength(1);

    controller.toggleNativeGraph();
    await new Promise((r) => setTimeout(r, 20));

    expect(controller.getSnapshot().stagingGraph).toBeFalse();
    expect(controller.getSnapshot().graphStyle).toBe("default");
    expect(controller.getSnapshot().notice).toBe(
      "Cannot switch graph: marked revisions are outside the history limit. Clear the marks or reopen with a higher --max-count.",
    );

    await controller.close();
  });

  test("refuses graph switch when range membership would change", async () => {
    const { runtime } = createTestRuntime(["c1", "c2", "c3"]);
    (runtime.source as any).graphStyle = "default";
    (runtime.source as any).graphSnapshotId = "snap-1";
    (runtime.source as any).openGraph = async () => ({
      graphStyle: "native",
      graphSnapshotId: "snap-1",
      async read() {
        return {
          commits: [
            {
              revisionId: "c1",
              displayId: "c1",
              parentRevisionIds: [],
              subject: "c1",
              authorName: "Ada",
              authoredAt: "2026-01-01T00:00:00Z",
              decorations: [],
              nativeGraph: { body: ["@  ", "│  ", "│  "], after: [] },
            },
            {
              revisionId: "different",
              displayId: "diff",
              parentRevisionIds: [],
              subject: "different",
              authorName: "Ada",
              authoredAt: "2026-01-01T00:00:00Z",
              decorations: [],
              nativeGraph: { body: ["○  ", "│  ", "│  "], after: [] },
            },
            {
              revisionId: "c3",
              displayId: "c3",
              parentRevisionIds: [],
              subject: "c3",
              authorName: "Ada",
              authoredAt: "2026-01-01T00:00:00Z",
              decorations: [],
              nativeGraph: { body: ["○  ", "│  ", "│  "], after: [] },
            },
          ],
          done: true,
        };
      },
      async close() {},
    });

    const controller = new LogController(runtime);
    controller.togglePresentation("graph");
    await controller.loadMore();
    await controller.select(2, 20, { extend: true });
    expect(controller.getSnapshot().selectionAnchor).toBe(0);
    expect(controller.getSnapshot().selected).toBe(2);

    controller.toggleNativeGraph();
    await new Promise((r) => setTimeout(r, 20));

    expect(controller.getSnapshot().stagingGraph).toBeFalse();
    expect(controller.getSnapshot().graphStyle).toBe("default");
    expect(controller.getSnapshot().notice).toBe(
      "Cannot switch graph: selected range would change. Clear the range and retry.",
    );

    await controller.close();
  });

  test("refuses graph switch and reports notice when config drift is detected", async () => {
    const { runtime } = createTestRuntime(["c1", "c2"]);
    (runtime.source as any).graphStyle = "default";
    (runtime.source as any).graphSnapshotId = "snap-1";
    (runtime.source as any).openGraph = async () => {
      throw new Error("JJ configuration changed between history reads.");
    };

    const controller = new LogController(runtime);
    controller.togglePresentation("graph");
    await controller.loadMore();

    controller.toggleNativeGraph();
    await new Promise((r) => setTimeout(r, 20));

    expect(controller.getSnapshot().stagingGraph).toBeFalse();
    expect(controller.getSnapshot().notice).toBe(
      "JJ configuration changed. Refresh history before switching graph.",
    );

    await controller.close();
  });

  test("late paging failure in native graph mode retains loaded revisions and formats notice", async () => {
    let pageCount = 0;
    const { runtime } = createTestRuntime([]);
    runtime.source = {
      graphStyle: "native",
      graphSnapshotId: "snap-1",
      async read() {
        pageCount += 1;
        if (pageCount === 1) {
          return {
            commits: [
              {
                revisionId: "c1",
                displayId: "c1",
                parentRevisionIds: [],
                subject: "c1",
                authorName: "Ada",
                authoredAt: "2026-01-01T00:00:00Z",
                decorations: [],
                nativeGraph: { body: ["@  ", "│  ", "│  "], after: [] },
              },
            ],
            done: false,
          };
        }
        throw new Error("Disk read failure.");
      },
      async close() {},
    };

    const controller = new LogController(runtime);
    await controller.loadMore();
    expect(controller.getSnapshot().rows).toHaveLength(1);
    expect(controller.getSnapshot().historyDone).toBeFalse();

    const loaded = await controller.loadMore();
    expect(loaded).toBeFalse();
    expect(controller.getSnapshot().rows).toHaveLength(1);
    expect(controller.getSnapshot().historyDone).toBeTrue();
    expect(controller.getSnapshot().notice).toBe(
      "Could not load more history: Disk read failure. Loaded revisions kept.",
    );

    await controller.close();
  });
});

/** Build reopenable graph sources with the same cursor-ownership behavior as bootstrap. */
function createTestGraphRuntime(ids: string[] = ["c1", "c2", "c3"]) {
  const { runtime } = createTestRuntime(ids);
  const sources: (HistoryRuntime["source"] & { closes: number })[] = [];
  const makeSource = (style: "default" | "native", entries = ids) => {
    let done = false;
    const source: HistoryRuntime["source"] & { closes: number } = {
      graphStyle: style,
      graphSnapshotId: "accepted-context",
      closes: 0,
      openGraph: async (next) => makeSource(next),
      async read() {
        if (done) return { commits: [], done: true };
        done = true;
        return {
          commits: entries.map((id) => ({
            revisionId: id,
            displayId: id,
            parentRevisionIds: [],
            subject: id,
            authorName: "Ada",
            authoredAt: "2026-01-01T00:00:00Z",
            decorations: [],
            ...(style === "native"
              ? {
                  nativeGraph: {
                    body: ["@  ", "│  ", "│  "] as [string, string, string],
                    after: ["╰─"],
                  },
                }
              : {}),
          })),
          done: true,
        };
      },
      async close() {
        source.closes++;
      },
    };
    sources.push(source);
    return source;
  };
  runtime.source = makeSource("default");
  runtime.acceptSource = async (next) => {
    const previous = runtime.source;
    runtime.source = next;
    await previous.close();
  };
  runtime.close = async () => {
    await runtime.source.close();
  };
  runtime.reopenSource = async () => makeSource("default");
  return { runtime, sources, makeSource };
}

/** Wait for a graph command's pending transaction to reach its acceptance or refusal. */
async function settleTestGraph(controller: LogController) {
  for (let attempt = 0; controller.getSnapshot().stagingGraph && attempt < 1000; attempt++)
    await Bun.sleep(1);
  expect(controller.getSnapshot().stagingGraph).toBeFalse();
}

describe("native graph accepted transactions", () => {
  test("graph commands select the visible style across grouped, Hunk and native views", async () => {
    const { runtime, sources } = createTestGraphRuntime();
    const c = new LogController(runtime);
    await c.loadMore();
    c.toggleNativeGraph();
    expect(c.getSnapshot()).toMatchObject({
      graphStyle: "default",
      graphPreference: "default",
      presentation: { graph: false },
    });
    await settleTestGraph(c);
    expect(c.getSnapshot()).toMatchObject({
      graphStyle: "native",
      graphPreference: "native",
      presentation: { graph: true },
    });
    c.togglePresentation("graph");
    expect(c.getSnapshot().presentation.graph).toBeTrue();
    await settleTestGraph(c);
    expect(c.getSnapshot()).toMatchObject({
      graphStyle: "default",
      graphPreference: "default",
      presentation: { graph: true },
    });
    c.togglePresentation("graph");
    await settleTestGraph(c);
    expect(c.getSnapshot()).toMatchObject({
      graphStyle: "default",
      graphPreference: "default",
      presentation: { graph: false },
    });
    c.toggleNativeGraph();
    await settleTestGraph(c);
    expect(c.getSnapshot()).toMatchObject({
      graphStyle: "native",
      graphPreference: "native",
      presentation: { graph: true },
    });
    c.toggleNativeGraph();
    await settleTestGraph(c);
    expect(c.getSnapshot()).toMatchObject({
      graphStyle: "default",
      graphPreference: "default",
      presentation: { graph: true },
    });
    await c.close();
    expect(sources.map((s) => s.closes)).toEqual(sources.map(() => 1));
  });

  test("choosing JJ from grouped history ignores a hidden retained native preference", async () => {
    const { runtime } = createTestGraphRuntime();
    const c = new LogController(runtime);
    try {
      await c.loadMore();
      expect(await c.stageGraph("default", { graph: false, preference: "native" })).toBeTrue();
      c.toggleNativeGraph();
      await settleTestGraph(c);
      expect(c.getSnapshot()).toMatchObject({
        graphStyle: "native",
        graphPreference: "native",
        presentation: { graph: true },
      });
    } finally {
      await c.close();
    }
  });

  test("failure/cancel keeps accepted rows, preference and checkboxes; candidate closes once", async () => {
    const { runtime, makeSource } = createTestGraphRuntime();
    const c = new LogController(runtime);
    await c.loadMore();
    const accepted = c.getSnapshot();
    runtime.source.openGraph = async () => {
      throw Error("malformed record");
    };
    expect(await c.stageGraph("native")).toBeFalse();
    expect(c.getSnapshot()).toMatchObject({
      rows: accepted.rows,
      graphStyle: "default",
      graphPreference: "default",
      presentation: accepted.presentation,
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const candidate = makeSource("native");
    runtime.source.openGraph = async () => {
      await gate;
      return candidate;
    };
    const pending = c.stageGraph("native");
    c.cancelStagingGraph();
    release();
    expect(await pending).toBeFalse();
    expect(candidate.closes).toBe(1);
    expect(c.getSnapshot().presentation).toEqual(accepted.presentation);
    await c.close();
  });

  test("latest selected ID and marks are sampled after a delayed read", async () => {
    const { runtime, makeSource } = createTestGraphRuntime();
    const c = new LogController(runtime);
    c.togglePresentation("graph");
    await c.loadMore();
    const candidate = makeSource("native");
    const read = candidate.read.bind(candidate);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    candidate.read = async (options) => {
      await gate;
      return read(options);
    };
    runtime.source.openGraph = async () => candidate;
    const pending = c.stageGraph("native");
    await c.select(2, 10);
    c.toggleMark(1);
    const latest = c.getSnapshot();
    release();
    expect(await pending).toBeTrue();
    expect(c.getSelectedRow()?.commit.revisionId).toBe("c3");
    expect(c.getSnapshot().marks).toBe(latest.marks);
    await c.close();
  });

  test("accepted query and refresh obsolete a delayed old graph candidate", async () => {
    for (const replace of ["query", "refresh"] as const) {
      const { runtime, makeSource } = createTestGraphRuntime(["c1"]);
      const c = new LogController(runtime);
      await c.loadMore();
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const old = makeSource("native", ["c1", "old-only"]);
      runtime.source.openGraph = async () => {
        await gate;
        return old;
      };
      const pending = c.stageGraph("native");
      const fresh = makeSource("default", ["c1", "new-only"]);
      if (replace === "query") {
        runtime.queryReplacement = {
          open: async () => fresh,
          accept: async (_target, next) => {
            runtime.source = next;
          },
        };
        expect((await c.replaceQuery({ kind: "apply", expression: "new-query" })).status).toBe(
          "applied",
        );
      } else {
        runtime.reopenSource = async () => fresh;
        expect(await c.refresh()).toBeTrue();
      }
      release();
      expect(await pending).toBeFalse();
      expect(c.getSnapshot().rows.map((r) => r.commit.revisionId)).toEqual(["c1", "new-only"]);
      expect(old.closes).toBe(1);
      await c.close();
    }
  });

  test("retains unresolved mark resolution instead of re-running refresh inference", async () => {
    const { runtime, makeSource } = createTestGraphRuntime(["c1", "c2"]);
    runtime.input.maxCount = 2;
    const c = new LogController(runtime);
    await c.loadMore();
    c.toggleMark(1);
    const refreshed = makeSource("default", ["c1", "c3"]);
    runtime.reopenSource = async () => refreshed;
    await c.refresh();
    const marks = c.getSnapshot().marks;
    expect(marks[0]?.kind).toBe("unresolved");
    refreshed.openGraph = async () => makeSource("native", ["c1", "c2"]);
    expect(await c.stageGraph("native")).toBeTrue();
    expect(c.getSnapshot().marks).toBe(marks);
    await c.close();
  });

  test("validates an empty candidate page and retains valid empty state on failure", async () => {
    const { runtime, makeSource } = createTestGraphRuntime([]);
    const c = new LogController(runtime);
    await c.loadMore();
    const candidate = makeSource("native", []);
    let reads = 0;
    candidate.read = async () => {
      reads++;
      throw Error("invalid stream");
    };
    runtime.source.openGraph = async () => candidate;
    expect(await c.stageGraph("native")).toBeFalse();
    expect(reads).toBe(1);
    expect(c.getSnapshot()).toMatchObject({ historyDone: true, graphStyle: "default", rows: [] });
    runtime.source.openGraph = async () => makeSource("native", []);
    expect(await c.stageGraph("native")).toBeTrue();
    expect(c.getSnapshot()).toMatchObject({ historyDone: true, graphStyle: "native", rows: [] });
    await c.close();
  });

  test("native conversion failures close intermediate refresh/query sources", async () => {
    const { runtime, makeSource } = createTestGraphRuntime();
    const c = new LogController(runtime);
    await c.loadMore();
    await c.stageGraph("native");
    const intermediate = () => {
      const s = makeSource("default");
      s.openGraph = async () => {
        throw Error("configuration changed");
      };
      return s;
    };
    const refresh = intermediate();
    runtime.reopenSource = async () => refresh;
    expect(await c.refresh()).toBeFalse();
    expect(refresh.closes).toBe(1);
    const query = intermediate();
    runtime.queryReplacement = { open: async () => query, accept: async () => {} };
    expect((await c.replaceQuery({ kind: "apply", expression: "next" })).status).toBe("failed");
    expect(query.closes).toBe(1);
    expect(c.getSnapshot().graphStyle).toBe("native");
    await c.close();
  });

  test("cleanup failure reports a notice but keeps the accepted native source", async () => {
    const { runtime } = createTestGraphRuntime();
    const c = new LogController(runtime);
    await c.loadMore();
    runtime.source.close = async () => {
      throw Error("old cleanup failed");
    };
    expect(await c.stageGraph("native")).toBeTrue();
    await Bun.sleep(0);
    expect(c.getSnapshot().graphStyle).toBe("native");
    expect(c.getSnapshot().notice).toBe("old cleanup failed");
    await c.close();
  });

  test("native entries scroll through 1–2-row clipped viewports without changing revision targets", async () => {
    for (const height of [1, 2]) {
      const { runtime } = createTestGraphRuntime(["c1"]);
      const c = new LogController(runtime);
      await c.loadMore();
      await c.stageGraph("native");
      expect(
        planLogViewportGeometry({
          rows: c.getSnapshot().rows,
          selected: 0,
          requestedTop: 0,
          bodyHeight: height,
          groupByDay: false,
        }).entries,
      ).toHaveLength(1);
      expect(c.scrollEntry(1, height)).toBeTrue();
      expect(c.getSelectedRow()?.commit.revisionId).toBe("c1");
      expect(c.getSnapshot().entryScroll).toBe(1);
      await c.close();
    }
  });
});

describe("graph cleanup survives transaction completion", () => {
  test("repository pause joins a late graph open and close without replacing the accepted source", async () => {
    const { runtime, makeSource } = createTestGraphRuntime(["c1", "c2"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    const rows = controller.getSnapshot().rows;
    const candidate = makeSource("native");
    let releaseOpen!: () => void, releaseClose!: () => void;
    const opening = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    const closing = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    candidate.close = async () => {
      candidate.closes++;
      await closing;
    };
    runtime.source.openGraph = async () => {
      await opening;
      return candidate;
    };
    const stage = controller.stageGraph("native");
    let settled = false;
    const pause = controller.quiesce().then(() => {
      settled = true;
    });
    try {
      await Bun.sleep(0);
      expect(settled).toBe(false);
      releaseOpen();
      await Bun.sleep(0);
      expect(candidate.closes).toBe(1);
      expect(settled).toBe(false);
      releaseClose();
      await pause;
      expect(await stage).toBe(false);
      expect(controller.getSnapshot().rows).toBe(rows);
      expect(controller.getSnapshot().graphStyle).toBe("default");
      expect(await controller.stageGraph("native")).toBe(false);
      controller.resume();
      await controller.select(1, 8);
      expect(controller.getSnapshot().selected).toBe(1);
    } finally {
      releaseOpen();
      releaseClose();
      await controller.close();
    }
  });

  test("quit joins a cancelled candidate close and repeated quit joins the same promise", async () => {
    const { runtime, makeSource } = createTestGraphRuntime(["c1"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    const candidate = makeSource("native");
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => (releaseRead = resolve));
    const read = candidate.read.bind(candidate);
    candidate.read = async (options) => {
      await readGate;
      return read(options);
    };
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => (releaseClose = resolve));
    let cleanupFinished = false;
    candidate.close = async () => {
      candidate.closes++;
      await closeGate;
      cleanupFinished = true;
    };
    runtime.source.openGraph = async () => candidate;
    const staging = controller.stageGraph("native");
    await Bun.sleep(0);
    controller.cancelStagingGraph();
    let quitFinished = false;
    const quitting = controller.close().then(() => {
      quitFinished = true;
    });
    const repeated = controller.close();
    await Bun.sleep(0);
    expect(quitFinished).toBeFalse();
    expect(candidate.closes).toBe(1);
    releaseClose();
    await Promise.all([quitting, repeated]);
    expect(cleanupFinished).toBeTrue();
    releaseRead();
    expect(await staging).toBeFalse();
    expect(candidate.closes).toBe(1);
  });

  test("quit joins old-source cleanup after native adoption without rolling back", async () => {
    const { runtime } = createTestGraphRuntime(["c1"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    const old = runtime.source;
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => (releaseClose = resolve));
    let cleanupFinished = false;
    old.close = async () => {
      await closeGate;
      cleanupFinished = true;
    };
    expect(await controller.stageGraph("native")).toBeTrue();
    expect(controller.getSnapshot().graphStyle).toBe("native");
    let quitFinished = false;
    const quitting = controller.close().then(() => {
      quitFinished = true;
    });
    await Bun.sleep(0);
    expect(quitFinished).toBeFalse();
    releaseClose();
    await quitting;
    expect(cleanupFinished).toBeTrue();
    expect(controller.getSnapshot().graphStyle).toBe("native");
  });

  test("generic graph failure uses the approved current-view-kept copy", async () => {
    const { runtime } = createTestGraphRuntime(["c1"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    runtime.source.openGraph = async () => {
      throw Error("Reader failed.");
    };
    expect(await controller.stageGraph("native")).toBeFalse();
    expect(controller.getSnapshot().notice).toBe(
      "Could not switch graph: Reader failed. Current view kept.",
    );
    await controller.close();
  });
});

test("graph controls stay on during a refresh, and are disabled throughout a query replacement", async () => {
  for (const replacing of ["refresh", "query"] as const) {
    const { runtime, makeSource } = createTestGraphRuntime(["c1"]);
    const controller = new LogController(runtime);
    await controller.loadMore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const open = async () => {
      await gate;
      return makeSource("default");
    };
    runtime.reopenSource = open;
    runtime.queryReplacement = {
      open,
      accept: async (_target, source) => runtime.acceptSource!(source),
    };
    const pending =
      replacing === "refresh"
        ? controller.refresh()
        : controller.replaceQuery({ kind: "apply", expression: "@" });
    expect(controller.getSnapshot().sourceTransitionPending).toBeTrue();
    expect(
      isHistoryCommandEnabled("hunk.history.toggleNativeGraph", controller.getSnapshot()),
    ).toBe(replacing === "refresh");
    expect(isHistoryCommandEnabled("hunk.history.toggleGraph", controller.getSnapshot())).toBe(
      replacing === "refresh",
    );
    release();
    await pending;
    expect(controller.getSnapshot().sourceTransitionPending).toBeFalse();
    expect(
      isHistoryCommandEnabled("hunk.history.toggleNativeGraph", controller.getSnapshot()),
    ).toBeTrue();
    expect(
      isHistoryCommandEnabled("hunk.history.toggleGraph", controller.getSnapshot()),
    ).toBeTrue();
    await controller.close();
  }
});

test("aborted query cleanup cannot leave an enabled graph command inert", async () => {
  const { runtime, makeSource } = createTestGraphRuntime(["c1"]);
  const controller = new LogController(runtime);
  await controller.loadMore();
  const candidate = makeSource("default");
  candidate.read = async ({ signal }) =>
    new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(Error("aborted")), { once: true });
    });
  let releaseClose!: () => void;
  const closeGate = new Promise<void>((resolve) => (releaseClose = resolve));
  candidate.close = async () => {
    candidate.closes++;
    await closeGate;
  };
  runtime.queryReplacement = { open: async () => candidate, accept: async () => {} };
  const abort = new AbortController();
  const query = controller.replaceQuery({ kind: "apply", expression: "@" }, abort.signal);
  await Bun.sleep(0);
  abort.abort();
  await Bun.sleep(0);
  controller.toggleMark();
  expect(controller.getSnapshot().sourceTransitionPending).toBeFalse();
  expect(
    isHistoryCommandEnabled("hunk.history.toggleNativeGraph", controller.getSnapshot()),
  ).toBeTrue();
  expect(await controller.stageGraph("native")).toBeTrue();
  expect(controller.getSnapshot().graphStyle).toBe("native");
  releaseClose();
  expect(await query).toMatchObject({ status: "aborted" });
  expect(candidate.closes).toBe(1);
  await controller.close();
});

describe("history Graph view start", () => {
  test("starts in Graph view from the runtime and still toggles for the session", async () => {
    const { runtime } = createTestRuntime();
    runtime.initialGraphView = true;
    const controller = new LogController(runtime);

    expect(controller.getSnapshot().presentation.graph).toBe(true);
    controller.togglePresentation("graph");
    expect(controller.getSnapshot().presentation.graph).toBe(false);
    controller.togglePresentation("graph");
    expect(controller.getSnapshot().presentation.graph).toBe(true);
    await controller.close();
  });

  test("starting in Graph view matches switching to it after the first page loads", async () => {
    const entries: TestHistoryEntry[] = [
      { revisionId: "a1", authoredAt: "2026-01-05T00:00:00Z" },
      { revisionId: "a2", authoredAt: "2026-01-05T01:00:00Z" },
      { revisionId: "b1", authoredAt: "2026-01-04T00:00:00Z" },
      { revisionId: "c1", authoredAt: "2026-01-03T00:00:00Z" },
      { revisionId: "d1", authoredAt: "2026-01-02T00:00:00Z" },
      { revisionId: "e1", authoredAt: "2026-01-01T00:00:00Z" },
    ];
    const height = 8;
    const settle = async (controller: LogController) => {
      await controller.loadMore();
      return controller;
    };
    const navigate = async (controller: LogController) => {
      controller.clampViewport(height);
      await controller.select(3, height);
      await controller.last(height);
      const { presentation, rows, selected, top, entryScroll, historyDone } =
        controller.getSnapshot();
      return {
        graph: presentation.graph,
        rowIds: rows.map((row) => row.commit.revisionId),
        selected,
        top,
        entryScroll,
        historyDone,
      };
    };

    const startedInGraph = createTestRuntime(entries).runtime;
    startedInGraph.initialGraphView = true;
    const controllerA = await settle(new LogController(startedInGraph));
    const controllerB = await settle(new LogController(createTestRuntime(entries).runtime));
    controllerB.togglePresentation("graph");
    const controllerC = await settle(new LogController(createTestRuntime(entries).runtime));

    const a = await navigate(controllerA);
    const b = await navigate(controllerB);
    const c = await navigate(controllerC);

    expect(a.graph).toBe(true);
    expect(a).toEqual(b);
    expect(c.graph).toBe(false);
    // Different tops show the geometry was exercised: at this height Graph view and the timeline disagree.
    expect(a.top).not.toBe(c.top);
    await Promise.all([controllerA.close(), controllerB.close(), controllerC.close()]);
  });
});

describe("blank rows at the end of history", () => {
  const commits = (count: number) => Array.from({ length: count }, (_, index) => `old-${index}`);

  /** Load every commit into a viewport with the given body height. */
  async function openTestHistory(entries: TestHistoryEntry[], bodyHeight: number, pageSize = 256) {
    const fixture = createTestRuntime(entries, [], pageSize);
    const controller = new LogController(fixture.runtime);
    while (!controller.getSnapshot().historyDone) await controller.loadMore();
    controller.setViewport(80, bodyHeight);
    return { ...fixture, controller };
  }

  /** Count the pages that later refreshes read. */
  function countTestRefreshReads(runtime: HistoryRuntime) {
    const reopen = runtime.reopenSource;
    const counter = { reads: 0 };
    runtime.reopenSource = async (signal) => {
      const source = await reopen(signal);
      return {
        ...source,
        read(options) {
          counter.reads += 1;
          return source.read(options);
        },
      };
    };
    return counter;
  }

  /** Read what the mounted view would draw. */
  function readTestView(controller: LogController) {
    const geometry = controller.planViewport();
    return {
      first: geometry.entries[0]?.row.commit.revisionId,
      last: geometry.entries.at(-1)?.row.commit.revisionId,
      usedHeight: geometry.usedHeight,
      focus: controller.getSelectedRow()?.commit.revisionId,
      focusLine: geometry.selectedRowOffset,
    };
  }

  test("refresh shows a new commit above a history that fits on screen", async () => {
    const { controller, setHistory } = await openTestHistory(["first"], 20);
    try {
      setHistory(["second", "first"]);
      expect(await controller.refresh()).toBeTrue();
      expect(controller.getSnapshot().top).toBe(0);
      expect(readTestView(controller)).toMatchObject({
        first: "second",
        last: "first",
        focus: "first",
      });
    } finally {
      await controller.close();
    }
  });

  test("refresh keeps the focused row's line in a history longer than the screen", async () => {
    const { controller, setHistory } = await openTestHistory(commits(40), 20);
    try {
      await controller.select(3, 20);
      const before = readTestView(controller);
      setHistory(["new", ...commits(40)]);
      expect(await controller.refresh()).toBeTrue();
      expect(before).toMatchObject({ first: "old-0", focus: "old-3", focusLine: 8 });
      expect(readTestView(controller)).toEqual(before);
      expect(controller.getSnapshot().rows[0]?.commit.revisionId).toBe("new");
    } finally {
      await controller.close();
    }
  });

  test("a taller terminal fills from above at the end of history and stays filled", async () => {
    const { controller } = await openTestHistory(commits(30), 18);
    try {
      await controller.select(29, 18);
      expect(readTestView(controller)).toMatchObject({ first: "old-22", usedHeight: 18 });
      controller.setViewport(80, 34);
      const grown = readTestView(controller);
      expect(grown).toEqual({
        first: "old-14",
        last: "old-29",
        usedHeight: 34,
        focus: "old-29",
        focusLine: 32,
      });
      controller.clampViewport(34);
      expect(readTestView(controller)).toEqual(grown);
    } finally {
      await controller.close();
    }
  });

  /** Resize as LogApp does: draw at the new height first, then apply it. Return both views. */
  function resizeTestView(controller: LogController, bodyHeight: number) {
    const { top, selectedRowOffset } = controller.planViewport(bodyHeight, 80);
    controller.setViewport(80, bodyHeight);
    const settled = controller.planViewport();
    return {
      drawn: { top, selectedRowOffset },
      settled: { top: settled.top, selectedRowOffset: settled.selectedRowOffset },
    };
  }

  test("shrinking a filled view draws the focused row where it settles", async () => {
    const { controller } = await openTestHistory(commits(20), 20);
    try {
      await controller.select(19, 20);
      await controller.select(15, 20);
      const before = controller.getSnapshot().top;
      controller.setViewport(80, 34);
      expect(controller.getSnapshot().top).toBeLessThan(before);
      const { drawn, settled } = resizeTestView(controller, 24);
      expect(drawn).toEqual(settled);
    } finally {
      await controller.close();
    }
  });

  test("shrinking after a refresh filled the view draws the focused row where it settles", async () => {
    const { controller, setHistory } = await openTestHistory(commits(10), 40);
    try {
      expect(readTestView(controller)).toMatchObject({ focus: "old-0", focusLine: 2 });
      setHistory(["new-0", "new-1", "new-2", ...commits(10)]);
      expect(await controller.refresh()).toBeTrue();
      expect(readTestView(controller)).toMatchObject({ focus: "old-0", focusLine: 8 });
      const { drawn, settled } = resizeTestView(controller, 12);
      expect(drawn).toEqual({ top: 0, selectedRowOffset: 8 });
      expect(settled).toEqual(drawn);
    } finally {
      await controller.close();
    }
  });

  test("refresh fills from above when commits below the focused row disappear", async () => {
    const { controller, setHistory } = await openTestHistory(commits(30), 18);
    try {
      await controller.select(29, 18);
      await controller.select(25, 18);
      setHistory(commits(27));
      expect(await controller.refresh()).toBeTrue();
      expect(readTestView(controller)).toMatchObject({
        last: "old-26",
        usedHeight: 18,
        focus: "old-25",
        focusLine: 14,
      });
    } finally {
      await controller.close();
    }
  });

  test("hiding the day headings fills the lines they leave at the end of history", async () => {
    const oneCommitADay = commits(30).map((revisionId, index) => ({
      revisionId,
      authoredAt: new Date(2026, 0, 31 - index, 12).toISOString(),
    }));
    const { controller } = await openTestHistory(oneCommitADay, 20);
    try {
      await controller.select(29, 20);
      await controller.select(27, 20);
      expect(readTestView(controller)).toMatchObject({ usedHeight: 20, focusLine: 10 });
      controller.togglePresentation("graph");
      expect(readTestView(controller)).toMatchObject({
        last: "old-29",
        usedHeight: 20,
        focus: "old-27",
        focusLine: 14,
      });
      controller.togglePresentation("graph");
      expect(readTestView(controller)).toMatchObject({ focus: "old-27", focusLine: 14 });
    } finally {
      await controller.close();
    }
  });

  test("hiding long labels fills the lines they leave at the end of history", async () => {
    const labelled = commits(40).map((revisionId, index) => ({
      revisionId,
      decorations: Array.from({ length: 4 }, (_, label) => ({
        kind: "ref" as const,
        label: `a-long-bookmark-name-${index}-${label}`,
      })),
    }));
    const { controller } = await openTestHistory(labelled, 20);
    try {
      await controller.select(39, 20);
      await controller.select(36, 20);
      controller.togglePresentation("decorations");
      expect(readTestView(controller)).toMatchObject({
        last: "old-39",
        usedHeight: 20,
        focus: "old-36",
      });
    } finally {
      await controller.close();
    }
  });

  test("refresh pages on only while the loaded rows leave the screen short", async () => {
    for (const { total, reads, done } of [
      { total: 30, reads: 3, done: false },
      { total: 5, reads: 2, done: true },
    ]) {
      const { controller, runtime, setHistory } = await openTestHistory(commits(total), 20, 4);
      try {
        const counter = countTestRefreshReads(runtime);
        setHistory(["new", ...commits(total)]);
        expect(await controller.refresh()).toBeTrue();
        expect(counter.reads).toBe(reads);
        expect(controller.getSnapshot().historyDone).toBe(done);
        expect(readTestView(controller)).toMatchObject({
          first: done ? "new" : "old-0",
          focus: "old-0",
        });
      } finally {
        await controller.close();
      }
    }
  });

  test("switching graph style pages on until the loaded rows fill the screen", async () => {
    const { controller, runtime } = await openTestHistory(commits(30), 20, 4);
    try {
      const counter = countTestRefreshReads(runtime);
      runtime.source.openGraph = async () => ({
        ...(await runtime.reopenSource(new AbortController().signal)),
        graphStyle: "native",
      });
      expect(await controller.stageGraph("native")).toBeTrue();
      expect(counter.reads).toBe(3);
      expect(readTestView(controller)).toMatchObject({ first: "old-0", usedHeight: 20 });
    } finally {
      await controller.close();
    }
  });

  test("refresh reads one page of a long history at every body height", async () => {
    for (const graph of [false, true]) {
      // Keep odd heights in this loop: a two-line row leaves one line blank there, and a refresh
      // must not read another page for it.
      for (let bodyHeight = 18; bodyHeight <= 32; bodyHeight += 1) {
        const { runtime, setHistory } = createTestRuntime(commits(5_000), [], 256);
        const controller = new LogController(runtime);
        try {
          if (graph) controller.togglePresentation("graph");
          await controller.loadMore();
          controller.setViewport(80, bodyHeight);
          await controller.select(40, bodyHeight);
          const counter = countTestRefreshReads(runtime);
          setHistory(["new", ...commits(5_000)]);
          expect(await controller.refresh()).toBeTrue();
          expect({ graph, bodyHeight, reads: counter.reads }).toEqual({
            graph,
            bodyHeight,
            reads: 1,
          });
        } finally {
          await controller.close();
        }
      }
    }
  });
});

for (const superseded of [false, true])
  test(`captured pending revision target ${superseded ? "refuses later navigation" : "resolves its settled navigation"}`, async () => {
    const { runtime } = createTestRuntime();
    const read = runtime.source.read.bind(runtime.source);
    let release!: () => void;
    const page = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    runtime.source.read = async (options) => {
      if (++reads > 1) await page;
      return read(options);
    };
    const controller = new LogController(runtime);
    try {
      await controller.loadMore();
      const navigation = controller.select(2, 1);
      const resolve = controller.captureRevisionTarget();
      if (superseded) await controller.select(0, 1);
      release();
      await navigation;
      await controller.settleNavigation();
      expect(resolve()?.revisionId ?? null).toBe(superseded ? null : "third");
    } finally {
      release();
      await controller.close();
    }
  });

test("captured loaded target refuses its disappearance instead of borrowing another row", async () => {
  const f = createTestRuntime();
  const controller = new LogController(f.runtime);
  try {
    await controller.loadMore();
    await controller.select(1, 1);
    const resolve = controller.captureRevisionTarget();
    f.setHistory(["first", "third"]);
    await controller.refresh();
    expect(resolve()).toBeNull();
  } finally {
    await controller.close();
  }
});

for (const highlighted of ["A", "B"])
  test(`a refresh after a mutation keeps the highlight on divergent version ${highlighted}`, async () => {
    const { runtime, setHistory } = createTestRuntime([
      "top",
      { revisionId: "B", logicalId: "same" },
      { revisionId: "A", logicalId: "same" },
    ]);
    const controller = new LogController(runtime);
    try {
      await controller.loadMore();
      await controller.select(highlighted === "A" ? 2 : 1, 10);
      setHistory([
        "top",
        { revisionId: "B", logicalId: "same" },
        { revisionId: "A2", logicalId: "same" },
      ]);
      expect(
        await controller.refreshAfterMutation(() => true, [], undefined, "all", {
          previousId: "A",
          revisionId: "A2",
        }),
      ).toBe(true);
      expect(controller.getSelectedRow()?.commit.revisionId).toBe(highlighted === "A" ? "A2" : "B");
    } finally {
      await controller.close();
    }
  });

test("a refresh after a mutation keeps a range anchored on the divergent version that changed", async () => {
  const { runtime, setHistory } = createTestRuntime([
    "top",
    { revisionId: "B", logicalId: "same" },
    { revisionId: "A", logicalId: "same" },
  ]);
  const controller = new LogController(runtime);
  try {
    await controller.loadMore();
    await controller.select(2, 10);
    await controller.select(0, 10, { extend: true });
    expect(controller.getSnapshot()).toMatchObject({ selected: 0, selectionAnchor: 2 });
    setHistory([
      "top",
      { revisionId: "B", logicalId: "same" },
      { revisionId: "A2", logicalId: "same" },
    ]);
    expect(
      await controller.refreshAfterMutation(() => true, [], undefined, "all", {
        previousId: "A",
        revisionId: "A2",
      }),
    ).toBe(true);
    expect(controller.getSnapshot()).toMatchObject({ selected: 0, selectionAnchor: 2 });
  } finally {
    await controller.close();
  }
});

test.each(["all", "problems-only"] as const)(
  "completed mutation follows its exact divergent mark with %s notices",
  async (noticePolicy) => {
    const { runtime, setHistory } = createTestRuntime([
      { revisionId: "A", logicalId: "same" },
      { revisionId: "B", logicalId: "same" },
    ]);
    const controller = new LogController(runtime);
    const returned: string[] = [];
    try {
      await controller.loadMore();
      controller.toggleMark(0);
      await controller.select(1, 10);
      const captured = controller.captureRevisionMark("A");
      expect(captured).not.toBeNull();
      controller.subscribe(() => {
        const state = controller.getSnapshot();
        if (state.markStatus === "ready") returned.push(state.marks.map((m) => m.kind).join(","));
      });
      setHistory([
        { revisionId: "A2", logicalId: "same" },
        { revisionId: "B", logicalId: "same" },
      ]);
      expect(
        await controller.refreshAfterMutation(() => true, [], undefined, noticePolicy, {
          captured: captured!,
          previousId: "A",
          revisionId: "A2",
        }),
      ).toBe(true);
      expect(controller.getOperationTargets()).toMatchObject({
        kind: "ready",
        source: "marks",
        revisionIds: ["A2"],
      });
      expect(controller.getSelectedRow()?.commit.revisionId).toBe("B");
      expect(returned.length).toBeGreaterThan(0);
      expect(returned.every((kind) => kind === "resolved")).toBe(true);
    } finally {
      await controller.close();
    }
  },
);

for (const changed of [
  "clear",
  "reselect-same",
  "select-peer",
  "scope",
  "missing-endpoint",
  "old-present",
  "wrong-logical",
  "duplicate",
] as const)
  test(`completed exact mark mapping does not override ${changed}`, async () => {
    const entries = [
      { revisionId: "A", logicalId: "same" },
      { revisionId: "B", logicalId: "same" },
      ...(changed === "duplicate" ? [{ revisionId: "A2", logicalId: "same" }] : []),
    ];
    const { runtime, setHistory } = createTestRuntime(entries);
    const controller = new LogController(runtime);
    try {
      while (!controller.getSnapshot().historyDone) await controller.loadMore();
      controller.toggleMark(0);
      if (changed === "duplicate") controller.toggleMark(2);
      const captured = controller.captureRevisionMark("A");
      expect(captured).not.toBeNull();
      if (["clear", "reselect-same", "select-peer"].includes(changed))
        controller.clearRevisionMarks();
      if (changed === "reselect-same") controller.toggleMark(0);
      if (changed === "select-peer") controller.toggleMark(1);
      if (changed === "scope") {
        const reopen = runtime.reopenSource;
        runtime.reopenSource = async (...args) => ({
          ...(await reopen(...args)),
          scope: { kind: "bounded", boundaryRevisionId: "different-bound" },
        });
      }
      setHistory([
        ...(changed === "old-present" ? [{ revisionId: "A", logicalId: "same" }] : []),
        ...(changed !== "missing-endpoint"
          ? [{ revisionId: "A2", logicalId: changed === "wrong-logical" ? "other" : "same" }]
          : [{ revisionId: "A3", logicalId: "same" }]),
        { revisionId: "B", logicalId: "same" },
      ]);
      expect(
        await controller.refreshAfterMutation(() => true, [], undefined, "all", {
          captured: captured!,
          previousId: "A",
          revisionId: "A2",
        }),
      ).toBe(true);
      const state = controller.getSnapshot();
      if (changed === "clear") expect(state.marks).toEqual([]);
      else if (changed === "select-peer")
        expect(controller.getOperationTargets()).toMatchObject({
          kind: "ready",
          revisionIds: ["B"],
        });
      else if (changed === "old-present")
        expect(controller.getOperationTargets()).toMatchObject({
          kind: "ready",
          revisionIds: ["A"],
        });
      else if (changed === "duplicate") {
        expect(state.marks.map((entry) => entry.kind)).toEqual(["unresolved", "resolved"]);
        expect(state.marks[0]!.mark.revisionId).toBe("A");
      } else if (changed === "wrong-logical")
        expect(state.marks.every((entry) => entry.mark.revisionId !== "A2")).toBe(true);
      else
        expect(controller.getOperationTargets()).toMatchObject({
          kind: "blocked",
          reason: "unresolved",
        });
    } finally {
      await controller.close();
    }
  });

for (const cancellation of ["none", "signal", "guard"] as const)
  test(`concurrent fresh-refresh waiters retain owned mark evidence with ${cancellation} cancellation`, async () => {
    const { runtime, setHistory } = createTestRuntime([
      { revisionId: "A", logicalId: "same" },
      { revisionId: "B", logicalId: "same" },
    ]);
    const controller = new LogController(runtime);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    let opens = 0;
    const reopen = runtime.reopenSource.bind(runtime);
    const abort = new AbortController();
    let allowed = true;
    runtime.reopenSource = async (...args) => {
      const source = await reopen(...args);
      opens++;
      if (opens === 1) {
        started();
        await gate;
      }
      if (opens === 2 && cancellation === "signal") abort.abort();
      if (opens === 2 && cancellation === "guard") allowed = false;
      return source;
    };
    try {
      await controller.loadMore();
      controller.toggleMark(0);
      await controller.select(1, 10);
      const captured = controller.captureRevisionMark("A");
      expect(captured).not.toBeNull();
      const old = controller.refresh();
      await entered;
      setHistory([
        { revisionId: "A2", logicalId: "same" },
        { revisionId: "B", logicalId: "same" },
      ]);
      const unmapped = controller.refreshAfterMutation();
      const mapped = controller.refreshAfterMutation(() => allowed, [], abort.signal, "all", {
        captured: captured!,
        previousId: "A",
        revisionId: "A2",
      });
      release();
      const results = await Promise.all([old, unmapped, mapped]);
      expect(results).toEqual([true, true, cancellation === "none"]);
      expect(opens).toBe(cancellation === "none" ? 3 : 2);
      if (cancellation === "none") {
        expect(controller.getOperationTargets()).toMatchObject({
          kind: "ready",
          source: "marks",
          revisionIds: ["A2"],
        });
      } else {
        expect(controller.getOperationTargets()).toMatchObject({
          kind: "blocked",
          reason: "unresolved",
        });
      }
      expect(controller.getSelectedRow()?.commit.revisionId).toBe("B");
    } finally {
      release();
      await controller.close();
    }
  });

describe("HK-93.2 range-chain refusal and partial-candidate viewport fill", () => {
  test("allows extending along one parent chain and refuses interleaved branch rows", async () => {
    const { runtime } = createTestRuntime([
      { revisionId: "feature-2", parentRevisionIds: ["feature-1"] },
      { revisionId: "feature-1", parentRevisionIds: ["main"] },
      { revisionId: "protected", parentRevisionIds: ["main"] },
      { revisionId: "main", parentRevisionIds: [] },
    ]);
    const controller = new LogController(runtime);
    try {
      while (!controller.getSnapshot().historyDone) await controller.loadMore();

      controller.beginVisualSelection();
      await controller.move(1, 10, { extend: true });
      expect(controller.getSelection()).toMatchObject({ newestIndex: 0, oldestIndex: 1, count: 2 });
      await controller.move(1, 10, { extend: true });
      expect(controller.getSelection()).toMatchObject({ newestIndex: 0, oldestIndex: 1, count: 2 });
      expect(controller.getSnapshot().notice).toBe(
        "Multi-commit selection is unavailable when history traversal can hide or interleave commits.",
      );

      await controller.select(1, 10);
      controller.beginVisualSelection();
      await controller.move(1, 10, { extend: true });
      expect(controller.getSnapshot()).toMatchObject({
        selected: 1,
        selectionAnchor: null,
        visualSelectionActive: false,
        notice:
          "Multi-commit selection is unavailable when history traversal can hide or interleave commits.",
      });
    } finally {
      await controller.close();
    }
  });

  test("refuses interleaved extension across a page boundary without moving selection", async () => {
    const { runtime } = createTestRuntime([
      { revisionId: "feature-1", parentRevisionIds: ["main"] },
      { revisionId: "feature-0", parentRevisionIds: ["main"] },
      { revisionId: "protected", parentRevisionIds: ["main"] },
      { revisionId: "main", parentRevisionIds: [] },
    ]);
    const controller = new LogController(runtime);
    try {
      await controller.loadMore();
      expect(controller.getSnapshot().rows).toHaveLength(2);
      await controller.select(2, 10, { extend: true });
      expect(controller.getSnapshot().selected).toBe(0);
      expect(controller.getSnapshot().selectionAnchor).toBeNull();
      expect(controller.getSnapshot().notice).toBe(
        "Multi-commit selection is unavailable when history traversal can hide or interleave commits.",
      );

      const paged = createTestRuntime([
        { revisionId: "c0", parentRevisionIds: ["c1"] },
        { revisionId: "c1", parentRevisionIds: ["main"] },
        { revisionId: "branch", parentRevisionIds: ["main"] },
        { revisionId: "main", parentRevisionIds: [] },
      ]);
      const pagedController = new LogController(paged.runtime);
      try {
        await pagedController.loadMore();
        expect(pagedController.getSnapshot().rows).toHaveLength(2);
        await pagedController.select(2, 10, { extend: true });
        expect(pagedController.getSnapshot().selected).toBe(0);
        expect(pagedController.getSnapshot().selectionAnchor).toBeNull();
        expect(pagedController.getSnapshot().notice).toBe(
          "Multi-commit selection is unavailable when history traversal can hide or interleave commits.",
        );
      } finally {
        await pagedController.close();
      }
    } finally {
      await controller.close();
    }
  });

  test("stages another candidate page on refresh when holding the reading offset above row 0 leaves blank rows below", async () => {
    const ids = Array.from({ length: 10 }, (_, index) => `commit-${index}`);
    const makePagedSource = (onRead?: () => void): HistoryRuntime["source"] => {
      let cursor = 0;
      return {
        async read() {
          onRead?.();
          const slice = ids.slice(cursor, cursor + 5);
          cursor += slice.length;
          return {
            commits: slice.map((id, offset) => ({
              revisionId: id,
              displayId: id.slice(0, 8),
              parentRevisionIds:
                cursor - slice.length + offset + 1 < ids.length
                  ? [ids[cursor - slice.length + offset + 1]!]
                  : [],
              subject: id,
              authorName: "Ada",
              authoredAt: "2026-01-01T00:00:00Z",
              decorations: [],
            })),
            done: cursor >= ids.length,
          };
        },
        async close() {},
      };
    };
    let candidateReads = 0;
    const { runtime } = createTestRuntime([]);
    runtime.source = makePagedSource();
    runtime.reopenSource = async () =>
      makePagedSource(() => {
        candidateReads += 1;
      });
    const controller = new LogController(runtime);
    try {
      controller.togglePresentation("graph");
      while (!controller.getSnapshot().historyDone) await controller.loadMore();
      controller.setViewport(80, 12);
      await controller.select(6, 12);
      await controller.select(4, 12);
      const before = controller.planViewport(12);
      expect(before.top).toBeGreaterThan(0);
      expect(before.usedHeight).toBe(12);

      expect(await controller.refresh()).toBe(true);
      expect(candidateReads).toBe(2);
      const after = controller.planViewport(12);
      expect(after.selectedRowOffset).toBe(before.selectedRowOffset);
      expect(after.usedHeight).toBe(12);
    } finally {
      await controller.close();
    }
  });

  test("fills partial candidate pages on refresh at top 0 without draining on odd bodyHeight", async () => {
    const ids = Array.from({ length: 10 }, (_, index) => `top-${index}`);
    const makeSmallPagedSource = (onRead?: () => void): HistoryRuntime["source"] => {
      let cursor = 0;
      return {
        async read() {
          onRead?.();
          const slice = ids.slice(cursor, cursor + 2);
          cursor += slice.length;
          return {
            commits: slice.map((id, offset) => ({
              revisionId: id,
              displayId: id.slice(0, 8),
              parentRevisionIds:
                cursor - slice.length + offset + 1 < ids.length
                  ? [ids[cursor - slice.length + offset + 1]!]
                  : [],
              subject: id,
              authorName: "Ada",
              authoredAt: "2026-01-01T00:00:00Z",
              decorations: [],
            })),
            done: cursor >= ids.length,
          };
        },
        async close() {},
      };
    };
    let topZeroReads = 0;
    const { runtime } = createTestRuntime([]);
    runtime.source = makeSmallPagedSource();
    runtime.reopenSource = async () =>
      makeSmallPagedSource(() => {
        topZeroReads += 1;
      });
    const controller = new LogController(runtime);
    try {
      controller.togglePresentation("graph");
      controller.setViewport(80, 12);
      while (!controller.getSnapshot().historyDone) await controller.loadMore();
      expect(await controller.refresh()).toBe(true);
      expect(topZeroReads).toBe(3);
      expect(controller.planViewport(12).usedHeight).toBe(12);
    } finally {
      await controller.close();
    }

    const manyIds = Array.from({ length: 500 }, (_, index) => `odd-${index}`);
    let defaultReads = 0;
    const makeLargeSource = (style: "native" | "default"): HistoryRuntime["source"] => {
      let cursor = 0;
      const source: HistoryRuntime["source"] = {
        graphStyle: style,
        graphSnapshotId: "snap-odd",
        openGraph: async (next) => makeLargeSource(next),
        async read() {
          if (style === "default") defaultReads += 1;
          const slice = manyIds.slice(cursor, cursor + 50);
          cursor += slice.length;
          return {
            commits: slice.map((id, offset) => ({
              revisionId: id,
              displayId: id.slice(0, 8),
              parentRevisionIds:
                cursor - slice.length + offset + 1 < manyIds.length
                  ? [manyIds[cursor - slice.length + offset + 1]!]
                  : [],
              subject: id,
              authorName: "Ada",
              authoredAt: "2026-01-01T00:00:00Z",
              decorations: [],
              ...(style === "native"
                ? {
                    nativeGraph: {
                      body: ["@  ", "│  ", "│  "] as [string, string, string],
                      after: [],
                    },
                  }
                : {}),
            })),
            done: cursor >= manyIds.length,
          };
        },
        async close() {},
      };
      return source;
    };
    const oddRuntime = createTestRuntime([]).runtime;
    oddRuntime.source = makeLargeSource("default");
    const oddController = new LogController(oddRuntime);
    try {
      oddController.setViewport(80, 21);
      await oddController.loadMore();
      oddController.toggleNativeGraph();
      await settleTestGraph(oddController);
      expect(oddController.getSnapshot().graphStyle).toBe("native");
      await oddController.select(12, 21);
      expect(oddController.planViewport(21).top).toBeGreaterThan(0);
      defaultReads = 0;
      oddController.toggleNativeGraph();
      await settleTestGraph(oddController);
      expect(oddController.getSnapshot().graphStyle).toBe("default");
      expect(defaultReads).toBeLessThanOrEqual(2);
      expect(oddController.getSnapshot().historyDone).toBeFalse();
    } finally {
      await oddController.close();
    }
  });

  test("refresh drops a range that became interleaved and visual mode recovers cleanly", async () => {
    let phase = 0;
    const makeCommits = () =>
      phase === 0
        ? [
            { revisionId: "f2", parentRevisionIds: ["f1"] },
            { revisionId: "f1", parentRevisionIds: ["main"] },
            { revisionId: "main", parentRevisionIds: [] },
          ]
        : [
            { revisionId: "f2", parentRevisionIds: ["f1"] },
            { revisionId: "interleaved", parentRevisionIds: ["main"] },
            { revisionId: "f1", parentRevisionIds: ["main"] },
            { revisionId: "main", parentRevisionIds: [] },
          ];
    const makeSource = (): HistoryRuntime["source"] => {
      let done = false;
      return {
        async read() {
          if (done) return { commits: [], done: true };
          done = true;
          return {
            commits: makeCommits().map((entry) => ({
              revisionId: entry.revisionId,
              displayId: entry.revisionId,
              parentRevisionIds: entry.parentRevisionIds,
              subject: entry.revisionId,
              authorName: "Ada",
              authoredAt: "2026-01-01T00:00:00Z",
              decorations: [],
            })),
            done: true,
          };
        },
        async close() {},
      };
    };
    const { runtime } = createTestRuntime([]);
    runtime.source = makeSource();
    runtime.reopenSource = async () => makeSource();
    const controller = new LogController(runtime);
    try {
      await controller.loadMore();
      controller.beginVisualSelection();
      await controller.move(1, 10, { extend: true });
      expect(controller.getSelection()).toMatchObject({ newestIndex: 0, oldestIndex: 1, count: 2 });

      phase = 1;
      expect(await controller.refresh()).toBe(true);
      expect(controller.getSnapshot().selectionAnchor).toBeNull();
      expect(controller.getSnapshot().visualSelectionActive).toBeFalse();
      expect(controller.getSelection()).toMatchObject({ count: 1 });

      controller.beginVisualSelection();
      expect(controller.getSnapshot().visualSelectionActive).toBeTrue();
      expect(controller.getSnapshot().selectionAnchor).toBe(controller.getSnapshot().selected);
    } finally {
      await controller.close();
    }
  });

  test("cross-page refused extension leaves entryScroll, detachedView, and selectionAnchor intact", async () => {
    const { runtime } = createTestRuntime([
      { revisionId: "c0", parentRevisionIds: ["c1"] },
      {
        revisionId: "c1",
        parentRevisionIds: ["main", "h1", "h2"],
        graphCutoffParentRevisionIds: ["h1", "h2"],
      },
      { revisionId: "branch", parentRevisionIds: ["main"] },
      { revisionId: "main", parentRevisionIds: [] },
    ]);
    const controller = new LogController(runtime);
    try {
      controller.setViewport(80, 2);
      await controller.loadMore();
      await controller.move(1, 2, { extend: true });
      controller.scrollView(1, 2);
      expect(controller.getSnapshot().entryScroll).toBe(1);
      const observedBefore = controller.getSnapshot();
      const observedAnchors: Array<number | null> = [];
      const unsubscribe = controller.subscribe(() => {
        observedAnchors.push(controller.getSnapshot().selectionAnchor);
      });
      await controller.select(2, 2, { extend: true });
      unsubscribe();
      expect(controller.getSnapshot().selectionAnchor).toBe(0);
      expect(controller.getSnapshot().selected).toBe(1);
      expect(controller.getSnapshot().entryScroll).toBe(observedBefore.entryScroll);
      expect(controller.getSnapshot().notice).toBe(
        "Multi-commit selection is unavailable when history traversal can hide or interleave commits.",
      );
      expect(observedAnchors.every((value) => value === 0)).toBeTrue();

      const detached = createTestRuntime([
        { revisionId: "d0", parentRevisionIds: ["d1"] },
        { revisionId: "d1", parentRevisionIds: ["main"] },
        { revisionId: "branch", parentRevisionIds: ["main"] },
        { revisionId: "main", parentRevisionIds: [] },
      ]);
      const detachedController = new LogController(detached.runtime);
      try {
        detachedController.setViewport(80, 2);
        await detachedController.loadMore();
        await detachedController.move(1, 2, { extend: true });
        detachedController.scrollView(-2, 2);
        const beforeDetached = detachedController.getSnapshot();
        expect(beforeDetached.detachedView).not.toBeNull();
        await detachedController.select(2, 2, { extend: true });
        expect(detachedController.getSnapshot().detachedView).toEqual(beforeDetached.detachedView);
        expect(detachedController.getSnapshot().selectionAnchor).toBe(0);
        expect(detachedController.getSnapshot().selected).toBe(1);
      } finally {
        await detachedController.close();
      }
    } finally {
      await controller.close();
    }
  });

  test("range keys pressed while a jump loads extend from where it lands", async () => {
    const entries = [
      { revisionId: "other", parentRevisionIds: [] },
      { revisionId: "b3", parentRevisionIds: ["b2"] },
      { revisionId: "b2", parentRevisionIds: ["b1"] },
      { revisionId: "b1", parentRevisionIds: [] },
    ];
    const range = async (keys: (controller: LogController) => Promise<unknown>) => {
      const controller = new LogController(createTestRuntime(entries, [], 1).runtime);
      try {
        await controller.loadMore();
        expect(controller.getSnapshot().rows).toHaveLength(1);
        const settled = keys(controller);
        // The highlight still waits on the first row, so the keys really raced the load.
        expect(controller.getSnapshot().selected).toBe(0);
        await settled;
        await controller.settleNavigation();
        const { selected, selectionAnchor, notice } = controller.getSnapshot();
        return { selected, selectionAnchor, refused: Boolean(notice) };
      } finally {
        await controller.close();
      }
    };
    const down = { selected: 3, selectionAnchor: 1, refused: false };
    expect(
      await range((log) => {
        void log.move(1, 10);
        void log.move(1, 10, { extend: true });
        return log.move(1, 10, { extend: true });
      }),
    ).toEqual(down);
    expect(
      await range((log) => {
        void log.move(1, 10);
        return log.select(3, 10, { extend: true });
      }),
    ).toEqual(down);
    // End and Find learn their row only once everything is loaded.
    const up = { selected: 2, selectionAnchor: 3, refused: false };
    expect(
      await range((log) => {
        void log.last(10);
        return log.move(-1, 10, { extend: true });
      }),
    ).toEqual(up);
    expect(
      await range((log) => {
        void log.search("b1", 1, 10);
        return log.move(-1, 10, { extend: true });
      }),
    ).toEqual(up);
    // A plain key replaces the jump and the range waiting for it.
    expect(
      await range((log) => {
        const replaced = [log.last(10), log.move(1, 10, { extend: true })];
        return Promise.all([log.first(10), ...replaced]);
      }),
    ).toEqual({ selected: 0, selectionAnchor: null, refused: false });
  });

  test("a range refused after a jump leaves the highlight, and a mark, where the jump lands", async () => {
    const controller = new LogController(
      createTestRuntime(
        ["a", "b", "c", "d"].map((revisionId) => ({ revisionId, parentRevisionIds: ["main"] })),
        [],
        1,
      ).runtime,
    );
    try {
      await controller.loadMore();
      void controller.move(2, 10);
      void controller.move(1, 10, { extend: true });
      void controller.move(-1, 10, { extend: true });
      expect(await controller.queueRevisionSelection()).toBe("changed");
      expect(controller.getSnapshot()).toMatchObject({
        selected: 2,
        selectionAnchor: null,
        marks: [{ revisionId: "c" }],
      });
      expect(controller.getSnapshot().notice).toContain("Multi-commit selection is unavailable");
    } finally {
      await controller.close();
    }
  });

  test("Esc drops range keys that still wait for rows and lets the jump land", async () => {
    const entries = [
      { revisionId: "a", parentRevisionIds: ["b"] },
      { revisionId: "b", parentRevisionIds: ["c"] },
      { revisionId: "c", parentRevisionIds: [] },
    ];
    for (const jump of [true, false]) {
      const controller = new LogController(createTestRuntime(entries, [], 1).runtime);
      try {
        await controller.loadMore();
        const work = [
          ...(jump ? [controller.move(1, 10)] : []),
          controller.move(1, 10, { extend: true }),
        ];
        expect(controller.isNavigating()).toBeTrue();
        expect(
          isHistoryCommandEnabled("hunk.history.clearSelection", controller.getSnapshot()),
        ).toBeTrue();
        // Without a jump, let the range key start loading its own row first.
        if (!jump) await Promise.resolve();
        expect(controller.clearReviewRange()).toBeTrue();
        await Promise.all(work);
        expect(controller.getSnapshot()).toMatchObject({
          selected: jump ? 1 : 0,
          selectionAnchor: null,
          rangeWaiting: false,
        });
        expect(controller.isNavigating()).toBeFalse();
        await controller.move(1, 10);
        expect(controller.getSnapshot().selected).toBe(jump ? 2 : 1);
      } finally {
        await controller.close();
      }
    }
  });

  test("a failed load or a Find without a match keeps its message and drops waiting range keys", async () => {
    const entries = [
      { revisionId: "a", parentRevisionIds: ["b"] },
      { revisionId: "b", parentRevisionIds: ["c"] },
      { revisionId: "c", parentRevisionIds: [] },
    ];
    for (const [message, jump, selected] of [
      ["offline", (log: LogController) => log.move(2, 10), 1],
      ["offline", (log: LogController) => log.last(10), 1],
      ["No match for zzz", (log: LogController) => log.search("zzz", 1, 10), 0],
    ] as const) {
      const { runtime } = createTestRuntime(entries);
      const read = runtime.source.read;
      let reads = 0;
      runtime.source.read = async (options) => {
        if (message === "offline" && ++reads > 1) throw new Error("offline");
        return read(options);
      };
      const controller = new LogController(runtime);
      try {
        await controller.loadMore();
        expect(controller.getSnapshot().rows).toHaveLength(2);
        void jump(controller);
        // Run anyway, this key would show a range of the two loaded rows.
        await controller.select(selected === 0 ? 1 : 0, 10, { extend: true });
        expect(controller.getSnapshot()).toMatchObject({
          selected,
          selectionAnchor: null,
          notice: message,
          rangeWaiting: false,
        });
      } finally {
        await controller.close();
      }
    }
  });

  test("history stays busy between a jump and its waiting range key", async () => {
    const controller = new LogController(
      createTestRuntime(
        [
          { revisionId: "a", parentRevisionIds: ["b"] },
          { revisionId: "b", parentRevisionIds: ["c"] },
          { revisionId: "c", parentRevisionIds: [] },
        ],
        [],
        1,
      ).runtime,
    );
    try {
      await controller.loadMore();
      let landed: boolean | undefined;
      const jump = controller.move(1, 10).then(() => {
        landed = controller.isNavigating();
      });
      const extended = controller.move(1, 10, { extend: true });
      await jump;
      expect(landed).toBeTrue();
      await extended;
      expect(controller.getSnapshot()).toMatchObject({ selected: 2, selectionAnchor: 1 });
      expect(controller.isNavigating()).toBeFalse();
    } finally {
      await controller.close();
    }
  });

  test("a mark pressed while a range key waits goes to the row the range ends on", async () => {
    const controller = new LogController(
      createTestRuntime([
        { revisionId: "a", parentRevisionIds: ["b"] },
        { revisionId: "b", parentRevisionIds: ["c"] },
        { revisionId: "c", parentRevisionIds: [] },
      ]).runtime,
    );
    try {
      await controller.loadMore();
      void controller.select(2, 10, { extend: true });
      expect(controller.getSnapshot().selected).toBe(0);
      expect(await controller.queueRevisionSelection()).toBe("changed");
      expect(controller.getSnapshot()).toMatchObject({ selected: 2, marks: [{ revisionId: "c" }] });
    } finally {
      await controller.close();
    }
  });

  test("any other navigation drops waiting range keys at once, so Esc has nothing to clear", async () => {
    const hidden = Array.from({ length: 30 }, (_, index) => `hidden-${index}`);
    const actions: Array<[string, (log: LogController) => unknown]> = [
      ["page inside a tall entry", (log) => log.page(1, 10)],
      ["End", (log) => log.last(10)],
      ["next match", (log) => log.findMatch(1, 10)],
      ["Find with nothing typed", (log) => (log.setSearch(""), log.findMatch(1, 10))],
      ["a plain key", (log) => log.first(10)],
      ["a review range", (log) => log.beginVisualSelection()],
    ];
    for (const [name, act] of actions) {
      const controller = new LogController(
        createTestRuntime(
          [
            {
              revisionId: "a",
              parentRevisionIds: ["b", ...hidden],
              graphCutoffParentRevisionIds: hidden,
            },
            { revisionId: "b", parentRevisionIds: [] },
          ],
          [],
          1,
        ).runtime,
      );
      try {
        await controller.loadMore();
        controller.setSearch("b");
        const waiting = controller.move(1, 10, { extend: true });
        expect(controller.getSnapshot().rangeWaiting, name).toBeTrue();
        const next = act(controller);
        expect(controller.getSnapshot().rangeWaiting, name).toBeFalse();
        await Promise.all([waiting, next]);
        expect(controller.isNavigating(), name).toBeFalse();
        if (name !== "a review range")
          expect(controller.getSnapshot().selectionAnchor, name).toBeNull();
      } finally {
        await controller.close();
      }
    }
  });

  test("a page key at either end still replaces a jump that is loading", async () => {
    const { runtime } = createTestRuntime(["a", "b", "c", "d", "e", "f"]);
    const controller = new LogController(runtime);
    try {
      await controller.loadMore();
      const jump = controller.last(10);
      await controller.page(-1, 10);
      await jump;
      expect(controller.getSnapshot().selected).toBe(0);

      await controller.last(10);
      expect(controller.getSnapshot().selected).toBe(5);
      // Nothing is above the first row, but the page key still replaces a waiting range key.
      const waiting = createTestRuntime(
        [
          { revisionId: "a", parentRevisionIds: ["b"] },
          { revisionId: "b", parentRevisionIds: [] },
        ],
        [],
        1,
      );
      const first = new LogController(waiting.runtime);
      await first.loadMore();
      const range = first.move(1, 10, { extend: true });
      await Promise.all([first.page(-1, 10), range]);
      expect(first.getSnapshot()).toMatchObject({ selected: 0, selectionAnchor: null });
      await first.close();

      const up = controller.move(-4, 10);
      await controller.page(1, 10);
      await up;
      expect(controller.getSnapshot().selected).toBe(5);
    } finally {
      await controller.close();
    }
  });

  test("repeated pageDown and halfPageDown at EOF hold maximum entryScroll on cutoff and nativeGraph rows", async () => {
    const cutoffs = Array.from({ length: 22 }, (_, index) => `hidden-${index}`);
    const { runtime } = createTestRuntime([
      {
        revisionId: "only",
        parentRevisionIds: cutoffs,
        graphCutoffParentRevisionIds: cutoffs,
      },
    ]);
    const controller = new LogController(runtime);
    try {
      controller.togglePresentation("graph");
      await controller.loadMore();
      expect(controller.getSnapshot().historyDone).toBeTrue();
      await controller.page(1, 10);
      expect(controller.getSnapshot().entryScroll).toBe(10);
      await controller.page(1, 10);
      expect(controller.getSnapshot().entryScroll).toBe(14);
      await controller.page(1, 10);
      expect(controller.getSnapshot().entryScroll).toBe(14);
      await controller.halfPage(1, 10);
      expect(controller.getSnapshot().entryScroll).toBe(14);
      await controller.page(-1, 10);
      expect(controller.getSnapshot().entryScroll).toBe(4);
      await controller.page(-1, 10);
      expect(controller.getSnapshot().entryScroll).toBe(0);
      await controller.page(-1, 10);
      expect(controller.getSnapshot().entryScroll).toBe(0);
    } finally {
      await controller.close();
    }

    const nativeRuntime = createTestRuntime([]).runtime;
    nativeRuntime.initialGraphView = true;
    let done = false;
    nativeRuntime.source = {
      graphStyle: "native",
      async read() {
        if (done) return { commits: [], done: true };
        done = true;
        return {
          commits: [
            {
              revisionId: "native-only",
              displayId: "native-o",
              parentRevisionIds: [],
              subject: "Native body only",
              authorName: "Ada",
              authoredAt: "2026-01-01T00:00:00Z",
              decorations: [],
              // `~` keeps the third row, so the revision is taller than the window.
              nativeGraph: { body: ["@  ", "│  ", "~  "], after: [] },
            },
          ],
          done: true,
        };
      },
      async close() {},
    };
    const nativeController = new LogController(nativeRuntime);
    try {
      nativeController.setViewport(80, 2);
      await nativeController.loadMore();
      await nativeController.halfPage(1, 2);
      expect(nativeController.getSnapshot().entryScroll).toBe(1);
      await nativeController.halfPage(1, 2);
      expect(nativeController.getSnapshot().entryScroll).toBe(1);
    } finally {
      await nativeController.close();
    }
  });

  test("refresh stages another page to keep a detached view near page 1 EOF from jumping up", async () => {
    const ids = Array.from({ length: 20 }, (_, index) => `d-${index}`);
    const makeSource = (onRead?: () => void): HistoryRuntime["source"] => {
      let cursor = 0;
      return {
        async read() {
          onRead?.();
          const slice = ids.slice(cursor, cursor + 10);
          cursor += slice.length;
          return {
            commits: slice.map((id, offset) => ({
              revisionId: id,
              displayId: id,
              parentRevisionIds:
                cursor - slice.length + offset + 1 < ids.length
                  ? [ids[cursor - slice.length + offset + 1]!]
                  : [],
              subject: id,
              authorName: "Ada",
              authoredAt: "2026-01-01T00:00:00Z",
              decorations: [],
            })),
            done: cursor >= ids.length,
          };
        },
        async close() {},
      };
    };
    let reopenReads = 0;
    const { runtime } = createTestRuntime([]);
    runtime.source = makeSource();
    runtime.reopenSource = async () =>
      makeSource(() => {
        reopenReads += 1;
      });
    const controller = new LogController(runtime);
    try {
      controller.togglePresentation("graph");
      controller.setViewport(80, 12);
      while (!controller.getSnapshot().historyDone) await controller.loadMore();
      controller.scrollView(18, 12);
      expect(controller.getSnapshot().detachedView?.revisionId).toBe("d-9");
      expect(controller.planViewport(12).top).toBe(9);

      expect(await controller.refresh()).toBe(true);
      expect(reopenReads).toBe(2);
      expect(controller.getSnapshot().detachedView?.revisionId).toBe("d-9");
      expect(controller.planViewport(12).top).toBe(9);

      reopenReads = 0;
      controller.scrollView(-9, 12);
      expect(controller.getSnapshot().detachedView).toMatchObject({
        revisionId: "d-4",
        offset: 1,
      });
      expect(controller.planViewport(12)).toMatchObject({ top: 4, topClip: 1 });
      expect(await controller.refresh()).toBe(true);
      expect(reopenReads).toBe(2);
      expect(controller.planViewport(12)).toMatchObject({ top: 4, topClip: 1 });
    } finally {
      await controller.close();
    }

    let shrunken = false;
    let shrinkReads = 0;
    const shrinkIds = Array.from({ length: 100 }, (_, index) => `s-${index}`);
    const makeShrinkSource = (trackReads: boolean): HistoryRuntime["source"] => {
      let cursor = 0;
      return {
        async read() {
          if (trackReads) shrinkReads += 1;
          const slice = shrinkIds.slice(cursor, cursor + 20);
          cursor += slice.length;
          return {
            commits: slice.map((id, offset) => ({
              revisionId: id,
              displayId: id,
              parentRevisionIds:
                id === "s-2" && !shrunken
                  ? ["s-3", "h1", "h2", "h3", "h4"]
                  : cursor - slice.length + offset + 1 < shrinkIds.length
                    ? [shrinkIds[cursor - slice.length + offset + 1]!]
                    : [],
              ...(id === "s-2" && !shrunken
                ? { graphCutoffParentRevisionIds: ["h1", "h2", "h3", "h4"] }
                : {}),
              subject: id,
              authorName: "Ada",
              authoredAt: "2026-01-01T00:00:00Z",
              decorations: [],
            })),
            done: cursor >= shrinkIds.length,
          };
        },
        async close() {},
      };
    };
    const shrinkRuntime = createTestRuntime([]).runtime;
    shrinkRuntime.source = makeShrinkSource(false);
    shrinkRuntime.reopenSource = async () => makeShrinkSource(true);
    const shrinkController = new LogController(shrinkRuntime);
    try {
      shrinkController.togglePresentation("graph");
      shrinkController.setViewport(80, 12);
      await shrinkController.loadMore();
      shrinkController.scrollView(8, 12);
      expect(shrinkController.getSnapshot().detachedView).toMatchObject({
        revisionId: "s-2",
        offset: 4,
      });
      shrunken = true;
      expect(await shrinkController.refresh()).toBe(true);
      expect(shrinkReads).toBe(1);
      expect(shrinkController.getSnapshot().historyDone).toBeFalse();
    } finally {
      await shrinkController.close();
    }
  });
});

describe("queueRevisionSelection during refresh (#hk-194)", () => {
  const entry = (revisionId: string, logicalId = `change-${revisionId}`, isDivergent = false) => ({
    revisionId,
    logicalId,
    isDivergent,
  });

  test("waits out refresh and handRefresh, follows non-divergent rewrites, and refuses gone or divergent targets", async () => {
    for (const scenario of [
      "unchanged",
      "rewritten",
      "gone",
      "divergent",
      "sibling-divergent",
      "double-toggle",
      "cleared",
      "hand-behind-auto",
    ] as const) {
      const initial =
        scenario === "sibling-divergent"
          ? [entry("A"), entry("C2", "change-C", true), entry("C1", "change-C", true)]
          : [entry("A"), entry("B"), entry("C")];
      const f = createTestRuntime(initial);
      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
      const secondGate = new Promise<void>((resolve) => (releaseSecond = resolve));
      let reopenCount = 0;
      const reopen = f.runtime.reopenSource.bind(f.runtime);
      f.runtime.reopenSource = async (signal) => {
        reopenCount += 1;
        await (reopenCount === 1 ? firstGate : secondGate);
        return reopen(signal);
      };
      const controller = new LogController(f.runtime);
      try {
        await controller.loadMore();
        await controller.select(2, 10);
        const firstRefresh = controller.refresh();
        const handRefresh =
          scenario === "hand-behind-auto" ? controller.refreshByHand() : undefined;
        if (scenario !== "hand-behind-auto") releaseSecond();
        const firstMark = controller.queueRevisionSelection();
        const secondMark =
          scenario === "double-toggle" ? controller.queueRevisionSelection() : undefined;
        if (scenario === "cleared") controller.clearRevisionMarks();
        if (scenario === "rewritten")
          f.setHistory([entry("A"), entry("B"), entry("C1", "change-C")]);
        else if (scenario === "gone") f.setHistory([entry("A"), entry("B")]);
        else if (scenario === "divergent")
          f.setHistory([entry("A"), entry("C1", "change-C", true), entry("C2", "change-C", true)]);
        else if (scenario === "sibling-divergent")
          f.setHistory([entry("A"), entry("C2", "change-C", false)]);
        releaseFirst();
        await firstRefresh;
        if (handRefresh) {
          expect(controller.isRefreshing()).toBeTrue();
          expect(controller.getSnapshot().marks).toEqual([]);
          f.setHistory([entry("A"), entry("B"), entry("C1", "change-C")]);
          releaseSecond();
          await handRefresh;
        }
        const outcome = await firstMark;
        const secondOutcome = secondMark ? await secondMark : undefined;
        const markedIds = controller
          .getSnapshot()
          .marks.map((mark) => (mark.kind === "resolved" ? mark.revisionId : mark.mark.revisionId));
        if (scenario === "unchanged") {
          expect(outcome).toBe("changed");
          expect(markedIds).toEqual(["C"]);
        } else if (scenario === "rewritten" || scenario === "hand-behind-auto") {
          expect(outcome).toBe("changed");
          expect(markedIds).toEqual(["C1"]);
        } else if (scenario === "double-toggle") {
          expect([outcome, secondOutcome]).toEqual(["changed", "changed"]);
          expect(markedIds).toEqual([]);
        } else if (scenario === "cleared") {
          expect(outcome).toBe("cancelled");
          expect(markedIds).toEqual([]);
        } else {
          expect(outcome).toBe("unavailable");
          expect(markedIds).toEqual([]);
        }
      } finally {
        releaseFirst();
        releaseSecond();
        await controller.close();
      }
    }
  });

  test("m and a graph switch pressed while a refresh is held both finish without deadlock", async () => {
    const { runtime, makeSource } = createTestGraphRuntime(["c1", "c2"]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    runtime.reopenSource = async () => {
      await gate;
      return makeSource("default");
    };
    const controller = new LogController(runtime);
    try {
      await controller.loadMore();
      const refreshing = controller.refresh();
      const marking = controller.queueRevisionSelection();
      const switching = controller.stageGraph("native");
      await Bun.sleep(10);
      release();
      expect(await refreshing).toBeTrue();
      expect(await marking).toBe("changed");
      expect(await switching).toBeTrue();
      expect(controller.getSnapshot().graphStyle).toBe("native");
      expect(controller.getSnapshot().marks).toMatchObject([
        { kind: "resolved", revisionId: "c1" },
      ]);
    } finally {
      release();
      await controller.close();
    }
  });

  test("m pressed while last() or findMatch() is still loading marks the row the jump lands on, with and without a refresh", async () => {
    const all = ["A", "B", "C", "D", "E", "F"].map((id) => entry(id));
    for (const jumpKind of ["last", "findMatch"] as const) {
      for (const withRefresh of [false, true]) {
        const f = createTestRuntime(all, [], 2);
        let releaseJump!: () => void;
        const jumpGate = new Promise<void>((resolve) => (releaseJump = resolve));
        let pageReads = 0;
        const originalRead = f.runtime.source.read.bind(f.runtime.source);
        f.runtime.source.read = async (options) => {
          pageReads += 1;
          if (pageReads > 1) await jumpGate;
          return originalRead(options);
        };
        let releaseRefresh!: () => void;
        const refreshGate = new Promise<void>((resolve) => (releaseRefresh = resolve));
        const reopen = f.runtime.reopenSource.bind(f.runtime.reopenSource);
        f.runtime.reopenSource = async (signal) => {
          const source = await reopen(signal);
          let reads = 0;
          const read = source.read.bind(source);
          return {
            ...source,
            read: async (options) => {
              reads += 1;
              if (reads === 1) await refreshGate;
              return read(options);
            },
          };
        };
        const controller = new LogController(f.runtime);
        try {
          await controller.loadMore();
          const refresh = withRefresh ? controller.refreshByHand() : null;
          if (withRefresh) await Bun.sleep(5);
          const jumping = jumpKind === "last" ? controller.last(20) : controller.search("F", 1, 20);
          const marking = controller.queueRevisionSelection();
          releaseJump();
          await jumping;
          releaseRefresh();
          await refresh;
          expect(await marking).toBe("changed");
          expect(controller.getSelectedRow()?.commit.revisionId).toBe("F");
          expect(controller.getSnapshot().marks).toMatchObject([
            { kind: "resolved", revisionId: "F" },
          ]);
        } finally {
          releaseJump();
          releaseRefresh();
          await controller.close();
        }
      }
    }
  });

  test("refreshAfterMutation returns false without spinning when closed with a pending mark", async () => {
    const f = createTestRuntime([entry("A"), entry("B"), entry("C")]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const reopen = f.runtime.reopenSource.bind(f.runtime);
    f.runtime.reopenSource = async (signal) => {
      await gate;
      return reopen(signal);
    };
    const controller = new LogController(f.runtime);
    try {
      await controller.loadMore();
      const refreshing = controller.refresh();
      void controller.queueRevisionSelection();
      let checks = 0;
      const after = controller.refreshAfterMutation(() => {
        if (++checks > 100) throw new Error("spinning");
        return true;
      });
      const closing = controller.close();
      release();
      await refreshing;
      expect(await after).toBeFalse();
      expect(checks).toBeLessThan(10);
      await closing;
    } finally {
      release();
      await controller.close();
    }
  });
});
