import { describe, expect, test } from "bun:test";
import { planHistoryPage } from "../../core/history/lanePlanner";
import type { HistoryCommit } from "../../core/history/types";
import { changedFilesRoom, type LogFileList } from "./changedFileRows";
import { planLogViewportGeometry } from "./geometry";
import { projectResponsiveLogRow } from "./responsiveLayout";

type NativeBody = [string, string, string];

/** Build a history whose rows have different heights, in the three views. */
function createTestRows(count: number, native: boolean) {
  const commits = Array.from({ length: count }, (_, index): HistoryCommit => {
    const body: NativeBody =
      index === count - 1
        ? ["◆  ", "│  ", "~  "]
        : index % 5 === 3
          ? ["│ ○  ", "├─╯  ", "│  "]
          : ["○  ", "│  ", "│  "];
    return {
      revisionId: `r${index}`,
      displayId: `r${index}`.padEnd(8, "x"),
      parentRevisionIds: index + 1 < count ? [`r${index + 1}`] : [],
      subject: `commit ${index}`,
      authorName: "Ada",
      // A new day every fourth commit.
      authoredAt: new Date(2026, 9, 28 - Math.floor(index / 4), 12).toISOString(),
      decorations: [],
      ...(native
        ? { nativeGraph: { body, after: index % 7 === 6 ? ["~  (elided revisions)"] : [] } }
        : {}),
    };
  });
  return planHistoryPage(commits).rows;
}

const VIEWS = [
  { name: "jj style", native: true, groupByDay: false },
  { name: "Graph view", native: false, groupByDay: false },
  { name: "the timeline", native: false, groupByDay: true },
];

/** The list of one revision with this many files. */
function createTestList(revisionId: string, fileCount: number, bodyHeight: number): LogFileList {
  const room = changedFilesRoom(bodyHeight);
  return {
    revisionId,
    room,
    rows: Array.from({ length: Math.min(room, fileCount) }, () => ({ kind: "note", text: "file" })),
  };
}

describe.each(VIEWS)("an open file list in $name", ({ native, groupByDay }) => {
  const presentation = {
    graph: !groupByDay,
    unicode: true,
    author: true,
    date: true,
    decorations: true,
  };
  const lengths = [3, 18, 0, 7, 1, 30, 2, 12, 5, 0, 18, 1];

  /** Plan one view the way the controller does after a move. */
  const plan = (
    rows: ReturnType<typeof createTestRows>,
    selected: number,
    requestedTop: number,
    bodyHeight: number,
    fileCount: number | null,
    line?: number | null,
  ) =>
    planLogViewportGeometry({
      rows,
      selected,
      requestedTop,
      bodyHeight,
      groupByDay,
      presentation,
      width: 80,
      requestedSelectedRowOffset: line,
      files: fileCount === null ? null : createTestList(`r${selected}`, fileCount, bodyHeight),
    });

  test.each([12, 17, 40])(
    "is whole on screen at every revision, and its length moves nothing (%i rows)",
    (bodyHeight) => {
      for (const count of [3, 17, 60]) {
        const rows = createTestRows(count, native);
        for (const step of [1, -1]) {
          let top = step === 1 ? 0 : count - 1;
          for (
            let selected = step === 1 ? 0 : count - 1;
            selected >= 0 && selected < count;
            selected += step
          ) {
            const waiting = plan(rows, selected, top, bodyHeight, 0);
            for (const fileCount of lengths) {
              const planned = plan(rows, selected, top, bodyHeight, fileCount);
              expect([planned.top, planned.selectedRowOffset]).toEqual([
                waiting.top,
                waiting.selectedRowOffset,
              ]);
              expect(planned.usedHeight).toBeLessThanOrEqual(bodyHeight);
              const start = planned.entries
                .slice(
                  0,
                  planned.entries.findIndex((entry) => entry.index === selected),
                )
                .reduce((sum, entry) => sum + entry.height, 0);
              const entry = planned.entries.find((candidate) => candidate.index === selected)!;
              const own = projectResponsiveLogRow({
                row: rows[selected]!,
                width: 80,
                presentation,
              });
              const files = Math.min(fileCount, changedFilesRoom(bodyHeight));
              // The heading, the revision's text rows and its files are all drawn.
              expect(entry.height).toBeGreaterThanOrEqual(
                (entry.showDayHeader ? 2 : 0) + Math.min(own.textRowCount, 2) + files,
              );
              expect(start + entry.height).toBeLessThanOrEqual(bodyHeight);
            }
            top = waiting.top;
          }
        }
      }
    },
  );

  test("walks down to one line and stays there, whatever the lists hold", () => {
    const rows = createTestRows(60, native);
    let top = 0;
    const lines: number[] = [];
    for (let selected = 0; selected < 45; selected += 1) {
      const planned = plan(rows, selected, top, 40, lengths[selected % lengths.length]!);
      top = planned.top;
      lines.push(planned.selectedRowOffset!);
    }
    const settled = lines.slice(15);
    // Rows differ in height, so the line may differ by as much as one row does.
    expect(Math.max(...settled) - Math.min(...settled)).toBeLessThanOrEqual(4);
    expect(Math.max(...lines)).toBeLessThanOrEqual(20);
  });

  test("keeps the highlight's line when it opens in the upper half and when it closes", () => {
    const rows = createTestRows(60, native);
    const closed = plan(rows, 14, 10, 40, null);
    const line = closed.selectedRowOffset;
    expect(line).toBeLessThan(16);
    const open = plan(rows, 14, closed.top, 40, 18, line);
    expect(open.selectedRowOffset).toBe(line);
    expect(plan(rows, 14, open.top, 40, null, line).selectedRowOffset).toBe(line);
  });
});

test("a day heading in a tiny window doesn't leave when the files arrive", () => {
  // A merge whose two parents are cut off takes two rows of its own more.
  const rows = planHistoryPage([
    {
      revisionId: "merge",
      displayId: "merge",
      parentRevisionIds: ["a", "b"],
      graphParentRevisionIds: [],
      graphCutoffParentRevisionIds: ["a", "b"],
      subject: "merge",
      authorName: "Ada",
      authoredAt: new Date(2026, 9, 28, 12).toISOString(),
      decorations: [],
    },
  ]).rows;
  const plan = (fileCount: number) =>
    planLogViewportGeometry({
      rows,
      selected: 0,
      requestedTop: 0,
      bodyHeight: 8,
      groupByDay: true,
      files: createTestList("merge", fileCount, 8),
    });
  expect(plan(0).selectedRowOffset).toBe(2);
  expect(plan(3).selectedRowOffset).toBe(2);
});
