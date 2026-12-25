import { HunkExtensionUserError } from "hunkdiff/extension";

/** A change id as JJ stores it. A shorter one is a prefix the user typed, and stays a revset. */
const FULL_CHANGE_ID_PATTERN = /^[k-z]{32}$/;

/** Whether a revision names a whole JJ change, and so its newest version. */
export function isFullJjChangeId(revision: string | undefined): revision is string {
  return revision !== undefined && FULL_CHANGE_ID_PATTERN.test(revision);
}

/** The first letters of a change id, as history and jj show it. */
export function shortJjChangeId(changeId: string) {
  return changeId.slice(0, 8);
}

/**
 * Explains why a change that was followed has no single version any more.
 *
 * Returns nothing for another revision or another failure, which keep their own words.
 */
export function followedChangeFailure(revision: string | undefined, stderr: string) {
  if (!isFullJjChangeId(revision)) return undefined;
  if (stderr.includes(`\`${revision}\` is divergent`)) return noSingleVersion(revision, true);
  if (stderr.includes(`\`${revision}\` doesn't exist`)) return noSingleVersion(revision, false);
  return undefined;
}

/** Say that a change has two versions now, or none. */
export function noSingleVersion(changeId: string, divergent: boolean) {
  const change = shortJjChangeId(changeId);
  return divergent
    ? new HunkExtensionUserError(`Change ${change} is divergent.`, {
        suggestions: ["Two versions of it exist now. Open the one you want from `hunk log`."],
      })
    : new HunkExtensionUserError(`Change ${change} no longer exists.`, {
        suggestions: [
          "It was abandoned, squashed into another change, or undone. Pick another revision in `hunk log`.",
        ],
      });
}
