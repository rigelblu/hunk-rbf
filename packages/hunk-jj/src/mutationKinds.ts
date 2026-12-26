/**
 * Lists the kinds of history change the JJ provider offers.
 *
 * `availability().kinds` and the runner's lookup both read this record, so a
 * kind exists once it has an entry here. Keep one entry per line, in
 * alphabetical order, so parallel additions merge without conflict.
 */
import type { ExtensionVcsMutationKind } from "hunkdiff/extension";
import { abandonKind } from "./mutationAbandon";
import { createKind } from "./mutationCreate";
import { describeKind } from "./mutationDescribe";
import { describeEditorKind } from "./mutationDescribeEditor";
import { editKind } from "./mutationEdit";
import type { JjMutationKind } from "./mutationKind";
import { undoKind, redoKind } from "./mutationRecovery";
import { rebaseKind } from "./mutationRebase";
import { splitKind } from "./mutationSplit";
import { squashKind } from "./mutationSquash";

export const JJ_MUTATION_KINDS: {
  readonly [Kind in ExtensionVcsMutationKind]?: JjMutationKind<Kind>;
} = {
  abandon: abandonKind,
  create: createKind,
  describe: describeKind,
  "describe-editor": describeEditorKind,
  edit: editKind,
  rebase: rebaseKind,
  redo: redoKind,
  split: splitKind,
  squash: squashKind,
  undo: undoKind,
};

/** Returns the registered kind names in alphabetical order. */
export function listJjMutationKinds(): ExtensionVcsMutationKind[] {
  return (Object.keys(JJ_MUTATION_KINDS) as ExtensionVcsMutationKind[]).sort();
}
