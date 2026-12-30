import type { HistoryGraphRow } from "../../core/history/types";
import type { LogRebasePresentation } from "./rebasePresentation";
import type { LogPresentation } from "./presentation";
import { projectResponsiveLogRow } from "./responsiveLayout";
import { historyDayKey } from "./formatting";
import type { LogFileList } from "./changedFileRows";

export const LOG_ENTRY_HEIGHT = 2;
export const LOG_DAY_HEADER_HEIGHT = 2;

export interface LogViewportEntry {
  index: number;
  row: HistoryGraphRow;
  showDayHeader: boolean;
  height: number;
}

export interface LogViewportGeometry {
  top: number;
  /** Rows of the first entry scrolled off above the view; nonzero only for a detached view. */
  topClip: number;
  entries: LogViewportEntry[];
  usedHeight: number;
  selectedRowOffset: number | null;
  backfilled: boolean;
}

export interface LogEntryDimensions {
  width?: number;
  presentation?: LogPresentation;
  rebase?: LogRebasePresentation | null;
  /** The open list of files, which makes its revision's entry taller. */
  files?: LogFileList | null;
}

/** Count the rows a file list draws under this revision; 0 unless the list is its own. */
function fileListRows(row: HistoryGraphRow, files: LogFileList) {
  return files.revisionId === row.commit.revisionId ? files.rows.length : 0;
}

/** Measure the same responsive commit plan that the mounted history renders, its files included. */
export function commitEntryHeight(
  row: HistoryGraphRow,
  groupByDay: boolean,
  dimensions: LogEntryDimensions = {},
) {
  const width = dimensions.width ?? 80;
  const { commitHeight } = projectResponsiveLogRow({
    row,
    width,
    rebase: dimensions.rebase,
    presentation: dimensions.presentation ?? {
      graph: !groupByDay,
      unicode: true,
      author: true,
      date: true,
      decorations: true,
    },
  });
  return commitHeight + (dimensions.files ? fileListRows(row, dimensions.files) : 0);
}

/**
 * Measure entries the way the viewport plans them: a commit's own rows, plus a day heading when it
 * starts a day or opens the view (`top`). A detached view passes `top` 0 for one continuous list.
 * `spareRows` are the rows kept free after the entry with the open file list, up to a full one.
 */
export function measureLogEntries({
  rows,
  groupByDay,
  bodyHeight,
  width,
  presentation,
  rebase,
  files,
}: {
  rows: readonly HistoryGraphRow[];
  groupByDay: boolean;
  bodyHeight: number;
  width?: number;
  presentation?: LogPresentation;
  rebase?: LogRebasePresentation | null;
  files?: LogFileList | null;
}) {
  const measured = new Map<number, number>();
  const commitHeight = (index: number) => {
    let height = measured.get(index);
    if (height === undefined) {
      height = commitEntryHeight(rows[index]!, groupByDay, { width, presentation, rebase, files });
      measured.set(index, height);
    }
    return height;
  };
  const entryHeight = (index: number, top: number) => {
    const startsDay =
      groupByDay &&
      // The heading doesn't come and go with the number of files below it.
      bodyHeight >=
        commitHeight(index) -
          (files ? fileListRows(rows[index]!, files) : 0) +
          LOG_DAY_HEADER_HEIGHT &&
      (index === top ||
        historyDayKey(rows[index]!.commit.authoredAt) !==
          historyDayKey(rows[index - 1]!.commit.authoredAt));
    return commitHeight(index) + (startsDay ? LOG_DAY_HEADER_HEIGHT : 0);
  };
  const spareRows = (index: number) =>
    files && files.revisionId === rows[index]!.commit.revisionId
      ? Math.max(0, files.room - files.rows.length)
      : 0;
  return { commitHeight, entryHeight, spareRows };
}

/**
 * Report whether entry `index`'s first commit line is inside the planned view. `leadRows` counts
 * rows an entry paints above that line besides a day heading, such as a Rebase caption, and
 * `entryScroll` the rows of an entry taller than the view that are scrolled off above it.
 */
