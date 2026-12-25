/**
 * Plans, words and judges squashing chosen revisions into a chosen destination.
 *
 * The command is `jj squash --from <source> --into <destination>`:
 * each whole source moves into the destination, emptied sources are removed, and their
 * descendants are rebased. JJ opens its configured editor when it needs a combined description. A separate non-integrating
 * preview supplies a provisional message so previewing never opens an editor.
 * Bookmarks are left to jj, which keeps a removed source's bookmarks on the source's parents.
 */
import type {
  ExtensionVcsMutationBookmarkChange,
  ExtensionVcsMutationChange,
  ExtensionVcsMutationNamedRevision,
  ExtensionVcsMutationProjection,
  ExtensionVcsMutationRevision,
  ExtensionVcsMutationRevisionChange,
  ExtensionVcsMutationRevisionRef,
  ExtensionVcsMutationVerdict,
} from "hunkdiff/extension";
import { describeRevision, countOf } from "./mutationWording";
import type { JjMutationKind } from "./mutationKind";

/** jj's own text when a squash would change nothing. */
const JJ_NOTHING_CHANGED = "Nothing changed.";
const ROOT_COMMIT_ID_PATTERN = /^0+$/;

/**
 * Composes a provisional description for the non-integrating content preview.
 * The actual command leaves description editing to Jujutsu and the configured editor.
 *
 * A side that has text but no final newline gets one first, as Jujutsu stores it. When one side
 * is the empty string the result is the other side. Otherwise the result is the destination's
 * description, one more newline, then the source's, so one blank line separates them. Newlines
 * at the very start and very end of that joined text are dropped, and what is left ends with
 * one newline; when nothing is left the result is empty. So next to a side that has text, a
 * side made only of newlines contributes nothing. Spaces and blank lines inside the text are
 * kept.
 *
 * One deliberate difference: Jujutsu also deletes lines that start with `JJ:`, because its
 * editor template adds such lines. No editor runs here, so a line like that is the user's own
 * text and stays.
 */
export function composeSquashDescription(destination: string, source: string): string {
  if (destination === "") return withFinalNewline(source);
  if (source === "") return withFinalNewline(destination);
  const joined = `${withFinalNewline(destination)}\n${withFinalNewline(source)}`;
  return withFinalNewline(joined.replace(/^\n+|\n+$/g, ""));
}

/** Ends a non-empty description with the final newline Jujutsu adds when one is missing. */
function withFinalNewline(description: string): string {
  return description === "" || description.endsWith("\n") ? description : `${description}\n`;
}

/**
 * Returns the lines jj stored after the composed description, or null when the stored text is
 * not the composed text with lines added. Jujutsu appends configured commit trailers, such as
 * `Signed-off-by`, to a message it is given; measured on 0.46.0. An empty string means the two
 * are the same.
 */
function linesAddedByJj(stored: string, composed: string): string | null {
  if (stored === composed) return "";
  const kept = composed.replace(/\n+$/, "");
  if (!stored.startsWith(kept)) return null;
  const added = stored.slice(kept.length);
  return kept === "" || added.startsWith("\n") ? added.trim() : null;
}

/** Refers to an observed revision by both of its ids. */
function refOf(revision: ExtensionVcsMutationRevision): ExtensionVcsMutationRevisionRef {
  return { revisionId: revision.revisionId, logicalId: revision.logicalId };
}

/** Labels the two revisions the confirm step and the result call out. */
function nameRevisions(
  sources: readonly ExtensionVcsMutationRevision[],
  destination: ExtensionVcsMutationRevision,
): ExtensionVcsMutationNamedRevision[] {
  return [
    ...sources.map((source) => ({ label: "From", revision: refOf(source) })),
    { label: "Into", revision: refOf(destination) },
  ];
}

/** Finds the change entry that holds the exact version the facts observed. */
function findChangeOf(
  change: ExtensionVcsMutationChange,
  revision: ExtensionVcsMutationRevision,
): ExtensionVcsMutationRevisionChange | undefined {
  return change.revisions.find((entry) =>
    entry.before.some((before) => before.revisionId === revision.revisionId),
  );
}

