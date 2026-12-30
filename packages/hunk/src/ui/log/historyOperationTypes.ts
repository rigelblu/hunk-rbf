/** Declare retained operation presentation state without importing its implementation. */
import type { HistoryDestinationSearchState } from "./HistoryDestinationSearch";
import type { HistorySummaryState } from "./summaryEditor";
import type {
  ExtensionVcsHistoryCommit,
  ExtensionVcsMutationFile,
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationResult,
  ExtensionVcsMutationRevision,
} from "../../extension-api/types";
import type { HistoryMutationModal, HistoryMutationToggle } from "./mutationFlow";
import type { CreationDraft } from "./creationDraft";
export type HistoryOperationKind =
  | "squash"
  | "rebase"
  | "split"
  | "abandon"
  | "create"
  | "edit"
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

/**
 * Returns the destination or Into target a choosing step has chosen, or null when nothing is
 * highlighted, the dock refuses the row (the operation's own source included), or the visit is
 * still being admitted and its sources aren't known yet. Every off-view pin and the "not chosen"
 * line read this one rule.
 */
export function chosenDestination(
  flow: Pick<HistoryOperationViewFlow, "destinationRefusal" | "getSnapshot">,
  candidate: ExtensionVcsHistoryCommit | null,
) {
  return candidate && flow.getSnapshot().sources.length && !flow.destinationRefusal(candidate)
    ? candidate
    : null;
}
export type HistoryOperationPhase =
  | "idle"
  | "creation"
  | "destination"
  | "preparing"
  | "confirmation"
  | "applying"
  | "result";
/** Which files stay in the original revision, as the user chose them before Split opened. */
export interface HistorySplitFiles {
  readonly revisionId: string;
  readonly files: readonly [ExtensionVcsMutationFile, ...ExtensionVcsMutationFile[]];
  readonly sentence: string;
}

export interface HistoryOperationSnapshot {
  readonly summary?: HistorySummaryState | null;
  /** Reveal only a retained slow summary read or preparation. */
  readonly summaryCheckingVisible?: boolean;
  readonly phase: HistoryOperationPhase;
  readonly visit: symbol | null;
  readonly attempt: number;
  readonly operation: HistoryOperationKind | null;
  /** Reveal the current retained preparation after its short feedback delay. */
  readonly checkingVisible: boolean;
  /** Offer the existing marks recovery after ending a refused Abandon attempt. */
  readonly reviewUnresolved?: boolean;
  readonly creation: CreationDraft | null;
  /** New on top is `direct`: it creates at once. New between is `insert`: its Before stays editable. */
  readonly creationEntry: "direct" | "insert" | null;
  readonly sources: readonly ExtensionVcsHistoryCommit[];
  /** The files a Split takes from the file list, and the sentence its question asks. */
  readonly splitFiles?: HistorySplitFiles | null;
  readonly placement: "onto" | "after" | "before";
  /** The provider can move everything on top of the sources too. */
  readonly canMoveDescendants: boolean;
  /** Rebase takes everything on top of the sources along. */
  readonly withDescendants: boolean;
  /** All that moves with descendants, as the last preview listed it; null until there is one. */
  readonly moved: readonly ExtensionVcsMutationRevision[] | null;
  readonly prepared: ExtensionVcsMutationPrepared | null;
  readonly request: ExtensionVcsMutationRequest | null;
  readonly result: ExtensionVcsMutationResult | null;
  readonly reason: string;
  readonly providerText: string;
  readonly details: boolean;
  /** Retain dismissible success presentation without holding the modal slot. */
  readonly resultNotice: string | null;
  /** Keep Split's exact-first-part fallback visible during the current result. */
  readonly selectionNotice?: string;
  readonly focus: number;
  readonly scroll: number;
  /** The width that `scroll` was set at. Text wraps anew at another one. */
  readonly scrollWidth?: number;
  readonly refreshFailed: boolean;
  readonly modal: HistoryMutationModal | null;
  /** Retain only owned built-in Rebase outcomes in the shared inline result slot. */
  readonly rebaseResultInline?: boolean;
  readonly find?: HistoryDestinationSearchState | null;
  readonly foundDestination?: ExtensionVcsHistoryCommit | null;
}

/** Let the views issue only the operation transitions they actually expose. */
export interface HistoryOperationViewFlow {
  /** Read the notice the status line would show, for a dock that replaces that line. */
  getNotice(): string;
  getSnapshot(): HistoryOperationSnapshot;
  hasBuiltInRebasePresentation?(): boolean;
  movedRevisions(): { ids: readonly string[]; hidden: number };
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
  abandonTargetReady?(): boolean;
  rebaseDestinationReady?(): boolean;
  rebasePreviewRetryable?(): boolean;
  choosePlacement(visit: symbol, placement: "onto" | "after" | "before", attempt?: number): void;
  toggleDescendants(visit: symbol, attempt?: number): void;
  cancelVisit(visit: symbol, attempt?: number): Promise<void>;
  cancelConfirmation(visit: symbol, attempt: number): Promise<void>;
  confirmationToggles(): readonly HistoryMutationToggle[];
  toggleConfirmation(id: string, visit: symbol, attempt: number): Promise<void>;
  apply(visit: symbol, attempt: number): void;
  updateView(
    update: Pick<Partial<HistoryOperationSnapshot>, "focus" | "details" | "scroll" | "scrollWidth">,
    expected?: Pick<HistoryOperationSnapshot, "visit" | "attempt" | "phase">,
  ): void;
  closeResult(attempt?: number): void;
  /** Retry the failed post-run refresh; `shouldApply` turning it away leaves it failed for later. */
  retryRefresh(attempt?: number, shouldApply?: () => boolean): Promise<void>;
}
