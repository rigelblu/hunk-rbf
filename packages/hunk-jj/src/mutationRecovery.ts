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

/** Show every version's subject without conflating divergent versions that share a description. */
function recoveryRevisionNotes(change: ExtensionVcsMutationChange): string[] {
  const subject = (revision: ExtensionVcsMutationRevision) =>
    JSON.stringify(revision.description.split(/\r?\n/, 1)[0] || "(no description)");
  const side = (revisions: ExtensionVcsMutationRevision[], multiple: boolean) =>
    revisions.length === 0
      ? "(not in history)"
      : multiple
        ? `[${revisions.map((r) => `${r.revisionId.slice(0, 8)} ${subject(r)}`).join(", ")}]`
        : subject(revisions[0]!);
  return change.revisions.map((entry) => {
    const multiple = entry.before.length > 1 || entry.after.length > 1;
    return `Revision ${(entry.logicalId ?? entry.before[0]?.revisionId ?? entry.after[0]?.revisionId ?? "unknown").slice(0, 8)}: ${side(entry.before, multiple)} → ${side(entry.after, multiple)}`;
  });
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
              ? `Nothing to ${kind}.`
              : `${label} is unavailable. JJ could not provide a verified next operation.`,
          providerText: dryRun?.text,
        };
      const proof = dryRun.recovery;
      // A snapshot only recorded working-copy edits; undoing it would put those files back on disk,
      // so it gets the same refusal as unrecorded edits.
      if (kind === "undo" && proof.targetIsSnapshot) return { refused: "Error: Nothing to undo" };
      return {
        headline: `${label} ${proof.targetOperationId.slice(0, 12)}: ${proof.targetDescription}`,
        notes: [
          `Restore state ${proof.restoredOperationId.slice(0, 12)}.`,
          ...recoveryRevisionNotes(dryRun.change),
        ],
        warnings: [
          ...dryRun.change.revisions.flatMap((entry) =>
            entry.after
              .filter((r) => r.hasConflict)
              .map((r) => `Restored revision ${r.revisionId.slice(0, 8)} has conflicts.`),
          ),
          ...dryRun.change.bookmarks
            .filter((b) => b.isConflicted)
            .map((b) => `Bookmark ${b.name} will be conflicted.`),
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
      if (change.revisions.some((entry) => entry.after.some((r) => r.hasConflict)))
        result.warnings.push("Restored history contains conflicts.");
      if (change.bookmarks.some((b) => b.isConflicted))
        result.warnings.push("Restored bookmarks are conflicted.");
      return result;
    },
  };
}

export const undoKind = createRecoveryKind("undo");
export const redoKind = createRecoveryKind("redo");