/** A version nobody chose, before and after the squash. */
interface KeptVersion {
  before: ExtensionVcsMutationRevision;
  after: ExtensionVcsMutationRevision;
}

/** What a squash did to every change it chose from, once each version is accounted for. */
interface VerifiedSquash {
  entries: ReadonlySet<ExtensionVcsMutationRevisionChange>;
  kept: readonly KeptVersion[];
  /** The destination as rewritten. Missing when a version JJ rebased looks the same as it. */
  rewritten?: ExtensionVcsMutationRevision;
}

/** Finds the parents a version has once the sources are gone, the root revision left out. */
function parentsWithout(
  revision: ExtensionVcsMutationRevision,
  sources: readonly ExtensionVcsMutationRevision[],
): ExtensionVcsMutationRevisionRef[] {
  // JJ leaves the root out of a merge, so a source on the root gives its child one parent less.
  return revision.parents
    .flatMap((parent) => {
      const source = sources.find((chosen) => chosen.revisionId === parent.revisionId);
      return source ? parentsWithout(source, sources) : [parent];
    })
    .filter((parent) => !ROOT_COMMIT_ID_PATTERN.test(parent.revisionId));
}

/** Names what stays the same when JJ only rebases a version: its description and its place. */
function versionKeyOf(
  revision: ExtensionVcsMutationRevision,
  sources: readonly ExtensionVcsMutationRevision[] = [],
): string {
  const changes = parentsWithout(revision, sources).map(
    (parent) => parent.logicalId ?? parent.revisionId,
  );
  return JSON.stringify([revision.description, ...new Set(changes)]);
}

/**
 * Accounts for every version of one chosen change, or returns null. JJ gives a version nobody chose
 * a new commit id when the squash rewrites a revision below it, so such a version is followed by
 * its description and place. What is left over is the rewritten destination.
 */
function followVersions(
  entry: ExtensionVcsMutationRevisionChange,
  sources: readonly ExtensionVcsMutationRevision[],
  destination: ExtensionVcsMutationRevision,
): Omit<VerifiedSquash, "entries"> | null {
  const chosen = new Set([...sources, destination].map((revision) => revision.revisionId));
  // Conflicted ones first, so versions that look alike never report an old conflict as new.
  const conflictedFirst = (a: ExtensionVcsMutationRevision, b: ExtensionVcsMutationRevision) =>
    Number(b.hasConflict) - Number(a.hasConflict);
  const created = entry.after
    .filter((after) => !entry.before.some((before) => before.revisionId === after.revisionId))
    .sort(conflictedFirst);
  const kept: KeptVersion[] = [];
  for (const before of entry.before.toSorted(conflictedFirst)) {
    if (chosen.has(before.revisionId)) continue;
    const same = entry.after.find((after) => after.revisionId === before.revisionId);
    const at = created.findIndex((after) => versionKeyOf(after) === versionKeyOf(before, sources));
    const after = same ?? created.splice(at, at < 0 ? 0 : 1)[0];
    if (!after) return null;
    kept.push({ before, after });
  }
  const [rewritten, ...extra] = created;
  const isDestinationHere = entry.before.some((r) => r.revisionId === destination.revisionId);
  if (extra.length > 0 || Boolean(rewritten) !== isDestinationHere) return null;
  if (!rewritten) return { kept };
  const isOther = ({ before, after }: KeptVersion) =>
    after.revisionId === before.revisionId || versionKeyOf(after) !== versionKeyOf(rewritten);
  return kept.every(isOther) ? { kept, rewritten } : { kept: kept.filter(isOther) };
}

/**
 * Accounts for every version of every chosen change, or returns null. Each exact source must be
 * gone with no new version in its place, the exact destination must be replaced by one new
 * version, and every other version must still be there.
 */
