import { expect, test } from "bun:test";
import { historyNoticeText, NO_NOTICES, type HistoryNotices } from "./noticeLine";

const ROWS = { rowCount: 3, done: true, isAppliedQuery: false };
const EMPTY = { rowCount: 0, done: true, isAppliedQuery: false };

test.each([
  [{}, ROWS, ""],
  [{}, EMPTY, "No commits found."],
  // Still reading, or a revset whose own list says that nothing matches.
  [{}, { ...EMPTY, done: false }, ""],
  [{}, { ...EMPTY, isAppliedQuery: true }, ""],
  [{ startup: ["a", "b"] }, ROWS, "a • b"],
  [{ startup: ["a"] }, EMPTY, "a • No commits found."],
  [{ said: "Saved." }, EMPTY, "Saved."],
  [{ said: "Could not open: a", startup: ["a"] }, ROWS, "Could not open: a • a"],
  [{ pageError: "locked" }, EMPTY, "locked"],
  [{ said: "Saved.", pageError: "locked" }, ROWS, "Saved."],
] satisfies Array<[Partial<HistoryNotices>, typeof ROWS, string]>)(
  "%j with %j reads %j",
  (notices, history, text) => {
    expect(historyNoticeText({ ...NO_NOTICES, ...notices }, history)).toBe(text);
  },
);
