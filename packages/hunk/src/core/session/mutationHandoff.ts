/** Carries host-private native ownership through a single history mutation handoff. */
import type { ExtensionVcsMutationKind } from "../../extension-api/types";

/** Keeps native environment and original cleanup obligations outside the extension protocol. */
export interface HistoryMutationHandoffContext {
  readonly requestKind: ExtensionVcsMutationKind | undefined;
  readonly nativeEnv: Readonly<Record<string, string>>;
  readonly onUnsettled: (settleOriginal: () => Promise<boolean>) => void;
}