function verifySquash(
  change: ExtensionVcsMutationChange,
  sources: readonly ExtensionVcsMutationRevision[],
  destination: ExtensionVcsMutationRevision,
): VerifiedSquash | null {
  const entries = new Set<ExtensionVcsMutationRevisionChange>();
  for (const revision of [...sources, destination]) {
    const entry = findChangeOf(change, revision);
    if (!entry || entry.after.some((after) => after.revisionId === revision.revisionId))
      return null;
    entries.add(entry);
  }
  const kept: KeptVersion[] = [];
  let rewritten: ExtensionVcsMutationRevision | undefined;
  for (const entry of entries) {
    const followed = followVersions(entry, sources, destination);
    if (!followed) return null;
    kept.push(...followed.kept);
    rewritten ??= followed.rewritten;
  }
  return { entries, kept, rewritten };
}

/** Joins a revision's parent ids, so two versions on the same parents compare equal. */
function parentKeyOf(revision: ExtensionVcsMutationRevision): string {
  return revision.parents.map((parent) => parent.revisionId).join(" ");
}

/** True when the versions after do not sit on the same sets of parents as the versions before. */
function wasRebased(entry: ExtensionVcsMutationRevisionChange): boolean {
  const before = entry.before.map(parentKeyOf).sort().join("\n");
  const after = entry.after.map(parentKeyOf).sort().join("\n");
  return before !== after;
}

/** True when an entry has a conflicted version after and had none before. */
function isNewlyConflicted(entry: ExtensionVcsMutationRevisionChange): boolean {
  return (
    entry.after.some((revision) => revision.hasConflict) &&
    !entry.before.some((revision) => revision.hasConflict)
  );
}

/**
 * Counts what happened to the revisions nobody chose: whole other changes, and the other versions
 * of a chosen change.
 */
function describeOthers(
  change: ExtensionVcsMutationChange,
  squash: VerifiedSquash,
  sources: readonly ExtensionVcsMutationRevision[],
  destination: ExtensionVcsMutationRevision,
) {
  const others = change.revisions.filter((entry) => !squash.entries.has(entry));
  // Count a divergent change version by version. One with an edited version counts as a whole.
  const versionsOf = ({ kept }: Pick<VerifiedSquash, "kept">) =>
    kept.map(({ before, after }) => ({ before: [before], after: [after] }));
  const remaining = [
    ...others
      .filter((entry) => entry.before.length > 0 && entry.after.length > 0)
      .flatMap((entry) => {
        const followed = followVersions(entry, sources, destination);
        return followed ? versionsOf(followed) : [entry];
      }),
    ...versionsOf(squash),
  ];
  const createdWorkingCopy = others.some(
    (entry) => entry.before.length === 0 && entry.after.some((revision) => revision.isWorkingCopy),
  );
  return {
    rebased: remaining.filter(wasRebased).length,
    newlyConflicted: remaining.filter(isNewlyConflicted).length,
    createdWorkingCopy,
  };
}

/** Names a bookmark with its remote when it has one. */
function describeBookmark(bookmark: ExtensionVcsMutationBookmarkChange): string {
  return bookmark.remote ? `${bookmark.name}@${bookmark.remote}` : bookmark.name;
}

/** Warns about bookmark targets Git cannot hold. Moves jj makes as usual go unmentioned. */
function bookmarkWarnings(change: ExtensionVcsMutationChange, tense: "will" | "did") {
  const warnings: string[] = [];
  for (const bookmark of change.bookmarks) {
    if (bookmark.followsRevision) continue;
    const name = describeBookmark(bookmark);
    if (bookmark.isConflicted) {
      warnings.push(
        tense === "will"
          ? `Bookmark ${name} will be conflicted. Git cannot hold it.`
          : `Bookmark ${name} is now conflicted. Git cannot hold it.`,
      );
    } else if (bookmark.after.some((target) => ROOT_COMMIT_ID_PATTERN.test(target.revisionId))) {
      warnings.push(
        tense === "will"
          ? `Bookmark ${name} will point at the root revision. Git cannot hold it.`
          : `Bookmark ${name} now points at the root revision. Git cannot hold it.`,
      );
    }
  }
  return warnings;
}

