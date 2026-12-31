/**
 * Keep summary editing, destination choice, one ready history change and native recovery in the
 * session. Inline summary edits retain their exact raw body and draft through
 * reads, checks and navigation. Undo/Redo prepare, ask one footer question that names the
 * operation, and run on Enter once; clean completion stays quiet and actual problems show inline.
 * Rebase runs its ready move from the caption, with no confirmation. Squash captures
 * persistent selection once and keeps surviving intent through cancellation and actual readback.
 * The provider runtime owns processes, freshness and readback; the log controller owns rows,
 * ranges and reading position. Every callback carries its visit and preparation generation.
 */
import { holdsHistoryFiles, wasSplitRecorded } from "./commands";
import type { HistoryDestinationLookup } from "../../core/history/destinationLookup";
import type { HistoryGraphRow } from "../../core/history/types";
import {
  HistoryDestinationSearch,
  historyDestinationSearchStatus,
} from "./HistoryDestinationSearch";
import { createElement } from "react";
import type { KeyEvent } from "@opentui/core";
import type {
  ExtensionVcsHistoryCommit,
  ExtensionVcsMutationPreparation,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationRevision,
} from "../../extension-api/types";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import type { HistoryMutationRuntime } from "../history/types";
import type { LogController } from "./controller";
import {
  toHistoryMutationRevisionRef,
  type HistoryMutationFlow,
  type HistoryMutationModal,
  type HistoryMutationModalFrame,
  type HistoryMutationStartOptions,
  type HistoryMutationToggle,
} from "./mutationFlow";
import {
  HistoryOperationView,
  destinationLayout,
  squashDockLayout,
  abandonDockLayout,
  recoveryDockLayout,
  squashDockTooSmall,
  planHistoryOperationOverlay,
} from "./HistoryOperationView";

import { rebaseDockLayout } from "./RebaseInlineView";
import { isHistoryRecoveryOperation } from "./historyOperationTypes";
import type {
  HistoryOperationKind,
  HistoryOperationSnapshot,
  HistorySplitFiles,
  HistoryOperationViewFlow,
} from "./historyOperationTypes";
export type { HistoryOperationKind, HistoryOperationSnapshot } from "./historyOperationTypes";

import {
  cleanSquashResultNotice,
  cleanRebaseResultNotice,
  cleanAbandonResultNotice,
  isCleanCreationResult,
  isCleanRecoveryResult,
  cleanSplitResultNotice,
  mutationEffectKey,
  MUTATION_STALE_NOTICE,
  HISTORY_BUSY_NOTICE,
  abandonStaleRefusalText,
  inlineRebaseRefusalText,
} from "./mutationPresentation";

import { HistorySummaryView, historySummaryLayout, type SummaryAction } from "./HistorySummaryView";
import { HistoryEditorView, historyEditorLayout } from "./HistoryEditorView";
import { summaryRetryAllowed } from "./summaryResult";
import {
  createSummaryDraft,
  splitSummaryDescription,
  editSummaryDraft,
  summaryDescription,
  type SummaryEdit,
  type HistorySummaryState,
} from "./summaryEditor";

import {
  createRevisionDraft,
  toggleCreationBefore,
  creationRequest,
  type CreationDraft,
} from "./creationDraft";
import { HistoryCreationPicker, creationPickerLayout } from "./HistoryCreationPicker";
import { editResultNotice, editTargetRefusal, isCleanEditResult } from "./workingCopyEdit";
import { hasSummaryEditorRoom } from "./summaryEditorRoom";

const CHECKING_DELAY_MS = 400;
/** A held key's first repeat comes later than the next ones, up to about a second after the press. */
const FIRST_REPEAT_MS = 1000;

/** Explain why Abandon cannot target this highlighted row, or return null when it can. */
function abandonTargetRefusal(commit: ExtensionVcsHistoryCommit | null) {
  return !commit
    ? "No revision is highlighted."
    : commit.isImmutable
      ? "Cannot abandon immutable revision"
      : null;
}

/**
 * Whether a finished run is known to have left history as it was: a `no-op` or `failed` verdict
 * whose read-back succeeded and lists no operation, revision or bookmark change, on a working
 * copy that is not stale. The caller passes only runs that started; a rejected run keeps the
 * opening view without asking.
 */
function leftHistoryUnchanged(
  result: Extract<import("../../extension-api/types").ExtensionVcsMutationResult, { kind: "ran" }>,
) {
  if (result.verdict.outcome !== "no-op" && result.verdict.outcome !== "failed") return false;
  if (result.isWorkingCopyStale || result.change.kind !== "read") return false;
  const change = result.change.value;
  return !change.operations.length && !change.revisions.length && !change.bookmarks.length;
}

/** Tell whether JJ failed and did nothing but record the working copy, so the choice still stands. */
function failedWithoutEffect(result: Parameters<typeof leftHistoryUnchanged>[0]) {
  if (result.verdict.outcome !== "failed" || result.change.kind !== "read") return false;
  const { operations, bookmarks } = result.change.value;
  return (
    leftHistoryUnchanged(result) ||
    (operations.length > 0 &&
      operations.every((operation) => operation.isSnapshot) &&
      !bookmarks.length)
  );
}

/** Keep the preparation of an operation whose result still shows what was asked. */
function retainsOperationDetails(operation: HistoryOperationKind | null) {
  return operation === "rebase" || operation === "describe" || operation === "split";
}

/** Name a recovery direction in the messages its dock shows. */
function recoveryLabel(operation: "undo" | "redo") {
  return operation === "undo" ? "Undo" : "Redo";
}

/** What tells two versions of one revision apart, on a row and in a provider's facts. */
type ComparableRevision = Pick<
  ExtensionVcsHistoryCommit,
  "revisionId" | "logicalId" | "isDivergent"
>;

/** Whether the check of the summary on screen still runs or has just passed, so an Enter can wait for it. */
function isSummaryCheckPending(s: HistoryOperationSnapshot) {
  const { summary } = s;
  return (
    s.operation === "describe" &&
    ["destination", "preparing", "confirmation"].includes(s.phase) &&
    !s.reason &&
    !s.details &&
    !s.refreshFailed &&
    Boolean(summary?.draft && summary.observation) &&
    !summary?.stale &&
    !summary?.discard &&
    !summary?.reading &&
    !summary?.hidden
  );
}
/** Two Enters closer than this are one held key. Many terminals send its repeats as plain presses. */
const HELD_ENTER_MS = 500;

function removedSourceIds(
  sources: readonly { revisionId: string }[],
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
): string[] {
  return sources
    .filter((source) => before.has(source.revisionId) && !after.has(source.revisionId))
    .map((source) => source.revisionId);
}

/** Tell whether a row is the revision from before, or the one new version of it. */
function isSameRevision(now: ComparableRevision, before: ComparableRevision) {
  if (now.revisionId === before.revisionId) return true;
  // Divergent versions share a change id, so there it can't tell a new version from another one.
  return (
    now.logicalId !== undefined &&
    now.logicalId === before.logicalId &&
    !now.isDivergent &&
    !before.isDivergent
  );
}

