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

/** Lists the versions an entry has after that it did not have before. */
function newVersionsOf(entry: ExtensionVcsMutationRevisionChange): ExtensionVcsMutationRevision[] {
  return entry.after.filter(
    (after) => !entry.before.some((before) => before.revisionId === after.revisionId),
  );
}

/**
 * True when the exact source version is gone and no new version took its place: the entry holds
 * fewer versions by exactly the number of chosen sources in this native change. Unchosen
 * divergent versions and a destination sharing that identity remain represented.
 */
function sourceLeft(
  sourceChange: ExtensionVcsMutationRevisionChange | undefined,
  source: ExtensionVcsMutationRevision,
  sources: readonly ExtensionVcsMutationRevision[],
  destination: ExtensionVcsMutationRevision,
): sourceChange is ExtensionVcsMutationRevisionChange {
  return (
    sourceChange !== undefined &&
    !sourceChange.after.some((revision) => revision.revisionId === source.revisionId) &&
    // Counts alone cannot identify removal when an unselected divergent sibling changed.
    // Preserve its exact version or leave this effect unproved; Into may be rewritten.
    sourceChange.before.every(
      (before) =>
        before.revisionId === destination.revisionId ||
        sources.some((chosen) => chosen.revisionId === before.revisionId) ||
        sourceChange.after.some((after) => after.revisionId === before.revisionId),
    ) &&
    sourceChange.after.length ===
      sourceChange.before.length -
        sources.filter((chosen) =>
          sourceChange.before.some((before) => before.revisionId === chosen.revisionId),
        ).length
  );
}

/**
 * True when the exact destination version was replaced: it is gone, a new version exists, and
 * the entry kept its count, less the source when both share one change id.
 */
function destinationReplaced(
  destinationChange: ExtensionVcsMutationRevisionChange | undefined,
  destination: ExtensionVcsMutationRevision,
  sources: readonly ExtensionVcsMutationRevision[],
): destinationChange is ExtensionVcsMutationRevisionChange {
  if (!destinationChange) return false;
  const expected =
    destinationChange.before.length -
    sources.filter((source) =>
      destinationChange.before.some((before) => before.revisionId === source.revisionId),
    ).length;
  return (
    !destinationChange.after.some((revision) => revision.revisionId === destination.revisionId) &&
    // A rewritten unchosen version can hide its own effects inside the destination group.
    destinationChange.before.every(
      (before) =>
        before.revisionId === destination.revisionId ||
        sources.some((source) => source.revisionId === before.revisionId) ||
        destinationChange.after.some((after) => after.revisionId === before.revisionId),
    ) &&
    newVersionsOf(destinationChange).length > 0 &&
    destinationChange.after.length === expected
  );
}

/**
 * Finds the destination as rewritten: the one new version of its change, or among several the
 * one that carries the composed description, with or without trailers jj added. An entry lists a divergent change's versions in
 * log order, so position never identifies the destination. Returns undefined when the exact
 * destination version stayed, or when no single new version can be told apart.
 */
