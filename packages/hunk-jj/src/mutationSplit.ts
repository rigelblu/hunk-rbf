/**
 * Plans, words and judges splitting one revision into two sequential revisions.
 *
 * Without files, the command is `jj split -r <revision>`. JJ opens the user's diff editor to
 * choose the first part's content, then a description editor, so the plan is
 * interactive and previewed from facts only. The first part keeps the
 * source's change id and parents; the second part is a new revision on top of
 * it. The verdict rests on the change read back and never on JJ's text, whose
 * format a JJ template setting decides.
 *
 * With files, JJ gets their paths and the description, and opens nothing. JJ first tries it, and
 * `matchFiles` checks that trial before the question and the real split after it: the first part
 * changes exactly the chosen files, something is left for the second, and both keep the
 * description. So neither edits JJ hadn't recorded nor the user's settings can widen the choice.
 *
 * `judge` takes the first of these that holds:
 * - nothing was read back: unexpected
 * - no split was recorded and JJ exited 0: no-op
 * - no split was recorded otherwise: failed
 * - the source's change gained a visible revision: unexpected
 * - files were chosen, and the parts don't match them: unexpected
 * - exactly one first part with exactly one second part on it: completed, with
 *   a warning when JJ did not exit 0
 * - anything else: unexpected
 */
import type {
  ExtensionVcsMutationBookmarkChange,
  ExtensionVcsMutationChange,
  ExtensionVcsMutationFacts,
  ExtensionVcsMutationFile,
  ExtensionVcsMutationNamedRevision,
  ExtensionVcsMutationProcessOutcome,
  ExtensionVcsMutationRevision,
  ExtensionVcsMutationRevisionChange,
  ExtensionVcsMutationRevisionRef,
  ExtensionVcsMutationVerdict,
} from "hunkdiff/extension";
import type { JjChangedFiles, JjMutationKind } from "./mutationKind";
import { countOf } from "./mutationWording";

const IMMUTABLE_REFUSAL = "Cannot split immutable revision";
const UNREAD_REFUSAL = "Hunk could not read this revision.";
const INTERRUPTED_NOTE = "The command was interrupted.";
const CHECK_HISTORY_NOTE = "Check history before starting another mutation.";

/** How much of one command line the paths and the description may take. Windows allows about 32,767. */
const MAX_ARGUMENT_CHARACTERS = process.platform === "win32" ? 30_000 : 100_000;

/** The order the bookmark clause lists its groups in. */
const BOOKMARK_GROUPS = ["moved", "stayed", "conflicted", "changed"] as const;
type BookmarkGroup = (typeof BOOKMARK_GROUPS)[number];

/** Builds the reference a named revision or a selection carries. */
function toRevisionRef(revision: ExtensionVcsMutationRevision): ExtensionVcsMutationRevisionRef {
  return { revisionId: revision.revisionId, logicalId: revision.logicalId };
}

/** Compares two revisions by change id, and by revision id only when one has no change id. */
function isSameChange(
  left: ExtensionVcsMutationRevisionRef,
  right: ExtensionVcsMutationRevisionRef,
): boolean {
  if (left.logicalId !== undefined && right.logicalId !== undefined)
    return left.logicalId === right.logicalId;
  return left.revisionId === right.revisionId;
}

/** Tells whether a revision has exactly the source's parents, in any order. A snapshot may have rewritten a parent's revision id. */
function hasParentsOf(
  revision: ExtensionVcsMutationRevision,
  source: ExtensionVcsMutationRevision,
): boolean {
  if (revision.parents.length !== source.parents.length) return false;
  // Each parent is matched once, so two versions of one change cannot both match the same candidate.
  const unmatched = [...revision.parents];
  for (const parent of source.parents) {
    const index = unmatched.findIndex((candidate) => isSameChange(candidate, parent));
    if (index < 0) return false;
    unmatched.splice(index, 1);
  }
  return true;
}

/** Tells whether the source is empty as the confirmation sees it: unrecorded working-copy edits are content. */
function isEmptyForConfirmation(
  source: ExtensionVcsMutationRevision,
  facts: ExtensionVcsMutationFacts,
): boolean {
  return source.isEmpty && !(source.isWorkingCopy && facts.files.kind === "pending");
}

