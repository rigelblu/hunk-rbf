import type { HistoryGraphRow } from "../../core/history/types";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import { fitText, measureTextWidth } from "../lib/text";

/** The jj-style summary of one row: the working-copy mark and the run of bookmark and tag labels. */
export interface JjSummaryParts {
  /** `(@)`, a lone `…`, or empty. Painted in the decoration color. */
  head: string;
  /** Bookmark and tag labels, space-separated and bare, as jj prints them. Painted in the bookmark color. */
  run: string;
}

/** Cells `(@)` needs beside a run: the head, a space and at least a cut `…`. */
function headWithRunMinimumWidth(head: string) {
  return measureTextWidth(head) + 2;
}

/** Make one label safe to print on a single line. */
function safeLabel(label: string) {
  return sanitizeTerminalLine(label).replaceAll("\t", " ");
}

/**
 * Formats a row's refs in jj's vocabulary: `(@)` for the working copy, then every bookmark and tag
 * label bare and space-separated, in the order the provider reported them. Workspace refs belong
 * to the separate `@default, @peer` group and are left out.
 */
export function formatJjRefRun(row: HistoryGraphRow): JjSummaryParts {
  const decorations = row.commit.decorations;
  const headLabel = safeLabel(decorations.find((entry) => entry.kind === "head")?.label ?? "");
  const labels = decorations
    .filter((entry) => entry.kind !== "head" && entry.kind !== "ref")
    .map((entry) => safeLabel(entry.label))
    .filter(Boolean);
  return { head: headLabel ? `(${headLabel})` : "", run: labels.join(" ") };
}

/** The painted text of a summary: the head, a space when both parts show, then the run. */
export function jjSummaryText({ head, run }: JjSummaryParts) {
  return head && run ? `${head} ${run}` : `${head}${run}`;
}

/**
 * Smallest summary width that keeps what the row has: 5 cells for `(@) …` (a head and a run), 3 for
 * `(@)` (a head alone), 4 for a run without a head.
 */
export function minimumJjSummaryWidth({ head, run }: JjSummaryParts) {
  if (head && run) return headWithRunMinimumWidth(head);
  return head ? measureTextWidth(head) : run ? 4 : 0;
}

/**
 * Fits a row's summary into `width` cells, cutting the run before the head: with room for the head,
 * a space and a `…` the head stays whole and the run ends in `…` at the last whole cell. With less
 * room the two collapse to one `…`, so the head is never cut while any run text shows. Pure.
 */
export function fitJjSummary(row: HistoryGraphRow, width: number): JjSummaryParts {
  const parts = formatJjRefRun(row);
  const { head, run } = parts;
  if (width <= 0 || (!head && !run)) return { head: "", run: "" };
  if (measureTextWidth(jjSummaryText(parts)) <= width) return parts;
  // The head alone never fits narrower than itself, and is never cut to `(…`.
  if (!run) return { head: "…", run: "" };
  if (!head) return { head: "", run: fitText(run, width, "…") };
  if (width < headWithRunMinimumWidth(head)) return { head: "", run: "…" };
  return { head, run: fitText(run, width - measureTextWidth(head) - 1, "…") };
}