function findRewrittenDestination(
  destinationChange: ExtensionVcsMutationRevisionChange,
  destination: ExtensionVcsMutationRevision,
  description: string,
): ExtensionVcsMutationRevision | undefined {
  if (destinationChange.after.some((revision) => revision.revisionId === destination.revisionId))
    return undefined;
  const created = newVersionsOf(destinationChange);
  if (created.length === 1) return created[0];
  const described = created.filter(
    (revision) => linesAddedByJj(revision.description, description) !== null,
  );
  return described.length === 1 ? described[0] : undefined;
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
 * Describes the entries that are neither the source nor the destination. A working copy jj only
 * recorded keeps its parents, so it is not counted as rebased.
 */
function describeOthers(
  change: ExtensionVcsMutationChange,
  sourceChanges: readonly ExtensionVcsMutationRevisionChange[],
  destinationChange: ExtensionVcsMutationRevisionChange,
) {
  const others = change.revisions.filter(
    (entry) => !sourceChanges.includes(entry) && entry !== destinationChange,
  );
  const kept = others.filter((entry) => entry.before.length > 0 && entry.after.length > 0);
  const rebased = kept.filter(wasRebased);
  const createdWorkingCopy = others.some(
    (entry) => entry.before.length === 0 && entry.after.some((revision) => revision.isWorkingCopy),
  );
  return { rebased, newlyConflicted: kept.filter(isNewlyConflicted), createdWorkingCopy };
}

/** Names a bookmark with its remote when it has one. */
function describeBookmark(bookmark: ExtensionVcsMutationBookmarkChange): string {
  return bookmark.remote ? `${bookmark.name}@${bookmark.remote}` : bookmark.name;
}

/**
 * Words every bookmark move in the change, and warns about targets Git cannot hold. In a squash
 * the bookmarks that move are the removed source's. The two warnings carry the same wording as
 * abandon's, because the user meets the same repository state from either command.
 */
function describeBookmarks(change: ExtensionVcsMutationChange, tense: "will" | "did") {
  const notes: string[] = [];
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
    } else {
      notes.push(
        tense === "will"
          ? `Bookmark ${name} moves to the source's parent.`
          : `Bookmark ${name} moved to the source's parent.`,
      );
    }
  }
  // Said once, and also when every move is a warning, so the user knows who moves the bookmarks.
  if (notes.length + warnings.length > 0)
    notes.push("JJ leaves the source's bookmarks on the source's parents. Hunk moves none.");
  return { notes, warnings };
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

    const sourceChanges = sources.map((source) => findChangeOf(dryRun.change, source));
    const destinationChange = findChangeOf(dryRun.change, destination);
    if (
      sources.some(
        (source, index) => !sourceLeft(sourceChanges[index], source, sources, destination),
      ) ||
      !destinationReplaced(destinationChange, destination, sources)
    )
      return {
        refused: "Hunk could not verify JJ's preview for all chosen revisions and the destination.",
      };
    const rewritten = findRewrittenDestination(
      destinationChange,
      destination,
      plan.description ?? "",
    );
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
      sourceChanges as ExtensionVcsMutationRevisionChange[],
      destinationChange,
    );
    const bookmarks = describeBookmarks(dryRun.change, "will");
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
    if (rebased.length > 0)
      projection.notes.push(`${countOf(rebased.length, "other revision")} will be rebased.`);
    const selectedIds = new Set(sources.map((source) => source.revisionId));
    const otherVersionsRemain = sourceChanges.some((entry) =>
      entry?.before.some(
        (before) =>
          before.revisionId !== destination.revisionId &&
          !selectedIds.has(before.revisionId) &&
          entry.after.some((after) => after.revisionId === before.revisionId),
      ),
    );
    if (otherVersionsRemain)
      projection.notes.push(
        sources.length === 1
          ? "Only this version is squashed. Another version of the change stays."
          : "Only the chosen versions are squashed. Other versions of their changes stay.",
      );
    if (createdWorkingCopy) projection.notes.push("JJ creates a new empty working-copy revision.");
    projection.notes.push(...bookmarks.notes);
    if (addedLines)
      projection.notes.push(`JJ adds your configured trailers to the description: ${addedLines}`);
    if (hasPendingFiles && facts.files.kind === "pending") {
      projection.warnings.push(
        `This is the working-copy revision. Its unrecorded changes to ${countOf(facts.files.paths.length, "file")} move into the destination.`,
      );
    }
    if (rewritten.hasConflict && !destination.hasConflict)
      projection.warnings.push("JJ will create conflicts in the destination.");
    if (newlyConflicted.length > 0)
      projection.warnings.push(
        `JJ will create conflicts in ${countOf(newlyConflicted.length, "other revision")}.`,
      );
    projection.warnings.push(...bookmarks.warnings);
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
    const sourceChanges = sources.map((source) => findChangeOf(change, source));
    const destinationChange = findChangeOf(change, destination);
    if (
      sources.some(
        (source, index) => !sourceLeft(sourceChanges[index], source, sources, destination),
      ) ||
      !destinationReplaced(destinationChange, destination, sources)
    )
      return verdict("unexpected", "JJ ran, but Hunk could not verify the complete squash result.");

    const { rebased, newlyConflicted } = describeOthers(
      change,
      sourceChanges as ExtensionVcsMutationRevisionChange[],
      destinationChange,
    );
    const bookmarks = describeBookmarks(change, "did");
    const completed = verdict(
      "completed",
      `Squashed ${sourceLabel} into ${describeRevision(destination)}`,
    );
    if (rebased.length > 0)
      completed.notes.push(`${countOf(rebased.length, "other revision")} rebased.`);
    completed.notes.push(...bookmarks.notes);
    const description = plan.description ?? "";
    const rewritten = findRewrittenDestination(destinationChange, destination, description);
    if (!rewritten)
      completed.warnings.push(
        "Hunk cannot tell which version of the destination JJ rewrote. Check it in the history.",
      );
    else if (!plan.interactive && linesAddedByJj(rewritten.description, description) === null)
      completed.warnings.push(
        "The destination's description is not the one shown at confirmation. Read it in the history.",
      );
    if (
      rewritten
        ? rewritten.hasConflict && !destination.hasConflict
        : isNewlyConflicted(destinationChange)
    )
      completed.warnings.push("JJ created conflicts in the destination.");
    if (newlyConflicted.length > 0)
      completed.warnings.push(
        `JJ created conflicts in ${countOf(newlyConflicted.length, "other revision")}.`,
      );
    completed.warnings.push(...bookmarks.warnings);
    // Select the destination as rewritten: its old revision id no longer names a visible
    // revision. When it cannot be told apart, the highlight stays where it was.
    if (rewritten) completed.selectAfter = refOf(rewritten);
    return completed;
  },
};
