import { expect, test } from "bun:test";
import type { HistoryDestinationLookup } from "../../core/history/destinationLookup";
import type { ExtensionVcsHistoryCommit, ExtensionVcsHistoryPage } from "../../extension-api/types";
import { findHistoryDestinations } from "./findDestination";

/** Supply independent exact commit identities for lookup ordering and deduplication. */
function createTestDestinationCommit(revisionId: string): ExtensionVcsHistoryCommit {
  return {
    revisionId,
    displayId: revisionId,
    parentRevisionIds: [],
    subject: revisionId,
    authorName: "Test",
    authoredAt: "2026-10-23T00:00:00Z",
    decorations: [],
  };
}
type TestDestinationRead = {
  page?: ExtensionVcsHistoryPage;
  read?: () => Promise<ExtensionVcsHistoryPage>;
  open?: () => Promise<void>;
  fail?: string;
  closeFail?: boolean;
};
/** Record cursor ownership separately from read outcomes, without accepting any replacement. */
function createTestDestinationLookup(names: TestDestinationRead, id: TestDestinationRead = {}) {
  const opened: Array<{ kind: "expression"; expression: string; maxCount?: number }> = [];
  const readLimits: number[] = [];
  const closed: string[] = [];
  let accepted = 0;
  const lookup: HistoryDestinationLookup = {
    expressions: () => ({ names: "names", id: "id" }),
    query: {
      async open(target) {
        if (target.kind !== "expression") throw new Error("Unexpected launch read");
        opened.push(target);
        const next = target.expression === "names" ? names : id;
        await next.open?.();
        return {
          async read({ limit }) {
            readLimits.push(limit);
            if (next.fail) throw new Error(next.fail);
            return next.read ? next.read() : (next.page ?? { commits: [], done: true });
          },
          async close() {
            closed.push(target.expression);
            if (next.closeFail) throw new Error("Cursor cleanup failed");
          },
        };
      },
      async accept() {
        accepted += 1;
      },
    },
  };
  return {
    lookup,
    opened,
    readLimits,
    closed,
    get accepted() {
      return accepted;
    },
  };
}

test("ambiguous ID preserves names, closes both cursors and never accepts a source", async () => {
  const commit = createTestDestinationCommit("A");
  const f = createTestDestinationLookup(
    { page: { commits: [commit], done: true } },
    { fail: "ambiguous prefix" },
  );
  expect(await findHistoryDestinations(f.lookup, "tes", new AbortController().signal)).toEqual({
    matches: [{ commit, byId: false }],
    overflow: false,
  });
  expect(f.opened).toEqual([
    { kind: "expression", expression: "names", maxCount: 21 },
    { kind: "expression", expression: "id", maxCount: 2 },
  ]);
  expect(f.readLimits).toEqual([21, 2]);
  expect(f.closed).toEqual(["names", "id"]);
  expect(f.accepted).toBe(0);
});

test("exact IDs deduplicate names and reserve the last bounded slot when distinct", async () => {
  const names = Array.from({ length: 21 }, (_, index) => createTestDestinationCommit(`N${index}`));
  const exact = createTestDestinationCommit("EXACT");
  const f = createTestDestinationLookup(
    { page: { commits: names, done: true } },
    { page: { commits: [exact], done: true } },
  );
  const found = await findHistoryDestinations(f.lookup, "id", new AbortController().signal);
  expect(found.matches).toHaveLength(20);
  expect(found.matches.slice(0, 19).map((match) => match.commit.revisionId)).toEqual(
    names.slice(0, 19).map((commit) => commit.revisionId),
  );
  expect(found.matches[19]).toEqual({ commit: exact, byId: true });
  expect(found.overflow).toBe(true);
  const duplicate = createTestDestinationLookup(
    { page: { commits: [exact, exact], done: true } },
    { page: { commits: [exact], done: true } },
  );
  expect(
    (await findHistoryDestinations(duplicate.lookup, "id", new AbortController().signal)).matches,
  ).toEqual([{ commit: exact, byId: false }]);
});

test("non-done pages disclose incompleteness and ambiguous multirow IDs are not exact matches", async () => {
  const f = createTestDestinationLookup(
    { page: { commits: [], done: false } },
    {
      page: {
        commits: [createTestDestinationCommit("A"), createTestDestinationCommit("B")],
        done: true,
      },
    },
  );
  expect(await findHistoryDestinations(f.lookup, "id", new AbortController().signal)).toEqual({
    matches: [],
    overflow: true,
  });
});

test("name failure closes once and does not attempt ID fallback", async () => {
  const f = createTestDestinationLookup({ fail: "names failed" });
  await expect(
    findHistoryDestinations(f.lookup, "tes", new AbortController().signal),
  ).rejects.toThrow("names failed");
  expect(f.closed).toEqual(["names"]);
  expect(f.opened).toHaveLength(1);
});

test("optional ID lookup never hides cursor cleanup failure", async () => {
  const f = createTestDestinationLookup({}, { fail: "ambiguous prefix", closeFail: true });
  await expect(
    findHistoryDestinations(f.lookup, "tes", new AbortController().signal),
  ).rejects.toThrow("Cursor cleanup failed");
  expect(f.closed).toEqual(["names", "id"]);
});

for (const when of ["open", "read"] as const) {
  test(`abort during ${when} closes a late cursor exactly once and publishes no matches`, async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const f = createTestDestinationLookup(
      when === "open"
        ? {
            open: async () => {
              started();
              await gate;
            },
          }
        : {
            read: async () => {
              started();
              await gate;
              return { commits: [createTestDestinationCommit("late")], done: true };
            },
          },
    );
    const abort = new AbortController();
    const work = findHistoryDestinations(f.lookup, "tes", abort.signal);
    const observed = work.then(
      () => ({ resolved: true }),
      (error: unknown) => ({ error }),
    );
    await ready;
    abort.abort();
    release();
    expect(await observed).toHaveProperty("error");
    expect(f.closed).toEqual(["names"]);
    expect(f.opened).toHaveLength(1);
    expect(f.accepted).toBe(0);
  });
}
