/** Plan native latest-operation recovery and judge its independently observed result. */
import type { ExtensionVcsMutationChange, ExtensionVcsMutationRevision } from "hunkdiff/extension";
import type { JjMutationKind } from "./mutationKind";

/** Compare restored versions exactly; recovery reuses recorded commits, unlike a rewrite preview. */
export function recoveryEffectKey(change: ExtensionVcsMutationChange): string {
  const revisions = (items: ExtensionVcsMutationRevision[]) =>
    items.map((revision) => JSON.stringify(revision)).sort();
  return JSON.stringify({
    revisions: change.revisions
      .map((entry) =>
        JSON.stringify({
          logicalId: entry.logicalId,
          before: revisions(entry.before),
          after: revisions(entry.after),
        }),
      )
      .sort(),
    bookmarks: change.bookmarks
      .map((entry) =>
        JSON.stringify({
          ...entry,
          before: entry.before.map((ref) => ref.revisionId).sort(),
          after: entry.after.map((ref) => ref.revisionId).sort(),
        }),
      )
      .sort(),
  });
}

/** Name each restored revision that has conflicts. */
function conflictedRevisionWarnings(change: ExtensionVcsMutationChange): string[] {
  return change.revisions.flatMap((entry) =>
    entry.after
      .filter((r) => r.hasConflict)
      .map((r) => `Restored revision ${(r.logicalId ?? r.revisionId).slice(0, 8)} has conflicts.`),
  );
}

/** Share both directions' file policy, native proof requirement and truthful settlement. */
function createRecoveryKind<Kind extends "undo" | "redo">(kind: Kind): JjMutationKind<Kind> {
  const label = kind === "undo" ? "Undo" : "Redo";
  return {
    kind,
    revisions: () => [],
    plan({ facts }) {
      if (facts.files.kind !== "clean")
        return {
          refused:
            facts.files.kind === "pending"
              ? `Error: Nothing to ${kind}`
              : `Pending file changes could not be read. ${label} will not run.`,
        };
      return { args: [kind], preview: "dry-run", interactive: false };
    },
    project({ dryRun }) {
      if (dryRun?.kind !== "change" || !dryRun.recovery)
        return {
          refused:
            dryRun?.kind === "failed" &&
            /(?:^|\n)(?:Error: )?Nothing to (?:undo|redo)\.?\s*(?:\n|$)/.test(dryRun.text)
              ? `Error: Nothing to ${kind}`
              : `${label} is unavailable. JJ could not provide a verified next operation.`,
          providerText: dryRun?.text,
        };
      const proof = dryRun.recovery;
      // At its root operation the repository has no workspace, so going back there would remove ours.
      if (/^0+$/.test(proof.restoredOperationId)) return { refused: `Error: Nothing to ${kind}` };
      // A snapshot only recorded working-copy edits; undoing it would put those files back on disk,
      // so it gets the same refusal as unrecorded edits.
      if (kind === "undo" && proof.targetIsSnapshot) return { refused: "Error: Nothing to undo" };
      const question = dryRun.recoveryQuestion;
      const changeIds = question?.changeIds.map((id) => ({
        ...id,
        start: id.start + `${label} `.length,
      }));
      return {
        headline: `${label} ${question?.subject ?? proof.targetDescription}?`,
        ...(changeIds?.length ? { changeIds } : {}),
        notes: [],
        warnings: [
          ...conflictedRevisionWarnings(dryRun.change),
          ...dryRun.change.bookmarks
            .filter((b) => b.isConflicted)
            .map((b) => `Bookmark ${b.name} will be conflicted.`),
          ...(question?.jjWarnings ?? []),
        ],
        named: [],
      };
    },
    judge({ process, preview, change, recovery }) {
      const verdict = (outcome: "completed" | "failed" | "unexpected", headline: string) => ({
        outcome,
        headline,
        notes: [] as string[],
        warnings: [] as string[],
        named: [],
      });
      if (!change) return verdict("unexpected", `${label}'s result could not be verified.`);
      if (
        process.exitCode !== 0 ||
        process.signal ||
        process.wasInterrupted ||
        !process.terminalRestored
      )
        return verdict(
          "failed",
          `${label} did not finish cleanly. Repository effects were read back.`,
        );
      const own = change.operations.filter((op) => op.isOwn && !op.isSnapshot);
      if (
        !recovery?.actual ||
        recovery.actual.targetOperationId !== recovery.confirmed.targetOperationId ||
        recovery.actual.restoredOperationId !== recovery.confirmed.restoredOperationId ||
        own.length !== 1 ||
        change.operations.some((op) => !op.isOwn || op.isSnapshot) ||
        !preview ||
        recoveryEffectKey(preview) !== recoveryEffectKey(change)
      )
        return verdict(
          "unexpected",
          `${label}'s result differs from the requested operation. Inspect the current history.`,
        );
      const result = verdict("completed", `${label} completed.`);
      result.warnings.push(
        ...conflictedRevisionWarnings(change),
        ...change.bookmarks
          .filter((b) => b.isConflicted)
          .map((b) => `Bookmark ${b.name} is conflicted.`),
      );
      return result;
    },
  };
}

export const undoKind = createRecoveryKind("undo");
export const redoKind = createRecoveryKind("redo");
