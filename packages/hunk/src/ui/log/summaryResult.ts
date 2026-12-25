/** Classify explicit summary recovery actions without upgrading a historical mutation verdict. */
import type {
  ExtensionVcsDescriptionObservation,
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationResult,
} from "../../extension-api/types";

/** Permit a fresh explicit attempt only when no native command started or exact evidence proves no write. */
export function summaryRetryAllowed(
  result: ExtensionVcsMutationResult | null,
  prepared: ExtensionVcsMutationPrepared | null,
  original: ExtensionVcsDescriptionObservation | null,
) {
  if (!result) return false;
  if (result.kind === "not-run")
    return result.reason === "start-failed" || result.reason === "input-invalid";
  return (
    result.verdict.outcome === "failed" &&
    result.description?.kind === "read" &&
    result.change.kind === "read" &&
    result.change.value.operations.length === 0 &&
    result.description.operationId === prepared?.facts.operationId &&
    result.description.revision.revisionId === original?.revision.revisionId &&
    result.description.revision.description === original?.revision.description
  );
}