/** Retain one operation visit even when its log surface unmounts. */
export class HistoryMutationFlowController
  implements HistoryMutationFlow, HistoryOperationViewFlow
{
  private readonly listeners = new Set<() => void>();
  private abort: AbortController | null = null;
  private work: Promise<void> | null = null;
  private pendingInput = 0;
  private deliveringInput = false;
  private queue: Promise<void> = Promise.resolve();
  private ending: Promise<void> | null = null;
  private closed = false;
  private invocation: ExtensionVcsHistoryCommit | null = null;
  private options: HistoryMutationStartOptions = {};
  private customVisit = false;
  private customModal: HistoryMutationModal | null = null;
  private closingRefusal = false;
  private visitRan = false;
  /**
   * True while history is known to be unchanged: no run, a refusal, a no-op, or a failed run
   * whose read-back shows no operation, revision or bookmark change. Only then does closing the
   * operation restore its opening view. Any other run (completed, unexpected, failed with
   * effects, unread or throwing) may have moved things and keeps the focus the refresh reports.
   */
  private historyUnchanged = true;
  /**
   * The gesture waiting for queued navigation, so a second gesture cannot slip in. Esc or Ctrl+C
   * calls `cancel`, which ends the wait at once instead of after the navigation settles.
   */
  private admission: { cancelled: boolean; cancel: () => void } | null = null;
  private readonly undisposed = new Set<string>();
  private cleanupReason = "";
  private refreshDiagnostic = "";
  /** The message for an action whose result could not be read. Shown until Close or the next action. */
  private unreadOutcome = "";
  private pendingRemovedIds: readonly string[] = [];
  /** The revision that was highlighted when Rebase opened. */
  private rebaseOpenedOn: ExtensionVcsHistoryCommit | null = null;
  /**
   * Rebase's endpoints that JJ gave a new id while the preview waited, because another command
   * recorded the working copy. Rows and captured sources keep the id they were shown with.
   */
  private readonly shownIds = new Map<string, string>();
  /** When Enter last reached the summary field, or opened it from the menu, with no other key since. */
  private lastSummaryEnter = Number.NEGATIVE_INFINITY;
  /** The row and time of the last Edit key, to tell a held key from a new press. */
  private lastEdit: { row: string | null; at: number } = {
    row: null,
    at: Number.NEGATIVE_INFINITY,
  };
  private lastAbandonEnter = Number.NEGATIVE_INFINITY;
  /** Set while an Abandon's question came again and no fresh Enter has answered it. */
  private abandonAskedAgain = false;
  private pendingSelectAfter: { revisionId: string; logicalId?: string } | null = null;
  private pendingSuccessor: Parameters<LogController["refreshAfterMutation"]>[4];
  private snapshot: HistoryOperationSnapshot;
  private readonly ownedModal: HistoryMutationModal;
  private readonly stopController: () => void;
  private squashCandidate: string | null = null;
  /**
   * The revision a highlight-chosen Abandon targets: it moves with the highlight. Null when no
   * target is captured yet or one marked revision chose it, which the highlight never moves.
   */
  private abandonCandidate: string | null = null;
  /** The check that belongs to a row the highlight has left; its answer no longer counts. */
  private leftAbandonCheck: AbortController | null = null;
  /** A highlight-chosen Abandon is still being admitted: its label follows the highlight. */
  private abandonAdmitting = false;
  private rebaseCandidate: string | null = null;
  /** The operation that is opening and hasn't read yet what it acts on. */
  private opening: symbol | null = null;
  /** Keys pressed and rows clicked since then, in order. */
  private heldInputs: (() => void)[] = [];
  /** The visit whose Find was asked for and hasn't opened yet. */
  private findOpening: symbol | null = null;
  private rebaseFrame: HistoryMutationModalFrame | null = null;
  private destinationSearch: HistoryDestinationSearch | null = null;
  private destinationAnchor: string | undefined;
  private checkingTimer: ReturnType<typeof setTimeout> | null = null;
  private summaryCheckingTimer: ReturnType<typeof setTimeout> | null = null;
  private summaryQueue = Promise.resolve();
  private summaryCloseIntent: ((openBodyHeight?: number) => void) | null = null;
  /** The stored intent is the user's own navigation: closing the editor then restores nothing. */
  private summaryCloseNavigation = false;
  private readonly summaryObservations = new Set<string>();

  constructor(
    private readonly controller: LogController,
    private readonly runtime?: HistoryMutationRuntime,
    private readonly canInteract: () => boolean = () => true,
    private readonly destinationLookup?: HistoryDestinationLookup,
  ) {
    // Moving the highlight while a finished operation's result is still docked is the user taking
    // the history back: closing that result later restores nothing. (Moving inside a choosing
    // step belongs to the operation, so Esc there still restores.)
    controller.userNavigationListener = () => {
      if (this.snapshot.phase === "result" && !this.snapshot.visit)
        this.controller.markOperationViewNavigated();
    };
    this.ownedModal = {
      presentation: "docked",
      render: (frame) =>
        this.snapshot.operation === "describe-editor"
          ? createElement(HistoryEditorView, { flow: this, frame })
          : this.snapshot.operation === "describe"
            ? createElement(HistorySummaryView, { flow: this, frame })
            : this.usesCreationDock()
              ? createElement(HistoryCreationPicker, {
                  state: this.snapshot,
                  frame,
                  actions: this.creationActions(frame),
                })
              : createElement(HistoryOperationView, { flow: this, frame }),
      rows: (frame) => {
        this.rebaseFrame = frame;
        if (
          this.hasBuiltInRebasePresentation() &&
          ["destination", "preparing", "applying", "result"].includes(this.snapshot.phase)
        )
          return rebaseDockLayout(this, frame).rows;
        return isHistoryRecoveryOperation(this.snapshot.operation)
          ? recoveryDockLayout(this, frame).rows
          : this.snapshot.operation === "describe-editor"
            ? historyEditorLayout(this, frame).rows
            : this.snapshot.operation === "describe"
              ? historySummaryLayout(this, frame).rows
              : this.usesCreationDock()
                ? creationPickerLayout(this.snapshot, frame, this.creationActions(frame)).rows
                : this.snapshot.operation === "abandon" || this.snapshot.operation === "split"
                  ? abandonDockLayout(this, frame).rows
                  : this.snapshot.operation === "squash" &&
                      ["destination", "preparing", "result"].includes(this.snapshot.phase)
                    ? squashDockLayout(this, frame).rows
                    : this.snapshot.phase === "destination" ||
                        (this.hasBuiltInRebasePresentation() && this.snapshot.phase === "preparing")
                      ? destinationLayout(this, frame).rows
                      : 1;
      },
      statusLine: (frame) =>
        this.hasBuiltInRebasePresentation()
          ? ""
          : this.snapshot.find
            ? historyDestinationSearchStatus(this.snapshot.find)
            : this.snapshot.phase === "destination"
              ? (this.destinationRefusal(this.destinationCandidate(frame.highlighted)) ??
                "Choose the destination, then preview.")
              : "",
      rowMark: (commit, frame) =>
        this.snapshot.operation === "describe" || this.snapshot.operation === "describe-editor"
          ? null
          : isHistoryRecoveryOperation(this.snapshot.operation)
            ? { tags: [], muted: false }
            : {
                tags:
                  !this.snapshot.visit &&
                  !(
                    this.snapshot.operation === "abandon" &&
                    this.snapshot.phase === "result" &&
                    !this.snapshot.result
                  )
                    ? []
                    : this.snapshot.operation === "create" && this.snapshot.creation
                      ? this.snapshot.creationEntry === "insert"
                        ? (["after", "before"] as const)
                            .filter((role) =>
                              this.snapshot.creation![role].some(
                                (ref) => ref.revisionId === commit.revisionId,
                              ),
                            )
                            .map((role) => (role === "after" ? "After" : "Before"))
                        : []
                      : [
                          ...(this.snapshot.sources.some(
                            (source) => source.revisionId === commit.revisionId,
                          ) &&
                          !(
                            this.snapshot.operation === "squash" &&
                            this.snapshot.sources.length > 1 &&
                            frame.highlighted?.revisionId === commit.revisionId
                          )
                            ? [
                                this.snapshot.operation === "abandon"
                                  ? "Abandon"
                                  : this.snapshot.operation === "squash"
                                    ? "from"
                                    : "source",
                              ]
                            : []),
                          ...(frame.highlighted?.revisionId === commit.revisionId &&
                          this.snapshot.operation !== "abandon" &&
                          (!this.snapshot.sources.some(
                            (source) => source.revisionId === commit.revisionId,
                          ) ||
                            (this.snapshot.operation === "squash" &&
                              this.snapshot.sources.length > 1))
                            ? [this.snapshot.operation === "squash" ? "into" : "destination"]
                            : []),
                        ],
                muted:
                  // Abandon picks no destination, so it refuses no row.
                  this.snapshot.operation !== "abandon" &&
                  frame.highlighted?.revisionId === commit.revisionId &&
                  this.snapshot.operation !== "create" &&
                  Boolean(this.destinationRefusal(commit)),
              },
      handleKey: (key, frame) => this.handleKey(key, frame),
    };
    this.snapshot = Object.freeze({
      phase: "idle",
      visit: null,
      attempt: 0,
      operation: null,
      checkingVisible: false,
      sources: [],
      creation: null,
      creationEntry: null,
      reviewUnresolved: false,
      placement: "onto",
      canMoveDescendants: false,
      withDescendants: false,
      moved: null,
      find: null,
      foundDestination: null,
      prepared: null,
      request: null,
      result: null,
      reason: "",
      providerText: "",
      details: false,
      resultNotice: null,
      focus: 0,
      scroll: 0,
      refreshFailed: false,
      modal: null,
    });
    this.stopController = controller.subscribe(() => {
      if (
        this.snapshot.foundDestination &&
        ["destination", "preparing"].includes(this.snapshot.phase) &&
        this.controller.getSelectedRow()?.commit.revisionId !== this.destinationAnchor
      )
        this.publish({ foundDestination: null, reason: "" });
      this.scheduleSquashPreview();
      this.scheduleRebasePreview();
      this.scheduleAbandonRetarget();
    });
  }

  /** Reuse operation ownership, queued input and cleanup quarantine when switching checkouts. */
  repositorySwitchRefusal() {
    if (this.closed || this.ending) return "The history session is shutting down.";
    if (this.admission)
      return "Finish or cancel the current history action before switching repositories.";
    if (this.undisposed.size || this.cleanupReason)
      return this.cleanupReason || "A history action is still cleaning up.";
    if (this.work || this.pendingInput || this.deliveringInput || this.snapshot.visit)
      return "Finish or cancel the current history action before switching repositories.";
    if (this.snapshot.refreshFailed) return "Refresh history before switching repositories.";
    return null;
  }

  /** Keep matching presentation within the owned built-in visit and its retained actual outcome. */
  hasBuiltInRebasePresentation() {
    return (
      !this.customVisit &&
      !this.customModal &&
      this.snapshot.operation === "rebase" &&
      ((this.snapshot.visit !== null && !["idle", "result"].includes(this.snapshot.phase)) ||
        (this.snapshot.phase === "result" && this.snapshot.rebaseResultInline === true))
    );
  }
  readonly getSnapshot = () => this.snapshot;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  /** Delay only feedback for owned preparation; retain captured Rebase targets. */
  private isPendingPreparationFeedback(s: HistoryOperationSnapshot) {
    return (
      !this.closed &&
      !this.ending &&
      (s.operation === "abandon" ||
        s.operation === "squash" ||
        s.operation === "split" ||
        (s.operation === "rebase" && !this.customVisit && !this.customModal)) &&
      (s.phase === "preparing" || (s.operation === "rebase" && s.phase === "applying")) &&
      s.visit !== null &&
      (s.operation === "abandon" ||
        s.operation === "rebase" ||
        s.operation === "split" ||
        !s.request ||
        (s.request.kind === "squash" &&
          s.request.destination.revisionId === this.controller.getSelectedRow()?.commit.revisionId))
    );
  }
  /** Publish immediately; delay only busy copy, never preparation or readiness. */
  private publish(update: Partial<HistoryOperationSnapshot>) {
    const previous = this.snapshot;
    const next = { ...previous, ...update };
    if (next.summary?.saveRequested && !isSummaryCheckPending(next))
      next.summary = { ...next.summary, saveRequested: false };
    if (next.phase === "idle" || (next.visit !== previous.visit && next.visit !== null))
      next.rebaseResultInline = false;
    if (
      next.phase === "idle" ||
      (next.visit !== previous.visit && next.visit !== null && !update.splitFiles)
    )
      next.splitFiles = null;
    const pending = this.isPendingPreparationFeedback(next);
    const samePreparation =
      previous.phase === next.phase &&
      ["preparing", "applying"].includes(next.phase) &&
      previous.visit === next.visit &&
      previous.attempt === next.attempt &&
      (["abandon", "split"].includes(next.operation ?? "") || previous.request === next.request);
    if (!pending || !samePreparation) {
      if (this.checkingTimer !== null) clearTimeout(this.checkingTimer);
      this.checkingTimer = null;
      next.checkingVisible = false;
      if (pending) {
        const { visit, attempt, request } = next;
        const timer = setTimeout(() => {
          if (this.checkingTimer !== timer) return;
          this.checkingTimer = null;
          const current = this.snapshot;
          if (
            current.visit === visit &&
            current.attempt === attempt &&
            (["abandon", "split"].includes(current.operation ?? "") ||
              current.request === request) &&
            this.isPendingPreparationFeedback(current)
          )
            this.publish({ checkingVisible: true });
        }, CHECKING_DELAY_MS);
        this.checkingTimer = timer;
      }
    }
    const summaryPending =
      !this.closed &&
      !this.ending &&
      (next.operation === "describe" || next.operation === "describe-editor") &&
      next.visit !== null &&
      (next.summary?.reading || next.phase === "preparing");
    const sameSummaryCheck =
      previous.visit === next.visit &&
      previous.attempt === next.attempt &&
      previous.phase === next.phase &&
      previous.summary?.reading === next.summary?.reading &&
      previous.summary?.draft?.text === next.summary?.draft?.text;
    if (!summaryPending || !sameSummaryCheck) {
      if (this.summaryCheckingTimer !== null) clearTimeout(this.summaryCheckingTimer);
      this.summaryCheckingTimer = null;
      next.summaryCheckingVisible = false;
      if (summaryPending) {
        const { visit, attempt, phase } = next;
        const timer = setTimeout(() => {
          if (this.summaryCheckingTimer !== timer) return;
          this.summaryCheckingTimer = null;
          if (
            this.snapshot.visit === visit &&
            this.snapshot.attempt === attempt &&
            this.snapshot.phase === phase
          )
            this.publish({ summaryCheckingVisible: true });
        }, CHECKING_DELAY_MS);
        this.summaryCheckingTimer = timer;
      }
    }
    this.snapshot = Object.freeze(next);
    // A docked result may still give the opening view back, and its keys aren't for the files.
    if (!holdsHistoryFiles(next) && (next.phase !== "idle" || update.phase === "idle"))
      this.controller.resumeFiles();
    const listeners = Array.from(this.listeners);
    for (const listener of listeners) listener();
  }
  /** Whether New's dock shows this action. Edit shares it, and private descriptor visits keep theirs. */
  private usesCreationDock(operation = this.snapshot.operation) {
    return (operation === "create" || operation === "edit") && !this.customVisit;
  }
  /** Say how to start over an action that a key press runs at once. */
  private directActionAdvice() {
    return `Close, then choose ${this.snapshot.operation === "edit" ? "Change working copy" : "New revision"} again.`;
  }
  /** Identify New on top and Edit, which the key press itself authorizes to run once prepared. */
  private isDirectAction() {
    return this.usesCreationDock() && this.snapshot.creationEntry === "direct";
  }
  /** Project this session's modal presentation without changing its identity. */
  private show(update: Partial<HistoryOperationSnapshot>) {
    const phase = update.phase ?? this.snapshot.phase;
    const operation = update.operation === undefined ? this.snapshot.operation : update.operation;
    const inlineRebase =
      operation === "rebase" &&
      !this.customVisit &&
      !this.customModal &&
      (phase !== "result" || (update.rebaseResultInline ?? this.snapshot.rebaseResultInline));
    const overlay =
      operation === "describe-editor"
        ? false
        : operation === "describe"
          ? Boolean((update.summary ?? this.snapshot.summary)?.discard)
          : !inlineRebase &&
            !isHistoryRecoveryOperation(operation) &&
            !this.usesCreationDock(operation) &&
            ((update.details ?? this.snapshot.details) ||
              (phase === "confirmation" && operation !== "abandon" && operation !== "split") ||
              (phase === "result" &&
                operation !== "squash" &&
                operation !== "abandon" &&
                operation !== "split" &&
                !(update.rebaseResultInline ?? this.snapshot.rebaseResultInline)) ||
              ((phase === "destination" || phase === "result") &&
                (update.details ?? this.snapshot.details)));
    if (operation === "describe" && (update.summary ?? this.snapshot.summary)?.hidden) {
      const result = update.result ?? this.snapshot.result;
      this.publish({
        ...update,
        modal: null,
        ...(phase === "result"
          ? {
              resultNotice:
                result?.kind === "ran"
                  ? [
                      result.verdict.headline,
                      (update.refreshFailed ?? this.snapshot.refreshFailed)
                        ? "History or cleanup needs attention. Use Refresh history to reconcile."
                        : "",
                    ]
                      .filter(Boolean)
                      .join(" ")
                  : update.reason ||
                    "Summary save needs attention. Refresh to reconcile; Esc closes.",
            }
          : {}),
      });
      return;
    }
    this.publish({
      ...(phase !== "result" ? { resultNotice: null } : {}),
      ...update,
      modal: Object.freeze({ ...this.ownedModal, presentation: overlay ? "overlay" : "docked" }),
    });
  }
  /** Serialize input after any already queued navigation, then reject stale visits. */
  private enqueue(visit: symbol, action: () => void | Promise<void>) {
    this.pendingInput += 1;
    this.queue = this.queue
      .then(async () => {
        await this.controller.settleNavigation();
        if (!this.closed && !this.ending && this.canInteract() && this.snapshot.visit === visit) {
          this.deliveringInput = true;
          try {
            await action();
          } finally {
            this.deliveringInput = false;
          }
        }
      })
      .catch((error) =>
        this.controller.setNotice(error instanceof Error ? error.message : String(error)),
      )
      .finally(() => {
        this.pendingInput -= 1;
      });
  }
  /** Keep a provider settlement available to terminal cancellation and session shutdown. */
  private track(action: () => Promise<void>) {
    const task = action();
    this.work = task;
    void task
      .finally(() => {
        if (this.work === task) {
          this.work = null;
          if (!this.closed) this.publish({});
          this.continueRequestedSave();
          this.continueSummaryClose();
        }
      })
      .catch(() => undefined);
    return task;
  }
  /** Retain failed handle cleanup and report it without an unhandled rejection or false teardown claim. */
  private async disposeHandle(handleId: string, saysFailure = true): Promise<boolean> {
    try {
      await this.runtime?.dispose(handleId);
      this.undisposed.delete(handleId);
      if (!this.undisposed.size) this.cleanupReason = "";
      return true;
    } catch (error) {
      this.undisposed.add(handleId);
      this.cleanupReason = `Could not discard ${this.isDirectAction() && this.snapshot.operation === "create" ? "the prepared creation" : "the preview"}: ${error instanceof Error ? error.message : String(error)}`;
      if (saysFailure) this.controller.setNotice(this.cleanupReason);
      return false;
    }
  }
  /** Retry only retained cleanup handles, never a command or Apply. */
  private async retryCleanup(saysFailure = true) {
    if (this.snapshot.operation === "describe" || this.snapshot.operation === "describe-editor") {
      try {
        await this.runtime?.settlePending?.();
        if (this.runtime?.hasUnsettledReads?.()) throw new Error("Native cleanup pending");
      } catch {
        this.cleanupReason = "Native description cleanup is unconfirmed.";
        this.publish({ refreshFailed: true, reason: this.cleanupReason });
        return false;
      }
      if (!(await this.disposeSummaryObservations())) return false;
    }
    const handles = Array.from(this.undisposed);
    for (const handleId of handles) await this.disposeHandle(handleId, saysFailure);
    return this.undisposed.size === 0;
  }
  /** Read the history's current notice for a dock that replaces the status line. */
  getNotice() {
    return this.controller.getSnapshot().notice;
  }
  /** Draw marks from the locked rebase sources, never another selection store. */
  indicator(revisionId: string) {
    if (
      this.snapshot.visit &&
      this.snapshot.operation === "rebase" &&
      this.snapshot.sources.some((source) => source.revisionId === revisionId)
    ) {
      return "✓";
    }
    return " ";
  }

  /**
   * Whether an operation is opening: it waits for navigation, or hasn't read yet which rows, range
   * and marks it acts on. Input that changes those must wait until it has.
   */
  isAdmitting() {
    return this.admission !== null || this.opening !== null;
  }
  /**
   * Hold a key pressed or a row clicked while an operation opens. It takes effect once the operation
   * has read what it acts on, in the order it came. When nothing opens after all, held input is
   * dropped: it was meant for the operation, and ordinary history may give it another meaning.
   */
  holdInput(deliver: () => void) {
    this.heldInputs.push(deliver);
  }
  /** Finish opening and hand over the held keys, unless one of them opens another operation. */
  private finishOpening(opened: boolean) {
    this.opening = null;
    const held = this.heldInputs.splice(0);
    if (!opened || this.closed) return;
    for (const [index, deliver] of held.entries()) {
      if (this.isAdmitting()) {
        this.heldInputs.unshift(...held.slice(index));
        return;
      }
      deliver();
    }
  }
  /**
   * Esc or Ctrl+C while an operation opens drops it with the keys held for it, and frees the
   * keyboard at once, even if the navigation it waits for never settles. False when nothing opens.
   */
  cancelAdmission() {
    this.forgetEditKey();
    const admission = this.admission;
    if (!admission) {
      const visit = this.opening && this.snapshot.visit;
      if (!visit) return false;
      this.finishOpening(false);
      void this.cancelVisit(visit);
      return true;
    }
    this.finishOpening(false);
    admission.cancelled = true;
    this.admission = null;
    admission.cancel();
    return true;
  }
  /** Prepare one exact Split source without opening source or destination selection. */
  beginSplit(): Promise<boolean> {
    return this.beginSources("split");
  }
  /** Split the files chosen in the file list. `listKey` is what opens the list, for the hint. */
  beginSplitFiles(listKey?: string): Promise<boolean> {
    return this.beginSources("split", "insert", { listKey });
  }
  /**
   * Take the files a Split is about, or say why there are none. The list has to be on screen, so
   * that nobody splits files they can't see marked. Ask right before the action opens.
   */
  private chooseSplitFiles(listKey: string | undefined): HistorySplitFiles | string {
    if (!this.controller.canListFiles()) return "This history can't split by files.";
    const chosen = this.controller.getFileSelection();
    if (!this.controller.hasFileList() || chosen.kind === "none")
      return `Choose files first: ${listKey ? `press ${listKey} twice` : "open the file list"}.`;
    if (chosen.kind === "checking") return "The files are still being read. Try again.";
    if (chosen.kind === "failed") return "Could not read the files.";
    const files = (
      chosen.files.length ? chosen.files : chosen.highlightedFile ? [chosen.highlightedFile] : []
    ).map(({ path, previousPath, changeType }) =>
      Object.freeze({
        path,
        ...(previousPath === undefined ? {} : { previousPath }),
        ...(changeType === "deleted" ? { isDeleted: true } : {}),
      }),
    );
    const [first, ...rest] = files;
    if (!first) return "This revision doesn't change that file.";
    const count = chosen.files.length;
    return Object.freeze({
      revisionId: chosen.commit.revisionId,
      files: Object.freeze([first, ...rest] as const),
      sentence: `${
        count === 0
          ? `${first.path} stays`
          : count === 1
            ? "1 selected file stays"
            : `${count} selected files stay`
      } in the original revision.`,
    });
  }
  /**
   * Prepare recovery and stop at its question, or capture creation, Rebase, Abandon, Split or
   * Squash. Keys pressed meanwhile are held until the operation has read what it acts on.
   */
  async beginSources(
    operation: HistoryOperationKind,
    creationEntry: "direct" | "insert" = "insert",
    byFiles?: { listKey?: string },
  ): Promise<boolean> {
    if (this.opening) return false;
    // A second operation key that only gets the busy notice must not take over the held keys.
    if (!this.canOpen()) return this.openSources(operation, creationEntry, byFiles);
    const opening = Symbol(operation);
    this.opening = opening;
    let opened = false;
    try {
      opened = await this.openSources(operation, creationEntry, byFiles);
      return opened;
    } finally {
      if (this.opening === opening) this.finishOpening(opened);
    }
  }
  /** Whether a new operation may open now, or only gets the busy notice. */
  private canOpen() {
    return (
      this.canInteract() &&
      !this.closed &&
      !this.ending &&
      !this.admission &&
      !this.snapshot.visit &&
      !this.work &&
      !this.snapshot.refreshFailed &&
      !this.undisposed.size
    );
  }
  /**
   * Tell whether an operation still acts on the revision its key was pressed on, or on the new
   * version of it. A refresh by hand moves the highlight elsewhere when that revision is gone.
   */
  private stillOnRevision(before: ExtensionVcsHistoryCommit | null, usesMarks = true) {
    const { marks, rows } = this.controller.getSnapshot();
    if (usesMarks && marks.length) return true;
    const now = this.controller.getSelectedRow()?.commit;
    if (!now || !before) return !now && !rows.length;
    return isSameRevision(now, before);
  }
  /** Whether a review range is shown, or being made by a Shift key that still loads its rows. */
  private hasRange() {
    const { rangeWaiting, selectionAnchor, visualSelectionActive } = this.controller.getSnapshot();
    return selectionAnchor !== null || visualSelectionActive || Boolean(rangeWaiting);
  }
  /** Read the highlighted revision, and every row of the review range if there is one. */
  private readSelection() {
    return {
      highlighted: this.controller.getSelectedRow()?.commit ?? null,
      range: this.hasRange() ? this.controller.getSelectedRows() : [],
    };
  }
  /** Tell whether the review range still holds the revisions it held at the key, and no others. */
  private stillOnRange(before: readonly HistoryGraphRow[]) {
    const now = this.controller.getSelectedRows();
    return (
      now.length === before.length &&
      now.every((row, index) => isSameRevision(row.commit, before[index]!.commit))
    );
  }
  /** Open one operation for `beginSources`, which holds the keyboard around it. */
  private async openSources(
    operation: HistoryOperationKind,
    creationEntry: "direct" | "insert",
    byFiles?: { listKey?: string },
  ): Promise<boolean> {
    if (!this.canInteract()) return false;
    if (
      this.requestSummaryClose(() => {
        void this.beginSources(operation, creationEntry, byFiles);
      })
    )
      return false;
    if (!this.canOpen()) {
      this.controller.setNotice(
        this.cleanupReason ||
          (this.snapshot.refreshFailed
            ? "History is out of date. Use Refresh history before starting another action."
            : HISTORY_BUSY_NOTICE),
      );
      return false;
    }
    const isDescriptionOperation = operation === "describe" || operation === "describe-editor";
    const usesMarks =
      !isDescriptionOperation &&
      operation !== "edit" &&
      !byFiles &&
      !isHistoryRecoveryOperation(operation);
    const pendingMarksAtKey = usesMarks && Boolean(this.controller.getSnapshot().pendingMarkEdits);
    const refreshesAtKey = this.controller.acceptedRefreshes();
    const markFailuresAtKey = this.controller.failedMarkEdits();
    let rangeBeforeRefresh = false;
    let rangeChanged = false;
    // The opening view is the ordinary one: queued navigation has settled and no result dock
    // still covers the list. These operations read the rows and marks, so they also wait out a
    // refresh, which leaves the rows alone once it sees that an operation is opening.
    const resultOpen = this.snapshot.phase === "result" && !this.snapshot.visit;
    const waitsForRefresh =
      (operation === "squash" ||
        operation === "rebase" ||
        operation === "create" ||
        operation === "edit" ||
        byFiles !== undefined ||
        isDescriptionOperation) &&
      this.controller.isRefreshing();
    if (
      this.controller.hasPendingNavigation() ||
      resultOpen ||
      waitsForRefresh ||
      (pendingMarksAtKey && this.controller.isRefreshing())
    ) {
      // What the key was pressed on, or what a jump still on its way lands on.
      let pressedOn = this.controller.hasPendingNavigation() ? null : this.readSelection();
      const hadRange = this.hasRange();
      const admission = { cancelled: false, cancel: () => {} };
      const cancelled = new Promise<void>((resolve) => (admission.cancel = resolve));
      this.admission = admission;
      try {
        await Promise.race([this.controller.settleNavigation(), cancelled]);
        // Rows that changed before the jump landed can't tell which revisions it was meant for.
        if (this.controller.acceptedRefreshes() === refreshesAtKey)
          pressedOn ??= this.readSelection();
        rangeBeforeRefresh = pressedOn ? pressedOn.range.length > 0 : hadRange;
        if ((waitsForRefresh || pendingMarksAtKey) && !admission.cancelled) {
          if (waitsForRefresh) await Promise.race([this.controller.settleRefresh(), cancelled]);
          // Marks still being set decide whether the highlight counts at all.
          if (!admission.cancelled)
            await Promise.race([this.controller.settleRevisionSelection(), cancelled]);
        }
        if (!admission.cancelled && resultOpen) {
          // The operation key moves on from the open result: it is the user's own navigation, so
          // the result's opening view is dropped rather than restored over whatever they did since.
          this.controller.endOperationView();
          this.closeResult();
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      } finally {
        if (this.admission === admission) this.admission = null;
      }
      if (admission.cancelled) return false;
      if (!this.canInteract() || this.closed || this.ending || this.snapshot.visit || this.work)
        return false;
      const highlighted = pressedOn?.highlighted ?? null;
      rangeChanged =
        operation === "rebase" &&
        (pressedOn ? pressedOn.range.length > 1 && !this.stillOnRange(pressedOn.range) : hadRange);
      const marksShifted =
        pendingMarksAtKey &&
        (this.controller.acceptedRefreshes() !== refreshesAtKey ||
          this.controller.failedMarkEdits() !== markFailuresAtKey);
      if (
        !(isDescriptionOperation && rangeBeforeRefresh) &&
        (marksShifted ||
          (waitsForRefresh && !rangeChanged && !this.stillOnRevision(highlighted, usesMarks)))
      ) {
        const refreshed = this.controller.acceptedRefreshes() !== refreshesAtKey;
        const highlightChanged =
          (waitsForRefresh || refreshed) && !this.stillOnRevision(highlighted, false);
        this.controller.setNotice(
          highlightChanged
            ? "The highlighted revision changed while history refreshed. Choose a revision, then try again."
            : marksShifted && refreshed
              ? "History refreshed while the selection was changing. Check it, then try again."
              : "Revision changed; selection unchanged.",
        );
        // The rest of a held key must not edit the row that the highlight moved to.
        if (operation === "edit") this.isHeldEdit(this.controller.getSelectedRow()?.commit ?? null);
        return false;
      }
    }
    // A jump has landed by now, and later keys are held. Keep its row even if a refresh changes the
    // rows before the edit opens.
    const stateAtGesture = this.controller.getSnapshot();
    const rangeAtGesture =
      rangeBeforeRefresh ||
      stateAtGesture.selectionAnchor !== null ||
      stateAtGesture.visualSelectionActive;
    const hadNoRows = stateAtGesture.rows.length === 0;
    const resolveDescriptionTarget = isDescriptionOperation
      ? this.controller.captureRevisionTarget(hadNoRows ? { revisionId: null } : undefined)
      : null;
    // Keys and clicks are held until here, so the highlight is still the row at the key press, the
    // row a jump landed on, or the new version that a refresh brought, checked above.
    const live = operation === "edit" ? (this.controller.getSelectedRow()?.commit ?? null) : null;
    const target = live && Object.freeze({ ...live });
    if (operation === "edit") {
      this.isHeldEdit(target);
      const refusal = editTargetRefusal(target);
      if (refusal) {
        this.controller.setNotice(refusal);
        return false;
      }
    }
    const splitFiles = byFiles ? this.chooseSplitFiles(byFiles.listKey) : null;
    if (typeof splitFiles === "string") {
      this.controller.setNotice(splitFiles);
      return false;
    }
    this.controller.beginOperationView();
    this.invocation = null;
    this.historyUnchanged = true;
    const visit = Symbol(operation);
    this.visitRan = false;
    this.unreadOutcome = "";
    this.options = {};
    this.customVisit = false;
    this.customModal = null;
    this.closingRefusal = false;
    const attempt = this.snapshot.attempt + 1;
    const abort = new AbortController();
    this.abort = abort;
    this.show({
      phase: "preparing",
      visit,
      attempt,
      operation,
      summary:
        operation === "describe"
          ? {
              draft: null,
              observation: null,
              reading: true,
              stale: false,
              discard: false,
              hidden: false,
            }
          : null,
      prepared: null,
      result: null,
      request: null,
      sources: [],
      splitFiles,
      creation: null,
      creationEntry:
        operation === "create" ? creationEntry : operation === "edit" ? "direct" : null,
      reviewUnresolved: false,
      reason: "",
      providerText: "",
      details: false,
      focus: 0,
      scroll: 0,
      placement: "onto",
      canMoveDescendants: false,
      withDescendants: false,
      moved: null,
      find: null,
      foundDestination: null,
      selectionNotice: "",
    });
    let entered = false;
    // The key press that opened the action also runs it, once it is prepared.
    let runsAtOnce = false;
    this.abandonCandidate = null;
    this.abandonAskedAgain = false;
    this.abandonAdmitting = false;
    // The full editor and recovery take their target before any wait, and own their keys from here.
    // The inline summary opens when its text is read, so what's typed after `i` waits for the field.
    if (operation === "describe-editor" || isHistoryRecoveryOperation(operation))
      this.finishOpening(true);
    let abandonFromHighlight = false;
    await this.track(async () => {
      try {
        await this.controller.settleNavigation();
        if (!isHistoryRecoveryOperation(operation)) await this.controller.settleRevisionSelection();
        if (!this.canInteract() || !this.isCurrent(visit, attempt)) return;
        this.invocation = this.controller.getSelectedRow()?.commit ?? null;
        if (operation === "abandon" && this.controller.getSnapshot().marks.length) {
          const state = this.controller.getSnapshot();
          const mark = state.marks[0];
          const checkingId =
            state.markStatus === "checking" && state.marks.length === 1
              ? mark?.kind === "resolved"
                ? mark.revisionId
                : mark?.mark.revisionId
              : undefined;
          const marked =
            state.marks.length === 1 && mark?.kind === "resolved"
              ? state.rows.find((row) => row.commit.revisionId === mark.revisionId)?.commit
              : null;
          if (marked) this.publish({ sources: [Object.freeze({ ...marked })] });
          await this.waitForAbandonSelection(abort.signal);
          if (!this.isCurrent(visit, attempt)) return;
          const validated = this.controller.getOperationTargets();
          if (
            checkingId &&
            validated.kind === "ready" &&
            (validated.revisionIds.length !== 1 || validated.revisionIds[0] !== checkingId)
          ) {
            this.reopen(
              "The captured revision changed while history was refreshing. Review history, then try again.",
            );
            return;
          }
        }
        if (!this.isCurrent(visit, attempt)) return;
        let captured: readonly ExtensionVcsHistoryCommit[] = [];
        if (isDescriptionOperation) {
          const state = this.controller.getSnapshot();
          const selected = resolveDescriptionTarget!();
          const refusal =
            rangeAtGesture || state.selectionAnchor !== null || state.visualSelectionActive
              ? "Leave the review range to edit a description."
              : hadNoRows
                ? "No revision is highlighted."
                : null;
          if (refusal || !selected || selected.isImmutable) {
            this.finish(visit);
            this.show({
              phase: "result",
              reason:
                refusal ||
                (selected?.isImmutable
                  ? "This revision is immutable."
                  : "The highlighted revision is unavailable."),
              result: null,
              ...(operation === "describe"
                ? { summary: { ...this.snapshot.summary!, reading: false } }
                : {}),
            });
            return;
          }
          this.invocation = Object.freeze({ ...selected });
          captured = [this.invocation];
          this.publish({ sources: captured });
        }
        if (operation === "rebase") {
          const targets = this.controller.getOperationTargets();
          const state = this.controller.getSnapshot();
          const range = this.controller.getSelection();
          const hasRange =
            (state.selectionAnchor !== null || state.visualSelectionActive) &&
            range !== undefined &&
            range.count > 1;
          let refusal: string | null = null;
          if (targets.kind === "blocked") {
            refusal =
              targets.reason === "refresh-failed"
                ? "History refresh failed. Refresh before using this selection."
                : "Review unresolved selections or clear them before Rebase.";
          } else if (rangeChanged) {
            refusal =
              "The selected range changed while history refreshed. Check your selection, then try again.";
          } else if (hasRange && state.marks.length > 0) {
            refusal = "Clear the marks with M or the range with Esc first.";
          } else if (targets.kind === "empty") {
            refusal = "No revision is highlighted.";
          }
          if (refusal || targets.kind !== "ready") {
            this.finish(visit);
            this.show({
              phase: "result",
              reason: refusal ?? "No revision is selected.",
              result: null,
            });
            return;
          }
          // A range takes every row between its ends. Either way the topmost comes first.
          const commits = hasRange
            ? this.controller.getSelectedRows().map((row) => row.commit)
            : state.rows
                .map((row) => row.commit)
                .filter((commit) => targets.revisionIds.includes(commit.revisionId));
          const immutable = commits.find((commit) => commit.isImmutable);
          const isMissing = !hasRange && commits.length !== targets.revisionIds.length;
          if (!commits.length || isMissing || immutable) {
            this.finish(visit);
            this.show({
              phase: "result",
              reason: !immutable
                ? "The selected source is unavailable or immutable."
                : commits.length === 1
                  ? "This revision is immutable."
                  : `Revision ${sanitizeTerminalLine(immutable.displayId)} is immutable. Nothing was moved.`,
              result: null,
            });
            return;
          }
          captured = Object.freeze(commits.map((commit) => Object.freeze({ ...commit })));
          this.rebaseOpenedOn = this.controller.getSelectedRow()?.commit ?? null;
          this.shownIds.clear();
          // The rows say what moves from here on. Esc gives the range back with the view.
          if (hasRange) this.controller.releaseRange();
        }
        if (
          operation === "squash" ||
          operation === "abandon" ||
          operation === "create" ||
          operation === "split"
        ) {
          // The files say which revision it is, whatever else is marked. A review range steps back,
          // and Esc returns it.
          if (splitFiles) this.controller.releaseRange();
          const targets = splitFiles
            ? ({
                kind: "ready",
                source: "highlight",
                revisionIds: [splitFiles.revisionId],
              } as const)
            : this.controller.getOperationTargets();
          const range = this.controller.getSnapshot();
          const refusal =
            targets.kind === "blocked"
              ? targets.reason === "checking"
                ? "Refreshing history… Selection is still checking."
                : targets.reason === "refresh-failed"
                  ? "History refresh failed. Refresh before using this selection."
                  : operation === "abandon"
                    ? "The marked revision couldn’t be resolved."
                    : `Review unresolved selections or clear them before ${operation === "create" ? "creating a revision" : operation === "split" ? "Split" : "Squash"}.`
              : targets.kind === "empty"
                ? operation === "abandon"
                  ? "No revisions to abandon in this view."
                  : "No revision is highlighted."
                : !splitFiles &&
                    targets.source === "highlight" &&
                    (rangeBeforeRefresh ||
                      range.selectionAnchor !== null ||
                      range.visualSelectionActive)
                  ? "A review range is not an operation source. Clear the review range first."
                  : operation === "abandon" && targets.revisionIds.length !== 1
                    ? `This action takes one revision. ${targets.revisionIds.length} are marked.`
                    : null;
          const transitionRefusal =
            operation === "split" && (range.stagingGraph || range.sourceTransitionPending)
              ? "History is changing. Wait for it to finish before Split."
              : null;
          const arityRefusal =
            operation === "split" && targets.kind === "ready" && targets.revisionIds.length !== 1
              ? "Split needs exactly one revision. Select one revision or clear the selection."
              : null;
          if (refusal || transitionRefusal || arityRefusal || targets.kind !== "ready") {
            this.finish(visit);
            this.show({
              phase: "result",
              reason: refusal ?? transitionRefusal ?? arityRefusal ?? "No revision is selected.",
              reviewUnresolved:
                operation === "abandon" &&
                targets.kind === "blocked" &&
                targets.reason === "unresolved",
              result: null,
            });
            return;
          }
          const rows = this.controller.getSnapshot().rows;
          const commits = targets.revisionIds.map(
            (id) => rows.find((row) => row.commit.revisionId === id)?.commit,
          );
          abandonFromHighlight = operation === "abandon" && targets.source === "highlight";
          this.abandonAdmitting = abandonFromHighlight;
          if (
            (operation === "abandon" || operation === "split") &&
            commits.length === 1 &&
            commits[0]
          )
            this.publish({ sources: [Object.freeze({ ...commits[0] })] });
          if (operation === "split" && commits[0]) {
            this.highlight(commits[0]);
            // Split's caption doesn't name its revision, so the row itself has to be in view.
            this.controller.rejoinSelection();
          }
          if (
            !commits.length ||
            commits.some((commit) => !commit || (operation !== "create" && commit.isImmutable))
          ) {
            this.finish(visit);
            this.show({
              phase: "result",
              reason:
                operation === "abandon" && commits.some((commit) => commit?.isImmutable)
                  ? "Cannot abandon immutable revision"
                  : operation === "split" && commits[0]?.isImmutable
                    ? "Cannot split immutable revision"
                    : "A selected source is unavailable or immutable.",
              result: null,
            });
            return;
          }
          captured = Object.freeze(commits.map((commit) => Object.freeze({ ...commit! })));
        }
        const available = await this.runtime?.availability(abort.signal);
        if (!this.isCurrent(visit, attempt)) return;
        if (
          !available ||
          available.kind === "unsupported" ||
          !available.kinds.includes(operation)
        ) {
          this.finish(visit);
          this.show({
            phase: "result",
            ...(operation === "describe"
              ? { summary: { ...this.snapshot.summary!, reading: false } }
              : {}),
            reason:
              operation === "describe-editor"
                ? "Full-description editing is unavailable for this JJ setup."
                : available?.kind === "unsupported"
                  ? available.reason
                  : "This provider does not offer this action.",
            result: null,
          });
          return;
        }
        if (operation === "describe-editor") {
          const source = captured[0]!;
          if (
            !source.logicalId ||
            !this.runtime?.descriptions ||
            !available.kinds.includes("undo")
          ) {
            this.reopen("This provider does not offer full description editing with native Undo.");
            return;
          }
          const read = await this.runtime.descriptions.read(
            toHistoryMutationRevisionRef(source),
            abort.signal,
          );
          if (read.kind === "read") this.summaryObservations.add(read.observation.observationId);
          if (!this.isCurrent(visit, attempt)) {
            if (read.kind === "read")
              await this.disposeSummaryObservation(read.observation.observationId);
            return;
          }
          if (
            read.kind !== "read" ||
            read.observation.revision.revisionId !== source.revisionId ||
            read.observation.revision.logicalId !== source.logicalId
          ) {
            this.reopen(
              read.kind === "read"
                ? "Revision changed. Try again."
                : read.kind === "cancelled"
                  ? "Edit cancelled."
                  : read.kind === "unsupported"
                    ? "Full-description editing is unavailable for this JJ setup."
                    : read.reason,
            );
            return;
          }
          const request: ExtensionVcsMutationRequest = {
            kind: "describe-editor",
            source: toHistoryMutationRevisionRef(source),
            originalObservationId: read.observation.observationId,
          };
          const preparation = await this.runtime.prepare(request, abort.signal);
          if (!this.isCurrent(visit, attempt)) {
            if (preparation.kind === "ready")
              await this.disposeHandle(preparation.prepared.handleId);
            return;
          }
          if (preparation.kind !== "ready") {
            this.reopen(
              preparation.kind === "refused"
                ? preparation.code === "description-profile-unsupported"
                  ? "Full-description editing is unavailable for this JJ setup."
                  : preparation.reason
                : "Edit cancelled.",
            );
            return;
          }
          this.publish({ request, prepared: preparation.prepared });
          entered = runsAtOnce = true;
          return;
        }
        if (operation === "describe") {
          const source = this.invocation;
          if (
            !source ||
            source.isImmutable ||
            !source.logicalId ||
            !this.runtime?.descriptions ||
            !available.kinds.includes("undo")
          ) {
            this.publish({
              sources: source ? [source] : [],
              summary: { ...this.snapshot.summary!, reading: false },
            });
            this.reopen(
              !source
                ? "No revision is highlighted."
                : source.isImmutable
                  ? "This revision is immutable."
                  : "This provider does not offer exact summary editing with native Undo.",
            );
            return;
          }
          this.publish({
            sources: [Object.freeze({ ...source })],
            summary: {
              ...this.snapshot.summary!,
              ...(source.isDivergent ? { exactRetry: true } : {}),
            },
          });
          await this.readSummary(
            visit,
            attempt,
            toHistoryMutationRevisionRef(source),
            abort.signal,
          );
          entered = this.snapshot.visit === visit && Boolean(this.snapshot.summary?.draft);
          return;
        }
        if (isHistoryRecoveryOperation(operation)) {
          const request: ExtensionVcsMutationRequest = { kind: operation };
          this.invocation = null;
          this.publish({ request });
          await this.acceptPreparation(
            visit,
            attempt,
            await this.runtime!.prepare(request, abort.signal),
          );
          entered = this.isCurrent(visit, attempt) && this.snapshot.phase === "confirmation";
          return;
        }
        if (operation === "create") {
          this.show({
            phase: "creation",
            creation: {
              ...createRevisionDraft(captured.map(toHistoryMutationRevisionRef)),
              mode: creationEntry === "direct" ? "on-top" : "between",
            },
            reason: "",
          });
          entered = true;
          return;
        }
        if (operation === "edit" && target) {
          const request: ExtensionVcsMutationRequest = {
            kind: "edit",
            source: toHistoryMutationRevisionRef(target),
          };
          this.publish({ request });
          const preparation = await this.runtime!.prepare(request, abort.signal);
          await this.acceptPreparation(visit, attempt, preparation);
          entered = runsAtOnce =
            this.isCurrent(visit, attempt) && this.snapshot.phase === "confirmation";
          return;
        }
        if (operation === "split") {
          if (splitFiles && !available.splitScopes?.includes("files")) {
            this.reopen("This history can't split by files.");
            return;
          }
          this.show({ sources: captured });
          entered = true;
          return;
        }
        if (operation === "squash") {
          this.squashCandidate = null;
          this.show({ phase: "destination", sources: captured, reason: "" });
          entered = true;
          this.scheduleSquashPreview();
          return;
        }
        if (operation === "abandon") {
          this.abandonAdmitting = false;
          let target = captured[0]!;
          if (abandonFromHighlight) {
            // The highlight may have moved while admission waited: prepare the row it is on now,
            // never the row it left.
            const live = this.controller.getSelectedRow()?.commit ?? null;
            this.abandonCandidate = live?.revisionId ?? "";
            const refusal = abandonTargetRefusal(live);
            if (refusal) {
              this.show({
                phase: "confirmation",
                prepared: null,
                request: null,
                sources: [],
                reason: refusal,
                providerText: "",
              });
              entered = true;
              return;
            }
            target = Object.freeze({ ...live! });
          }
          const request: ExtensionVcsMutationRequest = {
            kind: "abandon",
            sources: [toHistoryMutationRevisionRef(target)],
          };
          this.options = {};
          this.publish({ sources: [target], request });
          // The target is read. From here it follows the highlight, so keys count again.
          this.finishOpening(true);
          if (abort.signal.aborted) {
            // A held arrow has moved the target on already, and that row is checked instead.
            entered = this.isCurrent(visit, attempt);
            return;
          }
          await this.acceptPreparation(
            visit,
            attempt,
            await this.runtime!.prepare(request, abort.signal),
          );
          entered =
            this.isCurrent(visit, attempt) &&
            ["preparing", "confirmation"].includes(this.snapshot.phase);
          return;
        }
        if (operation === "rebase") {
          const targets = this.controller.getOperationTargets();
          if (captured.length > 1 || (targets.kind === "ready" && targets.source === "marks")) {
            this.controller.highlightLoadedRevision(captured[0]!.revisionId);
          }
          this.rebaseCandidate = null;
          // The visit began with Onto. A placement key pressed since then counts.
          this.show({
            phase: "destination",
            sources: captured,
            reason: "",
            canMoveDescendants: available.rebaseScopes?.includes("descendants") ?? false,
          });
          entered = true;
          this.scheduleRebasePreview();
          return;
        }
      } catch (error) {
        if (operation === "abandon" && this.isLeftAbandonCheck()) {
          entered = this.isCurrent(visit, attempt);
          return;
        }
        if (this.isCurrent(visit, attempt)) {
          this.finish(visit);
          this.show({
            phase: "result",
            reason: String(error),
            result: null,
            ...(operation === "describe"
              ? { summary: { ...this.snapshot.summary!, reading: false } }
              : {}),
          });
        }
      }
    });
    if (entered && operation === "create") this.scheduleCreationPreview();
    if (runsAtOnce && this.isCurrent(visit, attempt)) this.apply(visit, attempt);
    // Preparation owns a new tracked settlement only after entry releases its work guard.
    if (operation === "split" && entered && this.isCurrent(visit, attempt))
      this.start({
        kind: "split",
        source: toHistoryMutationRevisionRef(this.snapshot.sources[0]!),
        ...(splitFiles ? { files: splitFiles.files } : {}),
      });
    return entered;
  }
  /** Join in-flight mark validation without replacing the user's intent or leaving an unbounded wait. */
  private waitForAbandonSelection(signal: AbortSignal): Promise<void> {
    if (this.controller.getSnapshot().markStatus !== "checking") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = (reason?: string) => {
        stop();
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        if (reason) reject(new Error(reason));
        else resolve();
      };
      const cancel = () => finish("Preparation was cancelled.");
      const stop = this.controller.subscribe(() => {
        if (this.controller.getSnapshot().markStatus !== "checking") finish();
      });
      const timer = setTimeout(
        () =>
          finish("Reading the marked selection took too long. Refresh history, then try again."),
        30_000,
      );
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      else if (this.controller.getSnapshot().markStatus !== "checking") finish();
    });
  }
  /** Create once from captured parents; the original invocation replaces a second ready action. */
  async createRevision() {
    return this.beginSources("create", "direct");
  }
  /**
   * Make the highlighted revision the working copy at once. The row at the key press is the one
   * that counts, whatever is marked and wherever the highlight goes while the action waits. The
   * rest of a held key does nothing: it would run again, or talk over what the first press said.
   */
  async editRevision() {
    // A row that is still loading has no revision yet: the action resolves it once it has.
    if (!this.controller.hasPendingNavigation()) {
      const commit = this.controller.getSelectedRow()?.commit ?? null;
      if (this.isHeldEdit(commit)) return false;
      // A refresh may be about to change the answer, and an open result hides the notice. The action
      // asks again once those are out of the way.
      const asksNow =
        this.canOpen() && !this.controller.isRefreshing() && this.snapshot.phase !== "result";
      const refusal = asksNow ? editTargetRefusal(commit) : null;
      if (refusal) {
        this.controller.setNotice(refusal);
        return false;
      }
    }
    return this.beginSources("edit", "direct");
  }
  /** Take the next Edit key as a new press, also on the same row. */
  private forgetEditKey() {
    this.lastEdit = { row: null, at: Number.NEGATIVE_INFINITY };
  }
  /** Note an Edit of this row, and say whether it's the rest of a key held on the same one. */
  private isHeldEdit(commit: ExtensionVcsHistoryCommit | null) {
    // The shown ID stays through JJ's own rewrites and tells divergent versions apart.
    const row = commit?.displayId ?? null;
    const now = performance.now();
    const isHeld = this.lastEdit.row === row && now - this.lastEdit.at < FIRST_REPEAT_MS;
    this.lastEdit = { row, at: now };
    return isHeld;
  }
  /** Open editable insertion boundaries through the shared retained lifecycle. */
  async beginCreation() {
    return this.beginSources("create");
  }
  /** Enable only the current prepared creation after provider work and cleanup settle. */
  private creationReady() {
    const s = this.snapshot;
    return (
      this.usesCreationDock() &&
      s.phase === "confirmation" &&
      s.prepared?.request.kind === "create" &&
      !this.work &&
      !this.ending &&
      !this.closed &&
      !s.refreshFailed &&
      !this.undisposed.size
    );
  }
  /** Prepare the latest unchanged draft after earlier work has settled, keeping `reason` readable. */
  private scheduleCreationPreview(reason = "") {
    const s = this.snapshot;
    if (!s.visit || !s.creation || !creationRequest(s.creation)) return;
    this.enqueue(s.visit, async () => {
      await this.work;
      if (
        !this.isCurrent(s.visit!, s.attempt) ||
        this.snapshot.phase !== "creation" ||
        this.snapshot.creation !== s.creation
      )
        return;
      const request = creationRequest(s.creation!);
      if (!request) return;
      this.start(request);
      if (reason) this.publish({ reason });
      if (s.creationEntry === "direct") {
        const attempt = this.snapshot.attempt;
        const work = this.work;

        // Observe settlement outside the input queue so cancellation can still abort pending work.
        void work
          ?.then(() => {
            this.enqueue(s.visit!, () => {
              if (
                this.isCurrent(s.visit!, attempt) &&
                this.isDirectAction() &&
                this.creationReady()
              )
                this.apply(s.visit!, attempt);
            });
          })
          .catch(() => undefined);
      }
    });
  }
  /** Use the rendered layout budget for mouse and keyboard admission at the current size. */
  private creationTooSmall(frame: HistoryMutationModalFrame) {
    const s = this.snapshot;
    return creationPickerLayout(s, frame, this.creationActions(frame)).tooSmall;
  }
  /** Bind Before selection to its draft and execution to its exact prepared generation. */
  creationActions(frame: HistoryMutationModalFrame, fromKeyboard = false) {
    const s = this.snapshot;
    const visit = s.visit!;
    return {
      ready: s.creationEntry === "insert" && this.creationReady(),
      selectBefore: () => {
        const resolveTarget = this.controller.captureRevisionTarget();
        this.editCreation(visit, fromKeyboard ? undefined : s.creation, (draft) => {
          if (this.creationTooSmall(frame))
            return { draft, reason: "Enlarge the terminal to choose targets." };
          const commit = resolveTarget();
          if (!commit) return { draft, reason: "No revision is highlighted." };
          return toggleCreationBefore(draft, toHistoryMutationRevisionRef(commit));
        });
      },
      create: () => {
        // Busy Enter is consumed here, never queued until a future preparation becomes ready.
        if (s.creationEntry !== "insert" || !this.creationReady() || this.creationTooSmall(frame))
          return;
        this.enqueue(visit, () => {
          if (
            this.snapshot.attempt === s.attempt &&
            this.creationReady() &&
            !this.creationTooSmall(frame)
          )
            this.apply(visit, s.attempt);
        });
      },
      cancel: () => {
        if (s.phase === "result") {
          this.forgetEditKey();
          this.closeResult(s.attempt);
        } else void this.cancelVisit(visit, s.attempt);
      },
      retry: () => {
        void this.retryRefresh(s.attempt);
      },
      scroll: (top: number) => this.updateView({ scroll: top }, s),
    };
  }
  /** Invalidate edited targets before waiting, then dispose obsolete preparation and prepare again. */
  private editCreation(
    visit: symbol,
    capturedDraft: CreationDraft | null | undefined,
    edit: (draft: CreationDraft) => { draft: CreationDraft; reason: string },
  ) {
    this.enqueue(visit, async () => {
      const current = this.snapshot;
      // Keyboard edits are ordered visit input; mounted pointer callbacks retain their draft identity.
      const draft = capturedDraft === undefined ? current.creation : capturedDraft;
      if (
        current.creationEntry !== "insert" ||
        !draft ||
        current.creation !== draft ||
        !["creation", "preparing", "confirmation"].includes(current.phase)
      )
        return;
      const result = edit(draft);
      if (JSON.stringify(result.draft) === JSON.stringify(draft)) {
        this.publish({ reason: result.reason });
        return;
      }
      const prepared = current.prepared;
      const attempt = current.attempt + 1;
      this.abort?.abort();
      this.show({
        phase: "creation",
        attempt,
        creation: result.draft,
        prepared: null,
        request: null,
        reason: result.reason,
        providerText: "",
        scroll: 0,
      });
      await this.work;
      if (prepared && !(await this.disposeHandle(prepared.handleId))) {
        if (this.isCurrent(visit, attempt))
          this.publish({ reason: this.cleanupReason, refreshFailed: true });
        return;
      }
      if (this.isCurrent(visit, attempt)) {
        if (this.undisposed.size) this.publish({ reason: this.cleanupReason, refreshFailed: true });
        else this.scheduleCreationPreview();
      }
    });
  }
  /** Enable Squash only for the prepared exact candidate currently highlighted in history. */
  squashDestinationReady(): boolean {
    const s = this.snapshot;
    const current = this.controller.getSelectedRow()?.commit;
    return (
      s.operation === "squash" &&
      s.phase === "destination" &&
      !this.work &&
      !this.ending &&
      !this.closed &&
      Boolean(s.prepared) &&
      s.prepared?.request.kind === "squash" &&
      s.prepared.request.destination.revisionId === current?.revisionId &&
      !this.destinationRefusal(current ?? null)
    );
  }
  /** Prepare content effects as the candidate changes, disposing every obsolete ready handle. */
  private scheduleSquashPreview(force = false) {
    const s = this.snapshot;
    if (
      !s.visit ||
      s.sources.length < 1 ||
      s.operation !== "squash" ||
      this.ending ||
      this.closed ||
      !["destination", "preparing"].includes(s.phase)
    )
      return;
    const current = this.controller.getSelectedRow()?.commit;
    const candidate = current?.revisionId ?? "";
    if (!force && candidate === this.squashCandidate) return;
    this.squashCandidate = candidate;
    // Invalidate old feedback as soon as navigation changes the candidate, before disposal settles.
    this.publish({ checkingVisible: false });
    if (s.phase === "preparing") this.abort?.abort();
    this.enqueue(s.visit, async () => {
      await this.work;
      if (
        this.squashCandidate !== candidate ||
        this.snapshot.visit !== s.visit ||
        this.ending ||
        this.closed ||
        !["destination", "preparing"].includes(this.snapshot.phase)
      )
        return;
      const prepared = this.snapshot.prepared;
      // Cancelling meanwhile must not find the preview and discard it again.
      if (prepared) this.publish({ prepared: null });
      if (prepared && !(await this.disposeHandle(prepared.handleId))) {
        this.reopen(this.cleanupReason);
        return;
      }
      const live = this.controller.getSelectedRow()?.commit;
      const refusal = this.destinationRefusal(live ?? null);
      if (refusal || live?.revisionId !== candidate) {
        this.show({
          phase: "destination",
          prepared: null,
          reason: refusal ?? "The destination changed.",
        });
        return;
      }
      this.start({
        kind: "squash",
        sources: this.snapshot.sources
          .filter((source) => source.revisionId !== live!.revisionId)
          .map(toHistoryMutationRevisionRef) as [
          ReturnType<typeof toHistoryMutationRevisionRef>,
          ...ReturnType<typeof toHistoryMutationRevisionRef>[],
        ],
        destination: toHistoryMutationRevisionRef(live!),
      });
    });
  }
  /**
   * Enable Abandon only for a prepared preview of its current target: the marked revision, or the
   * highlighted row when the highlight chose the target.
   */
  abandonTargetReady(): boolean {
    const s = this.snapshot;
    if (
      s.operation !== "abandon" ||
      s.phase !== "confirmation" ||
      this.ending ||
      this.closed ||
      s.prepared?.request.kind !== "abandon"
    )
      return false;
    const source = s.prepared.request.sources[0]?.revisionId;
    // Enter needs the prepared revision to be the one the row and the heading show.
    if (source !== s.sources[0]?.revisionId) return false;
    if (this.abandonCandidate === null) return true;
    return (
      source === this.abandonCandidate &&
      source === this.controller.getSelectedRow()?.commit.revisionId
    );
  }
  /**
   * Discard a preview the screen no longer shows. It keeps its place in the input queue, but unlike
   * queued input it also runs when the visit ends first, so cancelling never leaves one behind.
   */
  private discardInQueue(handleId: string): Promise<boolean> {
    const discarded = this.queue.then(() => this.disposeHandle(handleId));
    this.queue = discarded.then(() => undefined);
    return discarded;
  }
  /**
   * Move a highlight-chosen Abandon target with the highlight, as Squash moves its destination:
   * the label, strike-through and heading follow at once, and Enter waits for the new preview.
   */
  private scheduleAbandonRetarget() {
    const s = this.snapshot;
    if (this.abandonAdmitting && s.visit && s.operation === "abandon") {
      // While admission waits, only the label, strike-through and heading follow; admission then
      // prepares the row the highlight is on.
      const highlighted = this.controller.getSelectedRow()?.commit ?? null;
      const target = highlighted && !abandonTargetRefusal(highlighted) ? highlighted : null;
      // Publish only a change of label, never once per controller publish.
      if (target?.revisionId !== s.sources[0]?.revisionId)
        this.publish({ sources: target ? [Object.freeze({ ...target })] : [] });
      return;
    }
    if (
      !s.visit ||
      s.operation !== "abandon" ||
      this.customVisit ||
      this.abandonCandidate === null ||
      this.ending ||
      this.closed ||
      !["preparing", "confirmation"].includes(s.phase)
    )
      return;
    const highlighted = this.controller.getSelectedRow()?.commit ?? null;
    const candidate = highlighted?.revisionId ?? "";
    if (candidate === this.abandonCandidate) return;
    this.abandonCandidate = candidate;
    if (s.phase === "preparing" && this.abort) {
      // Stop checking the row the highlight left. Whatever that check still answers is dropped.
      this.leftAbandonCheck = this.abort;
      this.abort.abort();
    }
    // The preview goes at once, so a highlight that comes straight back can't find it.
    if (s.prepared) void this.discardInQueue(s.prepared.handleId);
    this.publish({
      prepared: null,
      reason: "",
      sources:
        highlighted && !abandonTargetRefusal(highlighted)
          ? [Object.freeze({ ...highlighted })]
          : [],
      checkingVisible: false,
    });
    this.enqueue(s.visit, async () => {
      await this.work;
      const stillCurrent = () =>
        this.abandonCandidate === candidate &&
        this.snapshot.visit === s.visit &&
        !this.ending &&
        !this.closed &&
        ["preparing", "confirmation"].includes(this.snapshot.phase);
      if (!stillCurrent()) return;
      if (this.undisposed.size) {
        // The left row's preview couldn't be discarded, and nothing new may start before it is.
        this.reopen(this.cleanupReason);
        this.publish({ refreshFailed: true });
        return;
      }
      const live = this.controller.getSelectedRow()?.commit ?? null;
      if ((live?.revisionId ?? "") !== candidate) return;
      const refusal = abandonTargetRefusal(live);
      if (refusal) {
        this.show({
          phase: "confirmation",
          prepared: null,
          request: null,
          sources: [],
          reason: refusal,
          providerText: "",
        });
        return;
      }
      this.publish({ sources: [Object.freeze({ ...live! })] });
      this.start({ kind: "abandon", sources: [toHistoryMutationRevisionRef(live!)] });
    });
  }
  /** Admit only the exact current built-in choice, never a stale preparation or Find callback. */
  rebaseDestinationReady(): boolean {
    const s = this.snapshot;
    const request = s.prepared?.request;
    const current = this.destinationCandidate(this.controller.getSelectedRow()?.commit ?? null);
    return (
      this.hasBuiltInRebasePresentation() &&
      s.phase === "destination" &&
      !this.work &&
      !this.ending &&
      !this.closed &&
      !s.find &&
      !s.refreshFailed &&
      request?.kind === "rebase" &&
      this.shownId(request.destination) === current?.revisionId &&
      request.sources.length === s.sources.length &&
      request.sources.every(
        (source, index) => this.shownId(source) === s.sources[index]!.revisionId,
      ) &&
      request.placement === s.placement &&
      (request.scope === "descendants") === s.withDescendants &&
      !this.destinationRefusal(current)
    );
  }
  /** Offer a deliberate read-only retry of a refused preview without queuing any mutation. */
  rebasePreviewRetryable(): boolean {
    const s = this.snapshot;
    const request = s.request;
    const candidate = this.destinationCandidate(this.controller.getSelectedRow()?.commit ?? null);
    return (
      this.hasBuiltInRebasePresentation() &&
      s.phase === "destination" &&
      !s.prepared &&
      !this.work &&
      !s.find &&
      !s.refreshFailed &&
      Boolean(s.reason) &&
      request?.kind === "rebase" &&
      this.shownId(request.destination) === candidate?.revisionId &&
      request.placement === s.placement &&
      (request.scope === "descendants") === s.withDescendants &&
      !this.destinationRefusal(candidate)
    );
  }
  /** Invalidate immediately, then dispose and prepare the current destination through the existing runtime. */
  private scheduleRebasePreview(force = false) {
    const s = this.snapshot;
    if (
      !s.visit ||
      !this.hasBuiltInRebasePresentation() ||
      !s.sources.length ||
      this.ending ||
      this.closed ||
      s.find ||
      !["destination", "preparing"].includes(s.phase)
    )
      return;
    const destination = this.destinationCandidate(this.controller.getSelectedRow()?.commit ?? null);
    const candidate = JSON.stringify([
      s.sources.map((source) => source.revisionId),
      destination?.revisionId,
      s.placement,
      s.withDescendants,
    ]);
    if (!force && this.rebaseCandidate === candidate) return;
    this.rebaseCandidate = candidate;
    const discarded = s.prepared ? this.discardInQueue(s.prepared.handleId) : null;
    const previousWork = this.work;
    this.abort?.abort();
    const attempt = s.attempt + 1;
    this.show({
      phase: "destination",
      attempt,
      prepared: null,
      request: null,
      reason: "",
      providerText: "",
      scroll: 0,
    });
    this.enqueue(s.visit, async () => {
      await previousWork;
      if (discarded && !(await discarded)) {
        if (this.isCurrent(s.visit!, attempt)) {
          this.reopen(this.cleanupReason);
          this.publish({ refreshFailed: true });
        }
        return;
      }
      if (!this.isCurrent(s.visit!, attempt) || this.rebaseCandidate !== candidate) return;
      if (this.snapshot.find) {
        // Closing Find asks again, so this choice mustn't count as prepared.
        this.rebaseCandidate = "";
        return;
      }
      const live = this.destinationCandidate(this.controller.getSelectedRow()?.commit ?? null);
      const refusal = this.destinationRefusal(live);
      if (refusal || live?.revisionId !== destination?.revisionId) {
        this.publish({ reason: refusal ?? "The destination changed." });
        return;
      }
      this.start({
        kind: "rebase",
        sources: this.rebaseSources(),
        destination: this.recordedRef(live!),
        placement: this.snapshot.placement,
        ...(this.snapshot.withDescendants ? { scope: "descendants" } : {}),
      });
    });
  }
  /** Put what moves onto, after or before the destination. */
  choosePlacement(
    visit: symbol,
    placement: "onto" | "after" | "before",
    drawnFor = this.snapshot.attempt,
  ) {
    this.changeMove(visit, drawnFor, () =>
      this.snapshot.placement === placement ? null : { placement },
    );
  }
  /** Take everything on top of the sources along, or leave it behind again. */
  toggleDescendants(visit: symbol, drawnFor = this.snapshot.attempt) {
    this.changeMove(visit, drawnFor, () =>
      this.snapshot.canMoveDescendants
        ? { withDescendants: !this.snapshot.withDescendants, moved: null }
        : null,
    );
  }
  /**
   * Queue a change to the move with destination progression under the rendered visit, then ask for
   * its preview. A control drawn for an older preview is refused at once. A preview that an earlier
   * key of the same burst asks for while this one waits doesn't make the choice stale.
   */
  private changeMove(
    visit: symbol,
    drawnFor: number,
    choose: () => Partial<HistoryOperationSnapshot> | null,
  ) {
    if (!this.isCurrent(visit, drawnFor)) return;
    this.enqueue(visit, () => {
      if (
        (this.snapshot.phase === "destination" ||
          (this.hasBuiltInRebasePresentation() && this.snapshot.phase === "preparing")) &&
        !this.snapshot.find &&
        (!this.hasBuiltInRebasePresentation() ||
          !this.rebaseFrame ||
          !rebaseDockLayout(this, this.rebaseFrame).tooSmall)
      ) {
        const change = choose();
        if (!change) return;
        this.publish({ ...change, reason: "", focus: 0 });
        this.scheduleRebasePreview();
      }
    });
  }
  /** Retain an exact off-view destination until ordinary history focus changes. */
  destinationCandidate(highlighted: ExtensionVcsHistoryCommit | null) {
    return this.snapshot.operation === "rebase"
      ? (this.snapshot.foundDestination ?? highlighted)
      : highlighted;
  }
  /**
   * Report whether a `⧉` click only copies, leaving the highlight where it is. True while any
   * built-in operation is open: there the highlight names a Rebase destination, a Squash Into
   * target, the Abandon target or the step's context, so selecting the clicked row would retarget
   * it. Ordinary history, a closed visit's result and an extension's own mode select, then copy.
   */
  copyLeavesHighlight() {
    // The message of a Split by files stands beside the list, which a new highlight would close.
    if (this.snapshot.splitFiles && this.snapshot.modal) return true;
    return this.snapshot.visit !== null && !this.customVisit && !this.customModal;
  }
  /**
   * Whether clicking a row chooses what the open operation acts on: a Rebase destination, a Squash
   * Into or the highlighted Abandon target. Elsewhere a click only moves the highlight or closes the
   * summary, so one made while the operation was opening must not run late.
   */
  clickChoosesTarget() {
    const { visit, operation, phase, modal, find } = this.snapshot;
    if (!visit || this.customVisit || this.customModal || modal?.presentation === "overlay")
      return false;
    if (find || this.isFindOpening()) return false;
    if (!["destination", "preparing", "confirmation"].includes(phase)) return false;
    return (
      operation === "rebase" ||
      operation === "squash" ||
      (operation === "abandon" && this.abandonCandidate !== null)
    );
  }
  /** Offer lookup only when app composition supplies both provider syntax and a query reader. */
  canFindDestination() {
    return this.snapshot.operation === "rebase" && Boolean(this.destinationLookup);
  }
  /** Replace the destination dock while retaining its source, placement and candidate. */
  openDestinationSearch(visit: symbol, drawnFor = this.snapshot.attempt) {
    if (!this.isCurrent(visit, drawnFor)) return;
    this.findOpening = visit;
    this.enqueue(visit, () => {
      if (this.findOpening !== visit) return;
      // An earlier key of the same burst may have asked for a new preview since.
      const attempt = this.snapshot.attempt;
      if (
        !this.destinationLookup ||
        (this.hasBuiltInRebasePresentation() &&
          this.rebaseFrame &&
          rebaseDockLayout(this, this.rebaseFrame).tooSmall) ||
        !this.canFindDestination() ||
        !["destination", "preparing"].includes(this.snapshot.phase) ||
        this.destinationSearch
      )
        return;
      const search = new HistoryDestinationSearch(this.destinationLookup, (find) => {
        if (this.destinationSearch === search && this.isCurrent(visit, attempt))
          this.publish({ find });
      });
      this.destinationSearch = search;
      this.publish({
        find: search.getSnapshot(),
        reason: this.hasBuiltInRebasePresentation() ? this.snapshot.reason : "",
        focus: 0,
      });
    });
    // Whether Find opened or not, the keyboard is free again.
    void this.queue.then(() => {
      if (this.findOpening === visit) this.findOpening = null;
    });
  }
  /**
   * Whether Find was asked for and isn't on screen yet. What's typed then belongs to Find and must
   * not run as history's own keys, where q would quit.
   */
  isFindOpening() {
    return this.findOpening !== null && this.findOpening === this.snapshot.visit;
  }
  /** Esc before Find is on screen drops only Find. */
  cancelFindOpening() {
    this.findOpening = null;
  }
  /** Let only the current native field edit this visit's draft. */
  editDestinationSearch(visit: symbol, attempt: number, draft: string) {
    if (this.isCurrent(visit, attempt)) this.destinationSearch?.edit(draft);
  }
  /** Search once; matched rows become candidates only through a later explicit choice. */
  submitDestinationSearch(visit: symbol, attempt: number) {
    if (this.isCurrent(visit, attempt)) void this.destinationSearch?.submit();
  }
  /** Return from lookup only after its owned cursors settle, without changing the history query. */
  closeDestinationSearch(visit: symbol, attempt: number) {
    if (!this.isCurrent(visit, attempt) || !this.destinationSearch) return;
    const search = this.destinationSearch;
    const closing = search.close();
    this.enqueue(visit, async () => {
      await closing;
      if (this.isCurrent(visit, attempt) && this.destinationSearch === search) {
        this.destinationSearch = null;
        this.publish({
          find: null,
          reason: this.hasBuiltInRebasePresentation() ? this.snapshot.reason : "",
        });
        this.scheduleRebasePreview();
      }
    });
  }
  /** Hold an off-view exact commit until ordinary destination focus changes. Never preview here. */
  chooseDestinationSearch(visit: symbol, attempt: number, index?: number) {
    if (
      !this.isCurrent(visit, attempt) ||
      !this.destinationSearch ||
      (this.hasBuiltInRebasePresentation() &&
        this.rebaseFrame &&
        rebaseDockLayout(this, this.rebaseFrame).tooSmall)
    )
      return;
    const search = this.destinationSearch;
    const commit = search.chosen(index);
    if (!commit) return;
    const closing = search.close();
    this.enqueue(visit, async () => {
      await closing;
      if (!this.isCurrent(visit, attempt) || this.destinationSearch !== search) return;
      this.destinationSearch = null;
      const loaded = this.controller.highlightLoadedRevision(commit.revisionId);
      this.destinationAnchor = this.controller.getSelectedRow()?.commit.revisionId;
      this.publish({
        find: null,
        foundDestination: loaded ? null : Object.freeze({ ...commit }),
        reason: "",
        focus: 0,
      });
      this.scheduleRebasePreview();
    });
  }
  /** Name destination eligibility without changing provider authority over the actual preview. */
  destinationRefusal(commit: ExtensionVcsHistoryCommit | null): string | null {
    if (!commit) return "No revision is highlighted.";
    if (
      this.movedRevisions().ids.includes(commit.revisionId) &&
      (this.snapshot.operation !== "squash" || this.snapshot.sources.length === 1)
    )
      return this.snapshot.sources.length === 1 && !this.snapshot.withDescendants
        ? "This is the source. Pick another revision as the destination."
        : "This revision moves too. Pick another one as the destination.";
    if (
      commit.isImmutable &&
      (this.snapshot.operation === "squash" || this.snapshot.placement === "before")
    )
      return "This destination is immutable. Choose another revision.";
    return null;
  }
  /** Preview the live destination after navigation settles; no stale row/index enters argv. */
  previewDestination(visit: symbol, attempt = this.snapshot.attempt) {
    if (this.hasBuiltInRebasePresentation()) {
      if (
        this.isCurrent(visit, attempt) &&
        this.rebasePreviewRetryable() &&
        (!this.rebaseFrame || !rebaseDockLayout(this, this.rebaseFrame).tooSmall)
      ) {
        this.scheduleRebasePreview(true);
        return;
      }
      // Consume busy input now; queued work must never turn it into a later write.
      if (
        !this.isCurrent(visit, attempt) ||
        !this.rebaseDestinationReady() ||
        (this.rebaseFrame && rebaseDockLayout(this, this.rebaseFrame).tooSmall)
      )
        return;
      const prepared = this.snapshot.prepared;
      this.enqueue(visit, () => {
        if (
          this.isCurrent(visit, attempt) &&
          this.snapshot.prepared === prepared &&
          this.rebaseDestinationReady() &&
          (!this.rebaseFrame || !rebaseDockLayout(this, this.rebaseFrame).tooSmall)
        )
          this.apply(visit, attempt);
      });
      return;
    }
    if (this.snapshot.operation === "squash") {
      this.enqueue(visit, () => {
        if (this.snapshot.attempt !== attempt) return;
        if (this.squashDestinationReady()) this.apply(visit, attempt);
        else this.scheduleSquashPreview(true);
      });
      return;
    }
    this.enqueue(visit, () => {
      if (
        this.snapshot.phase !== "destination" ||
        this.snapshot.find ||
        this.snapshot.attempt !== attempt
      )
        return;
      const commit = this.destinationCandidate(this.controller.getSelectedRow()?.commit ?? null);
      const reason = this.destinationRefusal(commit);
      if (reason) {
        this.publish({ reason });
        return;
      }
      const source = this.snapshot.sources[0]!;
      const common = {
        sources: [toHistoryMutationRevisionRef(source)] as const,
        destination: toHistoryMutationRevisionRef(commit!),
      };
      const request: ExtensionVcsMutationRequest =
        this.snapshot.operation === "squash"
          ? { kind: "squash", ...common }
          : {
              kind: "rebase",
              sources: this.rebaseSources(),
              destination: this.recordedRef(commit!),
              placement: this.snapshot.placement,
            };
      this.start(request);
    });
  }
  /** Start only this retained visit's request; the runtime owns freshness and command execution. */
  start(request: ExtensionVcsMutationRequest, options: HistoryMutationStartOptions = {}) {
    const visit = this.snapshot.visit;
    if (!visit || this.closed || this.ending || this.work) return;
    if (
      this.snapshot.refreshFailed ||
      (!["destination", "creation"].includes(this.snapshot.phase) &&
        !(
          (this.snapshot.operation === "squash" || this.snapshot.operation === "split") &&
          this.snapshot.phase === "preparing"
        ) &&
        !(
          this.snapshot.operation === "abandon" &&
          this.abandonCandidate !== null &&
          ["preparing", "confirmation"].includes(this.snapshot.phase)
        ))
    )
      return;
    if (this.undisposed.size) {
      this.publish({ reason: this.cleanupReason });
      return;
    }
    this.options = options;
    if (options.reopen || options.toggles !== undefined) this.customVisit = true;
    const attempt =
      this.snapshot.operation === "split" && this.snapshot.phase === "preparing"
        ? this.snapshot.attempt
        : this.snapshot.attempt + 1;
    const abort = new AbortController();
    this.abort = abort;
    this.show({
      phase: "preparing",
      request,
      prepared: null,
      attempt,
      reason: "",
      providerText: "",
      details: request.kind === "describe" ? this.snapshot.details : false,
      focus: request.kind === "describe" ? this.snapshot.focus : 0,
      scroll: request.kind === "describe" ? this.snapshot.scroll : 0,
    });
    void this.track(async () => {
      try {
        const preparation = await this.runtime!.prepare(request, abort.signal);
        await this.acceptPreparation(visit, attempt, preparation);
      } catch (error) {
        if (this.isCurrent(visit, attempt) && !this.isLeftAbandonCheck())
          this.reopen(String(error));
      }
    });
  }
  /** Whether the check that just ended is for a row the highlight has left; a new one is queued. */
  private isLeftAbandonCheck() {
    return this.abort !== null && this.abort === this.leftAbandonCheck;
  }
  /** Dispose late preparations; a refreshed preview always requires another explicit Apply. */
  private async acceptPreparation(
    visit: symbol,
    attempt: number,
    preparation: ExtensionVcsMutationPreparation,
  ) {
    if (!this.isCurrent(visit, attempt) || this.isLeftAbandonCheck()) {
      if (preparation.kind === "ready") await this.disposeHandle(preparation.prepared.handleId);
      return;
    }
    if (this.isDirectAction() && preparation.kind === "cancelled") {
      void this.cancelVisit(visit, attempt);
      return;
    }
    // A refused preview still tells what would move, such as when the destination is part of it.
    const facts =
      preparation.kind === "ready"
        ? preparation.prepared.facts
        : preparation.kind === "refused"
          ? preparation.facts
          : undefined;
    const request =
      preparation.kind === "ready" ? preparation.prepared.request : this.snapshot.request;
    const movedRefusal =
      request?.kind === "rebase" && request.scope
        ? this.movedRefusal(request.sources, facts?.moved)
        : null;
    if (facts?.moved && !movedRefusal) this.publish({ moved: facts.moved });
    if (preparation.kind === "ready") {
      if (movedRefusal) {
        this.reopen(movedRefusal);
        await this.disposeHandle(preparation.prepared.handleId);
        return;
      }
      if (
        preparation.prepared.request.kind === "squash" &&
        preparation.prepared.request.destination.revisionId !==
          this.controller.getSelectedRow()?.commit.revisionId
      ) {
        await this.disposeHandle(preparation.prepared.handleId);
        this.show({ phase: "destination", prepared: null });
        this.squashCandidate = null;
        this.scheduleSquashPreview();
        return;
      }
      this.show({
        phase:
          preparation.prepared.request.kind === "squash" || this.hasBuiltInRebasePresentation()
            ? "destination"
            : "confirmation",
        prepared: preparation.prepared,
        request: preparation.prepared.request,
        details: this.snapshot.operation === "describe" ? this.snapshot.details : false,
        focus:
          this.snapshot.operation === "describe"
            ? this.snapshot.summary?.discard
              ? 1
              : this.snapshot.focus
            : 0,
        scroll: this.snapshot.operation === "describe" ? this.snapshot.scroll : 0,
      });
    } else {
      if (
        this.snapshot.operation === "describe" &&
        preparation.kind === "refused" &&
        this.snapshot.summary
      ) {
        this.publish({
          summary: { ...this.snapshot.summary, stale: preparation.code === "description-stale" },
        });
      }
      const standardAbandonStale =
        preparation.kind === "refused" &&
        preparation.isWorkingCopyStale &&
        this.snapshot.operation === "abandon" &&
        !this.customVisit;
      this.reopen(
        preparation.kind === "refused"
          ? standardAbandonStale
            ? abandonStaleRefusalText(preparation.providerText?.trim() || preparation.reason)
            : preparation.isWorkingCopyStale
              ? MUTATION_STALE_NOTICE
              : this.snapshot.operation === "describe" && preparation.code === "description-stale"
                ? "Revision changed."
                : this.hasBuiltInRebasePresentation()
                  ? inlineRebaseRefusalText(preparation.reason)
                  : preparation.reason
          : isHistoryRecoveryOperation(this.snapshot.operation)
            ? `${recoveryLabel(this.snapshot.operation)} was cancelled before it ran. Try again.`
            : this.usesCreationDock()
              ? "Preparation was cancelled. Change the targets to check again."
              : this.hasBuiltInRebasePresentation()
                ? "Preparation was cancelled. Retry to check again."
                : "Preparation was cancelled. Preview again to continue.",
        preparation.kind === "refused" && !standardAbandonStale
          ? preparation.providerText
          : undefined,
      );
    }
  }
  /** Reopen within the visit; replacing the slot does not clear selected sources. */
  private reopen(reason = "", providerText = "") {
    if (this.snapshot.operation === "describe-editor") {
      const visit = this.snapshot.visit;
      if (visit) this.finish(visit);
      this.show({
        phase: "result",
        prepared: null,
        result: null,
        reason,
        providerText: "",
        details: false,
        focus: 0,
        scroll: 0,
      });
      return;
    }
    if (this.snapshot.operation === "describe") {
      this.show({
        phase: "destination",
        prepared: null,
        reason,
        providerText,
        details: false,
        focus: 0,
        scroll: 0,
      });
      return;
    }
    if (this.customVisit) {
      this.show({
        phase: "result",
        prepared: null,
        result: null,
        reason,
        providerText,
        details: false,
        focus: 0,
        scroll: 0,
      });
      return;
    }
    if (
      this.snapshot.operation === "abandon" ||
      this.isDirectAction() ||
      isHistoryRecoveryOperation(this.snapshot.operation)
    ) {
      const visit = this.snapshot.visit;
      if (visit) this.finish(visit);
      this.show({
        phase: "result",
        prepared: null,
        result: null,
        reason,
        providerText,
        details: false,
        focus: 0,
        scroll: 0,
      });
      return;
    }
    if (this.snapshot.operation === "split") {
      const visit = this.snapshot.visit;
      if (visit) this.finish(visit);
      this.show({
        phase: "result",
        prepared: null,
        result: null,
        reason,
        providerText,
        details: false,
        focus: 0,
        scroll: 0,
      });
      return;
    }
    this.show({
      phase: this.snapshot.operation === "create" ? "creation" : "destination",
      prepared: null,
      reason,
      providerText,
      details: false,
      focus: 0,
      scroll: 0,
    });
  }
  /** Return an owner to its picker only after cleanup; each generation can deliver once. */
  private resumeCustom(visit: symbol) {
    if (this.snapshot.visit !== visit || this.ending || this.closed) return;
    if (this.undisposed.size) {
      this.reopen(this.cleanupReason);
      this.publish({ refreshFailed: true });
      return;
    }
    const request = this.snapshot.request;
    const reopen = this.options.reopen;
    this.publish({
      attempt: this.snapshot.attempt + 1,
      modal: null,
      prepared: null,
      phase: "destination",
      reason: "",
      providerText: "",
      details: false,
      focus: 0,
      scroll: 0,
    });
    if (request && reopen) {
      try {
        reopen(request);
        if (this.snapshot.modal) return;
      } catch (error) {
        this.controller.setNotice(`Could not reopen the action: ${String(error)}`);
      }
    }
    this.finish(visit);
    if (this.historyUnchanged) this.restoreOpeningView();
    this.publish({
      phase: "idle",
      modal: null,
      result: null,
      prepared: null,
      request: null,
      sources: [],
      providerText: "",
    });
  }
  /** Cancel a confirmation, retaining membership and destination; closing restores the opening view. */
  async cancelConfirmation(visit: symbol, attempt: number) {
    if (
      !this.isCurrent(visit, attempt) ||
      this.snapshot.phase !== "confirmation" ||
      !this.snapshot.prepared ||
      this.work
    )
      return;
    if (this.snapshot.operation === "abandon" || this.snapshot.operation === "split") {
      await this.cancelVisit(visit, attempt);
      return;
    }
    const prepared = this.snapshot.prepared;
    const nextAttempt = attempt + 1;
    this.show({ phase: "preparing", attempt: nextAttempt, prepared: null });
    await this.track(async () => {
      const disposed = await this.disposeHandle(prepared.handleId);
      if (this.isCurrent(visit, nextAttempt)) {
        if (disposed && this.customVisit) this.resumeCustom(visit);
        else this.reopen(disposed ? "" : this.cleanupReason);
        if (!disposed) this.publish({ refreshFailed: true });
      }
    });
  }
  /** Adapt the existing confirmation transaction to the kind owner's private descriptors. */
  confirmationToggles(): readonly HistoryMutationToggle[] {
    if (this.snapshot.phase !== "confirmation" || !this.snapshot.prepared) return [];
    return this.options.toggles ?? [];
  }
  /** Dispose and reprepare a changed descriptor as one tracked provider settlement. */
  async toggleConfirmation(id: string, visit: symbol, attempt: number) {
    if (
      !this.isCurrent(visit, attempt) ||
      this.snapshot.phase !== "confirmation" ||
      !this.snapshot.prepared ||
      this.work
    )
      return;
    const prepared = this.snapshot.prepared;
    const toggle = this.confirmationToggles().find((toggle) => toggle.id === id);
    if (!toggle) return;
    let request: ExtensionVcsMutationRequest;
    try {
      request = toggle.apply(prepared.request, !toggle.isOn(prepared.request));
    } catch (error) {
      this.publish({ reason: String(error) });
      return;
    }
    const nextAttempt = attempt + 1;
    const abort = new AbortController();
    this.abort = abort;
    this.show({ phase: "preparing", attempt: nextAttempt, prepared: null, request });
    await this.track(async () => {
      const disposed = await this.disposeHandle(prepared.handleId);
      if (!this.isCurrent(visit, nextAttempt)) return;
      if (!disposed) {
        this.reopen(this.cleanupReason);
        this.publish({ refreshFailed: true });
        return;
      }
      try {
        await this.acceptPreparation(
          visit,
          nextAttempt,
          await this.runtime!.prepare(request, abort.signal),
        );
      } catch (error) {
        if (this.isCurrent(visit, nextAttempt)) this.reopen(String(error));
      }
    });
  }
  /** Apply once, retain actual readback, and refresh only after the provider finishes. */
  apply(visit: symbol, attempt: number) {
    if (
      this.hasBuiltInRebasePresentation() &&
      this.rebaseFrame &&
      rebaseDockLayout(this, this.rebaseFrame).tooSmall
    )
      return;
    if (
      !this.isCurrent(visit, attempt) ||
      !(
        (this.snapshot.phase === "confirmation" &&
          (this.snapshot.operation !== "abandon" || this.abandonTargetReady())) ||
        this.squashDestinationReady() ||
        this.rebaseDestinationReady() ||
        (this.snapshot.operation === "describe-editor" && this.snapshot.phase === "preparing")
      ) ||
      !this.snapshot.prepared ||
      this.work
    )
      return;
    // The highlight has left this row when a row it moves to is still loading.
    if (
      this.snapshot.operation === "abandon" &&
      this.abandonCandidate !== null &&
      this.controller.hasPendingNavigation()
    )
      return;
    const prepared = this.snapshot.prepared!;
    const inlineCreate = this.usesCreationDock();
    const inlineRebase = this.hasBuiltInRebasePresentation();
    const capturedMark =
      prepared.request.kind === "describe" || prepared.request.kind === "describe-editor"
        ? this.controller.captureRevisionMark(prepared.request.source.revisionId)
        : null;
    const abort = new AbortController();
    this.abort = abort;
    this.show({ phase: "applying", prepared: null, reason: "", details: false, focus: 0 });
    void this.track(async () => {
      let disposed = false;
      try {
        const actual = await this.runtime!.apply(prepared.handleId, abort.signal);
        if (actual.kind === "not-run" && actual.reason === "busy") {
          // Refused before the command started: nothing ran, so nothing needs a refresh or readback.
          if (this.snapshot.visit === visit && !this.ending) {
            const reason = `${actual.text} Nothing ran.`;
            this.reopen(reason);
            // New between has no key that checks again, so check the same targets for it.
            if (this.snapshot.phase === "creation") this.scheduleCreationPreview(reason);
          }
          return;
        }
        // The chosen files are where the user wanted them, so nothing is selected any more.
        if (this.snapshot.splitFiles && wasSplitRecorded(actual))
          this.controller.clearFileSelection();
        const result =
          (prepared.request.kind === "squash" || inlineRebase) &&
          actual.kind === "ran" &&
          actual.verdict.outcome === "completed" &&
          actual.change.kind === "read" &&
          prepared.preview &&
          mutationEffectKey(prepared.preview) !== mutationEffectKey(actual.change.value)
            ? {
                ...actual,
                verdict: {
                  ...actual.verdict,
                  warnings: [
                    ...actual.verdict.warnings,
                    "The actual changes differ from the preview.",
                  ],
                },
              }
            : actual;
        this.publish({ result, prepared });
        const startedRun = result.kind === "ran" && result.process.started ? result : null;
        this.visitRan = startedRun !== null;
        // Only a run read back as changing nothing keeps the opening view; a completed, unexpected
        // or failed run that left effects (or could not be read) keeps the refresh's focus.
        if (startedRun && !leftHistoryUnchanged(startedRun)) {
          this.historyUnchanged = false;
          this.controller.endOperationView();
        }
        if (this.snapshot.visit !== visit) return;
        if (result.kind === "not-run" && result.reason === "changed") {
          if (prepared.request.kind === "describe-editor") {
            const cleaned =
              result.refreshed.kind !== "ready" ||
              (await this.disposeHandle(result.refreshed.prepared.handleId));
            if (!this.ending) {
              this.reopen(
                [result.detail, cleaned ? "" : this.cleanupReason].filter(Boolean).join("\n"),
              );
              if (!cleaned) this.publish({ refreshFailed: true });
            }
            return;
          }
          // The same revision with other files or conflicts is a new question. Any other change
          // ends the Abandon.
          const asksAbandonAgain =
            prepared.request.kind === "abandon" &&
            prepared.facts.revisions[0] !== undefined &&
            result.refreshed.kind === "ready" &&
            result.refreshed.prepared.facts.revisions[0]?.revisionId ===
              prepared.facts.revisions[0].revisionId;
          if (
            (prepared.request.kind === "abandon" && !asksAbandonAgain) ||
            isHistoryRecoveryOperation(this.snapshot.operation) ||
            this.isDirectAction()
          ) {
            const cleaned =
              result.refreshed.kind !== "ready" ||
              (await this.disposeHandle(result.refreshed.prepared.handleId));
            const cleanupReason = cleaned ? "" : this.cleanupReason;
            if (!this.ending) {
              this.reopen(
                isHistoryRecoveryOperation(this.snapshot.operation)
                  ? `History or files changed. ${recoveryLabel(this.snapshot.operation)} did not run.`
                  : this.isDirectAction()
                    ? cleanupReason || `History or files changed. ${this.directActionAdvice()}`
                    : result.detail,
                [
                  result.refreshed.kind === "refused"
                    ? this.isDirectAction()
                      ? [result.refreshed.reason, result.refreshed.providerText]
                          .filter(Boolean)
                          .join("\n")
                      : result.refreshed.providerText
                    : "",
                  !cleaned ? cleanupReason : "",
                ]
                  .filter(Boolean)
                  .join("\n"),
              );
              if (!cleaned) this.publish({ refreshFailed: true });
            }
            return;
          }
          if (result.refreshed.kind === "ready")
            this.rememberShownIds(prepared.request, result.refreshed.prepared.request);
          const nextAttempt = this.snapshot.attempt + 1;
          if (this.isCurrent(visit, attempt)) this.publish({ attempt: nextAttempt });
          await this.acceptPreparation(visit, nextAttempt, result.refreshed);
          // With no updated preview to review, a refused Squash or Rebase keeps its own reason. So
          // does New between, whose targets can be changed.
          const keepsRefusal = inlineRebase
            ? !this.snapshot.prepared
            : result.refreshed.kind !== "ready" &&
              (this.snapshot.operation === "squash" || this.usesCreationDock());
          if (this.isCurrent(visit, nextAttempt) && !keepsRefusal)
            this.publish({
              reason:
                this.snapshot.operation === "rebase" && inlineRebase
                  ? "History or files changed. Review the updated rebase, then press Enter again."
                  : this.snapshot.operation === "squash"
                    ? "History or files changed. Review the updated squash, then press Enter again."
                    : this.snapshot.operation === "describe" && this.snapshot.summary?.stale
                      ? "Revision changed."
                      : asksAbandonAgain
                        ? "This changed. Check again, then press Enter."
                        : result.detail,
            });
          if (asksAbandonAgain) {
            this.abandonAskedAgain = true;
            // The highlight can have moved while the check ran.
            this.scheduleAbandonRetarget();
          }
          return;
        }
        if (result.kind === "not-run" && result.reason !== "start-failed") {
          if (!this.ending)
            this.reopen(
              isHistoryRecoveryOperation(this.snapshot.operation)
                ? `${recoveryLabel(this.snapshot.operation)} ${result.reason === "stale-handle" ? "expired" : "was cancelled"} before it ran. Try again.`
                : this.isDirectAction()
                  ? result.reason === "stale-handle"
                    ? `The prepared ${this.snapshot.operation === "edit" ? "change" : "creation"} is no longer valid. ${this.directActionAdvice()}`
                    : `The command was cancelled before it ran. ${this.directActionAdvice()}`
                  : this.usesCreationDock()
                    ? result.reason === "stale-handle"
                      ? "The prepared creation is no longer valid. Change the targets to check again."
                      : "The command was cancelled before it ran. Change the targets to check again."
                    : this.snapshot.operation === "split"
                      ? this.snapshot.splitFiles
                        ? "Split didn't run. Try again."
                        : "Split didn't run. Choose Split revision… again."
                      : result.reason === "stale-handle"
                        ? "This preview is no longer valid. Preview again to continue."
                        : "The command was cancelled before it ran. Preview again to continue.",
            );
          return;
        }
        this.pendingRemovedIds =
          (this.snapshot.operation === "squash" ||
            this.snapshot.operation === "abandon" ||
            this.snapshot.operation === "edit") &&
          result.kind === "ran" &&
          result.change.kind === "read"
            ? result.change.value.revisions.flatMap((change) => {
                if (change.after.length === 0)
                  return change.before.map((revision) => revision.revisionId);
                if (prepared.request.kind === "squash") {
                  const before = new Set(change.before.map((revision) => revision.revisionId));
                  const after = new Set(change.after.map((revision) => revision.revisionId));
                  const removed = removedSourceIds(prepared.request.sources, before, after);
                  // The change must have lost exactly the sources. New commit ids in it are another
                  // version that was rebased, or Into, and only a completed verdict vouches for them.
                  const isProved =
                    after.size === before.size - removed.length &&
                    (result.verdict.outcome === "completed" ||
                      change.after.every((revision) => before.has(revision.revisionId)));
                  return isProved ? removed : [];
                }
                if (prepared.request.kind !== "abandon") return [];
                // Abandon: the provider attests its exact command edge even when a preceding
                // snapshot rewrote a surviving sibling. Require final aggregate absence too.
                const before = new Set(change.before.map((revision) => revision.revisionId));
                const after = new Set(change.after.map((revision) => revision.revisionId));
                if (
                  result.verdict.selectAfter &&
                  (result.verdict.outcome === "completed" || result.verdict.outcome === "failed")
                )
                  return removedSourceIds(prepared.request.sources, before, after);
                // Unknown after IDs without provider proof may be ordinary rewrites.
                if (
                  after.size !== change.after.length ||
                  after.size !== before.size - 1 ||
                  !change.after.every((revision) => before.has(revision.revisionId))
                )
                  return [];
                return removedSourceIds(prepared.request.sources, before, after);
              })
            : [];
        if (
          prepared.request.kind === "rebase" &&
          result.kind === "ran" &&
          !failedWithoutEffect(result)
        ) {
          for (const source of prepared.request.sources)
            this.controller.removeRevisionMark(this.shownId(source));
        }
        this.pendingSelectAfter =
          result.kind === "ran"
            ? (this.movedRevisionFrom(prepared, result) ?? result.verdict.selectAfter ?? null)
            : null;
        const described =
          (prepared.request.kind === "describe" || prepared.request.kind === "describe-editor") &&
          result.kind === "ran" &&
          result.description?.kind === "read" &&
          result.description.revision.logicalId === prepared.request.source.logicalId
            ? {
                previousId: prepared.request.source.revisionId,
                revisionId: result.description.revision.revisionId,
              }
            : undefined;
        // The highlight follows the text that was read back. A mark also needs a verified save.
        this.pendingSuccessor = described && {
          ...described,
          ...(capturedMark &&
          result.kind === "ran" &&
          result.verdict.outcome === "completed" &&
          result.change.kind === "read" &&
          described.revisionId === this.pendingSelectAfter?.revisionId
            ? { captured: capturedMark }
            : {}),
        };
        const refreshed =
          result.kind === "ran"
            ? await this.controller.refreshAfterMutation(
                () => !this.closed,
                this.pendingRemovedIds,
                undefined,
                isHistoryRecoveryOperation(this.snapshot.operation) ||
                  inlineRebase ||
                  prepared.request.kind === "edit" ||
                  prepared.request.kind === "describe-editor"
                  ? "problems-only"
                  : "all",
                this.pendingSuccessor,
              )
            : true;
        if (refreshed) this.acceptResultFocus();
        this.refreshDiagnostic = refreshed
          ? ""
          : this.controller.getSnapshot().notice || "History couldn’t be refreshed.";
        // Cleanup is part of settlement: never offer ordinary browsing while it can still fail.
        let cleaned = await this.disposeHandle(prepared.handleId);
        if (prepared.request.kind === "describe-editor")
          cleaned = (await this.disposeSummaryObservations()) && cleaned;
        if (prepared.request.kind === "describe" && this.cleanSummaryNotice(result))
          cleaned = (await this.disposeSummaryObservations()) && cleaned;
        const editorNeedsReconciliation =
          prepared.request.kind === "describe-editor" &&
          result.kind === "ran" &&
          (result.verdict.outcome === "unexpected" ||
            result.change.kind === "unread" ||
            result.description?.kind !== "read");
        disposed = true;
        this.publish({
          refreshFailed: !refreshed || !cleaned || editorNeedsReconciliation,
          reason: cleaned ? "" : this.cleanupReason,
          providerText: this.refreshDiagnostic,
        });
        this.finish(visit);
        if (!this.closed && !this.ending) {
          const quietEditorReturn =
            refreshed &&
            cleaned &&
            prepared.request.kind === "describe-editor" &&
            this.hasCleanEditorResult(result);
          const notice =
            refreshed && cleaned
              ? prepared.request.kind === "describe-editor"
                ? null
                : prepared.request.kind === "describe"
                  ? this.cleanSummaryNotice(result)
                  : inlineCreate
                    ? null
                    : prepared.request.kind === "abandon"
                      ? cleanAbandonResultNotice(result, prepared)
                      : inlineRebase
                        ? cleanRebaseResultNotice(result, prepared)
                        : prepared.request.kind === "split"
                          ? cleanSplitResultNotice(result, prepared)
                          : cleanSquashResultNotice(result, prepared)
              : null;
          const quietCreation =
            inlineCreate &&
            refreshed &&
            cleaned &&
            (isCleanCreationResult(result) || isCleanEditResult(result));
          const update = {
            result,
            prepared: retainsOperationDetails(this.snapshot.operation) ? prepared : null,
            ...(!retainsOperationDetails(this.snapshot.operation)
              ? { request: null, sources: [] }
              : {}),
            providerText: this.refreshDiagnostic,
            reason: cleaned ? "" : this.cleanupReason,
            refreshFailed: !refreshed || !cleaned || editorNeedsReconciliation,
            focus: 0,
            scroll: 0,
            details: false,
            resultNotice:
              notice && this.snapshot.selectionNotice
                ? `${notice} ${this.snapshot.selectionNotice}`
                : notice,
            selectionNotice: this.snapshot.selectionNotice ?? "",
          };
          const quietRecovery =
            refreshed &&
            cleaned &&
            isHistoryRecoveryOperation(this.snapshot.operation) &&
            isCleanRecoveryResult(result);
          if (notice || quietEditorReturn || quietRecovery || quietCreation) {
            // A no-op ends its visit here, in the pass that unmounts the dock.
            if (this.historyUnchanged) this.restoreOpeningView();
            this.publish({
              ...update,
              phase: "idle",
              modal: null,
              result: null,
              prepared: null,
              request: null,
              sources: [],
              summary: null,
            });
            const editNotice = quietCreation ? editResultNotice(result) : null;
            if (editNotice) this.controller.setNotice(editNotice);
          } else this.show({ ...update, phase: "result" });
        }
      } catch (error) {
        // No successful outcome can be invented after an unreadable provider settlement.
        this.historyUnchanged = false;
        this.controller.endOperationView();
        await this.disposeHandle(prepared.handleId);
        disposed = true;
        this.finish(visit);
        this.unreadOutcome = `The action's result could not be read: ${String(error)}`;
        const reason = this.unresolvedReason();
        this.publish({
          prepared: retainsOperationDetails(this.snapshot.operation) ? prepared : null,
          ...(!retainsOperationDetails(this.snapshot.operation)
            ? { request: null, sources: [] }
            : {}),
          reason,
          refreshFailed: true,
        });
        if (!this.closed && !this.ending)
          this.show({
            phase: "result",
            prepared: retainsOperationDetails(this.snapshot.operation) ? prepared : null,
            ...(!retainsOperationDetails(this.snapshot.operation)
              ? { request: null, sources: [] }
              : {}),
            reason,
            refreshFailed: true,
            focus: 0,
            scroll: 0,
          });
      } finally {
        if (!disposed && !(await this.disposeHandle(prepared.handleId)) && !this.closed)
          this.publish(
            isHistoryRecoveryOperation(this.snapshot.operation)
              ? {
                  reason: this.snapshot.reason || this.cleanupReason,
                  providerText: [
                    ...new Set([this.snapshot.providerText, this.cleanupReason].filter(Boolean)),
                  ].join("\n"),
                  refreshFailed: true,
                }
              : { reason: this.cleanupReason, refreshFailed: true },
          );
      }
    });
  }
  /** Join what is still unresolved, so a cleanup failure never hides an unreadable result. */
  private unresolvedReason() {
    return [this.unreadOutcome, this.cleanupReason].filter(Boolean).join("\n");
  }
  /** Preserve one navigation/command/quit intent while the same slot protects or settles the summary. */
  requestSummaryClose(intent: (openBodyHeight?: number) => void, navigation = false): boolean {
    const s = this.snapshot,
      summary = s.summary;
    if (s.operation !== "describe" || !summary || !s.modal || summary.hidden) return false;
    // A save on its way isn't dropped for a click on another row.
    if (navigation && summary.saveRequested) return true;
    if (!this.summaryCloseIntent) {
      this.summaryCloseIntent = intent;
      this.summaryCloseNavigation = navigation;
    }
    if (summary.discard || this.ending) return true;
    const dirty = summary.draft && summary.draft.text !== summary.draft.original;
    if (
      s.phase !== "applying" &&
      dirty &&
      (s.phase !== "result" || summaryRetryAllowed(s.result, s.prepared, summary.observation))
    ) {
      this.show({ summary: { ...summary, discard: true }, focus: 1 });
    } else if (s.visit)
      void this.cancelVisit(s.visit, s.attempt).then(() => this.continueSummaryClose());
    else this.closeResult(s.attempt);
    return true;
  }
  /** Run only the originally stored close intent after positive cleanup and the deliberate discard/close. */
  private continueSummaryClose() {
    if (
      !this.summaryCloseIntent ||
      this.closed ||
      this.ending ||
      this.work ||
      this.snapshot.visit ||
      this.snapshot.phase !== "idle" ||
      this.snapshot.refreshFailed ||
      this.summaryObservations.size ||
      this.undisposed.size
    )
      return;
    const intent = this.summaryCloseIntent;
    this.summaryCloseIntent = null;
    // A click or key that closed the editor is the user's own navigation: nothing is restored, and
    // the target lands at the body height the dock gave back, not the docked one.
    const openBodyHeight = this.summaryCloseNavigation
      ? this.controller.releaseOperationView()?.bodyHeight
      : undefined;
    this.summaryCloseNavigation = false;
    intent(openBodyHeight);
  }

  /** Read an exact original/current baseline without manufacturing an editable blank on failure. */
  private async readSummary(
    visit: symbol,
    attempt: number,
    source: { revisionId: string; logicalId?: string },
    signal: AbortSignal,
    retry = false,
    followedCurrent = false,
  ) {
    let result: Awaited<ReturnType<NonNullable<HistoryMutationRuntime["descriptions"]>["read"]>>;
    try {
      // A retry joins the original task first; a fulfilled join alone does not prove closure.
      await this.runtime?.settlePending?.();
      if (this.runtime?.hasUnsettledReads?.()) throw new Error("Native cleanup pending");
      result = await this.runtime!.descriptions!.read(source, signal);
    } catch {
      if (this.isCurrent(visit, attempt))
        this.show({
          phase: "destination",
          summary: { ...this.snapshot.summary!, reading: false },
          reason:
            "Description read failed or its cleanup is unconfirmed. Retry read checks the original cleanup first.",
        });
      return;
    }
    if (!this.isCurrent(visit, attempt)) {
      if (result.kind === "read")
        await this.disposeSummaryObservation(result.observation.observationId);
      return;
    }
    const summary = this.snapshot.summary!;
    const logicalId = this.snapshot.sources[0]?.logicalId;
    if (
      retry &&
      !summary.exactRetry &&
      !followedCurrent &&
      result.kind === "stale" &&
      result.current &&
      result.current.logicalId === logicalId
    ) {
      await this.readSummary(visit, attempt, result.current, signal, true, true);
      return;
    }
    if (
      result.kind === "read" &&
      (!logicalId ||
        result.observation.revision.logicalId !== logicalId ||
        result.observation.revision.revisionId !== source.revisionId)
    ) {
      await this.disposeSummaryObservation(result.observation.observationId);
      if (this.isCurrent(visit, attempt))
        this.show({
          phase: "destination",
          summary: { ...this.snapshot.summary!, reading: false, stale: true },
          reason: "Revision changed.",
        });
      return;
    }
    if (result.kind === "read") {
      this.summaryObservations.add(result.observation.observationId);
      this.show({
        phase: "destination",
        summary: {
          ...summary,
          draft:
            retry && summary.draft
              ? {
                  ...summary.draft,
                  original: splitSummaryDescription(result.observation.revision.description)
                    .summary,
                  suffix: splitSummaryDescription(result.observation.revision.description).suffix,
                }
              : createSummaryDraft(result.observation.revision.description),
          observation: result.observation,
          ...(summary.exactRetry || result.observation.revision.isDivergent
            ? { exactRetry: true }
            : {}),
          reading: false,
          stale: false,
        },
        reason: "",
        focus: 0,
      });
      this.scheduleSummaryPreparation();
    } else {
      this.show({
        phase: "destination",
        summary: {
          ...summary,
          reading: false,
          stale: retry || result.kind === "stale",
        },
        reason: result.kind === "cancelled" ? "Description read cancelled." : result.reason,
      });
    }
  }
  /** Join old preparation/disposal before preparing only the newest frozen draft generation. */
  private scheduleSummaryPreparation() {
    const state = this.snapshot;
    if (
      !state.visit ||
      !state.summary?.draft ||
      !state.summary.observation ||
      state.summary.stale ||
      state.summary.reading
    )
      return;
    const visit = state.visit,
      oldWork = this.work,
      handle = state.prepared?.handleId;
    this.abort?.abort();
    const attempt = state.attempt + 1;
    this.show({ phase: "destination", prepared: null, attempt, reason: "", focus: 0 });
    this.summaryQueue = this.summaryQueue
      .then(async () => {
        await oldWork?.catch(() => undefined);
        if (handle && !(await this.disposeHandle(handle))) {
          if (this.isCurrent(visit, attempt)) this.reopen(this.cleanupReason);
          return;
        }
        // F3 comes here too: a cleanup that failed before gets another try.
        for (const id of Array.from(this.undisposed)) await this.disposeHandle(id);
        if (!this.isCurrent(visit, attempt)) return;
        const current = this.snapshot.summary;
        if (
          !current?.draft ||
          !current.observation ||
          current.stale ||
          current.reading ||
          current.discard
        )
          return;
        this.start({
          kind: "describe",
          source: current.observation.revision,
          originalObservationId: current.observation.observationId,
          description: summaryDescription(current.draft),
        });
      })
      .catch(() => {
        if (this.isCurrent(visit, attempt))
          this.reopen("The previous summary check could not settle. Summary kept.");
      });
  }
  /** Keep cursor-only edits local and invalidate write authority synchronously for actual text changes. */
  editSummary(edit: SummaryEdit, visit?: symbol | null, attempt?: number) {
    const state = this.snapshot,
      summary = state.summary;
    if (
      (visit !== undefined && state.visit !== visit) ||
      (attempt !== undefined && state.attempt !== attempt) ||
      !state.visit ||
      !summary?.draft ||
      summary.discard ||
      summary.saveRequested ||
      state.details ||
      state.phase === "applying" ||
      state.phase === "result" ||
      this.ending
    )
      return;
    const draft = editSummaryDraft(summary.draft, edit);
    this.publish({ summary: { ...summary, draft }, focus: 0 });
    if (draft.text !== summary.draft.text) this.scheduleSummaryPreparation();
  }
  /** Save what a remembered Enter asked for, once its check has passed. The text was locked meanwhile. */
  private continueRequestedSave() {
    const { visit, attempt, summary } = this.snapshot;
    if (visit && summary?.saveRequested && this.summaryReady()) this.apply(visit, attempt);
  }
  /**
   * Whether an Enter is the rest of a held one that the summary field got. It must not save a
   * preview nobody read, nor open a review once the save has closed the field.
   */
  isHeldSummaryEnter(key: KeyEvent) {
    const now = performance.now();
    const isHeld =
      ["enter", "return"].includes(key.name) && now - this.lastSummaryEnter < HELD_ENTER_MS;
    this.lastSummaryEnter = isHeld ? now : Number.NEGATIVE_INFINITY;
    return isHeld;
  }
  /** Count the Enter that opened the field from the menu, so the rest of a held one can't act on it. */
  noteMenuEnter() {
    this.lastSummaryEnter = performance.now();
  }
  /** Expose only the currently bound exact composite. An earlier Enter waits as `saveRequested`. */
  summaryReady() {
    const s = this.snapshot;
    return (
      s.operation === "describe" &&
      s.phase === "confirmation" &&
      !this.work &&
      !this.ending &&
      !s.summary?.stale &&
      !s.summary?.discard &&
      !s.summary?.reading &&
      !s.summary?.hidden &&
      !s.details &&
      Boolean(
        s.summary?.draft &&
        s.prepared?.request.kind === "describe" &&
        s.prepared.description === summaryDescription(s.summary.draft),
      )
    );
  }
  /** Retain every returned observation before disposal, including late reads from cancelled/closed presentation. */
  private async disposeSummaryObservation(id: string) {
    this.summaryObservations.add(id);
    try {
      await this.runtime?.descriptions?.dispose(id);
      this.summaryObservations.delete(id);
      return true;
    } catch {
      this.cleanupReason = "Description observation cleanup is unconfirmed.";
      this.publish({ refreshFailed: true, reason: this.cleanupReason });
      return false;
    }
  }
  /** Dispose observations separately from original native read/command settlement. */
  private async disposeSummaryObservations() {
    for (const id of this.summaryObservations) await this.disposeSummaryObservation(id);
    return this.summaryObservations.size === 0;
  }
  /** Return a compact notice only from the actual settled raw/native verdict. */
  private cleanSummaryNotice(
    result: import("../../extension-api/types").ExtensionVcsMutationResult,
  ) {
    if (
      result.kind !== "ran" ||
      !["completed", "no-op"].includes(result.verdict.outcome) ||
      result.description?.kind !== "read" ||
      result.description.comparison !== "exact" ||
      result.change.kind !== "read" ||
      result.isWorkingCopyStale ||
      result.verdict.warnings.length ||
      result.process.exitCode !== 0 ||
      result.process.signal ||
      result.process.wasInterrupted ||
      !result.process.terminalRestored
    )
      return null;
    return result.verdict.outcome === "no-op" ? "Summary unchanged." : "Summary saved.";
  }
  /** Admit quiet editor return only from complete native proof; snapshot-only effects stay attention. */
  private hasCleanEditorResult(
    result: import("../../extension-api/types").ExtensionVcsMutationResult,
  ) {
    if (
      result.kind !== "ran" ||
      !["completed", "no-op"].includes(result.verdict.outcome) ||
      result.description?.kind !== "read" ||
      result.description.comparison !== "editor-authored" ||
      result.change.kind !== "read" ||
      result.isWorkingCopyStale ||
      result.verdict.warnings.length ||
      result.verdict.notes.length ||
      result.process.exitCode !== 0 ||
      result.process.signal ||
      result.process.wasInterrupted ||
      !result.process.terminalRestored
    )
      return false;
    return ["Description saved.", "Description unchanged."].includes(result.verdict.headline);
  }
  /** Execute a visible generation's local action; all repository Apply/refresh work uses the existing path. */
  summaryAction(
    action: SummaryAction,
    visit: symbol | null,
    attempt: number,
    expected?: HistorySummaryState | null,
  ) {
    const s = this.snapshot,
      summary = s.summary;
    if (
      s.operation !== "describe" ||
      s.visit !== visit ||
      s.attempt !== attempt ||
      !summary ||
      this.ending ||
      (expected !== undefined && expected !== summary)
    )
      return;
    if (action === "save") {
      if (!visit) return;
      if (this.summaryReady()) this.apply(visit, attempt);
      else if (isSummaryCheckPending(s) && summary.draft!.text !== summary.draft!.original)
        this.publish({ summary: { ...summary, saveRequested: true }, focus: 0 });
      return;
    }
    if (action === "keep") {
      this.summaryCloseIntent = null;
      this.summaryCloseNavigation = false;
      this.show({
        summary: {
          ...summary,
          discard: false,
          saveRequested: false,
        },
        details: false,
        focus: 0,
        scroll: 0,
      });
      if (
        s.phase === "destination" &&
        !s.prepared &&
        !this.work &&
        summary.draft &&
        !summary.stale &&
        !summary.reading
      )
        this.scheduleSummaryPreparation();
      return;
    }
    if (action === "discard") {
      if (!summary.discard) return;
      if (visit)
        void this.cancelVisit(visit, attempt, true).then(() => this.continueSummaryClose());
      else this.closeResult(attempt);
      return;
    }
    if (action === "cancel" || action === "interrupt") {
      if (visit) void this.cancelVisit(visit, attempt);
      return;
    }
    if (action === "clear" || action === "recover") {
      this.editSummary({ kind: action });
      return;
    }
    if (action === "hide" && s.phase === "applying") {
      // The user takes the history back while the save runs: nothing restores when it settles.
      this.controller.endOperationView();
      this.publish({ modal: null, summary: { ...summary, hidden: true } });
      return;
    }
    if (action === "close") {
      this.closeResult(attempt);
      return;
    }
    if (action === "retry-refresh") {
      void this.retryRefresh(attempt);
      return;
    }
    if (
      action === "retry-summary" &&
      s.phase === "result" &&
      !s.refreshFailed &&
      !this.work &&
      summaryRetryAllowed(s.result, s.prepared, summary.observation)
    ) {
      // Retrying means the user is editing again: a close intent stored earlier is stale, and so
      // is its navigation flag (Discard must restore normally).
      this.summaryCloseIntent = null;
      this.summaryCloseNavigation = false;
      this.visitRan = false;
      this.show({
        visit: Symbol("describe-retry"),
        attempt: attempt + 1,
        phase: "destination",
        result: null,
        prepared: null,
        summary: { ...summary, hidden: false },
        reason: "",
        details: false,
        focus: 0,
      });
      this.scheduleSummaryPreparation();
      return;
    }
    if (action === "retry-prepare") {
      this.scheduleSummaryPreparation();
      return;
    }
    if (
      (action === "retry-read" || action === "retry-current") &&
      visit &&
      !summary.reading &&
      s.phase !== "result" &&
      s.phase !== "applying"
    ) {
      const captured = s.sources[0];
      const loaded = this.controller
        .getSnapshot()
        .rows.filter((row) => row.commit.logicalId === captured?.logicalId);
      if (
        !captured?.logicalId ||
        (!summary.exactRetry && new Set(loaded.map((row) => row.commit.revisionId)).size > 1)
      ) {
        this.publish({
          reason: "Revision changed.",
        });
        return;
      }
      const source = summary.exactRetry ? captured : (summary.observation?.revision ?? captured);
      const handle = s.prepared?.handleId,
        previousQueue = this.summaryQueue,
        previousWork = this.work;
      this.abort?.abort();
      const abort = new AbortController();
      this.abort = abort;
      const next = attempt + 1;
      this.show({
        attempt: next,
        phase: "destination",
        prepared: null,
        summary: { ...summary, reading: true, stale: true },
        reason: "",
        focus: 0,
        scroll: 0,
      });
      void this.track(async () => {
        await previousWork?.catch(() => undefined);
        await previousQueue;
        const cleaned =
          (!handle || (await this.disposeHandle(handle))) && (await this.retryCleanup());
        if (!this.isCurrent(visit, next)) return;
        if (!cleaned) {
          this.show({
            summary: { ...this.snapshot.summary!, reading: false },
            reason: this.cleanupReason,
            refreshFailed: true,
          });
          return;
        }
        this.publish({ refreshFailed: false });
        await this.readSummary(visit, next, source, abort.signal, true);
      });
    }
  }

  /** Decode a complete paste once, atomically refusing invalid encoding or newly multiline text. */
  pasteSummary(bytes: Uint8Array, frame: HistoryMutationModalFrame) {
    const s = this.snapshot;
    if (s.summary?.saveRequested) return;
    this.lastSummaryEnter = Number.NEGATIVE_INFINITY;
    if (
      !hasSummaryEditorRoom(frame.terminalWidth, frame.terminalHeight) ||
      s.summary?.discard ||
      s.details ||
      ["applying", "result"].includes(s.phase)
    )
      return;
    try {
      this.editSummary({
        kind: "insert",
        text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      });
    } catch {
      if (s.summary?.draft)
        this.publish({
          summary: {
            ...s.summary,
            draft: { ...s.summary.draft, notice: "Paste is not valid UTF-8. Summary kept." },
          },
        });
    }
  }

  /** Give the field all input before history commands, including release/repeat and resize boundaries. */
  private handleSummaryKey(key: KeyEvent, frame: HistoryMutationModalFrame) {
    const s = this.snapshot,
      summary = s.summary;
    if (!summary || key.eventType === "release") return true;
    const isHeldEnter = this.isHeldSummaryEnter(key);
    if (["enter", "return"].includes(key.name)) this.lastSummaryEnter = performance.now();
    if (summary.saveRequested) {
      // The text is on its way. Only taking it back does anything, a second Enter included.
      if (key.name === "escape" || (key.ctrl && key.name === "c"))
        this.summaryAction("keep", s.visit, s.attempt);
      return true;
    }
    const layout = historySummaryLayout(this, frame);
    const name = key.name;
    const tabFocus = (includeField: boolean) => {
      const positions = [
        ...(includeField ? [0] : []),
        ...layout.actions.map((action) => action.focusIndex),
      ];
      const index = positions.indexOf(s.focus);
      this.publish({
        focus:
          positions[
            (Math.max(0, index) + (key.shift ? positions.length - 1 : 1)) % positions.length
          ] ?? 0,
      });
    };
    if (key.ctrl && name === "o") {
      if (summary.draft)
        this.publish({
          summary: {
            ...summary,
            draft: {
              ...summary.draft,
              notice: "Close summary editing before switching repository. Summary kept.",
            },
          },
        });
      return true;
    }
    if (key.ctrl && name === "c") {
      this.summaryAction(s.phase === "applying" ? "interrupt" : "cancel", s.visit, s.attempt);
      return true;
    }
    if (summary.discard && name === "escape") {
      // Like a click on the prompt's `[Esc]`. A held Esc that opened the prompt doesn't answer it.
      if (!key.repeated && key.eventType !== "repeat")
        this.summaryAction("keep", s.visit, s.attempt);
      return true;
    }
    if (layout.overflow && (name === "pageup" || name === "pagedown")) {
      this.updateView({
        scroll: Math.max(
          0,
          s.scroll + (name === "pageup" ? -1 : 1) * Math.max(1, layout.body.length),
        ),
      });
      return true;
    }
    if (
      layout.tooSmall &&
      !summary.discard &&
      !s.details &&
      s.phase !== "applying" &&
      s.phase !== "result"
    ) {
      if (layout.overflow && ["pageup", "pagedown"].includes(name)) {
        this.updateView({
          scroll: Math.max(
            0,
            s.scroll + (name === "pageup" ? -1 : 1) * Math.max(1, layout.body.length),
          ),
        });
        return true;
      }
      if (name === "escape") this.summaryAction("cancel", s.visit, s.attempt);
      return true;
    }
    if (
      summary.discard ||
      s.details ||
      s.phase === "applying" ||
      s.phase === "result" ||
      !summary.draft
    ) {
      if (name === "pageup" || name === "pagedown" || name === "up" || name === "down")
        this.updateView({
          scroll: Math.max(0, s.scroll + (["pageup", "up"].includes(name) ? -1 : 1) * 3),
        });
      else if (name === "tab") tabFocus(false);
      else if (
        ["enter", "return"].includes(name) &&
        !key.repeated &&
        key.eventType !== "repeat" &&
        (s.focus > 0 || layout.actions[0]?.keyLabel === "Enter")
      ) {
        if (!isHeldEnter)
          (s.focus
            ? layout.actions.find((action) => action.focusIndex === s.focus)
            : layout.actions[0]
          )?.run();
      } else
        layout.actions
          .find((action) => action.keyLabel.toLowerCase() === (name === "escape" ? "esc" : name))
          ?.run();
      return true;
    }
    if (name === "escape") this.summaryAction("cancel", s.visit, s.attempt);
    else if (name === "f3")
      this.summaryAction(summary.stale ? "retry-current" : "retry-prepare", s.visit, s.attempt);
    else if (name === "tab") tabFocus(true);
    else if (["enter", "return"].includes(name)) {
      if (!isHeldEnter && !key.repeated && key.eventType !== "repeat") {
        if (s.focus) layout.actions.find((action) => action.focusIndex === s.focus)?.run();
        else this.summaryAction("save", s.visit, s.attempt);
      }
    } else if (key.ctrl && name === "u") this.editSummary({ kind: "clear" });
    else if (key.ctrl && name === "y") this.editSummary({ kind: "recover" });
    else if ((key.ctrl || key.meta || key.super) && name === "z")
      this.editSummary({ kind: key.shift ? "redo" : "undo" });
    else if ((key.ctrl || key.meta || key.super) && name === "a")
      this.editSummary({ kind: "select-all" });
    else if (["left", "right", "home", "end"].includes(name))
      this.editSummary({
        kind: "move",
        to: name as "left" | "right" | "home" | "end",
        extend: key.shift,
      });
    else if (name === "backspace" || name === "delete") this.editSummary({ kind: name });
    else if (!key.ctrl && !key.meta && !key.option && !key.super && !key.hyper) {
      const value =
        name === "space"
          ? " "
          : key.sequence && !key.sequence.startsWith("\x1b")
            ? key.sequence
            : name.length === 1
              ? key.shift
                ? name.toUpperCase()
                : name
              : "";
      if (value) this.editSummary({ kind: "insert", text: value });
    }
    return true;
  }

  /** Test the visit and generation before any callback changes active operation state. */
  private isCurrent(visit: symbol, attempt: number) {
    return (
      !this.closed &&
      !this.ending &&
      this.snapshot.visit === visit &&
      this.snapshot.attempt === attempt
    );
  }
  /** End membership once without changing the controller's review range or reading position. */
  private finish(visit: symbol) {
    if (this.snapshot.visit !== visit) return;
    const rebaseResultInline = this.hasBuiltInRebasePresentation();
    this.customVisit = false;
    this.customModal = null;
    this.publish({
      visit: null,
      find: null,
      foundDestination: null,
      rebaseResultInline,
    });
    // The busy refusal stops being true with the visit; other notices stay.
    if (this.controller.getSnapshot().notice === HISTORY_BUSY_NOTICE) this.controller.setNotice("");
  }
  /** Await abort/readback/disposal before returning to ordinary history or shutting down. */
  cancelVisit(visit: symbol, attempt?: number, discardSummary = false): Promise<void> {
    if (
      !this.closed &&
      !discardSummary &&
      this.snapshot.visit === visit &&
      this.snapshot.summary?.saveRequested
    ) {
      this.summaryAction("keep", visit, this.snapshot.attempt);
      return Promise.resolve();
    }
    if (
      !this.closed &&
      !discardSummary &&
      this.snapshot.operation === "describe" &&
      this.snapshot.visit === visit &&
      this.snapshot.phase !== "applying" &&
      this.snapshot.summary?.draft &&
      this.snapshot.summary.draft.text !== this.snapshot.summary.draft.original
    ) {
      this.show({ summary: { ...this.snapshot.summary, discard: true }, focus: 1 });
      return Promise.resolve();
    }
    if (attempt !== undefined && this.snapshot.attempt !== attempt) return Promise.resolve();
    if (this.ending) return this.ending;
    if (this.snapshot.visit !== visit) return Promise.resolve();
    this.forgetEditKey();
    const prepared = this.snapshot.prepared;
    const work = this.work;
    const searchClosing = this.destinationSearch?.close();
    this.destinationSearch = null;
    const restoringSummary =
      this.snapshot.operation === "describe" && this.snapshot.phase === "applying"
        ? this.snapshot.summary
        : null;
    let resumeSummary = false;
    let settle!: () => void;
    this.ending = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const ending = this.ending;
    this.publish({
      attempt: this.snapshot.attempt + 1,
      reason:
        this.snapshot.phase === "applying"
          ? this.snapshot.operation === "abandon" ||
            this.snapshot.operation === "split" ||
            this.usesCreationDock()
            ? "Interrupting action…"
            : "Interrupting. Checking what happened..."
          : "Cancelling action…",
    });
    this.abort?.abort();
    void (async () => {
      try {
        await searchClosing;
        await work?.catch(() => undefined);
        await this.queue;
        if (prepared) await this.disposeHandle(prepared.handleId);
        if (
          !this.closed &&
          restoringSummary?.draft &&
          this.snapshot.result?.kind === "not-run" &&
          !this.visitRan
        ) {
          try {
            await this.runtime?.settlePending?.();
            this.show({
              phase: "destination",
              summary: {
                ...restoringSummary,
                hidden: false,
                discard: Boolean(this.summaryCloseIntent),
              },
              prepared: null,
              result: null,
              reason: "Cancelled before the command started. Summary kept.",
              focus: this.summaryCloseIntent ? 1 : 0,
              details: false,
            });
            resumeSummary = true;
            return;
          } catch {
            this.publish({
              refreshFailed: true,
              reason: "Native description cleanup is unconfirmed. Summary kept.",
            });
          }
        }
        await this.retryCleanup();
        if (this.snapshot.operation === "describe" || this.snapshot.operation === "describe-editor")
          await this.disposeSummaryObservations();
        this.finish(visit);
        if (!this.closed) {
          if (this.visitRan || this.snapshot.refreshFailed || this.undisposed.size)
            this.show({
              phase: "result",
              reason: this.unresolvedReason() || this.snapshot.reason,
              refreshFailed: this.snapshot.refreshFailed || this.undisposed.size > 0,
              details: false,
              resultNotice: null,
              focus: 0,
              scroll: 0,
              ...(!retainsOperationDetails(this.snapshot.operation)
                ? { prepared: null, request: null, sources: [] }
                : {}),
            });
          else {
            // The dock unmounts in this pass, so the opening view comes back with it.
            if (this.historyUnchanged && !this.summaryCloseNavigation) this.restoreOpeningView();
            this.publish({
              phase: "idle",
              modal: null,
              summary: null,
              prepared: null,
              result: null,
              request: null,
              sources: [],
              reason: "",
              providerText: "",
              details: false,
            });
          }
        }
      } finally {
        if (this.ending === ending) this.ending = null;
        settle();
        if (resumeSummary && !this.snapshot.summary?.discard) this.scheduleSummaryPreparation();
        this.continueSummaryClose();
      }
    })();
    return ending;
  }
  /** Shut down before history/runtime/session teardown. */
  async shutdown() {
    if (this.checkingTimer !== null) clearTimeout(this.checkingTimer);
    this.checkingTimer = null;
    if (this.summaryCheckingTimer !== null) clearTimeout(this.summaryCheckingTimer);
    this.summaryCheckingTimer = null;
    if (!this.cancelAdmission()) this.finishOpening(false);
    const visit = this.snapshot.visit;
    this.closed = true;
    this.stopController();
    if (visit) await this.cancelVisit(visit);
    else await this.work?.catch(() => undefined);
    await this.summaryQueue;
    await this.disposeSummaryObservations();
    await this.retryCleanup();
  }
  /** Dismiss only the notice generation that supplied this callback. */
  dismissResultNotice(attempt = this.snapshot.attempt) {
    if (!this.closed && this.snapshot.attempt === attempt && this.snapshot.resultNotice) {
      if (
        this.snapshot.operation === "describe" &&
        this.snapshot.summary?.hidden &&
        this.snapshot.phase === "result"
      )
        this.closeResult(attempt);
      else this.publish({ resultNotice: null });
    }
  }
  /** Close attention, keeping only unresolved refresh or cleanup recovery. */
  closeResult(attempt = this.snapshot.attempt) {
    if (this.snapshot.phase !== "result" || this.snapshot.attempt !== attempt) return;
    this.unreadOutcome = "";
    if (
      (this.snapshot.operation === "describe" || this.snapshot.operation === "describe-editor") &&
      this.summaryObservations.size
    ) {
      if (this.closingRefusal) return;
      this.closingRefusal = true;
      const work = this.work;
      this.summaryQueue = this.summaryQueue
        .then(async () => {
          await work?.catch(() => undefined);
          const cleaned = await this.disposeSummaryObservations();
          this.closingRefusal = false;
          if (cleaned && this.snapshot.attempt === attempt) this.closeResult(attempt);
        })
        .catch(() => {
          this.closingRefusal = false;
          this.publish({ refreshFailed: true, reason: "Description cleanup is unconfirmed." });
        });
      return;
    }
    if (this.customVisit && this.snapshot.visit) {
      if (this.closingRefusal) return;
      this.closingRefusal = true;
      const visit = this.snapshot.visit;
      void (async () => {
        try {
          await this.work;
          if (this.isCurrent(visit, attempt) && this.snapshot.phase === "result")
            this.resumeCustom(visit);
        } finally {
          this.closingRefusal = false;
        }
      })();
    } else {
      // A refusal or no-op closes back to the view the operation opened with; an applied result
      // keeps the focus its refresh reported.
      if (this.historyUnchanged && !this.summaryCloseNavigation) this.restoreOpeningView();
      this.publish({
        phase: "idle",
        modal: null,
        summary: null,
        details: false,
        resultNotice: null,
        ...(!this.snapshot.refreshFailed || this.snapshot.operation !== "rebase"
          ? {
              result: null,
              prepared: null,
              request: null,
              sources: [],
              ...(!this.snapshot.refreshFailed ? { reason: "", providerText: "" } : {}),
            }
          : {}),
      });
    }
    this.continueSummaryClose();
  }
  /**
   * Retry a failed post-run refresh without replaying the mutation. A caller's `shouldApply` that
   * turns the new rows away leaves the attempt failed and unchanged, for that caller to retry. Its
   * `onFailure` gets the error in place of the status line.
   */
  async retryRefresh(
    attempt = this.snapshot.attempt,
    shouldApply: () => boolean = () => true,
    onFailure?: (error: unknown) => void,
  ) {
    if (
      this.closed ||
      this.work ||
      this.snapshot.attempt !== attempt ||
      !this.snapshot.refreshFailed
    )
      return;
    let refreshed = false;
    await this.track(async () => {
      if (!(await this.retryCleanup(!onFailure))) {
        this.publish({ reason: this.unresolvedReason(), refreshFailed: true });
        onFailure?.(new Error(this.cleanupReason));
        return;
      }
      let deferred = false;
      let failure = "";
      refreshed = await this.controller.refreshAfterMutation(
        () => {
          if (this.closed || this.snapshot.attempt !== attempt) return false;
          deferred = !shouldApply();
          return !deferred;
        },
        this.pendingRemovedIds,
        undefined,
        isHistoryRecoveryOperation(this.snapshot.operation) ? "problems-only" : "all",
        this.pendingSuccessor,
        onFailure &&
          ((error) => {
            failure = sanitizeTerminalLine(error instanceof Error ? error.message : String(error));
            onFailure(error);
          }),
      );
      if (deferred) return;
      if (refreshed) this.acceptResultFocus();
      this.refreshDiagnostic = refreshed
        ? ""
        : failure || this.controller.getSnapshot().notice || "History couldn’t be refreshed.";
      this.publish({
        reason: this.snapshot.phase === "result" ? this.unreadOutcome : "",
        providerText: this.refreshDiagnostic,
        refreshFailed: !refreshed,
        ...(refreshed ? { focus: 0 } : {}),
        ...(refreshed && this.snapshot.phase === "idle"
          ? { result: null, prepared: null, request: null, sources: [] }
          : {}),
      });
    });
    if (
      refreshed &&
      this.snapshot.attempt === attempt &&
      this.snapshot.phase === "result" &&
      ((!this.snapshot.result && !this.unreadOutcome) ||
        (isHistoryRecoveryOperation(this.snapshot.operation) &&
          isCleanRecoveryResult(this.snapshot.result)) ||
        (this.usesCreationDock() &&
          (isCleanCreationResult(this.snapshot.result) ||
            isCleanEditResult(this.snapshot.result)))) &&
      !this.snapshot.visit
    ) {
      const editNotice = editResultNotice(this.snapshot.result);
      this.closeResult(attempt);
      if (editNotice) this.controller.setNotice(editNotice);
    }
  }
  /** Name an endpoint by the id its row shows. */
  private shownId({ revisionId }: { revisionId: string }) {
    return this.shownIds.get(revisionId) ?? revisionId;
  }
  /** Reference a shown commit by the id JJ has recorded for it since. */
  private recordedRef(commit: ExtensionVcsHistoryCommit) {
    const ref = toHistoryMutationRevisionRef(commit);
    const recorded = [...this.shownIds].findLast(([, shown]) => shown === commit.revisionId);
    return recorded ? { ...ref, revisionId: recorded[0] } : ref;
  }
  /** Compare the confirmed Rebase with its new preview, which follows what JJ only recorded. */
  private rememberShownIds(
    confirmed: ExtensionVcsMutationRequest,
    refreshed: ExtensionVcsMutationRequest,
  ) {
    if (confirmed.kind !== "rebase" || refreshed.kind !== "rebase") return;
    const before = [...confirmed.sources, confirmed.destination];
    const after = [...refreshed.sources, refreshed.destination];
    for (const [index, { revisionId }] of after.entries())
      if (before[index] && before[index].revisionId !== revisionId)
        this.shownIds.set(revisionId, this.shownId(before[index]));
  }
  /** Reference every captured source, topmost first, for one Rebase request. */
  private rebaseSources() {
    const [first, ...others] = this.snapshot.sources.map((source) => this.recordedRef(source));
    return [first!, ...others] as const;
  }
  /**
   * List what moves by the ids its rows show, with the sources that sit on nothing else that moves,
   * and how many have no loaded row. The last preview's own list decides, topmost first; before
   * there is one, the loaded rows tell what sits on the sources.
   */
  movedRevisions() {
    const { sources, withDescendants, moved } = this.snapshot;
    const sourceIds = sources.map((source) => source.revisionId);
    if (!withDescendants) return { ids: sourceIds, lowest: sources, hidden: 0 };
    const { ids, hidden } = moved
      ? this.matchRows(moved)
      : { ids: this.withRowsOnTop(sourceIds), hidden: [] };
    return {
      ids: [...ids],
      lowest: sources.filter((source) => !source.parentRevisionIds.some((id) => ids.has(id))),
      hidden: hidden.length,
    };
  }
  /** Give each revision the id its row shows, and list the ones without a loaded row. */
  private matchRows(revisions: readonly ExtensionVcsMutationRevision[]) {
    const commits = this.controller.getSnapshot().rows.map((row) => row.commit);
    const rowIds = new Set(commits.map((commit) => commit.revisionId));
    const byChange = new Map(commits.map((commit) => [commit.logicalId, commit]));
    const ids = new Set<string>();
    const hidden: ExtensionVcsMutationRevision[] = [];
    for (const revision of revisions) {
      const id = this.shownId(revision);
      // JJ gives the working copy a new id when another command records it; its row has the old one.
      const row = byChange.get(revision.logicalId);
      if (rowIds.has(id)) ids.add(id);
      else if (row && isSameRevision(row, revision)) ids.add(row.revisionId);
      else {
        ids.add(id);
        hidden.push(revision);
      }
    }
    return { ids, hidden };
  }
  /** Add every loaded row that sits on one of these revisions. */
  private withRowsOnTop(revisionIds: Iterable<string>) {
    const ids = new Set(revisionIds);
    // History lists children first, so one pass from the bottom reaches everything on top.
    for (const { commit } of this.controller.getSnapshot().rows.toReversed())
      if (commit.parentRevisionIds.some((id) => ids.has(id))) ids.add(commit.revisionId);
    return ids;
  }
  /** Say why the rows can't show everything that a finished check lists as moving. */
  private movedRefusal(
    sources: readonly { revisionId: string }[],
    moved: readonly ExtensionVcsMutationRevision[] | undefined,
  ) {
    const movedIds = new Set(moved?.map((revision) => revision.revisionId));
    if (!moved || !sources.every((source) => movedIds.has(source.revisionId)))
      return "Hunk could not read everything that moves with this rebase.";
    const { ids, hidden } = this.matchRows(moved);
    // A divergent row can't be matched with its new version, so look for one left over on the stack.
    const hiddenChanges = new Set(hidden.map((revision) => revision.logicalId));
    const onTop = this.withRowsOnTop([...this.movedRevisions().ids, ...ids]);
    const isOutdated = this.controller
      .getSnapshot()
      .rows.some(
        ({ commit }) =>
          commit.logicalId !== undefined &&
          hiddenChanges.has(commit.logicalId) &&
          onTop.has(commit.revisionId) &&
          !ids.has(commit.revisionId),
      );
    return isOutdated
      ? "A revision on top changed after history was loaded. Refresh history, then try again."
      : null;
  }
  /** Find where the revision went that was highlighted at `R`, when it's one of those that moved. */
  private movedRevisionFrom(
    { request, facts }: NonNullable<HistoryOperationSnapshot["prepared"]>,
    result: Extract<NonNullable<HistoryOperationSnapshot["result"]>, { kind: "ran" }>,
  ) {
    const opened = this.rebaseOpenedOn;
    if (
      !opened ||
      request.kind !== "rebase" ||
      result.verdict.outcome !== "completed" ||
      result.change.kind !== "read"
    )
      return undefined;
    const source = (facts.moved ?? request.sources).find(
      (candidate) =>
        this.shownId(candidate) === opened.revisionId || isSameRevision(opened, candidate),
    );
    if (!source) return undefined;
    const entry = result.change.value.revisions.find((change) =>
      change.before.some((revision) => revision.revisionId === source.revisionId),
    );
    if (!entry) return source;
    // One version before and one after leaves no doubt; the provider's own choice covers the rest.
    return entry.before.length === 1 && entry.after.length === 1 ? entry.after[0] : undefined;
  }
  /** Apply the exact result hint after refresh, preserving Split's visible fallback. */
  private acceptResultFocus() {
    this.pendingRemovedIds = [];
    this.pendingSuccessor = undefined;
    if (
      this.pendingSelectAfter &&
      (this.snapshot.operation !== "describe" ||
        Boolean(this.snapshot.summary && !this.snapshot.summary.hidden && this.snapshot.modal))
    ) {
      if (this.snapshot.operation === "abandon")
        this.controller.highlightLoadedRevision(this.pendingSelectAfter.revisionId);
      else {
        const selected = this.highlight(this.pendingSelectAfter);
        if (this.snapshot.operation === "split")
          this.publish({
            selectionNotice: selected ? "" : "The first part is outside this history view.",
          });
      }
    }
    this.pendingSelectAfter = null;
  }
  /**
   * Close without applying: the row highlighted when the operation opened is highlighted again,
   * in the view it opened with. A visit that captured nothing restores nothing.
   */
  private restoreOpeningView() {
    this.controller.restoreOperationView();
  }
  /** Select only a loaded exact/logical revision under the existing controller policy. */
  highlight(commit: { revisionId: string; logicalId?: string }): boolean {
    if (this.controller.highlightLoadedRevision(commit.revisionId)) return true;
    this.controller.setNotice(
      `Revision ${commit.logicalId ?? commit.revisionId} is outside this history view.`,
    );
    return false;
  }
  /** Preserve the shared target/arity refusal seam for callers using the current history. */
  resolveTargets(arity: "one" | "one-or-more") {
    const targets = this.controller.getOperationTargets();
    const selection = this.controller.getSelection();
    if (
      targets.kind !== "ready" ||
      (targets.source === "highlight" && (selection?.count ?? 0) > 1) ||
      (arity === "one" && targets.revisionIds.length !== 1)
    ) {
      this.controller.setNotice("Select the required revisions explicitly before this action.");
      return null;
    }
    const rows = this.controller.getSnapshot().rows;
    const commits = targets.revisionIds.map(
      (id) => rows.find((row) => row.commit.revisionId === id)?.commit,
    );
    if (commits.some((commit) => !commit || commit.isImmutable)) {
      this.controller.setNotice("A selected revision is unavailable or immutable.");
      return null;
    }
    return Object.freeze(commits as ExtensionVcsHistoryCommit[]);
  }
  /** Key a custom slot closer so an old picker cannot dismiss a later modal. */
  openModal(modal: HistoryMutationModal) {
    const visit = this.snapshot.visit;
    if (
      !visit ||
      this.closed ||
      this.ending ||
      this.snapshot.refreshFailed ||
      this.undisposed.size ||
      this.snapshot.phase !== "destination" ||
      this.snapshot.prepared
    )
      return () => {};
    this.customVisit = true;
    this.abort?.abort();
    const wrapped: HistoryMutationModal = {
      ...modal,
      handleKey: (key, frame) => {
        if (this.snapshot.visit !== visit || this.snapshot.modal !== wrapped) return true;
        if (key.ctrl && key.name === "c" && key.eventType !== "release") {
          void this.cancelVisit(visit);
          return true;
        }
        if (key.eventType === "release") return true;
        if (key.name === "enter" || key.name === "return") {
          if (key.eventType === "repeat" || key.repeated) return true;
          this.enqueue(visit, () => {
            if (this.snapshot.modal === wrapped)
              modal.handleKey(key, {
                ...frame,
                highlighted: this.controller.getSelectedRow()?.commit ?? null,
              });
          });
          return true;
        }
        return modal.handleKey(key, {
          ...frame,
          highlighted: this.controller.getSelectedRow()?.commit ?? null,
        });
      },
    };
    this.customModal = wrapped;
    this.publish({
      modal: wrapped,
      phase: "destination",
      attempt: this.snapshot.attempt + 1,
      prepared: null,
      reason: "",
    });
    return () => {
      if (this.snapshot.visit === visit && this.snapshot.modal === wrapped)
        void this.cancelVisit(visit);
    };
  }
  /** Keep custom destination input inside its owner and the history navigation/search lane. */
  hasCustomModal() {
    return this.customModal !== null && this.snapshot.modal === this.customModal;
  }
  /** Change presentation-only focus/details/scroll without touching source membership. */
  updateView(
    update: Pick<Partial<HistoryOperationSnapshot>, "focus" | "details" | "scroll" | "scrollWidth">,
    expected?: Pick<HistoryOperationSnapshot, "visit" | "attempt" | "phase">,
  ) {
    if (
      expected &&
      (expected.visit !== this.snapshot.visit ||
        expected.attempt !== this.snapshot.attempt ||
        expected.phase !== this.snapshot.phase)
    )
      return;
    if (
      update.details &&
      (isHistoryRecoveryOperation(this.snapshot.operation) ||
        this.snapshot.operation === "squash" ||
        this.snapshot.operation === "abandon" ||
        this.hasBuiltInRebasePresentation() ||
        this.snapshot.operation === "split" ||
        ["squash", "abandon", "split"].includes(
          this.snapshot.prepared?.request.kind ?? this.snapshot.request?.kind ?? "",
        ))
    )
      return;
    this.show(update);
  }
  /** Dispatch phase input; dock navigation passes through, modal input remains modal. */
  handleKey(key: KeyEvent, frame: HistoryMutationModalFrame): boolean {
    const s = this.snapshot;
    // A key held on Edit keeps arriving here while JJ works, and is still the same press after.
    // Cancelling the visit forgets it.
    if (s.operation === "edit" && s.visit)
      this.lastEdit = { ...this.lastEdit, at: performance.now() };
    if (this.ending) return true;
    if (s.operation === "describe") return this.handleSummaryKey(key, frame);
    if (s.operation === "describe-editor") {
      if (key.eventType === "release" || key.eventType === "repeat" || key.repeated) return true;
      if (s.phase === "preparing" && ((key.ctrl && key.name === "c") || key.name === "escape")) {
        if (s.visit) void this.cancelVisit(s.visit);
        return true;
      }
      const layout = historyEditorLayout(this, frame);
      if (
        layout.maxScroll &&
        ["up", "down", "pageup", "pagedown", "home", "end"].includes(key.name)
      ) {
        const amount =
          key.name === "up"
            ? -1
            : key.name === "down"
              ? 1
              : (key.name === "pageup" ? -1 : 1) * layout.bodyRows;
        this.updateView(
          {
            scroll:
              key.name === "home"
                ? 0
                : key.name === "end"
                  ? layout.maxScroll
                  : Math.max(0, Math.min(layout.maxScroll, layout.top + amount)),
          },
          s,
        );
        return true;
      }
      const action = layout.actions.find(
        (item) =>
          item.keyLabel ===
          (key.ctrl && key.name === "c" ? "Esc" : key.name === "escape" ? "Esc" : key.name),
      );
      if (action) action.run();
      return true;
    }
    if (key.ctrl && key.name === "c") {
      if (s.visit) void this.cancelVisit(s.visit);
      else this.closeResult();
      return true;
    }
    if (key.eventType === "release") return s.modal?.presentation === "overlay";
    const repeat = key.eventType === "repeat" || key.repeated;
    const plain = !key.ctrl && !key.meta && !key.option && !key.super && !key.hyper;
    if (this.hasBuiltInRebasePresentation()) this.rebaseFrame = frame;
    if (s.find && this.hasBuiltInRebasePresentation() && rebaseDockLayout(this, frame).tooSmall) {
      if (plain && !repeat && key.name === "escape") void this.cancelVisit(s.visit!, s.attempt);
      return true;
    }
    if (s.find) {
      if (!plain) return false;
      if (key.name === "escape") {
        if (!repeat) this.closeDestinationSearch(s.visit!, s.attempt);
      } else if (key.name === "enter" || key.name === "return") {
        if (!repeat) {
          if (s.find.phase === "matches") this.chooseDestinationSearch(s.visit!, s.attempt);
          else this.submitDestinationSearch(s.visit!, s.attempt);
        }
      } else if (key.name === "up" || key.name === "down") {
        this.destinationSearch?.move(key.name === "up" ? -1 : 1);
      } else return false;
      return true;
    }
    if (this.usesCreationDock()) {
      if (!plain) return s.phase === "applying";
      if (
        key.name === "space" &&
        (s.creationEntry !== "insert" || key.shift) &&
        s.phase !== "applying"
      )
        return false;
      const layout = creationPickerLayout(s, frame, this.creationActions(frame));
      const keys = ["space", "enter", "return", "escape"];
      if (layout.overflow && ["pageup", "pagedown"].includes(key.name)) {
        this.updateView(
          {
            scroll: Math.min(
              layout.maxScroll,
              Math.max(
                0,
                layout.top + (key.name === "pageup" ? -layout.bodyRows : layout.bodyRows),
              ),
            ),
          },
          s,
        );
        return true;
      }
      if (s.phase === "applying") return true;
      if (s.phase === "result") {
        if (repeat) return keys.includes(key.name);
        if (key.name === "escape" || key.name === "enter" || key.name === "return") {
          this.forgetEditKey();
          this.closeResult(s.attempt);
        } else if (key.name === "r" && s.refreshFailed) void this.retryRefresh(s.attempt);
        else return false;
        return true;
      }
      if (!keys.includes(key.name)) return false;
      if (repeat) return true;
      const actions = this.creationActions(frame, true);
      if (key.name === "escape") actions.cancel();
      else if (layout.tooSmall || !s.creation) return true;
      else if (key.name === "enter" || key.name === "return") actions.create();
      else actions.selectBefore();
      return true;
    }
    if (
      this.hasBuiltInRebasePresentation() &&
      ["destination", "preparing", "applying", "result"].includes(s.phase)
    ) {
      this.rebaseFrame = frame;
      const layout = rebaseDockLayout(this, frame);
      if (!plain) return false;
      if (
        repeat &&
        !["up", "down", "home", "end", "j", "k", "pageup", "pagedown"].includes(key.name)
      )
        return true;
      if (s.find) return true; // The existing Find branch above owns its field and keys.
      if (layout.overflow && ["pageup", "pagedown"].includes(key.name)) {
        this.updateView(
          {
            scroll: Math.max(
              0,
              Math.min(
                layout.maxScroll,
                layout.top + (key.name === "pageup" ? -1 : 1) * layout.bodyRows,
              ),
            ),
          },
          s,
        );
        return true;
      }
      if (key.name === "escape") {
        if (s.phase === "result") this.closeResult(s.attempt);
        else if (s.phase !== "applying") void this.cancelVisit(s.visit!, s.attempt);
        return true;
      }
      if (layout.tooSmall || s.phase === "applying") return true;
      if (s.phase === "result") {
        if (key.name === "r" && s.refreshFailed) void this.retryRefresh(s.attempt);
        else if (["up", "down", "home", "end", "j", "k"].includes(key.name)) return false;
        return true;
      }
      if (["enter", "return"].includes(key.name)) this.previewDestination(s.visit!, s.attempt);
      // `i` edits a summary and `e` changes the working copy in ordinary history; during Rebase
      // they do nothing, with no refusal.
      else if ((key.name === "e" || key.name === "i") && !key.shift) return true;
      else if (key.name === "s" && !key.shift) this.toggleDescendants(s.visit!, s.attempt);
      else if (key.sequence === "F" || (key.shift && key.name === "f"))
        this.openDestinationSearch(s.visit!, s.attempt);
      else if (
        key.name === "o" ||
        key.sequence === "A" ||
        key.sequence === "B" ||
        (key.shift && ["a", "b"].includes(key.name))
      )
        this.choosePlacement(
          s.visit!,
          key.name === "o" ? "onto" : key.name === "a" || key.sequence === "A" ? "after" : "before",
          s.attempt,
        );
      else return false;
      return true;
    }
    const recovery = isHistoryRecoveryOperation(s.operation);
    if (recovery || s.operation === "abandon" || s.operation === "split") {
      const layout = recovery ? recoveryDockLayout(this, frame) : abandonDockLayout(this, frame);
      // Another key in between ends a held Enter, so the next one is a new press.
      if (s.operation === "abandon" && !["enter", "return"].includes(key.name))
        this.lastAbandonEnter = Number.NEGATIVE_INFINITY;
      if (!plain || repeat) return true;
      if (s.operation === "abandon" && ["enter", "return"].includes(key.name)) {
        // The rest of a held Enter must not answer a question that just came again.
        const now = performance.now();
        const isHeld = now - this.lastAbandonEnter < FIRST_REPEAT_MS;
        this.lastAbandonEnter = now;
        if (this.abandonAskedAgain && isHeld) return true;
        this.abandonAskedAgain = false;
      }
      if (recovery && s.visit && key.name === "escape") {
        void this.cancelVisit(s.visit, s.attempt);
        return true;
      }
      if (
        (recovery || s.operation === "abandon") &&
        s.phase === "result" &&
        s.result &&
        ["enter", "return"].includes(key.name)
      ) {
        this.closeResult(s.attempt);
        return true;
      }
      if (layout.overflow && ["pageup", "pagedown"].includes(key.name)) {
        this.updateView(
          {
            scroll: Math.min(
              layout.maxScroll,
              Math.max(0, layout.top + (key.name === "pageup" ? -1 : 1) * layout.bodyRows),
            ),
            scrollWidth: frame.terminalWidth,
          },
          s,
        );
        return true;
      }
      const action = layout.actions.find(
        (action) =>
          action.keyLabel ===
          (key.name === "escape"
            ? "Esc"
            : ["enter", "return"].includes(key.name)
              ? "Enter"
              : key.name),
      );
      if (action) action.run();
      else if (
        ["up", "down", "j", "k", "pageup", "pagedown", "home", "end"].includes(key.name) &&
        s.phase !== "applying" &&
        s.operation !== "split"
      )
        return false;
      return true;
    }
    if (
      s.operation === "squash" &&
      ["destination", "preparing", "result"].includes(s.phase) &&
      plain
    ) {
      const layout = squashDockLayout(this, frame);
      if (layout.overflow && ["pageup", "pagedown"].includes(key.name)) {
        this.updateView(
          {
            scroll: Math.min(
              layout.maxScroll,
              Math.max(0, layout.top + (key.name === "pageup" ? -1 : 1) * layout.bodyRows),
            ),
          },
          s,
        );
        return true;
      }
    }
    if (s.operation === "squash" && s.phase === "result") {
      if (!plain || repeat) return true;
      if (key.name === "escape" || key.name === "enter" || key.name === "return")
        this.closeResult(s.attempt);
      else if (key.name === "r" && s.refreshFailed) void this.retryRefresh(s.attempt);
      return true;
    }
    if (s.phase === "destination" && !s.details) {
      if (!plain) return false;
      const hasDetails = destinationLayout(this, frame).actions.some(
        (action) => action.id === "details",
      );
      if (s.operation === "rebase" && (key.sequence === "F" || (key.shift && key.name === "f"))) {
        if (!repeat) this.openDestinationSearch(s.visit!, s.attempt);
        return true;
      }
      if (s.operation === "squash" && (key.name === "d" || key.name === "tab")) return true;
      const name =
        key.shift && key.name === "a"
          ? "A"
          : key.shift && key.name === "b"
            ? "B"
            : key.sequence === "A" || key.sequence === "B"
              ? key.sequence
              : key.name;
      if (["escape", "return", "enter", "o", "A", "B", "tab"].includes(name)) {
        if (repeat) return true;
        if (name === "escape") void this.cancelVisit(s.visit!);
        else if (name === "tab" && hasDetails)
          this.updateView({ focus: (s.focus + (key.shift ? 2 : 1)) % 3 });
        else if (name === "return" || name === "enter") {
          if (s.operation !== "squash" && s.focus === 2 && hasDetails)
            this.updateView({ details: true, scroll: 0 });
          else if (s.operation !== "squash" && s.focus === 1 && hasDetails)
            void this.cancelVisit(s.visit!);
          else if (s.operation === "rebase" && destinationLayout(this, frame).tooSmall) return true;
          else if (s.operation !== "squash" || !squashDockTooSmall(frame))
            this.previewDestination(s.visit!, s.attempt);
        } else if (s.operation === "rebase")
          this.choosePlacement(
            s.visit!,
            name === "o" ? "onto" : name === "A" ? "after" : "before",
            s.attempt,
          );
        return true;
      }
      return false;
    }
    if (s.phase === "preparing" || s.phase === "applying") {
      if (
        s.operation === "squash" &&
        s.phase === "preparing" &&
        plain &&
        ["up", "down", "j", "k", "pageup", "pagedown", "home", "end"].includes(key.name)
      )
        return false;
      if (plain && key.name === "escape" && !repeat && s.phase === "preparing")
        void this.cancelVisit(s.visit!);
      return true;
    }
    if (s.phase === "confirmation" || s.phase === "result" || s.details) {
      if (!plain || repeat) return true;
      const layout = planHistoryOperationOverlay(this, frame);
      const tooSmall = layout.tooSmall;
      if (tooSmall) {
        if (key.name === "escape" || key.name === "enter" || key.name === "return") {
          if (s.details) this.updateView({ details: false, scroll: 0 });
          else if (s.phase === "result") this.closeResult(s.attempt);
          else if (s.visit) void this.cancelConfirmation(s.visit, s.attempt);
          else this.closeResult();
        }
        return true;
      }
      if (key.name === "escape") {
        if (s.details) this.updateView({ details: false, scroll: 0 });
        else if (s.phase === "result") this.closeResult(s.attempt);
        else if (s.visit) void this.cancelConfirmation(s.visit, s.attempt);
        else this.closeResult();
      } else if (key.name === "tab" && !s.details)
        this.updateView({
          focus: (s.focus + (key.shift ? -1 : 1) + layout.actions.length) % layout.actions.length,
        });
      else if (key.name === "return" || key.name === "enter") {
        if (s.details) this.updateView({ details: false, scroll: 0 });
        else layout.actions.find((action) => action.focused)?.run();
      } else if (
        !key.shift &&
        !s.details &&
        s.phase === "confirmation" &&
        this.confirmationToggles().some((toggle) => toggle.key === key.name)
      ) {
        const toggle = this.confirmationToggles().find((toggle) => toggle.key === key.name)!;
        void this.toggleConfirmation(toggle.id, s.visit!, s.attempt);
      } else if (["up", "down", "pageup", "pagedown", "home", "end"].includes(key.name)) {
        const layout = planHistoryOperationOverlay(this, frame);
        const delta =
          key.name === "up"
            ? -1
            : key.name === "down"
              ? 1
              : (key.name === "pageup" ? -1 : 1) * layout.bodyRows;
        this.updateView({
          scroll:
            key.name === "home"
              ? 0
              : key.name === "end"
                ? layout.maxScroll
                : Math.max(0, Math.min(layout.maxScroll, layout.top + delta)),
        });
      }
      return true;
    }
    return false;
  }
}
