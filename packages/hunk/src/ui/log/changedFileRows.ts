import type {
  ExtensionVcsFileChangeType,
  ExtensionVcsHistoryChangedFiles,
} from "../../extension-api/types";
import { formatTerminalPath } from "../../lib/terminalText";
import { fitText, measureTextWidth } from "../lib/text";
import { historyFileEntries, planFileWindow, type FileSelection } from "./fileSelection";

/** The word that ends a conflicted file's row, as it ends a conflicted revision's line. */
export const FILE_CONFLICT_WORD = "conflict";

/** A shorter history body has no room for a list. */
export const MINIMUM_BODY_ROWS = 8;
/** The most rows a revision takes above its list: a day heading and three rows of its own. */
const ROWS_ABOVE_LIST = 5;

/** What history knows of one revision's files right now. */
export type HistoryFilesState =
  | {
      kind: "read";
      files: ExtensionVcsHistoryChangedFiles;
      /** False while these are the files of the change's last version. */
      isCurrent: boolean;
      /** Nothing more can be named, so a file that isn't here isn't in the revision. */
      isFull: boolean;
    }
  /** Not known yet; `slow` once the wait is long enough to say so. */
  | { kind: "reading"; slow: boolean }
  | { kind: "failed" };

/** One row of the list: a file, or a sentence about the rest. */
export type ChangedFileRow =
  | {
      kind: "file";
      /** Absent for a file that only has a conflict from below. */
      changeType?: ExtensionVcsFileChangeType;
      path: string;
      previousPath?: string;
      hasConflict: boolean;
      isSelected: boolean;
      isHighlighted: boolean;
    }
  | { kind: "note"; text: string };

/** The list under the highlighted revision, as every height calculation and the screen use it. */
export interface LogFileList {
  revisionId: string;
  rows: readonly ChangedFileRow[];
  /** Rows kept free for a full list, so that no list's length moves the highlight. */
  room: number;
}

/** Return the most rows a list may take in a history body this tall; 0 when none fits. */
export function changedFilesRoom(bodyHeight: number) {
  return bodyHeight < MINIMUM_BODY_ROWS
    ? 0
    : Math.min(Math.floor(bodyHeight / 2), bodyHeight - ROWS_ABOVE_LIST);
}

/** Say how many files a row stands for, and what among them the user should know of. */
function countHidden(lead: string, selected: number, conflicts: number) {
  return [
    lead,
    ...(selected > 0 ? [`${selected} selected`] : []),
    ...(conflicts > 0 ? [`${conflicts} with ${conflicts === 1 ? "a conflict" : "conflicts"}`] : []),
  ].join(", ");
}

/**
 * Lay out one revision's files in at most `room` rows. A list that doesn't fit is a window around
 * the highlighted file, and its first and last rows count the rest.
 */
export function planChangedFileRows(
  state: HistoryFilesState,
  room: number,
  view?: Pick<FileSelection, "focusPath" | "top" | "selected"> & { isActive: boolean },
): ChangedFileRow[] {
  if (room <= 0) return [];
  if (state.kind === "failed") return [{ kind: "note", text: "Could not read the files." }];
  if (state.kind === "reading") return state.slow ? [{ kind: "note", text: "Reading files…" }] : [];
  const { total, conflictTotal = 0, inheritedConflicts } = state.files;
  const inherited = inheritedConflicts?.total ?? 0;
  const all = total + inherited;
  if (all === 0) return [{ kind: "note", text: "No changed files" }];
  const entries = historyFileEntries(state.files);
  const focus = view?.focusPath ? entries.findIndex((entry) => entry.path === view.focusPath) : -1;
  const { start, end } = planFileWindow(
    { named: entries.length, all },
    room,
    view?.top ?? 0,
    focus < 0 ? null : focus,
  );
  const selected = view?.selected;
  const rows = entries.slice(start, end).map(
    ({ path, file }, offset): ChangedFileRow => ({
      kind: "file",
      ...(file ? { changeType: file.changeType } : {}),
      path,
      ...(file?.previousPath === undefined ? {} : { previousPath: file.previousPath }),
      hasConflict: !file || file.hasConflict === true,
      isSelected: selected?.has(path) === true,
      isHighlighted: view?.isActive === true && start + offset === focus,
    }),
  );
  if (start === 0 && end === all) return rows;
  /** Count the selected and conflicted files among these places. */
  const count = (from: number, to: number) => {
    let marked = 0;
    let conflicts = 0;
    for (let index = from; index < to; index += 1) {
      const { path, file } = entries[index]!;
      if (selected?.has(path)) marked += 1;
      if (!file || file.hasConflict) conflicts += 1;
    }
    return { marked, conflicts };
  };
  const above = count(0, start);
  const drawn = count(start, end);
  const below = {
    marked: count(end, entries.length).marked,
    conflicts: conflictTotal + inherited - above.conflicts - drawn.conflicts,
  };
  return [
    ...(start > 0
      ? [
          {
            kind: "note" as const,
            text: countHidden(`… ${start} above`, above.marked, above.conflicts),
          },
        ]
      : []),
    ...rows,
    ...(end < all
      ? [
          {
            kind: "note" as const,
            text: countHidden(`… and ${all - end} more`, below.marked, below.conflicts),
          },
        ]
      : []),
  ];
}

/** Shorten a path from its front at a folder, and cut the file's name only when it can't fit. */
function fitPathEnd(path: string, width: number) {
  if (measureTextWidth(path) <= width) return path;
  const folders = path.split("/");
  for (let start = 1; start < folders.length; start += 1) {
    const end = `…/${folders.slice(start).join("/")}`;
    if (measureTextWidth(end) <= width) return end;
  }
  return fitText(folders.at(-1)!, width, "…");
}

/** Fit a file's path in `width` cells. A rename gives up its old path before the new one is cut. */
export function fitChangedFilePath(
  { path, previousPath }: { path: string; previousPath?: string },
  width: number,
) {
  const current = formatTerminalPath(path);
  if (previousPath !== undefined) {
    const renamed = `${formatTerminalPath(previousPath)} -> ${current}`;
    if (measureTextWidth(renamed) <= width) return renamed;
  }
  return fitPathEnd(current, width);
}
