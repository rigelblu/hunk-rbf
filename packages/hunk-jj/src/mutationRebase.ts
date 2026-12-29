/**
 * Plan and judge moving one or more revisions, alone or with everything on top of them, onto,
 * before or after a chosen destination.
 * The runner observes exact versions and owns JJ processes, dry runs and readback.
 * This pure kind recognizes where every source ended and whether the group is in place, including
 * a source that stayed while surrounding revisions moved; another writer cannot complete our rebase.
 */
import type {
  ExtensionVcsMutationChange,
  ExtensionVcsMutationFacts,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationRevision,
  ExtensionVcsMutationRevisionRef,
  ExtensionVcsMutationVerdict,
} from "hunkdiff/extension";
import type { JjMutationKind } from "./mutationKind";
import {
  countOf,
  describeRevision,
  describeBookmark,
  describeUnexportableBookmark,
  findMovedDescendants,
} from "./mutationWording";

type RevisionEnd =
  | { kind: "stayed" | "moved"; revision: ExtensionVcsMutationRevision }
  | { kind: "left" | "unrecognized" };

/** Compare stable change identity when both references carry it, else the exact version. */
function sameRevision(a: ExtensionVcsMutationRevisionRef, b: ExtensionVcsMutationRevisionRef) {
  return a.logicalId && b.logicalId ? a.logicalId === b.logicalId : a.revisionId === b.revisionId;
}
/** Find an ended revision among parents. A divergent one only counts by its exact version. */
function hasParent(revision: ExtensionVcsMutationRevision, parent: ExtensionVcsMutationRevision) {
  return revision.parents.some(
    (candidate) =>
      candidate.revisionId === parent.revisionId ||
      (!parent.isDivergent && sameRevision(candidate, parent)),
  );
}
/** Compare parents without mistaking a working-copy snapshot for a placement change. */
function parentKey(revision: ExtensionVcsMutationRevision) {
  return revision.parents
    .map((parent) => parent.logicalId ?? parent.revisionId)
    .sort()
    .join(" ");
}
/** Recognize an unchanged version or the same working-copy version after its snapshot. */
function continuesVersion(
  before: ExtensionVcsMutationRevision,
  after: ExtensionVcsMutationRevision,
) {
  return (
    before.revisionId === after.revisionId ||
    (before.isWorkingCopy &&
      after.isWorkingCopy &&
      before.description === after.description &&
      parentKey(before) === parentKey(after))
  );
}
/** Recognize the exact observed version's end without retargeting a divergent sibling. */
function revisionEnd(
  change: ExtensionVcsMutationChange,
  original: ExtensionVcsMutationRevision,
): RevisionEnd {
  const entry = change.revisions.find((entry) =>
    entry.before.some((revision) => revision.revisionId === original.revisionId),
  );
  if (!entry) return { kind: "stayed", revision: original };
  const retained = entry.after.find((revision) => revision.revisionId === original.revisionId);
  if (retained) return { kind: "stayed", revision: retained };
  const siblings = entry.before.filter((revision) => revision.revisionId !== original.revisionId);
  const remaining = entry.after.filter(
    (revision) => !siblings.some((before) => continuesVersion(before, revision)),
  );
  if (remaining.length === 1 && entry.after.length === entry.before.length)
    return { kind: "moved", revision: remaining[0]! };
  if (remaining.length === 0 && entry.after.length === entry.before.length - 1)
    return { kind: "left" };
  return { kind: "unrecognized" };
}
/** A source as it was before the move, with where the change says it ended. */
interface MovedSource {
  before: ExtensionVcsMutationRevision;
  end: RevisionEnd;
}

/**
 * Find the nearest moved revisions a source sat on, along every path below it. Whatever lay between
 * two sources changed its parent when the lower one left, so the change holds every step.
 */
