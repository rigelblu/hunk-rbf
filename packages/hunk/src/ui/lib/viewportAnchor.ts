import type { DiffFile } from "../../core/changeset/model";
import { DEFAULT_FILE_GAP } from "../../core/run/reviewGap";
import type { DiffSectionGeometry, DiffSectionRowBounds } from "../diff/diffSectionGeometry";
import {
  contextLineStableKeySides,
  lineStableKey,
  lineStableKeyTarget,
} from "../diff/reviewRenderPlan";
import { buildFileSectionLayouts, findFileSectionAtOffset } from "./fileSectionLayout";

/** Identify the rendered review row that currently owns the viewport top. */
export interface ViewportRowAnchor {
  fileId: string;
  rowKey: string;
  stableKey: string;
  rowOffsetWithin: number;
}

/** Find the measured row bounds that cover one file-relative vertical offset. */
function binarySearchRowBounds(sectionRowBounds: DiffSectionRowBounds[], relativeTop: number) {
  let low = 0;
  let high = sectionRowBounds.length - 1;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    const rowBounds = sectionRowBounds[mid]!;

    if (relativeTop < rowBounds.top) {
      high = mid - 1;
    } else if (relativeTop >= rowBounds.top + rowBounds.height) {
      low = mid + 1;
    } else {
      return rowBounds;
    }
  }

  return undefined;
}

/**
 * Capture a stable top-row anchor from the current review stream.
 *
 * `preferredStableKey` lets callers preserve the exact logical side they were already following
 * when a split row can map to multiple unified rows and vice versa.
 */
export function findViewportRowAnchor(
  files: DiffFile[],
  sectionGeometry: DiffSectionGeometry[],
  scrollTop: number,
  headerHeights: number[],
  preferredStableKey?: string | null,
  fileGap = DEFAULT_FILE_GAP,
) {
  const fileSectionLayouts = buildFileSectionLayouts(
    files,
    sectionGeometry.map((metrics) => metrics?.bodyHeight ?? 0),
    headerHeights,
    fileGap,
  );

  for (let index = 0; index < files.length; index += 1) {
    const sectionLayout = fileSectionLayouts[index];
    const bodyTop = sectionLayout?.bodyTop ?? 0;
    const geometry = sectionGeometry[index];
    const bodyHeight = geometry?.bodyHeight ?? 0;
    const relativeTop = scrollTop - bodyTop;

    if (relativeTop >= 0 && relativeTop < bodyHeight && geometry) {
      const rowBounds = binarySearchRowBounds(geometry.rowBounds, relativeTop);
      if (!rowBounds) {
        continue;
      }

      const stableKey =
        preferredStableKey && rowBounds.stableKeys.includes(preferredStableKey)
          ? preferredStableKey
          : rowBounds.stableKey;

      return {
        fileId: files[index]!.id,
        rowKey: rowBounds.key,
        stableKey,
        rowOffsetWithin: relativeTop - rowBounds.top,
      } satisfies ViewportRowAnchor;
    }
  }

  return null;
}

/** Resolve one captured row anchor into its next absolute scrollTop after a relayout. */
export function resolveViewportRowAnchorTop(
  files: DiffFile[],
  sectionGeometry: DiffSectionGeometry[],
  anchor: ViewportRowAnchor,
  headerHeights: number[],
  fileGap = DEFAULT_FILE_GAP,
) {
  const fileSectionLayouts = buildFileSectionLayouts(
    files,
    sectionGeometry.map((metrics) => metrics?.bodyHeight ?? 0),
    headerHeights,
    fileGap,
  );

  for (let index = 0; index < files.length; index += 1) {
    const sectionLayout = fileSectionLayouts[index];
    const bodyTop = sectionLayout?.bodyTop ?? 0;
    const file = files[index];
    const geometry = sectionGeometry[index];
    if (file?.id !== anchor.fileId || !geometry) {
      continue;
    }

    const rowBounds =
      geometry.rowBoundsByStableKey.get(anchor.stableKey) ??
      geometry.rowBoundsByKey.get(anchor.rowKey);
    if (rowBounds) {
      return (
        bodyTop +
        rowBounds.top +
        Math.min(anchor.rowOffsetWithin, Math.max(0, rowBounds.height - 1))
      );
    }

    return bodyTop;
  }

  return 0;
}

/** One rendered review stream, as measured for the frame that drew it. */
export interface ReviewStreamFrame {
  files: DiffFile[];
  sectionGeometry: DiffSectionGeometry[];
  headerHeights: number[];
}