/** Finds the entry for the source's change: by change id, or by the version the facts observed when it has none. */
function findSourceEntry(
  change: ExtensionVcsMutationChange,
  source: ExtensionVcsMutationRevision,
): ExtensionVcsMutationRevisionChange | undefined {
  return change.revisions.find((entry) =>
    source.logicalId !== undefined && entry.logicalId !== undefined
      ? entry.logicalId === source.logicalId
      : entry.before.some((revision) => revision.revisionId === source.revisionId),
  );
}

/** Tells whether a revision sits above `targetId`, walking parents through the versions the change left visible. */
function reachesThroughParents(
  revision: ExtensionVcsMutationRevision,
  targetId: string,
  visible: ReadonlyMap<string, ExtensionVcsMutationRevision>,
): boolean {
  const seen = new Set<string>();
  const pending = revision.parents.map((parent) => parent.revisionId);
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (id === targetId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    // A parent the change did not touch is below the split, so the walk stops there.
    for (const parent of visible.get(id)?.parents ?? []) pending.push(parent.revisionId);
  }
  return false;
}

/** Counts the revisions that were rewritten onto the second part. */
function countRebasedDescendants(
  change: ExtensionVcsMutationChange,
  sourceEntry: ExtensionVcsMutationRevisionChange,
  second: ExtensionVcsMutationRevision,
): number {
  const visible = new Map<string, ExtensionVcsMutationRevision>();
  for (const entry of change.revisions)
    for (const revision of entry.after) visible.set(revision.revisionId, revision);
  return change.revisions.filter(
    (entry) =>
      entry !== sourceEntry &&
      entry.before.length > 0 &&
      entry.after.some((revision) => reachesThroughParents(revision, second.revisionId, visible)),
  ).length;
}

/** Words how many descendants moved: "No descendants rebased", "1 descendant rebased". */
function describeDescendants(count: number): string {
  if (count === 0) return "No descendants rebased";
  return `${countOf(count, "descendant")} rebased`;
}

/** Returns a bookmark's only target, or undefined when it has none or several. */
function onlyTarget(
  targets: readonly ExtensionVcsMutationRevisionRef[],
): ExtensionVcsMutationRevisionRef | undefined {
  return targets.length === 1 ? targets[0] : undefined;
}

/** Puts one local bookmark in its group, or returns null when the result says nothing about it. */
function groupBookmark(
  bookmark: ExtensionVcsMutationBookmarkChange,
  source: ExtensionVcsMutationRevision,
  first: ExtensionVcsMutationRevision,
  second: ExtensionVcsMutationRevision,
): BookmarkGroup | null {
  const wasOnSource = onlyTarget(bookmark.before)?.revisionId === source.revisionId;
  // A bookmark on a rebased descendant only followed its revision.
  if (!wasOnSource) return bookmark.followsRevision ? null : "changed";
  if (bookmark.isConflicted) return "conflicted";
  const target = onlyTarget(bookmark.after);
  if (target?.revisionId === second.revisionId) return "moved";
  if (target?.revisionId === first.revisionId) return "stayed";
  return "changed";
}

/** Joins names the way a sentence lists them: "a", "a and b", "a, b and c". */
function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Words what one group of bookmarks did. */
function describeBookmarkGroup(group: BookmarkGroup, names: readonly string[]): string {
  const several = names.length > 1;
  const subject = `${several ? "bookmarks" : "bookmark"} ${joinNames(names)}`;
  switch (group) {
    case "moved":
      return `${subject} moved to the second part`;
    case "stayed":
      return `${subject} stayed on the first part`;
    case "conflicted":
      return `${subject} ${several ? "are" : "is"} conflicted`;
    case "changed":
      return `${subject} changed`;
  }
}