function movedAncestors(
  source: MovedSource,
  sources: readonly MovedSource[],
  change: ExtensionVcsMutationChange,
) {
  const kept = new Map(
    sources
      .filter((other) => "revision" in other.end)
      .map((other) => [other.before.revisionId, other]),
  );
  const between = new Map(
    [
      ...change.revisions.flatMap((entry) => entry.before),
      ...sources.map(({ before }) => before),
    ].map((revision) => [revision.revisionId, revision]),
  );
  const found = new Set<MovedSource>();
  const visited = new Set<string>();
  const open = [...source.before.parents];
  while (open.length) {
    const { revisionId } = open.pop()!;
    if (visited.has(revisionId)) continue;
    visited.add(revisionId);
    const moved = kept.get(revisionId);
    if (moved) found.add(moved);
    else open.push(...(between.get(revisionId)?.parents ?? []));
  }
  return found;
}

/**
 * Tell whether the group ended in its place. Each source must sit on the nearest sources it sat on
 * before, and the lowest ones at the destination: on it, or for `before`, under it as its parents.
 * Refuse to infer that when an end cannot be recognized.
 */
function placed(
  sources: readonly MovedSource[],
  destination: RevisionEnd,
  placement: "onto" | "after" | "before",
  change: ExtensionVcsMutationChange,
) {
  if (!("revision" in destination)) return false;
  const heads = new Set(sources.filter(({ end }) => "revision" in end));
  for (const source of sources) {
    if (source.end.kind === "unrecognized") return false;
    if (!("revision" in source.end)) continue;
    const { revision } = source.end;
    const below = movedAncestors(source, sources, change);
    for (const { end } of below)
      if ("revision" in end && !hasParent(revision, end.revision)) return false;
    if (!below.size && placement !== "before" && !hasParent(revision, destination.revision))
      return false;
    for (const lower of below) heads.delete(lower);
  }
  return (
    placement !== "before" ||
    [...heads].every(
      ({ end }) => "revision" in end && hasParent(destination.revision, end.revision),
    )
  );
}
/** Preserve both IDs when naming the revision the refreshed history should highlight. */
function refOf(revision: ExtensionVcsMutationRevision): ExtensionVcsMutationRevisionRef {
  return { revisionId: revision.revisionId, logicalId: revision.logicalId };
}
/** Word observed effects in deterministic subject/change order and reuse shared bookmark wording. */
function describeEffects(
  change: ExtensionVcsMutationChange,
  sources: readonly MovedSource[],
  destination: ExtensionVcsMutationRevision,
  placement: "onto" | "after" | "before",
  tense: "will" | "did",
) {
  const notes: string[] = [];
  const warnings: string[] = [];
  const sourceIds = sources.map(({ before }) => before.revisionId);
  const isSource = (revision: ExtensionVcsMutationRevisionRef) =>
    sourceIds.includes(revision.revisionId);
  // A skipped source is never inserted at the destination. Only its original
  // descendants move; destination snapshots must not seed unrelated effects.
  const insertsSource = sources.some(({ end }) => end.kind !== "left");
  const starts =
    placement === "onto" || !insertsSource ? sourceIds : [...sourceIds, destination.revisionId];
  // Walk exact before-versions independently: reaching one divergent version must
  // not make its unrelated snapshot sibling or that sibling's children causal.
  const versions = change.revisions.flatMap((entry) =>
    entry.before.map((before) => ({
      entry,
      before,
      walk: { ...entry, before: [before] },
    })),
  );
  const versionChange = { ...change, revisions: versions.map((version) => version.walk) };
  const moved = new Set(findMovedDescendants(versionChange, starts));
  const reached = versions.filter((version) => moved.has(version.walk));
  const descendants = [...new Set(reached.map((version) => version.entry))].filter(
    (entry) => !entry.before.some(isSource),
  );
  const destinationEntry = change.revisions.find((entry) =>
    entry.before.some((r) => r.revisionId === destination.revisionId),
  );
  // The shared walk omits its starting revisions. After rewrites the destination only
  // when it descends from the source; a snapshot-only destination must not count.
  const addDestination =
    insertsSource &&
    destinationEntry &&
    !destinationEntry.before.some(isSource) &&
    !descendants.includes(destinationEntry) &&
    (placement === "before" ||
      (placement === "after" &&
        findMovedDescendants(versionChange, sourceIds).some(
          (entry) => entry.before[0]?.revisionId === destination.revisionId,
        )));
  if (addDestination) descendants.push(destinationEntry);
  const count = descendants.length;
  // Onto rewrites nothing but the move and what sat on it, so the others are what stays behind.
  if (count)
    notes.push(
      placement === "onto"
        ? `${countOf(count, "revision")} above ${tense === "did" ? "stayed" : count === 1 ? "stays" : "stay"} behind.`
        : `${countOf(count, "other revision")} ${tense === "will" ? "will be rebased" : "rebased"}.`,
    );
  // Attribute prose to the sources and revisions this move rewrites. The shared
  // readback still displays snapshot-only and competing-writer entries as facts.
  const affected = new Set(descendants);
  const attributedBeforeIds = new Set([
    ...sourceIds,
    ...reached.map((version) => version.before.revisionId),
    ...(addDestination ? [destination.revisionId] : []),
  ]);
  const entries = change.revisions
    .filter((entry) => affected.has(entry) || entry.before.some(isSource))
    .sort((a, b) => {
      const ar = a.after[0] ?? a.before[0];
      const br = b.after[0] ?? b.before[0];
      return (
        (ar?.description.split("\n", 1)[0]?.trim() ?? "").localeCompare(
          br?.description.split("\n", 1)[0]?.trim() ?? "",
        ) ||
        (a.logicalId ?? ar?.revisionId ?? "").localeCompare(b.logicalId ?? br?.revisionId ?? "")
      );
    });
  for (const entry of entries) {
    const attributedBefore = entry.before.filter((before) =>
      attributedBeforeIds.has(before.revisionId),
    );
    const unselected = entry.before.filter((before) => !attributedBeforeIds.has(before.revisionId));
    const attributedAfter = entry.after.filter(
      (after) => !unselected.some((before) => continuesVersion(before, after)),
    );
    const revision = attributedAfter[0] ?? attributedBefore[0];
    if (!revision) continue;
    const endedVersions = attributedBefore.map((before) => ({
      before,
      end: revisionEnd(change, before),
    }));
    for (const { before, end } of endedVersions) {
      if (!("revision" in end)) continue;
      if (!before.hasConflict && end.revision.hasConflict)
        warnings.push(
          `${describeRevision(end.revision)} ${tense === "will" ? "will have" : "now has"} conflicts.`,
        );
      if (!before.isEmpty && end.revision.isEmpty)
        notes.push(
          `${describeRevision(end.revision)} ${tense === "will" ? "will become" : "became"} empty and ${tense === "will" ? "will stay" : "stays"} in history.`,
        );
    }
    if (endedVersions.some(({ end }) => end.kind === "unrecognized")) {
      // Several divergent versions can be rewritten together. Their flags remain observable
      // even when no exact before/after pairing is justified; never hide those consequences.
      const conflicted = attributedAfter.filter((after) => after.hasConflict).length;
      const empty = attributedAfter.filter((after) => after.isEmpty).length;
      if (conflicted)
        warnings.push(
          `${countOf(conflicted, "resulting version")} of ${describeRevision(revision)} ${tense === "will" ? "will have" : conflicted === 1 ? "has" : "have"} conflicts. Their individual prior versions cannot be matched.`,
        );
      if (empty)
        notes.push(
          `${countOf(empty, "resulting version")} of ${describeRevision(revision)} ${tense === "will" ? "will be" : empty === 1 ? "is" : "are"} empty and retained in history. Their individual prior versions cannot be matched.`,
        );
    }
    if (!entry.after.length && !entry.before.some(isSource))
      warnings.push(
        `${describeRevision(revision)} ${tense === "will" ? "will leave" : "left"} history too.`,
      );
    if (entry.after.length > entry.before.length && entry.before.length)
      warnings.push(
        `${describeRevision(revision)} ${tense === "will" ? "will have" : "has"} additional visible versions.`,
      );
  }
  for (const bookmark of [...change.bookmarks].sort((a, b) =>
    describeBookmark(a).localeCompare(describeBookmark(b)),
  )) {
    if (bookmark.followsRevision) continue;
    notes.push(
      `Bookmark ${describeBookmark(bookmark)} ${tense === "will" ? "will move" : "moved"}.`,
    );
    const warning = describeUnexportableBookmark(bookmark, tense);
    if (warning) warnings.push(warning);
  }
  return { notes, warnings };
}

