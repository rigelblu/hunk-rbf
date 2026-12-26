/** Plan making one exact revision the working copy, word what that does and check where `@` went. */
import type {
  ExtensionVcsMutationChange,
  ExtensionVcsMutationRevision,
  ExtensionVcsMutationVerdict,
} from "hunkdiff/extension";
import { creationEffects } from "./mutationCreate";
import type { JjMutationKind } from "./mutationKind";
import { countOf, describeRevision } from "./mutationWording";

/** Name the workspaces on a revision, sorted as jj's names were read. */
function describeWorkspaces(names: readonly string[]) {
  if (names.length === 1) return `This is workspace ${names[0]}'s working copy.`;
  return `This is the working copy of workspaces ${names.slice(0, -1).join(", ")} and ${names.at(-1)}.`;
}

/**
 * Check that this command alone made the requested revision the working copy. Recording the files
 * of the working copy that was left can rebase the revision, so its change id counts then. A
 * divergent revision has no usable change id and must keep its commit id.
 */
function editedRevision(
  change: ExtensionVcsMutationChange,
  source: ExtensionVcsMutationRevision,
  workingCopy: ExtensionVcsMutationRevision | null | undefined,
) {
  if (
    !workingCopy ||
    change.operations.filter((operation) => operation.isOwn && !operation.isSnapshot).length !==
      1 ||
    change.operations.some((operation) => !operation.isOwn && !operation.isSnapshot)
  )
    return null;
  if (workingCopy.revisionId === source.revisionId) return workingCopy;
  if (source.isDivergent || workingCopy.logicalId !== source.logicalId) return null;
  const entry = change.revisions.find((candidate) =>
    candidate.before.some((revision) => revision.revisionId === source.revisionId),
  );
  return entry?.after.length === 1 && entry.after[0]!.revisionId === workingCopy.revisionId
    ? workingCopy
    : null;
}

/**
 * Word the files that JJ left alone, or null. A file that is on disk but not recorded, an ignored one
 * for instance, stays when the edited revision has another version of it. The next jj command then
 * records it into that revision.
 */
function skippedFiles(text: string): { warning: string; note: string | null } | null {
  const count = Number(/^Warning: (\d+) of those updates were skipped/m.exec(text)?.[1] ?? 0);
  if (!count) return null;
  const restore = /`(jj restore --from [0-9a-f]+)`/.exec(text)?.[1];
  return {
    warning: `JJ left ${countOf(count, "file")} on disk as ${count === 1 ? "it was" : "they were"}, because ${count === 1 ? "it wasn't" : "they weren't"} recorded. The next jj command puts ${count === 1 ? "it" : "them"} into this revision.`,
    note: restore ? `To take this revision's version instead, run: ${restore}` : null,
  };
}

/** Word what an edit leaves behind and what it brings. The edited revision's conflict comes last. */
function editEffects(
  change: ExtensionVcsMutationChange,
  source: ExtensionVcsMutationRevision,
  { hasPendingFiles, isConflicted }: { hasPendingFiles: boolean; isConflicted: boolean },
  tense: "will" | "did",
) {
  const others = {
    ...change,
    // The first two notes tell about the revision that is left, the last warning about the source.
    revisions: change.revisions.filter(
      (entry) =>
        entry.logicalId !== source.logicalId &&
        !entry.before.some((revision) => revision.isWorkingCopy),
    ),
  };
  const { notes, warnings } = creationEffects(others, [], tense);
  const discarded = change.revisions.some(
    (entry) => entry.after.length === 0 && entry.before.some((revision) => revision.isWorkingCopy),
  );
  return {
    notes: [
      ...(hasPendingFiles
        ? [
            tense === "will"
              ? "JJ records your file changes in the revision you leave."
              : "JJ recorded your file changes in the revision you left.",
          ]
        : []),
      ...(discarded
        ? [
            tense === "will"
              ? "JJ discards the revision you leave, because it is empty and has no description."
              : "JJ discarded the revision you left, because it was empty and had no description.",
          ]
        : []),
      ...notes,
    ],
    warnings: [
      ...warnings,
      ...(isConflicted
        ? [
            `This revision has conflicts, so your files ${tense === "will" ? "will " : ""}contain conflict markers.`,
          ]
        : []),
    ],
  };
}

