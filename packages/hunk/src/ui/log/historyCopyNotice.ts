import type { ExtensionVcsHistoryCommit } from "../../extension-api/types";
import { measureTextWidth } from "../lib/text";
import { formatHistoryRevisionId } from "./formatting";

/**
 * Name a copied commit ID the short way history shows one, so a notice never names a change ID
 * for a clipboard that holds a commit ID.
 */
export function commitCopyLabel(revisionId: string) {
  return `commit ${revisionId.slice(0, 8)}`;
}

/**
 * Choose what a `⧉` click puts on the clipboard and what its notice names: the full change ID
 * the row's short ID names; the commit ID when the change ID is divergent, since it names more
 * than one revision; or the commit ID when the provider has no change ID.
 */
export function revisionIdentityCopy(
  commit: Pick<ExtensionVcsHistoryCommit, "revisionId" | "logicalId" | "displayId" | "isDivergent">,
) {
  if (commit.logicalId && commit.isDivergent)
    return { text: commit.revisionId, shownId: commitCopyLabel(commit.revisionId) };
  return { text: commit.logicalId || commit.revisionId, shownId: commit.displayId };
}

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
