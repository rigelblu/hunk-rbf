/** Decide from a history row what Change working copy refuses, and which finished edits end quietly. */
import type {
  ExtensionVcsHistoryCommit,
  ExtensionVcsMutationResult,
} from "../../extension-api/types";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import { hasCleanProcessAndChange, isRoutineActionNote } from "./mutationPresentation";

const CONFLICT_NOTICE = "This revision has conflicts, so your files contain conflict markers.";
const ON_TOP_ADVICE = "Press n for a new revision on top.";

/** Return why the highlighted row can't become the working copy, or null when the provider decides. */
export function editTargetRefusal(commit: ExtensionVcsHistoryCommit | null): string | null {
  if (!commit) return "No revision is highlighted.";
  // Git's HEAD row has a `head` decoration too, with another label. Its provider answers for it.
  if (commit.decorations.some((entry) => entry.kind === "head" && entry.label === "@"))
    return "This is already your working copy.";
  if (commit.isImmutable) return `Can't change to an immutable revision. ${ON_TOP_ADVICE}`;
  const names = [
    ...new Set(
      commit.decorations.flatMap((entry) =>
        entry.kind === "ref" && entry.workspaceName !== undefined
          ? [sanitizeTerminalLine(entry.workspaceName)]
          : [],
      ),
    ),
  ].sort();
  if (!names.length) return null;
  return names.length === 1
    ? `This is workspace ${names[0]}'s working copy. ${ON_TOP_ADVICE}`
    : `This is the working copy of workspaces ${names.slice(0, -1).join(", ")} and ${names.at(-1)}. ${ON_TOP_ADVICE}`;
}

/** Name the conflict an edited revision brought into the files, or null. */
export function editResultNotice(result: ExtensionVcsMutationResult | null): string | null {
  return result?.kind === "ran" && result.verdict.warnings.includes(CONFLICT_NOTICE)
    ? CONFLICT_NOTICE
    : null;
}

/**
 * Return to browsing only after a verified edit with nothing else to say. The edited revision's own
 * conflict is said in a short notice, so it doesn't open a result that waits for Esc.
 */
export function isCleanEditResult(result: ExtensionVcsMutationResult | null): boolean {
  return (
    result?.kind === "ran" &&
    hasCleanProcessAndChange(result) &&
    /^Working copy changed to .+\.$/.test(result.verdict.headline) &&
    result.verdict.warnings.every((warning) => warning === CONFLICT_NOTICE) &&
    result.verdict.notes.every(isRoutineActionNote)
  );
}
