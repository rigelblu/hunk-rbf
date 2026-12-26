/** Plan native revision creation, word its effects and recognize the actual created revision. */
import type {
  ExtensionVcsMutationChange,
  ExtensionVcsMutationProjection,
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
} from "./mutationWording";

/** Follow one exact confirmed target only when readback identifies its surviving version. */
function creationTargetAfter(
  change: ExtensionVcsMutationChange,
  before: ExtensionVcsMutationRevision,
): ExtensionVcsMutationRevision | null {
  const entry = change.revisions.find((r) =>
    r.before.some((v) => v.revisionId === before.revisionId),
  );
  if (!entry) return before;
  return (
    entry.after.find((v) => v.revisionId === before.revisionId) ??
    (entry.after.length === 1 ? entry.after[0]! : null)
  );
}

/** Recognize the one revision the command created, when its parents and children match the request. */
function recognizedCreation(
  change: ExtensionVcsMutationChange,
  facts: readonly ExtensionVcsMutationRevision[],
  roles: Extract<ExtensionVcsMutationRequest, { kind: "create" }>,
) {
  const created = change.revisions.filter((r) => r.before.length === 0).flatMap((r) => r.after);
  if (
    created.length !== 1 ||
    change.operations.filter((op) => op.isOwn && !op.isSnapshot).length !== 1 ||
    change.operations.some((op) => !op.isOwn && !op.isSnapshot)
  )
    return null;
  const revision = created[0]!;
  const resolve = (ref: ExtensionVcsMutationRevisionRef) => {
    const initial = facts.find((f) => f.revisionId === ref.revisionId);
    return initial ? creationTargetAfter(change, initial) : null;
  };
  if (roles.mode === "on-top") {
    const parents = roles.parents.map(resolve);
    if (
      parents.some((p) => !p) ||
      parents.length !== revision.parents.length ||
      !revision.isWorkingCopy
    )
      return null;
    if (!parents.every((p) => revision.parents.some((r) => r.revisionId === p!.revisionId)))
      return null;
  } else {
    if (revision.isWorkingCopy) return null;
    if (
      !roles.after.every((ref) => {
        const target = resolve(ref);
        return target && revision.parents.some((parent) => parent.revisionId === target.revisionId);
      })
    )
      return null;
    if (
      !roles.before.every((ref) => {
        const target = resolve(ref);
        return target && target.parents.some((parent) => parent.revisionId === revision.revisionId);
      })
    )
      return null;
    for (const entry of change.revisions) {
      const wasWorking = entry.before.find((r) => r.isWorkingCopy);
      if (
        wasWorking &&
        !entry.after.some((r) => r.isWorkingCopy && r.logicalId === wasWorking.logicalId)
      )
        return null;
    }
  }
  return revision;
}

/**
 * Describe actual or preview changes, keeping conflicts and bookmark consequences explicit.
 * A conflict or divergence that was there before isn't news, and neither is one that a new
 * revision takes over from its only parent. A merge can add conflicts of its own to a parent's,
 * and JJ doesn't say which is which, so a conflicted merge is always reported.
 */
export function creationEffects(
  change: ExtensionVcsMutationChange,
  facts: readonly ExtensionVcsMutationRevision[],
  tense: "will" | "did",
) {
  const notes: string[] = [],
    warnings: string[] = [];
  const rewritten = change.revisions.filter(
    (r) =>
      r.before.length > 0 &&
      r.after.some((a) => !r.before.some((b) => b.revisionId === a.revisionId)),
  );
  if (rewritten.length)
    notes.push(
      `${countOf(rewritten.length, "existing revision")} ${tense === "will" ? "will be rewritten" : "rewritten"}.`,
    );
  const conflictedTargets = new Set(
    facts
      .filter((target) => target.hasConflict)
      .map((target) => creationTargetAfter(change, target)?.revisionId),
  );
  const conflicts = change.revisions.filter(
    (r) =>
      !r.before.some((b) => b.hasConflict) &&
      r.after.some(
        (a) =>
          a.hasConflict &&
          !(
            r.before.length === 0 &&
            a.parents.length === 1 &&
            conflictedTargets.has(a.parents[0]!.revisionId)
          ),
      ),
  );
  if (conflicts.length)
    warnings.push(
      `JJ ${tense === "will" ? "will leave" : "left"} conflicts in ${countOf(conflicts.length, "revision")}.`,
    );
  const divergent = change.revisions.filter(
    (r) => !r.before.some((b) => b.isDivergent) && r.after.some((a) => a.isDivergent),
  );
  if (divergent.length)
    warnings.push(
      `JJ ${tense === "will" ? "will leave" : "left"} ${countOf(divergent.length, "revision")} divergent.`,
    );
  for (const bookmark of change.bookmarks) {
    const unexportable = describeUnexportableBookmark(bookmark, tense);
    if (unexportable) warnings.push(unexportable);
    else if (!bookmark.followsRevision)
      notes.push(
        `Bookmark ${describeBookmark(bookmark)} ${tense === "will" ? "will change" : "changed"}.`,
      );
  }
  return { notes, warnings };
}