/** Words where the local bookmarks went. JJ's `split.legacy-bookmark-behavior` decides it, so this only reports. */
function describeBookmarks(
  change: ExtensionVcsMutationChange,
  source: ExtensionVcsMutationRevision,
  first: ExtensionVcsMutationRevision,
  second: ExtensionVcsMutationRevision,
): string {
  const groups: Record<BookmarkGroup, string[]> = {
    moved: [],
    stayed: [],
    conflicted: [],
    changed: [],
  };
  for (const bookmark of change.bookmarks) {
    if (bookmark.remote !== undefined) continue;
    const group = groupBookmark(bookmark, source, first, second);
    if (group) groups[group].push(bookmark.name);
  }
  const clauses = BOOKMARK_GROUPS.filter((group) => groups[group].length > 0).map((group) =>
    describeBookmarkGroup(group, groups[group]),
  );
  return clauses.length > 0 ? clauses.join(", ") : "no bookmarks changed";
}

/** Tells whether Hunk requested cancellation or a signal stopped the command. */
function wasStopped(process: ExtensionVcsMutationProcessOutcome): boolean {
  return process.wasInterrupted || process.signal !== null;
}

/** Builds a verdict that names no revision. Pass the process to add the interrupted note last when it applies. */
function createUnnamedVerdict(
  outcome: ExtensionVcsMutationVerdict["outcome"],
  headline: string,
  notes: readonly string[],
  process?: ExtensionVcsMutationProcessOutcome,
): ExtensionVcsMutationVerdict {
  const stopped = process !== undefined && wasStopped(process);
  return {
    outcome,
    headline,
    notes: stopped ? [...notes, INTERRUPTED_NOTE] : [...notes],
    warnings: [],
    named: [],
  };
}

/** Finds each new version of the source's change that has the source's parents and a created revision on top of it. */
function findParts(
  change: ExtensionVcsMutationChange,
  sourceEntry: ExtensionVcsMutationRevisionChange,
  source: ExtensionVcsMutationRevision,
): { first: ExtensionVcsMutationRevision; second: ExtensionVcsMutationRevision }[] {
  // The second part gets a new change id on every run, so only its parents identify it.
  const created = change.revisions
    .filter((entry) => entry !== sourceEntry && entry.before.length === 0)
    .flatMap((entry) => entry.after);
  return sourceEntry.after
    .filter(
      (revision) =>
        !sourceEntry.before.some((before) => before.revisionId === revision.revisionId) &&
        hasParentsOf(revision, source),
    )
    .flatMap((first) =>
      created
        .filter((revision) =>
          revision.parents.some((parent) => parent.revisionId === first.revisionId),
        )
        .map((second) => ({ first, second })),
    );
}

/** Finds the one first part with one second part on it, or undefined when there isn't exactly one. */
function findOnlyParts(change: ExtensionVcsMutationChange, source: ExtensionVcsMutationRevision) {
  const sourceEntry = findSourceEntry(change, source);
  const parts = sourceEntry ? findParts(change, sourceEntry, source) : [];
  return parts.length === 1 ? parts[0] : undefined;
}

/** Encodes a path as a fileset that means this one path: no pattern, and nothing below it. */
function exactFileset(path: string): string {
  const literal = Array.from(path, (character) => {
    const code = character.codePointAt(0)!;
    if (character === '"' || character === "\\") return `\\${character}`;
    return code < 0x20 || code === 0x7f ? `\\x${code.toString(16).padStart(2, "0")}` : character;
  }).join("");
  return `root-file:"${literal}"`;
}

/** Lists the paths files stand at, and came from. */
function pathsOf(files: readonly ExtensionVcsMutationFile[]): Set<string> {
  return new Set(
    files.flatMap(({ path, previousPath }) =>
      previousPath === undefined ? [path] : [path, previousPath],
    ),
  );
}

/** Compares descriptions. JJ ends one with a newline when it had none. */
function isSameDescription(left: string, right: string): boolean {
  return left.replace(/\n$/, "") === right.replace(/\n$/, "");
}

/**
 * Tells whether two parts are the split the user chose. Files are compared by their paths, because
 * JJ can call a rename a removal and an addition once other files are gone from the revision.
 */
