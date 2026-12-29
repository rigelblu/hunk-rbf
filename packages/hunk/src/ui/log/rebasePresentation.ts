import { sanitizeTerminalLine } from "../../lib/terminalText";
import { wrapText } from "../lib/text";

/** Describe built-in Rebase row presentation without changing captured mutation inputs. */
export interface LogRebasePresentation {
  sourceRevisionIds: readonly string[];
  /** The sources the caption names: with descendants, only those that sit on no other moved one. */
  sourceLabels: readonly string[];
  withDescendants?: boolean;
  destinationRevisionId?: string;
  destinationLabel?: string;
  placement: "onto" | "after" | "before";
  /** Extend only a provider-painted pure continuation before the destination. */
  annotationPrefix?: string;
}

/** One styled run of a caption line: a revision ID takes the accent, the words stay plain. */
export interface RebaseCaptionRun {
  text: string;
  role: "id" | "text";
}

/** One wrapped caption line as contiguous runs; joining the run texts gives the line. */
export type RebaseCaptionLine = readonly RebaseCaptionRun[];

/** Add source membership and graph-local explanation to ordinary history rows. */
export interface RebaseLogRow {
  role: string;
  annotationBefore: readonly RebaseCaptionLine[];
  annotationAfter: readonly RebaseCaptionLine[];
  annotationPrefix: string;
  /** Cells the caption starts left of the text column, level with a jj-style row's first line. */
  annotationOutdent: number;
}

const MAX_NAMED_SOURCES = 3;

/** Collapse whitespace the way `wrapText` does, so offsets index the text it wraps. */
function normalizeCaptionSegment(text: string) {
  return sanitizeTerminalLine(text).trim().replace(/\s+/gu, " ");
}

/**
 * Wrap `<< onto >> rebase revisions <src> onto <tgt>` to `width` and mark which runs are IDs. More
 * than three sources are counted, because the rows name them and the keys below need the room.
 * The lines are exactly `wrapText`'s, so the measured caption height never changes. ID ranges
 * come from where each ID was placed in the normalized text, never from searching it: right after
 * R the caption reads `<src> onto <src>`, and a change ID can spell a caption word.
 */
export function planRebaseCaption(
  presentation: Pick<
    LogRebasePresentation,
    "placement" | "sourceLabels" | "withDescendants" | "destinationLabel"
  >,
  width: number,
): RebaseCaptionLine[] {
  const segments: RebaseCaptionRun[] = [
    ...(presentation.sourceLabels.length > MAX_NAMED_SOURCES
      ? [
          {
            text: `<< ${presentation.placement} >> rebase ${presentation.sourceLabels.length} revisions`,
            role: "text" as const,
          },
        ]
      : [
          { text: `<< ${presentation.placement} >> rebase revisions`, role: "text" as const },
          ...presentation.sourceLabels.map((label) => ({ text: label, role: "id" as const })),
        ]),
    ...(presentation.withDescendants ? [{ text: "with descendants", role: "text" as const }] : []),
    { text: presentation.placement, role: "text" },
    ...(presentation.destinationLabel === undefined
      ? []
      : [{ text: presentation.destinationLabel, role: "id" as const }]),
  ];
  let normalized = "";
  const ids: [start: number, end: number][] = [];
  for (const segment of segments) {
    const text = normalizeCaptionSegment(segment.text);
    if (!text) continue;
    if (normalized) normalized += " ";
    if (segment.role === "id") ids.push([normalized.length, normalized.length + text.length]);
    normalized += text;
  }
  let cursor = 0;
  return wrapText(normalized, width).map((line) => {
    // Wrapped lines are contiguous slices, split at one space or inside a word too wide to fit.
    if (normalized[cursor] === " ") cursor++;
    const start = cursor;
    if (!line) return [];
    if (!normalized.startsWith(line, start)) return [{ text: line, role: "text" }];
    const end = start + line.length;
    cursor = end;
    const runs: RebaseCaptionRun[] = [];
    let offset = start;
    const push = (to: number, role: RebaseCaptionRun["role"]) => {
      if (to <= offset) return;
      const text = normalized.slice(offset, to);
      const previous = runs.at(-1);
      if (previous?.role === role) previous.text += text;
      else runs.push({ text, role });
      offset = to;
    };
    for (const [idStart, idEnd] of ids) {
      if (idEnd <= offset || idStart >= end) continue;
      push(Math.max(offset, idStart), "text");
      push(Math.min(end, idEnd), "id");
    }
    push(end, "text");
    return runs;
  });
}

/** Compare the small captured display inputs, ignoring freshly allocated wrapper objects. */
export function rebasePresentationKey(value: LogRebasePresentation | null | undefined) {
  return value ? JSON.stringify(value) : "";
}
