/** Plans captured Describe and judges same-observation text, content and operation evidence. */
import type {
  ExtensionVcsMutationVerdict,
  ExtensionVcsMutationChange,
  ExtensionVcsMutationRevisionRef,
  ExtensionVcsMutationRevision,
} from "hunkdiff/extension";
import type { JjMutationKind } from "./mutationKind";
import { describeBranchIdentity } from "./mutationDescribeIdentity";

/** Compares confirmed operation, revision and bookmark consequences without ephemeral result IDs. */
function consequenceShape(
  change: ExtensionVcsMutationChange | null,
  correspondence: ReadonlyMap<string, string>,
): string {
  const id = (revision: ExtensionVcsMutationRevisionRef) =>
    describeBranchIdentity(correspondence, revision.revisionId);
  const after = (revision: ExtensionVcsMutationRevision) => ({
    revisionId: id(revision),
    logicalId: revision.logicalId,
    parents: revision.parents.map(id),
    description: revision.description,
    isEmpty: revision.isEmpty,
    hasConflict: revision.hasConflict,
    isWorkingCopy: revision.isWorkingCopy,
    isDivergent: revision.isDivergent,
    isImmutable: revision.isImmutable,
    isRoot: revision.isRoot,
  });
  const sorted = (values: unknown[]) => values.map((value) => JSON.stringify(value)).sort();
  return JSON.stringify({
    operations: (change?.operations ?? []).map((operation) => ({
      isOwn: operation.isOwn,
      isSnapshot: operation.isSnapshot,
    })),
    revisions: sorted(
      (change?.revisions ?? []).map((entry) => ({
        logicalId: entry.logicalId,
        before: entry.before.map((revision) => revision.revisionId).sort(),
        after: sorted(entry.after.map(after)),
      })),
    ),
    bookmarks: sorted(
      (change?.bookmarks ?? []).map((bookmark) => ({
        name: bookmark.name,
        remote: bookmark.remote,
        before: bookmark.before.map(id).sort(),
        after: bookmark.after.map(id).sort(),
        isConflicted: bookmark.isConflicted,
        followsRevision: bookmark.followsRevision,
      })),
    ),
  });
}

/** Keeps payload and native diagnostics out of generic result wording. */
export const describeKind: JjMutationKind<"describe"> = {
  kind: "describe",
  revisions: (request) => [request.source],
  plan({ request, facts }) {
    const source = facts.revisions[0];
    if (!source || source.isRoot || source.isImmutable)
      return { refused: "This revision cannot be edited." };
    return {
      args: ["describe", "--stdin", "-r", { revision: request.source }],
      preview: "dry-run",
      interactive: false,
      description: request.description,
      stdin: { encoding: "utf-8", text: request.description },
    };
  },
  project({ request, facts, dryRun, descriptionRevision }) {
    if (dryRun?.kind === "failed")
      return { refused: "JJ could not preview the description change." };
    const after = descriptionRevision;
    const normalized =
      request.description !== "" &&
      !request.description.endsWith("\n") &&
      after?.description === `${request.description}\n`;
    if (!after || (after.description !== request.description && !normalized)) {
      return { refused: "JJ's description normalization is not supported by this profile." };
    }
    return {
      headline: "Save this revision's description?",
      warnings: [],
      named: [{ label: "Revision", revision: request.source }],
      notes: [
        ...(facts.files.kind === "pending"
          ? ["JJ will also record the pending working-copy files shown in this preview."]
          : []),
        ...(after.description === request.description ? [] : ["JJ will add a final newline."]),
      ],
    };
  },
  judge({ request, facts, process, change, preview, describeEvidence }) {
    const result = (
      outcome: "completed" | "no-op" | "failed" | "unexpected",
      headline: string,
    ): ExtensionVcsMutationVerdict => ({
      outcome,
      headline,
      notes: [] as string[],
      warnings: [] as string[],
      named: [{ label: "Revision", revision: request.source }],
    });
    const evidence = describeEvidence;
    if (
      !change ||
      !evidence?.consistent ||
      evidence.description.kind !== "read" ||
      evidence.content === "unknown"
    ) {
      return result("unexpected", "The description result could not be verified.");
    }
    const input = process.stdin;
    const inputComplete =
      input?.write === "complete" &&
      input.close === "closed" &&
      input.writtenBytes === input.expectedBytes &&
      !input.wasInterrupted &&
      !input.errorCode;
    const isCommandClean =
      inputComplete &&
      process.exitCode === 0 &&
      process.signal === null &&
      !process.wasInterrupted &&
      process.terminalRestored;
    const unchanged =
      change.operations.length === 0 &&
      change.revisions.length === 0 &&
      change.bookmarks.length === 0;
    // A command that stopped before it wrote leaves the old text, which is not what was confirmed.
    // So this comes before the comparison below: only a known unchanged result allows a retry.
    if (
      !isCommandClean &&
      unchanged &&
      evidence.description.operationId === facts.operationId &&
      evidence.description.revision.revisionId === facts.revisions[0]?.revisionId &&
      evidence.description.revision.description === facts.revisions[0]?.description
    )
      return result(
        "failed",
        "The description command did not finish cleanly. The description is unchanged.",
      );
    if (!evidence.branches)
      return result("unexpected", "The description result could not be verified.");
    if (
      evidence.content !== "matches" ||
      (evidence.description.comparison !== "exact" &&
        evidence.description.comparison !== "native-normalized") ||
      change.operations.some((operation) => !operation.isOwn) ||
      consequenceShape(change, evidence.branches.actual) !==
        consequenceShape(preview, evidence.branches.expected)
    )
      return result("unexpected", "The description changed differently than confirmed.");
    if (!isCommandClean) {
      return result(
        "failed",
        "The description command did not finish cleanly. Check its actual result.",
      );
    }
    if (unchanged)
      return evidence.description.comparison === "exact" &&
        evidence.description.revision.description === facts.revisions[0]?.description
        ? result("no-op", "The description was already unchanged.")
        : result("unexpected", "The description result did not match a verified no-op.");
    const ownCommands = change.operations.filter((operation) => !operation.isSnapshot);
    if (ownCommands.length > 1)
      return result("unexpected", "More than one description operation was recorded.");
    const complete = result(
      "completed",
      evidence.description.comparison === "native-normalized"
        ? "Description saved. JJ added a final newline."
        : "Description saved.",
    );
    complete.selectAfter = {
      revisionId: evidence.description.revision.revisionId,
      ...(evidence.description.revision.logicalId === undefined
        ? {}
        : { logicalId: evidence.description.revision.logicalId }),
    };
    return complete;
  },
};
