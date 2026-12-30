import type {
  ExtensionVcsFileChangeType,
  ExtensionVcsHistoryChangedFiles,
} from "../../extension-api/types";
import { formatTerminalPath } from "../../lib/terminalText";
import { fitText, measureTextWidth } from "../lib/text";

/** The word that ends a conflicted file's row, as it ends a conflicted revision's line. */
export const FILE_CONFLICT_WORD = "conflict";

/** A shorter history body has no room for a list. */
const MINIMUM_BODY_ROWS = 8;
/** The most rows a revision takes above its list: a day heading and three rows of its own. */
const ROWS_ABOVE_LIST = 5;

/** What history knows of one revision's files right now. */
export type HistoryFilesState =
  | { kind: "read"; files: ExtensionVcsHistoryChangedFiles }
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

/** Lay out one revision's files in at most `room` rows, counting what doesn't fit in the last one. */
export function planChangedFileRows(state: HistoryFilesState, room: number): ChangedFileRow[] {
  if (room <= 0) return [];
  if (state.kind === "failed") return [{ kind: "note", text: "Could not read the files." }];
  if (state.kind === "reading") return state.slow ? [{ kind: "note", text: "Reading files…" }] : [];
  const { files, total, conflictTotal = 0, inheritedConflicts } = state.files;
  const named: Extract<ChangedFileRow, { kind: "file" }>[] = [
    ...files.map((file) => ({
      kind: "file" as const,
      changeType: file.changeType,
      path: file.path,
      ...(file.previousPath === undefined ? {} : { previousPath: file.previousPath }),
      hasConflict: file.hasConflict === true,
    })),
    ...(inheritedConflicts?.paths ?? []).map((path) => ({
      kind: "file" as const,
      path,
      hasConflict: true,
    })),
  ];
  const all = total + (inheritedConflicts?.total ?? 0);
  if (all === 0) return [{ kind: "note", text: "No changed files" }];
  if (all <= room && named.length === all) return named;
  const shown = named.slice(0, room - 1);
  const conflicts =
    conflictTotal +
    (inheritedConflicts?.total ?? 0) -
    shown.filter((file) => file.hasConflict).length;
  const more = `… and ${all - shown.length} more`;
  return [
    ...shown,
    {
      kind: "note",
      text:
        conflicts > 0
          ? `${more}, ${conflicts} with ${conflicts === 1 ? "a conflict" : "conflicts"}`
          : more,
    },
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
