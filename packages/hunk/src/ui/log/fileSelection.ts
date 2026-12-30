import type { HistoryCommit } from "../../core/history/types";
import type {
  ExtensionVcsHistoryChangedFile,
  ExtensionVcsHistoryChangedFiles,
} from "../../extension-api/types";

/** The commit fields that say which change a selection belongs to. */
export type FileChange = Pick<HistoryCommit, "revisionId" | "logicalId" | "isDivergent">;

/** One place in a revision's file list. `file` is absent when its conflict comes from below. */
export interface HistoryFileEntry {
  path: string;
  file?: ExtensionVcsHistoryChangedFile;
}

/** Where the user is in one change's file list, and which of its files they selected. */
export interface FileSelection {
  /** The exact version the selected files were read from. */
  change: FileChange;
  /** The user went into the list. The controller decides whether keys reach it right now. */
  inside: boolean;
  /** The highlighted file, kept while the user is outside. */
  focusPath: string | null;
  /** The first file drawn when the list is longer than its room. */
  top: number;
  selected: ReadonlyMap<string, ExtensionVcsHistoryChangedFile>;
}

const entriesByAnswer = new WeakMap<ExtensionVcsHistoryChangedFiles, readonly HistoryFileEntry[]>();

/** List every named place of an answer in drawing order: changed files, then conflicts from below. */
export function historyFileEntries(files: ExtensionVcsHistoryChangedFiles) {
  let entries = entriesByAnswer.get(files);
  if (!entries) {
    entries = [
      ...files.files.map((file) => ({ path: file.path, file })),
      ...(files.inheritedConflicts?.paths ?? []).map((path) => ({ path })),
    ];
    entriesByAnswer.set(files, entries);
  }
  return entries;
}

/** Tell whether two commits are versions of one change. Divergent versions only match exactly. */
export function isSameChange(left: FileChange, right: FileChange) {
  if (left.revisionId === right.revisionId) return true;
  return (
    left.logicalId !== undefined &&
    left.logicalId === right.logicalId &&
    !left.isDivergent &&
    !right.isDivergent
  );
}

/** Go into a change's list, at the file the user left or at the first one. */
export function enterFiles(
  previous: FileSelection | null | undefined,
  change: FileChange,
  entries: readonly HistoryFileEntry[],
): FileSelection | null {
  if (entries.length === 0) return null;
  const kept = previous && isSameChange(previous.change, change) ? previous : null;
  const focusPath =
    kept?.focusPath != null && entries.some((entry) => entry.path === kept.focusPath)
      ? kept.focusPath
      : entries[0]!.path;
  return {
    // Marks of an older version keep saying so until its files are compared with this one's.
    change: kept && kept.selected.size > 0 ? kept.change : change,
    inside: true,
    focusPath,
    top: kept?.top ?? 0,
    selected: kept?.selected ?? new Map(),
  };
}

/** Select or unselect one changed file. */
export function toggleFile(
  selection: FileSelection,
  file: ExtensionVcsHistoryChangedFile,
): FileSelection {
  const selected = new Map(selection.selected);
  if (!selected.delete(file.path)) selected.set(file.path, file);
  return { ...selection, selected };
}

/**
 * Carry a selection to the files of its change's newest version. Selected files stay selected by
 * path, with the new version's facts. `lost` counts those the change no longer has.
 */
export function reconcileFiles(
  selection: FileSelection,
  change: FileChange,
  entries: readonly HistoryFileEntry[],
): { selection: FileSelection; lost: number } {
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const selected = new Map<string, ExtensionVcsHistoryChangedFile>();
  for (const path of selection.selected.keys()) {
    const file = byPath.get(path)?.file;
    if (file) selected.set(path, file);
  }
  const { focusPath } = selection;
  const focus =
    focusPath === null || byPath.has(focusPath)
      ? focusPath
      : // The highlighted file is gone, so its next neighbor takes over.
        ((entries.find((entry) => entry.path > focusPath) ?? entries.at(-1))?.path ?? null);
  return {
    selection: {
      ...selection,
      change,
      inside: selection.inside && entries.length > 0,
      focusPath: focus,
      selected,
    },
    lost: selection.selected.size - selected.size,
  };
}

/**
 * Choose which files to draw in `room` rows, keeping the highlighted one in view and moving as
 * little as possible. A row above and one below stand for what doesn't fit. `all` also counts files
 * that aren't named.
 */
export function planFileWindow(
  { named, all }: { named: number; all: number },
  room: number,
  top: number,
  focus: number | null,
) {
  if (all <= room && named === all) return { start: 0, end: named };
  /** The last file drawn from a start, with the rows for the rest taken off. */
  const endFrom = (start: number) => {
    const space = room - (start > 0 ? 1 : 0);
    return start + space >= all && named === all ? named : Math.min(named, start + space - 1);
  };
  // With every file named, the last window is full. Else its last row counts the unnamed ones.
  const lastStart = Math.max(0, named - (named === all ? room - 1 : room - 2));
  let start = Math.max(0, Math.min(lastStart, top));
  if (focus !== null) {
    if (focus < start) start = focus;
    else if (focus >= endFrom(start)) start = Math.min(lastStart, focus - (room - 2) + 1);
  }
  // One file above takes the row that would only say so.
  if (start === 1 && (focus === null || focus < endFrom(0))) start = 0;
  return { start, end: endFrom(start) };
}