/**
 * Word each parent outside the stack that a revision on top of it loses. JJ drops one that ends up
 * above the stack, where keeping it would make the graph loop. The lowest ones change parents by
 * intent, so they get no warning.
 */
function describeLostParents(
  moved: readonly MovedSource[],
  change: ExtensionVcsMutationChange,
  tense: "will" | "did",
) {
  const movedIds = new Set(moved.map(({ before }) => before.revisionId));
  const isMoved = (parent: ExtensionVcsMutationRevisionRef) => movedIds.has(parent.revisionId);
  const rewritten = new Map(
    change.revisions
      .flatMap((entry) => entry.before)
      .map((revision) => [revision.revisionId, revision]),
  );
  return moved.flatMap(({ before, end }) => {
    if (!("revision" in end) || !before.parents.some(isMoved)) return [];
    return before.parents
      .filter(
        (parent) =>
          !isMoved(parent) && !end.revision.parents.some((kept) => sameRevision(parent, kept)),
      )
      .map((parent) => {
        const lost = rewritten.get(parent.revisionId);
        return `${describeRevision(before)} ${tense === "will" ? "will no longer merge" : "no longer merges"} ${lost ? describeRevision(lost) : (parent.logicalId ?? parent.revisionId).slice(0, 8)}.`;
      });
  });
}