function matchFiles(
  chosen: readonly ExtensionVcsMutationFile[],
  source: ExtensionVcsMutationRevision,
  { first, second }: { first: ExtensionVcsMutationRevision; second: ExtensionVcsMutationRevision },
  changed: JjChangedFiles,
): "match" | "other-files" | "inseparable" | "nothing-left" | "description" {
  const firstFiles = changed.get(first.revisionId) ?? [];
  const wanted = pathsOf(chosen);
  const got = pathsOf(firstFiles);
  const extra = [...got].filter((path) => !wanted.has(path));
  // A file can't stand where a folder is, so JJ moves the two together.
  if (
    extra.some((path) =>
      [...wanted].some((other) => path.startsWith(`${other}/`) || other.startsWith(`${path}/`)),
    )
  )
    return "inseparable";
  if (extra.length > 0 || got.size !== wanted.size) return "other-files";
  // A chosen file that was deleted since would leave the revision it's said to stay in.
  const kept = new Set(chosen.filter((file) => !file.isDeleted).map(({ path }) => path));
  if (firstFiles.some(({ path, isDeleted }) => isDeleted && kept.has(path))) return "other-files";
  if (second.isEmpty || (changed.get(second.revisionId) ?? []).length === 0) return "nothing-left";
  return isSameDescription(first.description, source.description) &&
    isSameDescription(second.description, source.description)
    ? "match"
    : "description";
}

/** Says why the trial isn't what the user chose. */
const FILE_REFUSALS: Record<Exclude<ReturnType<typeof matchFiles>, "match">, string> = {
  "other-files": "The selected files changed. Choose again.",
  inseparable: "These files can't be split off on their own.",
  "nothing-left": "Leave at least one file out. The second revision would be empty.",
  description: "JJ would not keep the description on both revisions.",
};

