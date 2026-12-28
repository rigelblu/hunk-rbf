import type { HistoryDestinationLookup } from "../../core/history/destinationLookup";
import type { HistoryQueryReplacement } from "../../core/history/queryReplacement";
import type { HistoryMutationHandoffContext } from "../../core/session/mutationHandoff";
import type { HistoryMutationApplyResult } from "../../core/session/mutationRefusal";
import type {
  HistoryCommandInput,
  HistoryExpressionInput,
  HistoryView,
} from "../../core/run/commandInputs";
import type { PersistedViewPreferences, UserKeyBinding } from "../../core/run/config";
import type { InteractiveSessionInitialization } from "../../core/session/initialization";
import type { VcsHistorySource } from "../../core/vcs/types";
import type { ExtensionSession } from "../../extensions/session";
import type {
  ExtensionVcsHistoryCommit,
  ExtensionVcsHistoryRangeReviewAction,
  ExtensionVcsHistoryRangeSelection,
  ExtensionVcsHistoryReviewAction,
  ExtensionVcsHistoryReviewOptions,
  ExtensionVcsDescriptionReadResult,
  ExtensionVcsDescriptionReadSettlement,
  ExtensionVcsMutationRevisionRef,
  ExtensionVcsMutationCapability,
  ExtensionVcsMutationInvocation,
  ExtensionVcsMutationProcessOutcome,
  ExtensionVcsMutationPreparation,
  ExtensionVcsMutationRequest,
  ExtensionVcsWatchPlan,
  NamedCustomThemeConfig,
} from "../../extension-api/types";

/**
 * History changes the active provider can prepare and apply, as the history view calls them.
 *
 * The view names a request and a handle. The repository, the command's process
 * and the one-at-a-time rule stay with the session that built this.
 */
export interface HistoryMutationRuntime {
  descriptions?: {
    read(
      source: ExtensionVcsMutationRevisionRef,
      signal?: AbortSignal,
    ): Promise<ExtensionVcsDescriptionReadResult>;
    settle(readId: string, signal?: AbortSignal): Promise<ExtensionVcsDescriptionReadSettlement>;
    dispose(observationId: string): Promise<void>;
  };
  hasUnsettledReads?(): boolean;
  close?(): Promise<void>;
  settlePending?(): Promise<void>;
  availability(signal?: AbortSignal): ReturnType<ExtensionVcsMutationCapability["availability"]>;
  /** Reads facts and previews. Moves nothing the user can see. */
  prepare(
    request: ExtensionVcsMutationRequest,
    signal?: AbortSignal,
  ): Promise<ExtensionVcsMutationPreparation>;
  /** Runs a confirmed preparation once. Aborting `signal` stops the command; the result is still read back. */
  apply(
    handleId: string,
    signal: AbortSignal,
    runHandedOver?: (
      invocation: ExtensionVcsMutationInvocation,
      signal: AbortSignal,
      context: HistoryMutationHandoffContext,
    ) => Promise<ExtensionVcsMutationProcessOutcome>,
  ): Promise<HistoryMutationApplyResult>;
  dispose(handleId: string): Promise<void>;
}

/** Renderer-facing history resources with cursor data and command-owned extension authority. */
export interface HistoryRuntime {
  input: HistoryCommandInput;
  source: VcsHistorySource;
  providerId: string;
  providerName: string;
  /** Invocation cwd used to resolve explicit extension paths for embedded reviews. */
  startupCwd?: string;
  repoRoot: string;
  notices: readonly string[];
  customThemes: readonly NamedCustomThemeConfig[];
  /** User command overrides resolved by the active interactive surface. */
  keybindings: Readonly<Record<string, UserKeyBinding>>;
  /** Resolved launch preferences retained while history owns the session-wide quit flow. */
  initialViewPreferences: PersistedViewPreferences;
  viewPreferencesConfigPath?: string;
  promptSaveViewPreferences: boolean;
  /** Graph view state the history controller starts in; the controller owns later View-menu toggles. */
  initialGraphView?: boolean;
  /** Effective configured startup view; later graph transactions are controller-owned. */
  initialHistoryView?: HistoryView;
  /** Initial author metadata visibility, independent of filtering and saved review preferences. */
  initialShowAuthor?: boolean;
  initialShowDate?: boolean;
  initialShowDecorations?: boolean;
  /** Whether history opens without its menu and header. */
  initialMinimal?: boolean;
  /** Whether the terminal's own background shows behind ordinary rows, as it does in a review. */
  transparentBackground?: boolean;
  /** Effective configured launch expression, also used by Reset and traversal guards. */
  initialHistoryInput?: HistoryExpressionInput;
  /** Command-owned extension authority borrowed by embedded reviews. */
  extensionSession: ExtensionSession;
  /** Theme named by `hunk log --theme`, which reviews opened from history keep as CLI authority. */
  cliThemeOverride?: string;
  planReview(
    commit: ExtensionVcsHistoryCommit,
    options?: ExtensionVcsHistoryReviewOptions,
    signal?: AbortSignal,
  ): Promise<ExtensionVcsHistoryReviewAction>;
  planRangeReview?(
    selection: ExtensionVcsHistoryRangeSelection,
    options?: ExtensionVcsHistoryReviewOptions,
    signal?: AbortSignal,
  ): Promise<ExtensionVcsHistoryRangeReviewAction>;
  /** Absent when the provider offers no history changes. */
  mutations?: HistoryMutationRuntime;
  /**
   * Name what the provider wants watched for the query shown now. Present with
   * `historyWatchSignature`, and called only while automatic refresh is on. It throws when the
   * provider can't plan; polling still works then.
   */
  planHistoryWatch?(): ExtensionVcsWatchPlan;
  historyWatchSignature?: (signal?: AbortSignal) => string | Promise<string>;
  /** Present only when the provider accepts expression input. */
  queryReplacement?: HistoryQueryReplacement;
  destinationLookup?: HistoryDestinationLookup;
  /** Record the working copy's latest edits, for a refresh the user asked for. Rejects with why not. */
  recordWorkingCopy?(signal?: AbortSignal): Promise<void>;
  /** Read the current query again for a refresh, by hand or automatic; the old cursor stays. */
  reopenSource(signal?: AbortSignal): Promise<VcsHistorySource>;
  /** Commit a successfully primed replacement cursor and close the prior cursor. */
  acceptSource?(source: VcsHistorySource): Promise<void>;
  close(): Promise<void>;
}

/** Add launch inputs required only while history participates in an interactive routed session. */
export interface InteractiveHistoryRuntime extends HistoryRuntime {
  initialization: InteractiveSessionInitialization;
}