export function viewportShowsFirstLine(
  geometry: LogViewportGeometry,
  index: number,
  leadRows = 0,
  entryScroll = 0,
) {
  let start = 0;
  for (const entry of geometry.entries) {
    const clipped = entry.index === geometry.top ? geometry.topClip : 0;
    if (entry.index === index) {
      const line =
        start -
        clipped -
        entryScroll +
        (entry.showDayHeader ? LOG_DAY_HEADER_HEIGHT : 0) +
        leadRows;
      return line >= start && line < start + entry.height;
    }
    start += entry.height;
  }
  return false;
}

/**
 * Where a scrolled view starts: the top visible entry's row index and the rows of it scrolled off
 * above the view. The controller keeps it by revision id and resolves the index per plan.
 */
export interface LogDetachedViewPosition {
  index: number;
  offset: number;
  /** Blank rows the view may keep below the end of history; an open file list can leave some. */
  blankRows?: number;
}

/** Count the rows a view leaves blank below the last loaded entry; 0 when history goes on. */
export function blankRowsBelow(
  geometry: LogViewportGeometry,
  rowCount: number,
  bodyHeight: number,
) {
  return geometry.entries.at(-1)?.index === rowCount - 1 ? bodyHeight - geometry.usedHeight : 0;
}

/**
 * Plan commit entries and day headers, keeping the selected row nearest its requested screen line
 * unless commits above the viewport fit in blank rows at the end of history.
 * Pass `rowsComplete: false` while pages remain: a fill at the last loaded commit moves the
 * selected row, and the next page moves it back.
 * A detached view (the wheel scrolled away) sets the top itself, independently of the selection,
 * and stays inside history.
 * While a file list is open, the top row and the end of history are planned as if that list were
 * full. So neither its length nor a late answer moves the selected row, and near the end of history
 * blank rows may stay below. A detached view only keeps the blank rows it started with.
 */