export const createKind: JjMutationKind<"create"> = {
  kind: "create",
  revisions: (request) =>
    request.mode === "on-top" ? request.parents : [...request.after, ...request.before],
  plan({ request, facts }) {
    const refs =
      request.mode === "on-top" ? request.parents : [...request.after, ...request.before];
    if (!refs.length) return { refused: "Choose at least one creation target." };
    if (new Set(refs.map((r) => r.revisionId)).size !== refs.length)
      return {
        refused: "A revision can have only one creation role. Remove its existing role first.",
      };
    if (facts.revisions.length !== refs.length)
      return { refused: "Hunk could not read every creation target." };
    return {
      args:
        request.mode === "on-top"
          ? ["new", ...request.parents.map((revision) => ({ revision })), "--message", ""]
          : [
              "new",
              "--no-edit",
              ...request.after.flatMap((revision) => ["--insert-after", { revision }]),
              ...request.before.flatMap((revision) => ["--insert-before", { revision }]),
              "--message",
              "",
            ],
      preview: "dry-run",
      interactive: false,
    };
  },
  project({ request, facts, dryRun }) {
    if (!dryRun || dryRun.kind !== "change")
      return { refused: "JJ will not create a revision at these targets." };
    if (!recognizedCreation(dryRun.change, facts.revisions, request))
      return {
        refused: "Hunk could not verify the creation preview's parentage and working-copy effect.",
      };
    const effects = creationEffects(dryRun.change, facts.revisions, "will");
    const named = facts.revisions.map((revision, i) => ({
      label: request.mode === "on-top" ? "Parent" : i < request.after.length ? "After" : "Before",
      revision: { revisionId: revision.revisionId, logicalId: revision.logicalId },
    }));
    const projection: ExtensionVcsMutationProjection = {
      headline:
        request.mode === "on-top"
          ? "Create a new revision and start editing it"
          : "Insert a new revision at the chosen boundaries",
      notes: [
        request.mode === "on-top"
          ? "Starts editing the new revision."
          : "Keeps your current logical working copy.",
        ...effects.notes,
      ],
      warnings: effects.warnings,
      named,
    };
    if (request.mode === "on-top" && facts.files.kind === "pending")
      projection.notes.push(
        "JJ records your current file changes in the previous working-copy revision before switching.",
      );
    return projection;
  },
  judge({ request, facts, process, change }) {
    const empty = (
      outcome: ExtensionVcsMutationVerdict["outcome"],
      headline: string,
    ): ExtensionVcsMutationVerdict => ({ outcome, headline, notes: [], warnings: [], named: [] });
    if (!change) return empty("unexpected", "Hunk could not read back the result of creation.");
    const effects = creationEffects(change, facts.revisions, "did");
    if (!process.started || process.exitCode !== 0 || process.signal || process.wasInterrupted)
      return {
        ...empty(
          "failed",
          "The creation command did not finish successfully. Review the actual effects.",
        ),
        ...effects,
      };
    const created = recognizedCreation(change, facts.revisions, request);
    if (!created)
      return {
        ...empty(
          "unexpected",
          "Hunk could not identify one created revision with the confirmed effects. Review the actual result.",
        ),
        ...effects,
      };
    const revision = { revisionId: created.revisionId, logicalId: created.logicalId };
    return {
      outcome: "completed",
      headline: `Created revision ${describeRevision(created)}.`,
      notes: [
        request.mode === "on-top"
          ? "Started editing the new revision."
          : "Kept your current logical working copy.",
        ...effects.notes,
      ],
      warnings: effects.warnings,
      named: [{ label: "New revision", revision }],
      selectAfter: revision,
    };
  },
};