export const editKind: JjMutationKind<"edit"> = {
  kind: "edit",
  revisions: (request) => [request.source],
  plan({ request, facts }) {
    const source = facts.revisions[0];
    if (!source) return { refused: "Hunk could not read this revision." };
    if (source.isWorkingCopy) return { refused: "This is already your working copy." };
    if (source.isImmutable || source.isRoot)
      return {
        refused: "Can't change to an immutable revision. Press n for a new revision on top.",
      };
    // JJ doesn't mention another workspace on the revision, and leaves that checkout stale.
    if (source.workspaceNames?.length)
      return {
        refused: `${describeWorkspaces(source.workspaceNames)} Press n for a new revision on top.`,
      };
    // Recording the files would give a divergent descendant a new commit id that nothing here can
    // follow, and the edit would reach the hidden old one.
    if (source.isDivergent && facts.files.kind === "pending")
      return {
        refused:
          "This revision is divergent and your working copy has unrecorded file changes. Record them with a jj command, or resolve the divergence, then try again.",
      };
    return {
      args: ["edit", { revision: request.source }],
      preview: "dry-run",
      interactive: false,
    };
  },
  project({ facts, dryRun }) {
    const source = facts.revisions[0];
    if (!source || dryRun?.kind !== "change")
      return { refused: "JJ will not make this revision your working copy." };
    const edited = editedRevision(dryRun.change, source, dryRun.workingCopy);
    if (!edited)
      return { refused: "Hunk could not confirm that this revision becomes your working copy." };
    return {
      headline: "Make this revision your working copy",
      ...editEffects(
        dryRun.change,
        source,
        { hasPendingFiles: facts.files.kind === "pending", isConflicted: edited.hasConflict },
        "will",
      ),
      named: [
        {
          label: "Revision",
          revision: { revisionId: source.revisionId, logicalId: source.logicalId },
        },
      ],
    };
  },
  judge({ facts, process, change, workingCopy }) {
    const source = facts.revisions[0];
    const plain = (
      outcome: ExtensionVcsMutationVerdict["outcome"],
      headline: string,
    ): ExtensionVcsMutationVerdict => ({ outcome, headline, notes: [], warnings: [], named: [] });
    const unconfirmed =
      "Hunk could not confirm that this revision became your working copy. Review history.";
    if (!change || !source) return plain("unexpected", unconfirmed);
    const edited = editedRevision(change, source, workingCopy);
    const effects = editEffects(
      change,
      source,
      {
        hasPendingFiles: change.operations.some(
          (operation) => operation.isOwn && operation.isSnapshot,
        ),
        isConflicted: edited?.hasConflict ?? false,
      },
      "did",
    );
    if (!process.started || process.exitCode !== 0 || process.signal || process.wasInterrupted)
      return {
        ...plain(
          "failed",
          "The edit command did not finish successfully. Review the actual effects.",
        ),
        ...effects,
      };
    if (!edited) return { ...plain("unexpected", unconfirmed), ...effects };
    const revision = { revisionId: edited.revisionId, logicalId: edited.logicalId };
    const skipped = skippedFiles(process.text);
    if (skipped) {
      effects.warnings.unshift(skipped.warning);
      if (skipped.note) effects.notes.unshift(skipped.note);
    }
    return {
      outcome: "completed",
      headline: `Working copy changed to ${describeRevision(edited)}.`,
      ...effects,
      named: [{ label: "Working copy", revision }],
      selectAfter: revision,
    };
  },
};
