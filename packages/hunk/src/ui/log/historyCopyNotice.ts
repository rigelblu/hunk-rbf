import { measureTextWidth } from "../lib/text";
import { formatHistoryRevisionId } from "./formatting";

/** What one revision copy did: wrote the clipboard naming a shown ID, or found no clipboard. */
export type HistoryCopyOutcome = { kind: "copied"; shownId: string } | { kind: "unavailable" };

/** Build the copy outcome, naming the ID the way its row paints it. */
export function historyCopyOutcome(copied: boolean, shownId: string): HistoryCopyOutcome {
  return copied
    ? { kind: "copied", shownId: formatHistoryRevisionId(shownId) }
    : { kind: "unavailable" };
}

/** Word a copy for ordinary history's status footer. */
export function historyCopyNotice(outcome: HistoryCopyOutcome) {
  return outcome.kind === "copied"
    ? `Copied ${outcome.shownId}`
    : "Clipboard is unavailable in this terminal.";
}

/** Word a copy as the suffix the Rebase line above the history carries for a moment. */
export function rebaseCopyNoticeSuffix(outcome: HistoryCopyOutcome) {
  return outcome.kind === "copied" ? ` · Copied ${outcome.shownId}` : " · Can't copy: no clipboard";
}

/**
 * Show the suffix only whole, after the whole base. The base is never trimmed for a copy notice:
 * it carries the Scope click target and, on Result lines, warnings.
 */
export function fitRebaseCopyNoticeSuffix(base: string, suffix: string, width: number) {
  return suffix && measureTextWidth(base) + measureTextWidth(suffix) <= width ? suffix : "";
}