export const splitKind: JjMutationKind<"split"> = {
  kind: "split",
  revisions: (request) => [request.source],
  changedFilesOf({ request, facts, change }) {
    const source = facts.revisions[0];
    if (!request.files || !source) return null;
    const part = findOnlyParts(change, source);
    return part ? [part.first.revisionId, part.second.revisionId] : [];
  },
  plan({ request, facts }) {
    const source = facts.revisions[0];
    if (!source) return { refused: UNREAD_REFUSAL };
    // The flow refuses an immutable history row before this runs; this is the fallback, in the same words.
    if (source.isRoot || source.isImmutable) return { refused: IMMUTABLE_REFUSAL };
    if (request.files) {
      const filesets = [...pathsOf(request.files)].map(exactFileset);
      const message = `--message=${source.description}`;
      if (
        [message, ...filesets].reduce((sum, text) => sum + text.length, 0) > MAX_ARGUMENT_CHARACTERS
      )
        return { refused: "Too many files for one split. Select fewer." };
      return {
        args: [
          "split",
          "-r",
          { revision: request.source },
          // A trailer would be added to the first part's description only.
          "--config",
          'templates.commit_trailers=""',
          message,
          "--",
          ...filesets,
        ],
        preview: "dry-run",
        interactive: false,
      };
    }
    return {
      args: ["split", "-r", { revision: request.source }],
      preview: "facts-only",
      interactive: true,
    };
  },
  project({ request, facts, dryRun, changedFiles }) {
    const source = facts.revisions[0];
    if (!source) return { refused: UNREAD_REFUSAL };
    let addsConflict = false;
    if (request.files) {
      const change = dryRun?.kind === "change" ? dryRun.change : undefined;
      const part = change && findOnlyParts(change, source);
      if (!part || !changedFiles)
        return { refused: "JJ can't split these files.", providerText: dryRun?.text };
      const match = matchFiles(request.files, source, part, changedFiles);
      if (match !== "match") return { refused: FILE_REFUSALS[match] };
      addsConflict = part.first.hasConflict && !source.hasConflict;
    }
    const isEmpty = isEmptyForConfirmation(source, facts);

    const notes = ["Creates an original first part and a new second part."];
    // JJ opens no diff editor for a revision with nothing to choose from.
    if (!isEmpty && !request.files) notes.push("Choose first-part content in your JJ editor.");
    if (!request.files) notes.push("JJ also opens an editor for the descriptions.");
    notes.push("Descendants move onto the second part.");
    if (source.isWorkingCopy) notes.push("The working copy becomes the second part.");

    const warnings: string[] = [];
    if (isEmpty)
      warnings.push(
        "This revision has no changes. Both parts will be empty, and JJ opens no diff editor.",
      );
    if (source.isDivergent)
      warnings.push("This change has more than one visible revision. Only this one is split.");
    if (source.hasConflict)
      warnings.push("This revision has a conflict. Splitting does not resolve it.");
    if (addsConflict)
      warnings.push("The original revision will have a conflict it doesn't have now.");

    return {
      headline: "Split revision",
      notes,
      warnings,
      named: [{ label: "Source", revision: toRevisionRef(source) }],
    };
  },
  judge({ request, facts, process, change, changedFiles }) {
    const source = facts.revisions[0];
    // Nothing was read back, so nothing can be said about the repository.
    if (!change || !source)
      return createUnnamedVerdict("unexpected", "Split result could not be read back", [
        CHECK_HISTORY_NOTE,
      ]);

    const isCleanExit = process.exitCode === 0;
    const wasSplitRecorded = change.operations.some(
      (operation) => operation.isOwn && !operation.isSnapshot,
    );
    if (!wasSplitRecorded) {
      // The same definition of a no-op every kind uses.
      if (isCleanExit)
        return createUnnamedVerdict(
          "no-op",
          "Split changed nothing",
          ["JJ reported success, and no split was recorded."],
          process,
        );
      // An editor that failed, a rejected description file, or a stopped command.
      return createUnnamedVerdict(
        "failed",
        "Split did not complete",
        ["The revision was not split."],
        process,
      );
    }

    const sourceEntry = findSourceEntry(change, source);
    // A stale revision id makes JJ split a hidden version and leaves the change divergent.
    if (sourceEntry && sourceEntry.after.length > sourceEntry.before.length)
      return createUnnamedVerdict("unexpected", "Split result unknown", [
        "The revision changed while the split was starting. Its change now has more than one visible revision.",
        CHECK_HISTORY_NOTE,
      ]);

    // A snapshot can rewrite another version of a divergent change, so a first part must carry a second.
    const parts = sourceEntry ? findParts(change, sourceEntry, source) : [];
    const part = parts.length === 1 ? parts[0] : undefined;
    if (!sourceEntry || !part)
      return createUnnamedVerdict("unexpected", "Split result unknown", [
        "The repository does not show two parts for this revision.",
        CHECK_HISTORY_NOTE,
      ]);
    const { first, second } = part;
    if (request.files && !changedFiles)
      return createUnnamedVerdict("unexpected", "Split result could not be read back", [
        "Hunk could not check which files each part has.",
        CHECK_HISTORY_NOTE,
      ]);
    if (request.files && matchFiles(request.files, source, part, changedFiles!) !== "match")
      return createUnnamedVerdict("unexpected", "Split result differs from what you chose", [
        "The two revisions don't have the files and descriptions you confirmed.",
        CHECK_HISTORY_NOTE,
      ]);

    // Both parts exist, so the split completed whatever the exit code says.
    const named: ExtensionVcsMutationNamedRevision[] = [
      { label: "First part", revision: toRevisionRef(first) },
      { label: "Second part", revision: toRevisionRef(second) },
    ];
    const notes = [
      "Second is a child of first.",
      `${describeDescendants(countRebasedDescendants(change, sourceEntry, second))}; ${describeBookmarks(change, source, first, second)}.`,
    ];
    if (second.isWorkingCopy) notes.push("The working copy is now the second part.");
    // An empty part is kept and reported, never undone.
    if (first.isEmpty || second.isEmpty) notes.push("Both revisions were kept.");
    if (wasStopped(process)) notes.push(INTERRUPTED_NOTE);

    const warnings: string[] = [];
    if (first.isEmpty && second.isEmpty) warnings.push("The source revision was empty.");
    else if (first.isEmpty) warnings.push("No content was selected for the first part.");
    else if (second.isEmpty) warnings.push("All content was selected for the first part.");
    if (request.files && first.hasConflict && !source.hasConflict)
      warnings.push("The original revision now has a conflict.");
    if (!isCleanExit) warnings.push("JJ did not exit cleanly after it recorded the split.");

    return {
      outcome: "completed",
      headline: "Split completed",
      notes,
      warnings,
      named,
      // The first part keeps the source's change id, so the highlight stays on what the user split.
      selectAfter: toRevisionRef(first),
    };
  },
};