export function planLogViewportGeometry({
  rows,
  selected,
  requestedTop,
  bodyHeight,
  groupByDay,
  requestedSelectedRowOffset,
  rowsComplete = true,
  width,
  presentation,
  rebase,
  files,
  detachedView,
}: {
  rows: readonly HistoryGraphRow[];
  selected: number;
  requestedTop: number;
  bodyHeight: number;
  groupByDay: boolean;
  requestedSelectedRowOffset?: number | null;
  rowsComplete?: boolean;
  width?: number;
  presentation?: LogPresentation;
  rebase?: LogRebasePresentation | null;
  files?: LogFileList | null;
  detachedView?: LogDetachedViewPosition | null;
}): LogViewportGeometry {
  if (
    rows.length === 0 ||
    bodyHeight <= 0 ||
    (bodyHeight < LOG_ENTRY_HEIGHT &&
      !rows[Math.max(0, Math.min(rows.length - 1, selected))]?.commit.nativeGraph)
  ) {
    return {
      top: 0,
      topClip: 0,
      entries: [],
      usedHeight: 0,
      selectedRowOffset: null,
      backfilled: false,
    };
  }

  const { commitHeight, entryHeight, spareRows } = measureLogEntries({
    rows,
    groupByDay,
    bodyHeight,
    width,
    presentation,
    rebase,
    files,
  });
  /** An entry's height with a full file list. */
  const plannedHeight = (index: number, top: number) => entryHeight(index, top) + spareRows(index);
  const selectionFits = (top: number, selected: number) => {
    let height = 0;
    for (let index = top; index <= selected; index += 1) {
      height += plannedHeight(index, top);
      if (height > bodyHeight) return false;
    }
    return true;
  };
  const safeSelected = Math.max(0, Math.min(rows.length - 1, selected));
  if (detachedView) {
    // A scrolled view lays rows out as one continuous list: a day header shows where a day starts,
    // not because its entry happens to be on top, so each wheel row moves the content one row.
    const height = (index: number) => entryHeight(index, 0);
    let top = Math.max(0, Math.min(rows.length - 1, detachedView.index));
    let clip = Math.max(0, Math.min(height(top) - 1, detachedView.offset));
    // Stay inside history: leave no more rows empty below the last loaded entry than there were.
    let below = height(top) - clip;
    for (let index = top + 1; index < rows.length && below < bodyHeight; index += 1)
      below += height(index);
    let deficit = Math.max(0, bodyHeight - below - (detachedView.blankRows ?? 0));
    while (deficit > 0 && (top > 0 || clip > 0)) {
      if (clip > 0) {
        const step = Math.min(clip, deficit);
        clip -= step;
        deficit -= step;
      } else {
        top -= 1;
        clip = height(top);
      }
    }
    const entries: LogViewportEntry[] = [];
    let usedHeight = 0;
    let selectedRowOffset: number | null = null;
    for (let index = top; index < rows.length && usedHeight < bodyHeight; index += 1) {
      const full = height(index);
      const hidden = index === top ? clip : 0;
      const visibleHeight = Math.min(full - hidden, bodyHeight - usedHeight);
      const showDayHeader = full > commitHeight(index);
      if (index === safeSelected) {
        const firstLine = usedHeight - hidden + (showDayHeader ? LOG_DAY_HEADER_HEIGHT : 0);
        if (firstLine >= 0 && firstLine < bodyHeight) selectedRowOffset = firstLine;
      }
      entries.push({ index, row: rows[index]!, showDayHeader, height: visibleHeight });
      usedHeight += visibleHeight;
    }
    return { top, topClip: clip, entries, usedHeight, selectedRowOffset, backfilled: false };
  }
  const minimumTop = Math.max(0, Math.min(safeSelected, requestedTop));
  let top = safeSelected;
  // Walk backward only through entries that can share the viewport with the selection. Starting
  // at requestedTop would revisit the same bounded window for every skipped commit in long logs.
  while (top > minimumTop && selectionFits(top - 1, safeSelected)) top -= 1;
  if (requestedSelectedRowOffset != null) {
    const preferredTop = top;
    let bestDistance = Number.POSITIVE_INFINITY;
    let candidateTop = safeSelected;
    let height = plannedHeight(candidateTop, candidateTop);
    let offset = entryHeight(candidateTop, candidateTop) - commitHeight(candidateTop);
    while (height <= bodyHeight) {
      const distance = Math.abs(offset - requestedSelectedRowOffset);
      if (
        distance < bestDistance ||
        (distance === bestDistance &&
          ((candidateTop === preferredTop && top !== preferredTop) ||
            (candidateTop !== preferredTop && top !== preferredTop && candidateTop < top)))
      ) {
        top = candidateTop;
        bestDistance = distance;
      }
      if (candidateTop === 0) break;
      // Moving the boundary repeats its heading but may remove the previous boundary's heading.
      const addedHeight =
        entryHeight(candidateTop - 1, candidateTop - 1) +
        entryHeight(candidateTop, candidateTop - 1) -
        entryHeight(candidateTop, candidateTop);
      height += addedHeight;
      offset += addedHeight;
      candidateTop -= 1;
    }
  }
  const preservedTop = top;
  // Near EOF, backfill earlier commits instead of leaving rows empty below the last group.
  while ((requestedSelectedRowOffset == null || rowsComplete) && top > 0) {
    let candidateHeight = 0;
    for (let index = top - 1; index < rows.length && candidateHeight <= bodyHeight; index += 1) {
      candidateHeight += plannedHeight(index, top - 1);
    }
    if (candidateHeight > bodyHeight) break;
    top -= 1;
  }

  const entries: LogViewportEntry[] = [];
  let usedHeight = 0;
  let selectedRowOffset: number | null = null;
  for (let index = top; index < rows.length; index += 1) {
    const height = entryHeight(index, top);
    if (usedHeight + height > bodyHeight && entries.length > 0) break;
    const visibleHeight = Math.min(height, bodyHeight - usedHeight);
    const showDayHeader = height > commitHeight(index);
    if (index === safeSelected)
      selectedRowOffset = usedHeight + (showDayHeader ? LOG_DAY_HEADER_HEIGHT : 0);
    entries.push({ index, row: rows[index]!, showDayHeader, height: visibleHeight });
    usedHeight += visibleHeight;
  }
  return {
    top,
    topClip: 0,
    entries,
    usedHeight,
    selectedRowOffset,
    backfilled: top < preservedTop,
  };
}