export const squashKind: JjMutationKind<"squash"> = {
  kind: "squash",
  revisions: (request) => [...request.sources, request.destination],
  plan({ request, facts }) {
    const sources = facts.revisions.slice(0, -1);
    const destination = facts.revisions.at(-1);
    if (
      !request.sources.length ||
      new Set(request.sources.map((source) => source.revisionId)).size !== request.sources.length
    )
      return { refused: "Choose distinct source revisions to squash." };
    if (request.sources.some((source) => source.revisionId === request.destination.revisionId))
      return { refused: "A revision cannot be squashed into itself." };
    const refs = [...request.sources, request.destination];
    if (
      !destination ||
      facts.revisions.length !== refs.length ||
      refs.some((ref, index) => {
        const observed = facts.revisions[index];
        return (
          !observed ||
          observed.revisionId !== ref.revisionId ||
          (ref.logicalId !== undefined && observed.logicalId !== ref.logicalId)
        );
      })
    )
      return { refused: "Hunk could not read these revisions." };
    // JJ's dry run owns immutability and root refusals, retaining its own reason and hint.
    const description = sources.reduce(
      (text, source) => composeSquashDescription(text, source.description),
      destination.description,
    );
    const args = [
      "squash",
      ...request.sources.flatMap((source) => ["--from", { revision: source }]),
      "--into",
      { revision: request.destination },
    ];
    return {
      args,
      // Only the non-integrating preview uses a provisional description. JJ owns final editing.
      previewArgs: [...args, `--message=${description}`],
      preview: "dry-run",
      interactive: true,
      description,
    };
  },
  project({ facts, plan, dryRun }) {
    const sources = facts.revisions.slice(0, -1);
    const source = sources[0];
    const destination = facts.revisions.at(-1);
    if (!source || !destination || !dryRun)
      return { refused: "Hunk could not read JJ's preview of this squash." };
    if (dryRun.kind === "failed") return { refused: "JJ will not squash this revision." };

    const named = nameRevisions(sources, destination);
    const sourceLabel =
      sources.length === 1 ? describeRevision(source) : countOf(sources.length, "revision");
    if (dryRun.kind === "no-operation") {
      // A reworded jj line must never read as "nothing will change", so only jj's exact text is
      // a no-op. jj prints it alone only when source and destination are one revision, which
      // `plan` refuses first, so this branch is a guard.
      if (dryRun.text.trim() !== JJ_NOTHING_CHANGED)
        return { refused: "Hunk could not read JJ's preview of this squash." };
      return {
        headline: `Nothing to squash: JJ would change nothing for ${sourceLabel}.`,
        notes: [],
        warnings: [],
        named,
      };
    }

    const squash = verifySquash(dryRun.change, sources, destination);
    if (!squash)
      return {
        refused: "Hunk could not verify JJ's preview for all chosen revisions and the destination.",
      };
    const { rewritten } = squash;
    if (!rewritten)
      return {
        refused: "Hunk cannot tell which version of the destination JJ's preview rewrites.",
      };
    // The confirm step shows the composed description, so the preview must store that text. Lines
    // jj adds after it are shown as a note, so what the user reads is still what gets stored.
    const addedLines = linesAddedByJj(rewritten.description, plan.description ?? "");
    if (addedLines === null)
      return { refused: "JJ's preview stores a different description than the one composed." };

    const { rebased, newlyConflicted, createdWorkingCopy } = describeOthers(
      dryRun.change,
      squash,
      sources,
      destination,
    );
    const hasPendingFiles =
      sources.some((source) => source.isWorkingCopy) && facts.files.kind === "pending";
    const projection: ExtensionVcsMutationProjection = {
      headline: `Squash ${sourceLabel} into ${describeRevision(destination)}`,
      notes: [
        sources.length === 1
          ? "The source revision is removed."
          : "The source revisions are removed.",
      ],
      warnings: [],
      named,
    };
    // `isEmpty` is what jj has recorded, so a working copy with pending files is not empty here.
    if (sources.every((source) => source.isEmpty) && !hasPendingFiles)
      projection.notes.push(
        sources.length === 1
          ? "The source has no changes. Only its description moves."
          : "The sources have no changes. Only their descriptions move.",
      );
    if (rebased > 0)
      projection.notes.push(`${countOf(rebased, "other revision")} will be rebased.`);
    const isSourceVersion = ({ before }: KeptVersion) =>
      sources.some((source) => findChangeOf(dryRun.change, source)!.before.includes(before));
    if (squash.kept.some(isSourceVersion))
      projection.notes.push(
        sources.length === 1
          ? "Only this version is squashed. Another version of the change stays."
          : "Only the chosen versions are squashed. Other versions of their changes stay.",
      );
    if (createdWorkingCopy) projection.notes.push("JJ creates a new empty working-copy revision.");
    if (addedLines)
      projection.notes.push(`JJ adds your configured trailers to the description: ${addedLines}`);
    if (hasPendingFiles && facts.files.kind === "pending") {
      projection.warnings.push(
        `This is the working-copy revision. Its unrecorded changes to ${countOf(facts.files.paths.length, "file")} move into the destination.`,
      );
    }
    if (rewritten.hasConflict && !destination.hasConflict)
      projection.warnings.push("JJ will create conflicts in the destination.");
    if (newlyConflicted > 0)
      projection.warnings.push(
        `JJ will create conflicts in ${countOf(newlyConflicted, "other revision")}.`,
      );
    projection.warnings.push(...bookmarkWarnings(dryRun.change, "will"));
    return projection;
  },
  judge({ facts, plan, process, change }) {
    const sources = facts.revisions.slice(0, -1);
    const source = sources[0];
    const destination = facts.revisions.at(-1);
    const named = source && destination ? nameRevisions(sources, destination) : [];
    const sourceLabel =
      sources.length === 1 && source
        ? describeRevision(source)
        : countOf(sources.length, "revision");
    const verdict = (
      outcome: ExtensionVcsMutationVerdict["outcome"],
      headline: string,
    ): ExtensionVcsMutationVerdict => ({
      outcome,
      headline,
      notes: [],
      warnings: [],
      named,
    });

    if (!change || !source || !destination)
      return verdict("unexpected", "Hunk could not read back the result of this squash.");
    const ranOwnOperation = change.operations.some(
      (operation) => operation.isOwn && !operation.isSnapshot,
    );
    if (process.exitCode !== 0)
      return verdict(
        "failed",
        ranOwnOperation
          ? `JJ reported a failure after it changed the repository while squashing ${sourceLabel}.`
          : `JJ did not squash ${sourceLabel}.`,
      );
    if (!ranOwnOperation) return verdict("no-op", "Nothing changed.");

    // The source must be gone by the exact version the facts observed. A change with no entry
    // for it is not a squash, whatever else it holds.
    const squash = verifySquash(change, sources, destination);
    if (!squash)
      return verdict("unexpected", "JJ ran, but Hunk could not verify the complete squash result.");

    const { rebased, newlyConflicted } = describeOthers(change, squash, sources, destination);
    const completed = verdict(
      "completed",
      `${countOf(sources.length, "revision")} ${sources.length === 1 ? "was" : "were"} squashed.`,
    );
    if (rebased > 0) completed.notes.push(`${countOf(rebased, "other revision")} rebased.`);
    const { rewritten } = squash;
    if (!rewritten)
      completed.warnings.push(
        "Hunk cannot tell which version of the destination JJ rewrote. Check it in the history.",
      );
    else if (
      !plan.interactive &&
      linesAddedByJj(rewritten.description, plan.description ?? "") === null
    )
      completed.warnings.push(
        "The destination's description is not the one shown at confirmation. Read it in the history.",
      );
    if (
      rewritten
        ? rewritten.hasConflict && !destination.hasConflict
        : isNewlyConflicted(findChangeOf(change, destination)!)
    )
      completed.warnings.push("JJ created conflicts in the destination.");
    if (newlyConflicted > 0)
      completed.warnings.push(
        `JJ created conflicts in ${countOf(newlyConflicted, "other revision")}.`,
      );
    completed.warnings.push(...bookmarkWarnings(change, "did"));
    // Select the destination as rewritten: its old revision id no longer names a visible
    // revision. When it cannot be told apart, the highlight stays where it was.
    if (rewritten) completed.selectAfter = refOf(rewritten);
    return completed;
  },
};
