/** Declare retained operation presentation state without importing its implementation. */
import type { HistoryDestinationSearchState } from "./HistoryDestinationSearch";
import type { HistorySummaryState } from "./summaryEditor";
import type {
  ExtensionVcsHistoryCommit,
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationResult,
} from "../../extension-api/types";
import type {
  HistoryMutationModal,
  HistoryMutationModalFrame,
  HistoryMutationToggle,
} from "./mutationFlow";
import type { CreationDraft } from "./creationDraft";
import type { RevisionSourcePanelActions, RevisionSourcePanelState } from "./RevisionSourcePanel";
export type HistoryOperationKind =
  | "squash"
  | "rebase"
  | "abandon"
  | "create"
  | "undo"
  | "redo"
  | "describe"
  | "describe-editor";

/** Identify repository recovery without requiring any revision selection. */
export function isHistoryRecoveryOperation(
  operation: HistoryOperationKind | null,
): operation is "undo" | "redo" {
  return operation === "undo" || operation === "redo";
}
export interface HistoryInspectionToken {
  readonly visit: symbol;
  readonly inspection: number;
}
export type HistoryOperationPhase =
  | "idle"
  | "creation"
  | "sources"
  | "destination"
  | "preparing"
  | "confirmation"
  | "applying"
  | "result";
export interface HistoryOperationSnapshot {
  readonly summary?: HistorySummaryState | null;
  /** Reveal only a retained slow summary read or preparation. */
  readonly summaryCheckingVisible?: boolean;
  readonly phase: HistoryOperationPhase;
  readonly visit: symbol | null;
  readonly attempt: number;
  readonly operation: HistoryOperationKind | null;
  /** Apply standard recovery directly; custom descriptors keep their own confirmation policy. */
  readonly directRecovery?: boolean;
  readonly suspended: boolean;
  /** Reveal the current retained preparation after its short feedback delay. */
  readonly checkingVisible: boolean;
  /** Offer the existing marks recovery after ending a refused Abandon attempt. */
  readonly reviewUnresolved?: boolean;
  readonly creation: CreationDraft | null;
  /** Distinguish direct invocation from editable insertion without changing the provider request. */
  readonly creationEntry: "direct" | "insert" | null;
  readonly sources: readonly ExtensionVcsHistoryCommit[];
  readonly placement: "onto" | "after" | "before";
  readonly prepared: ExtensionVcsMutationPrepared | null;
  readonly request: ExtensionVcsMutationRequest | null;
  readonly result: ExtensionVcsMutationResult | null;
  readonly reason: string;
  readonly providerText: string;
  readonly details: boolean;
  /** Retain dismissible success presentation without holding the modal slot. */
  readonly resultNotice: string | null;
  readonly focus: number;
  readonly scroll: number;
  readonly refreshFailed: boolean;
  readonly modal: HistoryMutationModal | null;
  readonly rebaseScopeOpen?: boolean;
  readonly rebaseSkipEmptied?: boolean;
  /** Retain only owned built-in Rebase outcomes in the shared inline result slot. */
  readonly rebaseResultInline?: boolean;
  readonly find?: HistoryDestinationSearchState | null;
  readonly foundDestination?: ExtensionVcsHistoryCommit | null;
}

/** Let the views issue only the operation transitions they actually expose. */
export interface HistoryOperationViewFlow {
  getSnapshot(): HistoryOperationSnapshot;
  hasBuiltInRebasePresentation?(): boolean;
  openRebaseScope?(): void;
  closeRebaseScope?(visit: symbol): void;
  sourceState(): RevisionSourcePanelState;
  sourceActions(frame: HistoryMutationModalFrame): RevisionSourcePanelActions;
  destinationRefusal(commit: ExtensionVcsHistoryCommit | null): string | null;
  destinationCandidate(
    highlighted: ExtensionVcsHistoryCommit | null,
  ): ExtensionVcsHistoryCommit | null;
  canFindDestination(): boolean;
  openDestinationSearch(visit: symbol, attempt?: number): void;
  editDestinationSearch(visit: symbol, attempt: number, draft: string): void;
  submitDestinationSearch(visit: symbol, attempt: number): void;
  chooseDestinationSearch(visit: symbol, attempt: number, index?: number): void;
  closeDestinationSearch(visit: symbol, attempt: number): void;
  previewDestination(visit: symbol, attempt?: number): void;
  squashDestinationReady(): boolean;
  rebaseDestinationReady?(): boolean;
  rebasePreviewRetryable?(): boolean;
  toggleRebaseEmpty?(visit: symbol, attempt: number): void;
  choosePlacement(visit: symbol, placement: "onto" | "after" | "before", attempt?: number): void;
  cancelVisit(visit: symbol, attempt?: number): Promise<void>;
  cancelConfirmation(visit: symbol, attempt: number): Promise<void>;
  confirmationToggles(): readonly HistoryMutationToggle[];
  toggleConfirmation(id: string, visit: symbol, attempt: number): Promise<void>;
  apply(visit: symbol, attempt: number): void;
  updateView(
    update: Pick<Partial<HistoryOperationSnapshot>, "focus" | "details" | "scroll">,
    expected?: Pick<HistoryOperationSnapshot, "visit" | "attempt" | "phase">,
  ): void;
  closeResult(attempt?: number): void;
  retryRefresh(attempt?: number): Promise<void>;
}