/**
 * Read the captured sources, topmost first, everything that moves, and the destination; null when
 * one is missing. Without descendants, what moves is the sources.
 */
function readEndpoints(
  request: Extract<ExtensionVcsMutationRequest, { kind: "rebase" }>,
  facts: ExtensionVcsMutationFacts,
) {
  const read = (ref: ExtensionVcsMutationRevisionRef) =>
    facts.revisions.find((revision) => revision.revisionId === ref.revisionId);
  const sources = request.sources.map(read);
  const destination = read(request.destination);
  if (!destination || !sources.every((source) => source !== undefined)) return null;
  if (request.scope !== "descendants") return { sources, moved: sources, destination };
  return facts.moved ? { sources, moved: facts.moved, destination } : null;
}

/** Pair every source with its end in one change. */
function sourceEnds(
  sources: readonly ExtensionVcsMutationRevision[],
  change: ExtensionVcsMutationChange,
): MovedSource[] {
  return sources.map((before) => ({ before, end: revisionEnd(change, before) }));
}

/** Name one source by its description, and several by their number. */
function describeSources(sources: readonly ExtensionVcsMutationRevision[]) {
  return sources.length === 1 ? describeRevision(sources[0]!) : countOf(sources.length, "revision");
}

const inPlace = (sources: readonly unknown[]) =>
  sources.length === 1
    ? "The revision is already in that position."
    : "The revisions are already in that position.";

