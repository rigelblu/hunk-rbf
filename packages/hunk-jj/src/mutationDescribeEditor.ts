/** Plans native full-description authoring and judges its actual text and non-description effects. */
import type { ExtensionVcsMutationVerdict } from "hunkdiff/extension";
import type { JjMutationKind } from "./mutationKind";

export const describeEditorKind: JjMutationKind<"describe-editor"> = {
  kind: "describe-editor",
  revisions: (request) => [request.source],
  plan({ request, facts }) {
    const source = facts.revisions[0];
    if (!source || source.isRoot || source.isImmutable || source.isDivergent)
      return { refused: "This revision cannot be edited." };
    return {
      args: ["describe", "--editor", "-r", { revision: request.source }],
      preview: "facts-only",
      interactive: true,
    };
  },
  project({ request }) {
    return {
      headline: "Edit full description",
      warnings: [],
      notes: [],
      named: [{ label: "Revision", revision: request.source }],
    };
  },
  judge({ request, facts, process, change, describeEvidence }) {
    const result = (
      outcome: ExtensionVcsMutationVerdict["outcome"],
      headline: string,
      notes: string[] = [],
    ): ExtensionVcsMutationVerdict => ({
      outcome,
      headline,
      notes,
      warnings: [],
      named: [{ label: "Revision", revision: request.source }],
    });
    if (!process.terminalRestored) return result("failed", "Editor cleanup is incomplete.");
    if ((describeEvidence?.targetVersions ?? 0) > 1)
      return result("unexpected", "Edit created another version.");
    if (
      !change ||
      !describeEvidence?.consistent ||
      describeEvidence.description.kind !== "read" ||
      describeEvidence.content === "unknown"
    )
      return result("unexpected", "Edit result unknown.");
    const description = describeEvidence.description;
    const commands = change.operations.filter((operation) => !operation.isSnapshot);
    const snapshots = change.operations.filter((operation) => operation.isSnapshot);
    const isFailure = process.wasInterrupted || process.signal !== null || process.exitCode !== 0;
    const failure =
      process.wasInterrupted || process.signal !== null ? "Edit interrupted." : "Editor failed.";
    // JJ can stop before it records anything, pending files included. The repository is then at the
    // operation it started from, while `content` was compared with the state after that recording.
    // An editor can still have written files that JJ never got to record.
    if (
      isFailure &&
      change.operations.length === 0 &&
      describeEvidence.isWorkingCopyUnchanged &&
      description.operationId === facts.operationId &&
      description.revision.revisionId === facts.revisions[0]?.revisionId
    )
      return result("failed", `${failure} Description unchanged.`);
    const sequence = change.operations
      .map((operation) => (operation.isSnapshot ? "s" : "d"))
      .join("");
    if (
      describeEvidence.content !== "matches" ||
      description.comparison !== "editor-authored" ||
      change.operations.some((operation) => !operation.isOwn) ||
      commands.length > 1 ||
      snapshots.length > 1 ||
      !["", "s", "d", "sd"].includes(sequence)
    )
      return result("unexpected", "Edit changed more than the description.");
    const changed = description.revision.description !== facts.revisions[0]?.description;
    if (isFailure)
      return result(
        "failed",
        changed
          ? `${failure} Description changed.`
          : snapshots.length
            ? `${failure} JJ recorded pending file changes.`
            : `${failure} Description unchanged.`,
      );
    if (!changed) {
      if (!change.operations.length && !change.revisions.length && !change.bookmarks.length)
        return result("no-op", "Description unchanged.");
      if (sequence === "s")
        return result("completed", "Description unchanged. JJ recorded pending file changes.", [
          "JJ recorded pending file changes.",
        ]);
      return result("unexpected", "Edit changed more than the description.");
    }
    if (commands.length !== 1) return result("unexpected", "Edit result unknown.");
    return {
      ...result("completed", "Description saved."),
      selectAfter: {
        revisionId: description.revision.revisionId,
        ...(description.revision.logicalId ? { logicalId: description.revision.logicalId } : {}),
      },
    };
  },
};
