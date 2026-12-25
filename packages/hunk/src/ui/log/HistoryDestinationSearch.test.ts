import { expect, test } from "bun:test";
import type { HistoryDestinationLookup } from "../../core/history/destinationLookup";
import type { ExtensionVcsHistoryCommit, ExtensionVcsHistoryPage } from "../../extension-api/types";
import {
  HistoryDestinationSearch,
  historyDestinationSearchStatus,
} from "./HistoryDestinationSearch";

/** Create independently named query rows for stale-result assertions. */
function createTestSearchCommit(id: string): ExtensionVcsHistoryCommit {
  return {
    revisionId: id,
    displayId: id,
    subject: id,
    parentRevisionIds: [],
    authorName: "Test",
    authoredAt: "2026-10-23T00:00:00Z",
    decorations: [],
  };
}
/** Control a late cursor without depending on timing or provider signal cooperation. */
function deferredTestSearch<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { resolve, promise };
}

test("edits invalidate old matches and a late old search cannot overwrite the new draft", async () => {
  const old = deferredTestSearch<ExtensionVcsHistoryPage>();
  const started = deferredTestSearch<void>();
  const closed: string[] = [];
  const lookup: HistoryDestinationLookup = {
    expressions: (text) => ({ names: text }),
    query: {
      async open(target) {
        if (target.kind !== "expression") throw new Error("unexpected launch");
        return {
          async read() {
            if (target.expression === "old") {
              started.resolve();
              return old.promise;
            }
            return { commits: [createTestSearchCommit(target.expression)], done: true };
          },
          async close() {
            closed.push(target.expression);
          },
        };
      },
      async accept() {
        throw new Error("Search must never accept a query");
      },
    },
  };
  const search = new HistoryDestinationSearch(lookup, () => {});
  search.edit("old");
  const first = search.submit();
  await started.promise;
  search.edit("new");
  expect(search.chosen()).toBeNull();
  await search.submit();
  expect(search.chosen()?.revisionId).toBe("new");
  old.resolve({ commits: [createTestSearchCommit("late")], done: true });
  await first;
  expect(search.chosen()?.revisionId).toBe("new");
  expect(closed).toEqual(["new", "old"]);
  search.edit("again");
  expect(search.getSnapshot().matches).toEqual([]);
  expect(historyDestinationSearchStatus(search.getSnapshot())).toBe("Enter searches.");
  await search.close();
});

test("close awaits the pending cursor and prevents every late publication or choice", async () => {
  const page = deferredTestSearch<ExtensionVcsHistoryPage>();
  const started = deferredTestSearch<void>();
  const states: string[] = [];
  let opens = 0;
  let closes = 0;
  const lookup: HistoryDestinationLookup = {
    expressions: () => ({ names: "pending" }),
    query: {
      async open() {
        opens += 1;
        return {
          read: async () => {
            started.resolve();
            return page.promise;
          },
          close: async () => {
            closes += 1;
          },
        };
      },
      async accept() {
        throw new Error("unexpected accept");
      },
    },
  };
  const search = new HistoryDestinationSearch(lookup, (state) => {
    states.push(state.phase);
  });
  await search.submit();
  expect(opens).toBe(0);
  search.edit("pending");
  const work = search.submit();
  await started.promise;
  await search.submit();
  expect(opens).toBe(1);
  let settled = false;
  const closing = search.close().then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  page.resolve({ commits: [createTestSearchCommit("late")], done: true });
  await Promise.all([work, closing]);
  expect(closes).toBe(1);
  expect(states).toEqual(["typed", "searching"]);
  expect(search.chosen()).toBeNull();
});

test("failed search remains editable and bounded match navigation never wraps to another row", async () => {
  const lookup: HistoryDestinationLookup = {
    expressions: (text) => (text === "fail" ? { refused: "Not searchable" } : { names: text }),
    query: {
      async open() {
        return {
          read: async () => ({
            commits: [createTestSearchCommit("A"), createTestSearchCommit("B")],
            done: true,
          }),
          close: async () => {},
        };
      },
      async accept() {
        throw new Error("unexpected accept");
      },
    },
  };
  const search = new HistoryDestinationSearch(lookup, () => {});
  search.edit("fail");
  await search.submit();
  expect(search.getSnapshot().phase).toBe("failed");
  expect(search.getSnapshot().reason).toBe("Not searchable");
  search.edit("ok");
  await search.submit();
  expect(historyDestinationSearchStatus(search.getSnapshot())).toBe(
    "2 matches. Enter makes the highlighted one the destination.",
  );
  search.move(10);
  expect(search.chosen()?.revisionId).toBe("B");
  search.move(-10);
  expect(search.chosen()?.revisionId).toBe("A");
  await search.close();
});
