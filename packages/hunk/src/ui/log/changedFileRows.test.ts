import { describe, expect, test } from "bun:test";
import type { ExtensionVcsHistoryChangedFiles } from "../../extension-api/types";
import { measureTextWidth } from "../lib/text";
import {
  changedFilesRoom,
  fitChangedFilePath,
  planChangedFileRows,
  type ChangedFileRow,
} from "./changedFileRows";

/** Name `count` files, of which these have a conflict, as a provider with a limit of 100 would. */
function createTestFiles(count: number, conflicts: readonly number[] = [], inherited = 0) {
  return {
    revisionId: "a",
    total: count,
    files: Array.from({ length: Math.min(count, 100) }, (_, index) => ({
      path: `f${index}.ts`,
      changeType: "change" as const,
      ...(conflicts.includes(index) ? { hasConflict: true } : {}),
    })),
    conflictTotal: conflicts.length,
    ...(inherited
      ? {
          inheritedConflicts: {
            total: inherited,
            paths: Array.from({ length: Math.min(inherited, 100) }, (_, index) => `low${index}.ts`),
          },
        }
      : {}),
  } satisfies ExtensionVcsHistoryChangedFiles;
}

const plan = (files: ExtensionVcsHistoryChangedFiles, room: number) =>
  planChangedFileRows({ kind: "read", files, isCurrent: true, isFull: true }, room);
const words = (rows: readonly ChangedFileRow[]) =>
  rows.map((row) => (row.kind === "note" ? row.text : `${row.path}${row.hasConflict ? " !" : ""}`));

describe("the rows of a file list", () => {
  test("shows every file that fits, and counts the rest in the last row", () => {
    expect(words(plan(createTestFiles(3), 3))).toEqual(["f0.ts", "f1.ts", "f2.ts"]);
    expect(words(plan(createTestFiles(4), 3))).toEqual(["f0.ts", "f1.ts", "… and 2 more"]);
  });

  test("never hides that a file it leaves out has a conflict", () => {
    expect(words(plan(createTestFiles(5, [0, 4]), 3))).toEqual([
      "f0.ts !",
      "f1.ts",
      "… and 3 more, 1 with a conflict",
    ]);
    expect(words(plan(createTestFiles(5, [3, 4]), 3)).at(-1)).toBe(
      "… and 3 more, 2 with conflicts",
    );
  });

  test("says what is selected or conflicted above and below the window", () => {
    const files = createTestFiles(20, [0, 1, 18]);
    const selected = new Map([0, 5, 9, 19].map((index) => [`f${index}.ts`, files.files[index]!]));
    const rows = planChangedFileRows({ kind: "read", files, isCurrent: true, isFull: true }, 6, {
      focusPath: "f9.ts",
      top: 8,
      selected,
      isActive: true,
    });
    expect(words(rows)).toEqual([
      "… 8 above, 2 selected, 2 with conflicts",
      "f8.ts",
      "f9.ts",
      "f10.ts",
      "f11.ts",
      "… and 8 more, 1 selected, 1 with a conflict",
    ]);
    expect(rows.map((row) => row.kind === "file" && [row.isSelected, row.isHighlighted])).toEqual([
      false,
      [false, false],
      [true, true],
      [false, false],
      [false, false],
      false,
    ]);
  });

  test("puts conflicts from below after the revision's own files", () => {
    expect(words(plan(createTestFiles(1, [], 2), 5))).toEqual(["f0.ts", "low0.ts !", "low1.ts !"]);
    expect(words(plan(createTestFiles(0, [], 1), 5))).toEqual(["low0.ts !"]);
    expect(words(plan(createTestFiles(2, [], 3), 3)).at(-1)).toBe("… and 3 more, 3 with conflicts");
  });

  test("says when there is nothing, when it waits and when it failed", () => {
    expect(words(plan(createTestFiles(0), 5))).toEqual(["No changed files"]);
    expect(planChangedFileRows({ kind: "reading", slow: false }, 5)).toEqual([]);
    expect(words(planChangedFileRows({ kind: "reading", slow: true }, 5))).toEqual([
      "Reading files…",
    ]);
    expect(words(planChangedFileRows({ kind: "failed" }, 5))).toEqual([
      "Could not read the files.",
    ]);
  });

  test("stays within half of every history body and accounts for every file", () => {
    for (let body = 1; body <= 60; body += 1) {
      const room = changedFilesRoom(body);
      expect(room).toBeLessThanOrEqual(body / 2);
      // A day heading and three rows of its own still fit above a full list.
      if (body < 8) expect(room).toBe(0);
      else expect(room + 5).toBeLessThanOrEqual(body);
      if (!room) continue;
      for (const count of [0, 1, room - 1, room, room + 1, 100, 118, 2_000]) {
        const rows = plan(createTestFiles(count), room);
        expect(rows.length).toBe(Math.min(room, Math.max(1, count)));
        const rest = /and (\d+) more/.exec(words(rows).at(-1)!)?.[1];
        const named = rows.filter((row) => row.kind === "file").length;
        expect(named + Number(rest ?? 0)).toBe(count);
      }
    }
  });
});

describe("a path in the width it gets", () => {
  const path = "packages/hunk/src/ui/log/LogApp.tsx";

  test("gives up folders from the front and keeps the file's name", () => {
    expect(fitChangedFilePath({ path }, 60)).toBe(path);
    expect(fitChangedFilePath({ path }, 34)).toBe("…/hunk/src/ui/log/LogApp.tsx");
    expect(fitChangedFilePath({ path }, 12)).toBe("…/LogApp.tsx");
    expect(fitChangedFilePath({ path }, 10)).toBe("LogApp.tsx");
    expect(fitChangedFilePath({ path }, 6)).toBe("LogAp…");
  });

  test("gives up a rename's old path before it cuts the new one", () => {
    const renamed = { path: "docs/new.md", previousPath: "docs/old.md" };
    expect(fitChangedFilePath(renamed, 40)).toBe("docs/old.md -> docs/new.md");
    expect(fitChangedFilePath(renamed, 25)).toBe("docs/new.md");
  });

  test("never gets wider, also with wide letters and control characters", () => {
    for (const file of [path, "資料/説明/設計書.md", "a\tb/\u001b[31mred.ts", "x"])
      for (let width = 0; width <= 50; width += 1) {
        const fitted = fitChangedFilePath({ path: file }, width);
        expect(measureTextWidth(fitted)).toBeLessThanOrEqual(width);
        expect(fitted).not.toMatch(/[\u0000-\u001f]/);
      }
  });
});

test("JJ rename rows keep both names and escape controls in each path", () => {
  const [row] = plan(
    {
      revisionId: "a",
      total: 1,
      files: [{ path: "new\tname", previousPath: "old\nname", changeType: "rename-changed" }],
    },
    2,
  );
  if (!row || row.kind === "note") throw new Error("Expected a changed file");
  expect(fitChangedFilePath(row, 60)).toBe("old\\nname -> new\\tname");
});
