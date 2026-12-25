/** Names the host's refusal to start a history command, kept outside the extension protocol. */
import type { ExtensionVcsMutationResult } from "../../extension-api/types";

/** Reports that Hunk refused to start the command because its own history work had not settled. Nothing ran. */
export interface HistoryMutationBusyResult {
  kind: "not-run";
  reason: "busy";
  text: string;
}

/** What an Apply returns to the history view: the provider's result, or a refusal before anything ran. */
export type HistoryMutationApplyResult = ExtensionVcsMutationResult | HistoryMutationBusyResult;
