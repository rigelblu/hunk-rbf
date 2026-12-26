/** Preserve the exact first-line draft, raw body suffix and grapheme-safe local editing history. */
import type { ExtensionVcsDescriptionObservation } from "../../extension-api/types";
import { measureTextWidth, textClusters } from "../lib/text";

export interface SummaryEditPoint {
  readonly text: string;
  readonly caret: number;
  readonly anchor: number;
}
export interface SummaryDraft extends SummaryEditPoint {
  readonly original: string;
  readonly suffix: string;
  readonly cleared: string | null;
  readonly undo: readonly SummaryEditPoint[];
  readonly redo: readonly SummaryEditPoint[];
  readonly notice: string;
}
export interface HistorySummaryState {
  readonly draft: SummaryDraft | null;
  readonly observation: ExtensionVcsDescriptionObservation | null;
  /** Keeps divergent-origin Retry bound to the captured physical revision across later observations. */
  readonly exactRetry?: boolean;
  readonly reading: boolean;
  readonly stale: boolean;
  readonly discard: boolean;
  readonly hidden: boolean;
  /** Enter came before the check was done: the text is locked, and saved once the check passes. */
  readonly saveRequested?: boolean;
}

export type SummaryEdit =
  | { kind: "insert"; text: string; restoring?: boolean }
  | { kind: "move"; to: "left" | "right" | "home" | "end" | number; extend?: boolean }
  | { kind: "backspace" | "delete" | "select-all" | "clear" | "recover" | "undo" | "redo" };

/** Split at the first physical delimiter without trimming or rebuilding any raw byte sequence. */
export function splitSummaryDescription(raw: string) {
  const delimiter = raw.search(/[\r\n]/u);
  return delimiter < 0
    ? { summary: raw, suffix: "" }
    : { summary: raw.slice(0, delimiter), suffix: raw.slice(delimiter) };
}

/** Initialize valid empty text distinctly from a failed read. */
export function createSummaryDraft(raw: string): SummaryDraft {
  const { summary, suffix } = splitSummaryDescription(raw);
  return {
    original: summary,
    suffix,
    text: summary,
    caret: summary.length,
    anchor: summary.length,
    cleared: null,
    undo: [],
    redo: [],
    notice: "",
  };
}

/** Return complete grapheme boundaries in raw UTF-16 offsets, including both ends. */
function boundaries(text: string) {
  let offset = 0;
  return [0, ...textClusters(text).map((cluster) => (offset += cluster.length))];
}

/** Preserve an editing point without keeping the full immutable body in local undo records. */
function point(draft: SummaryDraft): SummaryEditPoint {
  return { text: draft.text, caret: draft.caret, anchor: draft.anchor };
}

/** Apply one local edit; only a later shared preparation may authorize repository mutation. */
export function editSummaryDraft(draft: SummaryDraft, edit: SummaryEdit): SummaryDraft {
  const { text, caret, anchor } = draft;
  const low = Math.min(caret, anchor),
    high = Math.max(caret, anchor);
  if (edit.kind === "undo" || edit.kind === "redo") {
    const from = draft[edit.kind];
    const restored = from.at(-1);
    if (!restored) return draft;
    const other = edit.kind === "undo" ? "redo" : "undo";
    return {
      ...draft,
      ...restored,
      [edit.kind]: from.slice(0, -1),
      [other]: [...draft[other], point(draft)],
      notice: "",
    };
  }
  if (edit.kind === "select-all") return { ...draft, anchor: 0, caret: text.length };
  if (edit.kind === "move") {
    const stops = boundaries(text);
    const to =
      edit.to === "home"
        ? 0
        : edit.to === "end"
          ? text.length
          : edit.to === "left"
            ? low !== high && !edit.extend
              ? low
              : (stops.filter((n) => n < caret).at(-1) ?? 0)
            : edit.to === "right"
              ? low !== high && !edit.extend
                ? high
                : (stops.find((n) => n > caret) ?? text.length)
              : stops.reduce(
                  (best, n) =>
                    Math.abs(n - (edit.to as number)) < Math.abs(best - (edit.to as number))
                      ? n
                      : best,
                  0,
                );
    return { ...draft, caret: to, anchor: edit.extend ? anchor : to };
  }
  if (edit.kind === "clear") {
    if (!text) return draft;
    return {
      ...draft,
      text: "",
      caret: 0,
      anchor: 0,
      cleared: text,
      undo: [...draft.undo, point(draft)],
      redo: [],
      notice: "Summary cleared. Recover restores the cleared text.",
    };
  }
  if (edit.kind === "recover")
    return draft.cleared === null
      ? draft
      : editSummaryDraft(draft, { kind: "insert", text: draft.cleared, restoring: true });
  let start = low,
    end = high,
    inserted = "";
  if (edit.kind === "insert") {
    if (!edit.restoring && /[\r\n\u2028\u2029]/u.test(edit.text))
      return {
        ...draft,
        notice: "Only the first line is editable here. Use the full editor for multiline text.",
      };
    inserted = edit.text;
  } else if (start === end) {
    const stops = boundaries(text);
    if (edit.kind === "backspace") start = stops.filter((n) => n < caret).at(-1) ?? 0;
    else end = stops.find((n) => n > caret) ?? text.length;
  }
  const next = text.slice(0, start) + inserted + text.slice(end);
  if (next === text) return { ...draft, notice: "" };
  const desired = start + inserted.length;
  const nextCaret = boundaries(next).find((n) => n >= desired) ?? next.length;
  return {
    ...draft,
    text: next,
    caret: nextCaret,
    anchor: nextCaret,
    undo: [...draft.undo, point(draft)].slice(-100),
    redo: [],
    notice: "",
  };
}