/** List the lines of one side that a file's hunks show, with the text that names each. */
function visibleLines({ metadata }: DiffFile, side: "old" | "new") {
  const texts = side === "new" ? metadata.additionLines : metadata.deletionLines;
  return metadata.hunks.flatMap((hunk, hunkIndex) => {
    const [first, count, from] =
      side === "new"
        ? [hunk.additionStart, hunk.additionCount, hunk.additionLineIndex]
        : [hunk.deletionStart, hunk.deletionCount, hunk.deletionLineIndex];
    return Array.from({ length: count }, (_, offset) => ({
      hunkIndex,
      line: first + offset,
      text: texts[from + offset] ?? "",
    }));
  });
}

/** Keep the longest run of pairs that go down in both columns; `pairs` already do in the first. */
function longestRisingPairs(pairs: ReadonlyArray<readonly [number, number]>) {
  const tails: number[] = [];
  const before: number[] = [];
  pairs.forEach(([, value], index) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (pairs[tails[mid]!]![1] < value) low = mid + 1;
      else high = mid;
    }
    before[index] = low > 0 ? tails[low - 1]! : -1;
    tails[low] = index;
  });
  const kept: Array<readonly [number, number]> = [];
  for (let index = tails.at(-1) ?? -1; index >= 0; index = before[index]!) kept.push(pairs[index]!);
  return kept.reverse();
}

/**
 * Pair the lines of two versions of a file, top to bottom; an unpaired line gets `-1`.
 *
 * Lines that stand once in each version pair first, where they agree on an order. The pairs then
 * grow over equal neighbors, so a `}` belongs to the lines around it and never to another `}`.
 * It's less exact than a diff, and its cost grows with the lines and not with the changes: it runs
 * while the screen waits.
 */
export function alignLines(before: readonly string[], after: readonly string[]): number[] {
  const paired = before.map(() => -1);
  const taken = new Set<number>();
  const pair = (from: number, to: number) => {
    if (from < 0 || to < 0 || from >= before.length || to >= after.length) return;
    if (paired[from] !== -1 || taken.has(to) || before[from] !== after[to]) return;
    paired[from] = to;
    taken.add(to);
  };
  const standingOnce = (texts: readonly string[]) => {
    const places = new Map<string, number>();
    texts.forEach((text, index) => places.set(text, places.has(text) ? -1 : index));
    return places;
  };
  const placesAfter = standingOnce(after);
  const anchors = [...standingOnce(before)].flatMap(([text, from]) => {
    const to = placesAfter.get(text) ?? -1;
    return from >= 0 && to >= 0 ? [[from, to] as const] : [];
  });
  for (const [from, to] of longestRisingPairs(anchors)) pair(from, to);
  for (let from = 0; from < before.length; from += 1) {
    const previous = from === 0 ? -1 : paired[from - 1]!;
    if (from === 0 || previous >= 0) pair(from, previous + 1);
  }
  for (let from = before.length - 1; from >= 0; from -= 1) {
    const next = from === before.length - 1 ? after.length : paired[from + 1]!;
    if (next >= 0) pair(from, next - 1);
  }
  return paired;
}

/**
 * Follow the lines of one side from one version of a file to the next.
 *
 * Pairs the two versions instead of looking a text up, so a removed line is known to be gone even
 * when the same text stands somewhere else. A line outside every hunk, in an expanded gap, moves
 * with the hunk line nearest to it.
 */
function createLineMapper(previous: DiffFile, next: DiffFile, side: "old" | "new") {
  const before = visibleLines(previous, side);
  const after = visibleLines(next, side);
  const paired = alignLines(
    before.map((entry) => entry.text),
    after.map((entry) => entry.text),
  );
  const moved = new Map(before.map((entry, index) => [entry.line, after[paired[index]!]] as const));

  return (line: number): { hunkIndex?: number; line: number } | undefined => {
    if (moved.has(line)) return moved.get(line);
    let nearest: readonly [number, { line: number }] | undefined;
    for (const [known, target] of moved)
      if (target && (!nearest || Math.abs(known - line) < Math.abs(nearest[0] - line)))
        nearest = [known, target];
    return { line: nearest ? nearest[1].line + (line - nearest[0]) : line };
  };
}

/** Name each file by its path, and by its turn among files with the same path. */
function fileNames(files: readonly DiffFile[]) {
  const turns = new Map<string, number>();
  return files.map(({ path }) => {
    const turn = turns.get(path) ?? 0;
    turns.set(path, turn + 1);
    return `${turn} ${path}`;
  });
}

/**
 * Whether an extension's view of some file isn't there yet after a reload. Hunk prepares it again
 * and shows the plain diff meanwhile, which has other rows.
 */
export function awaitsFileView(previous: ReviewStreamFrame, next: ReviewStreamFrame) {
  const names = fileNames(previous.files);
  const viewed = new Set(names.filter((_, index) => previous.sectionGeometry[index]?.fileViewRows));
  return fileNames(next.files).some(
    (name, index) => viewed.has(name) && !next.sectionGeometry[index]?.fileViewRows,
  );
}

