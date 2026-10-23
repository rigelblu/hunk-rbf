/** Capture creation sources once and keep Before selection local to the insertion visit. */
import type {
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationRevisionRef,
} from "../../extension-api/types";

export interface CreationDraft {
  readonly mode: "on-top" | "between";
  readonly parents: readonly ExtensionVcsMutationRevisionRef[];
  readonly after: readonly ExtensionVcsMutationRevisionRef[];
  readonly before: readonly ExtensionVcsMutationRevisionRef[];
}
/** Capture exact selected versions once without changing persistent graph selection. */
export function createRevisionDraft(
  refs: readonly ExtensionVcsMutationRevisionRef[],
): CreationDraft {
  const captured = [...new Map(refs.map((ref) => [ref.revisionId, { ...ref }])).values()];
  return { mode: "on-top", parents: captured, after: captured, before: [] };
}
/** Toggle a Before target without changing the captured starting revisions. */
export function toggleCreationBefore(draft: CreationDraft, ref: ExtensionVcsMutationRevisionRef) {
  if (draft.after.some((value) => value.revisionId === ref.revisionId))
    return { draft, reason: "Choose another revision." };
  const present = draft.before.some((value) => value.revisionId === ref.revisionId);
  return {
    draft: {
      ...draft,
      before: present
        ? draft.before.filter((value) => value.revisionId !== ref.revisionId)
        : [...draft.before, ref],
    },
    reason: "",
  };
}
/** Submit only explicit non-empty intent; an empty draft never falls back to a highlighted row. */
export function creationRequest(draft: CreationDraft): ExtensionVcsMutationRequest | null {
  if (draft.mode === "on-top") {
    const [first, ...rest] = draft.parents;
    return first ? { kind: "create", mode: "on-top", parents: [first, ...rest] } : null;
  }
  return draft.after.length && draft.before.length
    ? { kind: "create", mode: "between", after: draft.after, before: draft.before }
    : null;
}