/** Offer captured Rebase, all sources in one JJ command, through the shared provider registry. */
export const rebaseKind: JjMutationKind<"rebase"> = {
  kind: "rebase",
  revisions: (request) => [...request.sources, request.destination],
  plan({ request, facts }) {
    // Without a source JJ would move the working copy's whole branch.
    if (!request.sources.length) return { refused: "Choose a revision to rebase." };
    if (new Set(request.sources.map((source) => source.revisionId)).size < request.sources.length)
      return { refused: "Choose each revision to rebase only once." };
    const endpoints = readEndpoints(request, facts);
    if (!endpoints)
      return {
        refused:
          request.sources.length === 1
            ? "Hunk could not read both revisions for this rebase."
            : "Hunk could not read all revisions for this rebase.",
      };
    // JJ refuses one that comes along for Onto alone. For After and Before it moves only a part.
    if (endpoints.moved.some(({ revisionId }) => revisionId === request.destination.revisionId))
      return {
        refused:
          request.scope === "descendants"
            ? "This revision moves too. Pick another one as the destination."
            : request.sources.length === 1
              ? "Choose a destination other than the source revision."
              : "Choose a destination that isn't one of the moved revisions.",
      };
    return {
      args: [
        "rebase",
        // JJ puts every `--source` straight on the destination, so only the roots keep a stack whole.
        ...(request.scope === "descendants"
          ? ["--source", { rootsOf: request.sources }]
          : request.sources.flatMap((source) => ["-r", { revision: source }])),
        request.placement === "onto" ? "-o" : request.placement === "after" ? "-A" : "-B",
        { revision: request.destination },
      ],
      preview: "dry-run",
      interactive: false,
    };
  },
  project({ request, facts, dryRun }) {
    const endpoints = readEndpoints(request, facts);
    if (!endpoints || !dryRun) return { refused: "Hunk could not read this rebase preview." };
    const { sources, moved, destination } = endpoints;
    if (dryRun.kind === "failed")
      return {
        refused: "JJ refused this rebase. Read its message under Details.",
        providerText: dryRun.text,
      };
    if (dryRun.kind === "no-operation") {
      const isInPlace =
        /^(?:Snapshot operation left uncommitted [^\n]*\n)?(?:Skipped rebase of \d+ commits that were already in place\.\r?\n)?Nothing changed\.$/.test(
          dryRun.text.trim(),
        );
      return {
        refused: isInPlace
          ? `${inPlace(moved)} Nothing would change.`
          : "Hunk could not recognize the rebase preview.",
        providerText: dryRun.text,
      };
    }
    const ends = sourceEnds(moved, dryRun.change);
    const isUnmatched = ({ before, end }: MovedSource) =>
      end.kind === "unrecognized" && before.isDivergent;
    const isMarked = ({ before }: MovedSource) =>
      sources.some((source) => source.revisionId === before.revisionId);
    if (
      ends.some(({ end }) => end.kind === "unrecognized") ||
      (ends.some(({ end }) => end.kind !== "left") &&
        !placed(ends, revisionEnd(dryRun.change, destination), request.placement, dryRun.change))
    )
      return {
        refused: ends.some((entry) => isUnmatched(entry) && !isMarked(entry))
          ? "A revision on top is divergent, and Hunk can't tell its versions apart in the preview. Nothing was moved."
          : sources.length === 1
            ? "Hunk could not recognize the source and destination in this rebase preview."
            : ends.some(isUnmatched)
              ? "One of these revisions is divergent, and Hunk can't tell its versions apart in the preview. Move them one at a time."
              : "Hunk could not recognize the sources and destination in this rebase preview.",
        providerText: dryRun.text,
      };
    const effects = describeEffects(dryRun.change, ends, destination, request.placement, "will");
    effects.warnings.unshift(
      ...ends
        .filter(({ end }) => end.kind === "left")
        .map(({ before }) => `${describeRevision(before)} will leave history in this rebase.`),
    );
    if (request.scope === "descendants")
      effects.warnings.push(...describeLostParents(ends, dryRun.change, "will"));
    for (const source of moved) {
      const isOnly = moved.length === 1;
      const movesAlone = !moved.some((other) => other !== source && sameRevision(other, source));
      if (source.isDivergent && movesAlone)
        effects.notes.push(
          `${isOnly ? "Only" : `${describeRevision(source)}: only`} this version is moved. Another version of the change stays unless the preview says otherwise.`,
        );
      if (facts.files.kind === "pending" && source.isWorkingCopy)
        effects.warnings.push(
          `${isOnly ? "This" : describeRevision(source)} is the working-copy revision. Its unrecorded changes to ${countOf(facts.files.paths.length, "file")} move with it.`,
        );
    }
    return {
      headline: `Move ${describeSources(moved)} ${request.placement} ${describeRevision(destination)}`,
      ...effects,
      named: nameEndpoints(endpoints),
    };
  },
  judge({ request, facts, process, change, preview }) {
    const endpoints = readEndpoints(request, facts);
    const verdict = (
      outcome: ExtensionVcsMutationVerdict["outcome"],
      headline: string,
    ): ExtensionVcsMutationVerdict => ({
      outcome,
      headline,
      notes: [],
      warnings: [],
      named: endpoints ? nameEndpoints(endpoints) : [],
    });
    if (!endpoints || !change)
      return verdict("unexpected", "Hunk could not read back the result of this rebase.");
    const { moved, destination } = endpoints;
    const isOnly = moved.length === 1;
    if (!process.started || process.exitCode !== 0 || process.signal !== null)
      return verdict(
        "failed",
        "JJ reported a failure while rebasing. Read the actual result and provider message.",
      );
    if (!change.operations.some((operation) => operation.isOwn && !operation.isSnapshot)) {
      const noOp = verdict("no-op", "No operation was recognized as this rebase.");
      const changed = change.revisions.some((entry) =>
        entry.before.some((r) =>
          [...moved, destination].some((endpoint) => endpoint.revisionId === r.revisionId),
        ),
      );
      if (changed)
        noOp.warnings.push(
          `${isOnly ? "The source" : "A source"} or destination changed under an operation Hunk does not recognize as its own rebase.`,
        );
      else noOp.headline = `${inPlace(moved)} Nothing changed.`;
      return noOp;
    }
    const ends = sourceEnds(moved, change);
    const destinationEnd = revisionEnd(change, destination);
    if (ends.some(({ end }) => end.kind === "unrecognized"))
      return verdict(
        "unexpected",
        `JJ ran, but Hunk could not recognize where ${isOnly ? "the source revision" : "every moved revision"} ended.`,
      );
    const left = ends.filter(({ end }) => end.kind === "left");
    if (left.some(({ before }) => !preview || revisionEnd(preview, before).kind !== "left"))
      return verdict(
        "unexpected",
        `${isOnly ? "The source" : "A moved revision"} left history, which was not shown in the preview.`,
      );
    // A merge can keep parents that didn't move, so the preview knows best where each one sits.
    const sitsAsPreviewed = ends.every(({ before, end }) => {
      const previewed = preview && moved.length > 1 ? revisionEnd(preview, before) : null;
      return (
        !previewed ||
        !("revision" in previewed) ||
        !("revision" in end) ||
        parentKey(previewed.revision) === parentKey(end.revision)
      );
    });
    if (
      !sitsAsPreviewed ||
      (left.length < ends.length && !placed(ends, destinationEnd, request.placement, change))
    )
      return verdict(
        "unexpected",
        `JJ ran, but the ${isOnly ? "source is" : "moved revisions are"} not in the position that was confirmed.`,
      );
    const completed = verdict(
      "completed",
      left.length === ends.length
        ? `${isOnly ? describeRevision(moved[0]!) : "The moved revisions"} left history as previewed.`
        : `Moved ${describeSources(moved)} ${request.placement} ${describeRevision(destination)}`,
    );
    const effects = describeEffects(change, ends, destination, request.placement, "did");
    completed.notes.push(...effects.notes);
    completed.warnings.push(...effects.warnings);
    if (request.scope === "descendants")
      completed.warnings.push(...describeLostParents(ends, change, "did"));
    const topmost = ends.find(({ end }) => "revision" in end)?.end;
    if (topmost && "revision" in topmost) completed.selectAfter = refOf(topmost.revision);
    else if ("revision" in destinationEnd)
      completed.selectAfter =
        request.placement === "before"
          ? destinationEnd.revision.parents[0]
          : refOf(destinationEnd.revision);
    return completed;
  },
};

/** Label every source and the destination for the result's details. */
function nameEndpoints({
  sources,
  destination,
}: {
  sources: readonly ExtensionVcsMutationRevision[];
  destination: ExtensionVcsMutationRevision;
}) {
  return [
    ...sources.map((source) => ({ label: "Source", revision: refOf(source) })),
    { label: "Destination", revision: refOf(destination) },
  ];
}