/** Read which source line a measured row shows, on the new side when it has one. */
function rowSourceLine(row: DiffSectionRowBounds) {
  const context = contextLineStableKeySides(row.stableKey);
  if (context) return { side: "new" as const, line: context.newLine };
  const sides = row.stableKeys.flatMap((key) => lineStableKeyTarget(key) ?? []);
  return sides.find((entry) => entry.side === "new") ?? sides[0];
}

/**
 * Find the scroll position that keeps the reader's place when the review's content was replaced.
 *
 * The line at the top stays at the top, also when lines came or went above it in its own file.
 * When that line is gone, the nearest one left in the file takes its place. Rows that show no line,
 * in an extension's view, keep their distance from the file's top. Files match by path, because
 * their ids count positions; when the file is gone, the next one in review order is shown.
 */
export function resolveContentReloadScrollTop(
  previous: ReviewStreamFrame,
  next: ReviewStreamFrame,
  scrollTop: number,
  fileGap = DEFAULT_FILE_GAP,
): number {
  const [previousLayouts, nextLayouts] = [previous, next].map((frame) =>
    buildFileSectionLayouts(
      frame.files,
      frame.sectionGeometry.map((metrics) => metrics?.bodyHeight ?? 0),
      frame.headerHeights,
      fileGap,
    ),
  ) as [ReturnType<typeof buildFileSectionLayouts>, ReturnType<typeof buildFileSectionLayouts>];
  const section = findFileSectionAtOffset(previousLayouts, scrollTop);
  if (!section || nextLayouts.length === 0) return 0;

  const nextIndexes = new Map(fileNames(next.files).map((name, index) => [name, index] as const));
  const names = fileNames(previous.files);
  const file = previous.files[section.sectionIndex]!;
  const nextIndex = nextIndexes.get(names[section.sectionIndex]!);
  if (nextIndex === undefined) {
    const inOrder = [
      ...names.slice(section.sectionIndex + 1),
      ...names.slice(0, section.sectionIndex).reverse(),
    ];
    const neighbor = inOrder.find((name) => nextIndexes.has(name));
    return neighbor ? nextLayouts[nextIndexes.get(neighbor)!]!.headerTop : 0;
  }

  const { bodyTop } = nextLayouts[nextIndex]!;
  const geometry = next.sectionGeometry[nextIndex];
  const rows = previous.sectionGeometry[section.sectionIndex]?.rowBounds ?? [];
  const relativeTop = scrollTop - section.bodyTop;
  // The file's own header, or the space above it, is at the top.
  if (relativeTop < 0 || !geometry) return Math.max(0, bodyTop + Math.min(0, relativeTop));

  const nextFile = next.files[nextIndex]!;
  const mappers = {
    old: createLineMapper(file, nextFile, "old"),
    new: createLineMapper(file, nextFile, "new"),
  };
  const findRow = (row: DiffSectionRowBounds) => {
    const source = rowSourceLine(row);
    if (!source) {
      // A note and a view's row keep their own key. Headers and gaps are counted, so theirs name
      // another one now.
      return /^(inline-note|file-view):/.test(row.stableKey)
        ? geometry.rowBoundsByStableKey.get(row.stableKey)
        : undefined;
    }
    const target = mappers[source.side](source.line);
    if (!target) return undefined;
    const hunkIndexes =
      target.hunkIndex === undefined
        ? nextFile.metadata.hunks.map((_, index) => index)
        : [target.hunkIndex];
    for (const hunkIndex of hunkIndexes) {
      const found = geometry.rowBoundsByStableKey.get(
        lineStableKey(hunkIndex, source.side, target.line),
      );
      if (found) return found;
    }
    return undefined;
  };

  const withinBody = (top: number) => Math.min(top, Math.max(0, geometry.bodyHeight - 1));
  const firstVisible = rows.findIndex((row) => row.top + row.height > relativeTop);
  const start = firstVisible < 0 ? rows.length : firstVisible;
  let lineGone = false;
  for (let index = start; index < rows.length; index += 1) {
    const row = rows[index]!;
    const found = findRow(row);
    if (found) {
      // Headers and gaps between the top and this row stay above it, unless a line there is gone.
      const offset = lineGone ? 0 : Math.min(relativeTop - row.top, Math.max(0, found.height - 1));
      return Math.max(0, bodyTop + found.top + offset);
    }
    lineGone ||= rowSourceLine(row) !== undefined;
  }
  for (let index = start - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    const found = findRow(row);
    // The same goes for a gap below the file's last line.
    if (found && lineGone) return bodyTop + found.top;
    if (found) return bodyTop + withinBody(found.top + relativeTop - row.top);
    lineGone ||= rowSourceLine(row) !== undefined;
  }
  return rows.some((row) => rowSourceLine(row)) ? bodyTop : bodyTop + withinBody(relativeTop);
}