/** Compose the full literal description without letting display or local edits rewrite the suffix. */
export function summaryDescription(draft: SummaryDraft) {
  return draft.text + draft.suffix;
}

/** Project unsafe controls into visible labels while retaining raw span identities. */
function displayCluster(cluster: string) {
  const visible = cluster.replace(
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,
    (character) => {
      const code = character.codePointAt(0)!;
      return code < 32
        ? String.fromCodePoint(0x2400 + code)
        : code === 127
          ? "␡"
          : `\\u${code.toString(16).padStart(4, "0")}`;
    },
  );
  // Standalone format/combining characters need a visible cell; keep joined emoji intact.
  return measureTextWidth(visible) > 0
    ? visible
    : [...visible].map((character) => `\\u{${character.codePointAt(0)!.toString(16)}}`).join("");
}
export interface SummaryFieldCell {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly column: number;
  readonly width: number;
  readonly selected: boolean;
  readonly caret: boolean;
}

/** Horizontally window raw graphemes so caret, safe display and pointer mapping share one geometry. */
export function projectSummaryField(draft: SummaryDraft, requestedWidth: number) {
  const width = Math.max(1, requestedWidth);
  let raw = 0;
  const all = textClusters(draft.text).map((cluster) => {
    const start = raw;
    raw += cluster.length;
    const display = displayCluster(cluster);
    const text = measureTextWidth(display) > width ? "…" : display;
    return { text, start, end: raw, width: Math.max(1, measureTextWidth(text)) };
  });
  all.push({ text: " ", start: raw, end: raw, width: 1 });
  const caretIndex = all.findIndex((cell) => cell.start >= draft.caret);
  let first = 0;
  let caretColumn = all.slice(0, caretIndex).reduce((n, cell) => n + cell.width, 0);
  while (caretColumn >= width && first < caretIndex) caretColumn -= all[first++]!.width;
  const low = Math.min(draft.caret, draft.anchor),
    high = Math.max(draft.caret, draft.anchor);
  const cells: SummaryFieldCell[] = [];
  let column = 0;
  for (const cell of all.slice(first)) {
    if (column + cell.width > width) break;
    cells.push({
      ...cell,
      column,
      selected: cell.start >= low && cell.end <= high && cell.end > cell.start,
      caret: cell.start === draft.caret,
    });
    column += cell.width;
  }
  return { width, cells, firstRawOffset: all[first]?.start ?? 0, caretColumn };
}

/** Map a visible pointer to a raw grapheme boundary rather than a display-string offset. */
export function summaryPointerOffset(draft: SummaryDraft, width: number, column: number) {
  const view = projectSummaryField(draft, width);
  for (const cell of view.cells) {
    if (column < cell.column + cell.width / 2) return cell.start;
    if (column < cell.column + cell.width) return cell.end;
  }
  return view.cells.at(-1)?.end ?? view.firstRawOffset;
}
