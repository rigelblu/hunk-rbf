import { describe, expect, test } from "bun:test";
import type { ExtensionVcsHistoryChangedFile } from "../../extension-api/types";
import {
  enterFiles,
  isSameChange,
  planFileWindow,
  reconcileFiles,
  toggleFile,
  type HistoryFileEntry,
} from "./fileSelection";

const file = (path: string, previousPath?: string): ExtensionVcsHistoryChangedFile => ({
  path,
  changeType: previousPath ? "rename-changed" : "change",
  ...(previousPath ? { previousPath } : {}),
});
const entries = (...paths: string[]): HistoryFileEntry[] =>
  paths.map((path) => ({ path, file: file(path) }));
const change = { revisionId: "v1", logicalId: "c" };

test("the same change is the exact commit, or its next version when neither is divergent", () => {
  expect(isSameChange(change, { revisionId: "v2", logicalId: "c" })).toBe(true);
  expect(isSameChange(change, { revisionId: "v2", logicalId: "d" })).toBe(false);
  expect(isSameChange(change, { revisionId: "v2", logicalId: "c", isDivergent: true })).toBe(false);
  expect(isSameChange({ revisionId: "v1" }, { revisionId: "v2" })).toBe(false);
  const divergent = { ...change, isDivergent: true };
  expect(isSameChange(divergent, divergent)).toBe(true);
});

test("goes in at the first file, or where the user left", () => {
  const files = entries("a", "b", "c");
  const first = enterFiles(null, change, files)!;
  expect(first).toMatchObject({ inside: true, focusPath: "a" });
  const left = { ...first, inside: false, focusPath: "c" };
  expect(enterFiles(left, { revisionId: "v2", logicalId: "c" }, files)!.focusPath).toBe("c");
  expect(enterFiles(left, change, entries("a", "b"))!.focusPath).toBe("a");
  expect(enterFiles(left, { revisionId: "x", logicalId: "x" }, files)!.focusPath).toBe("a");
  expect(enterFiles(null, change, [])).toBeNull();
});

test("a new version keeps the selection by path, with its own facts, and counts what is gone", () => {
  let selection = enterFiles(null, change, entries("a", "b", "c", "d"))!;
  for (const path of ["b", "c", "d"]) selection = toggleFile(selection, file(path));
  selection = { ...toggleFile(selection, file("d")), focusPath: "c" };
  const next = { revisionId: "v2", logicalId: "c" };
  const renamed = { path: "b", file: file("b", "old-b") };
  const { selection: moved, lost } = reconcileFiles(selection, next, [
    ...entries("0", "a"),
    renamed,
    ...entries("e"),
  ]);
  expect(lost).toBe(1);
  expect([...moved.selected]).toEqual([["b", file("b", "old-b")]]);
  expect(moved).toMatchObject({ change: next, inside: true, focusPath: "e" });
  // A file that now only has a conflict from below isn't changed by the revision any more.
  expect(reconcileFiles(moved, next, [{ path: "b" }]).lost).toBe(1);
  expect(reconcileFiles(moved, next, []).selection).toMatchObject({
    inside: false,
    focusPath: null,
  });
});

describe("the window over a long list", () => {
  test("reaches every file, in both directions and at any room, and fills it", () => {
    for (let room = 3; room <= 30; room += 1)
      for (const named of [1, 2, room - 1, room, room + 1, room + 2, 3 * room, 211])
        for (const all of [named, named + 40]) {
          const seen = new Set<number>();
          let top = 0;
          const walk = [...Array(named).keys()];
          for (const focus of [...walk, ...walk.toReversed()]) {
            const { start, end } = planFileWindow({ named, all }, room, top, focus);
            expect(focus).toBeGreaterThanOrEqual(start);
            expect(focus).toBeLessThan(end);
            const rows = end - start + (start > 0 ? 1 : 0) + (end < all ? 1 : 0);
            expect(rows).toBeLessThanOrEqual(room);
            // One spare row may stay only where files are counted but not named.
            if (all > room && named === all) expect(rows).toBe(room);
            top = start;
            seen.add(focus);
          }
          expect(seen.size).toBe(named);
        }
  });

  test("moves only when the highlight would leave it", () => {
    const counts = { named: 50, all: 50 };
    const starts = [...Array(20).keys()].map((focus) => planFileWindow(counts, 10, 0, focus).start);
    expect(starts.slice(0, 9)).toEqual(Array(9).fill(0));
    expect(planFileWindow(counts, 10, 20, 24)).toEqual({ start: 20, end: 28 });
    expect(planFileWindow(counts, 10, 20, 28)).toEqual({ start: 21, end: 29 });
  });

  test("jumps to both ends at once", () => {
    expect(planFileWindow({ named: 5_000, all: 5_000 }, 10, 0, 4_999)).toEqual({
      start: 4_991,
      end: 5_000,
    });
    expect(planFileWindow({ named: 5_000, all: 5_000 }, 10, 4_991, 0)).toEqual({
      start: 0,
      end: 9,
    });
  });
});
