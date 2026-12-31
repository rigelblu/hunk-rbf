import { rebasePresentationKey, type LogRebasePresentation } from "./rebasePresentation";
import { createHistoryLaneCheckpoint, planHistoryPage } from "../../core/history/lanePlanner";
import type {
  HistoryCommit,
  HistoryGraphRow,
  HistoryLaneCheckpoint,
} from "../../core/history/types";
import {
  historyOperationTargets,
  reconcileRevisionMarks,
  revisionMark,
  revisionMarkLogicalFallbackEligible,
  revisionMarkSeenUnder,
  revisionMarkTraversalKey,
  type RevisionMark,
  type RevisionMarkResolution,
  type RevisionMarkStatus,
} from "../../core/history/revisionMarks";
import type { HistoryQueryTarget } from "../../core/history/queryReplacement";
import type { HistoryAcceptedInput } from "../../core/run/commandInputs";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import type { ExtensionVcsHistoryGraphStyle } from "../../extension-api/types";
import type { HistoryRuntime } from "../history/types";
import {
  blankRowsBelow,
  commitEntryHeight,
  LOG_DAY_HEADER_HEIGHT,
  LOG_ENTRY_HEIGHT,
  measureLogEntries,
  planLogViewportGeometry,
  type LogViewportGeometry,
} from "./geometry";
import {
  chooseHistoryQueryFocus,
  historyQueryFailureReason,
  historyQueryPageLimit,
  HISTORY_QUERY_BLANK_MESSAGE,
  HISTORY_QUERY_NEWEST_NOTICE,
  directGraphLinks,
} from "./queryReplacement";

import type { LogPresentation } from "./presentation";
import { changedFilesRoom, planChangedFileRows, type LogFileList } from "./changedFileRows";
import {
  enterFiles,
  historyFileEntries,
  isSameChange,
  planFileWindow,
  reconcileFiles,
  toggleFile,
  type FileSelection,
} from "./fileSelection";
import { HistoryFiles } from "./historyFiles";
import { historyNoticeLifetimeMs } from "./noticeLifetime";
import { historyNoticeText, NO_NOTICES, type HistoryNotices } from "./noticeLine";
export type { LogPresentation } from "./presentation";

/** Return whether traversal filters can omit commits between adjacent displayed rows. */
export function historyFiltersCanHideIntermediateCommits(input: HistoryRuntime["input"]) {
  return Boolean(
    input.all ||
    input.author !== undefined ||
    input.grep !== undefined ||
    input.since !== undefined ||
    input.until !== undefined ||
    Boolean(input.pathspecs?.length),
  );
}

/** Revisions on each side of the highlight whose files are read ahead. */
const FILES_READ_AHEAD = 10;

const MULTI_COMMIT_SELECTION_REFUSAL_NOTICE =
  "Multi-commit selection is unavailable when history traversal can hide or interleave commits.";

/** Tell whether every row between two is the parent of the one above it, so a range is one line. */
export function rowsFormParentChain(
  rows: readonly HistoryGraphRow[],
  firstIndex: number,
  secondIndex: number,
) {
  const newest = Math.min(firstIndex, secondIndex);
  const oldest = Math.max(firstIndex, secondIndex);
  if (newest < 0 || oldest >= rows.length) return false;
  for (let index = newest; index < oldest; index += 1) {
    const child = rows[index]!.commit;
    const parent = rows[index + 1]!.commit;
    if (!child.parentRevisionIds.includes(parent.revisionId)) return false;
  }
  return true;
}

/**
 * Return whether the query in force can hide or interleave commits between adjacent rows. An
 * applied expression always can, whatever the provider reports, so the guard reads the accepted
 * input and not the launch input.
 */
export function historyInputCanHideIntermediateCommits(input: HistoryAcceptedInput) {
  return input.kind === "expression" || historyFiltersCanHideIntermediateCommits(input);
}

/** What the revset editor needs to know about the query in force. */
export interface LogQueryState {
  /** The provider accepts expression input, so the editor may open. */
  editable: boolean;
  /** `launch` runs the launch input; `custom` runs an applied expression. */
  mode: "launch" | "custom";
  /** The accepted query's exact text when its source reported one; absent when it could not. */
  expression?: string;
  /** The launch row limit, shown beside the query and kept out of its text. */
  limit?: number;
  /** Counts accepted replacements, so a watcher or view can restart on a new query. */
  generation: number;
}

/** How one Apply or Reset ended; only `applied` changed anything. */
export type LogQueryResult =
  | { status: "applied"; mode: "launch" | "custom"; expression?: string }
  | { status: "failed"; reason: string }
  | { status: "aborted" }
  | { status: "obsolete" };

/** One Apply or Reset: the typed draft, or a return to the launch input. */
export type LogQueryRequest = { kind: "apply"; expression: string } | { kind: "reset" };

/**
 * A view the wheel scrolled independently of the selection: the revision of its top visible entry
 * and the rows of that entry scrolled off above the view. Kept by identity across reloads: the
 * exact revision, then its one logical (change) ID when that revision was rewritten.
 */
export interface LogDetachedView {
  revisionId: string;
  logicalId?: string;
  offset: number;
  /** Rows left blank below the end of history, which an open file list can cause. */
  blankRows?: number;
}

/** Describe a scrolled view whose top visible entry is `row`, `offset` rows into it. */
function detachedViewAt(row: HistoryGraphRow, offset: number, blankRows = 0): LogDetachedView {
  return {
    revisionId: row.commit.revisionId,
    ...(row.commit.logicalId ? { logicalId: row.commit.logicalId } : {}),
    offset,
    ...(blankRows ? { blankRows } : {}),
  };
}

/**
 * Settle a scrolled view's top identity once its exact revision or a revision with its logical ID
 * is loaded, so a rewritten top never makes a refresh read every page. A divergent revision shares
 * its logical ID with others, so only its exact revision settles it early.
 */
function isDetachedViewSettled(
  rows: readonly HistoryGraphRow[],
  view: LogDetachedView,
  historyDone: boolean,
) {
  return (
    historyDone ||
    rows.some(
      (row) =>
        row.commit.revisionId === view.revisionId ||
        (view.logicalId !== undefined &&
          row.commit.logicalId === view.logicalId &&
          !row.commit.isDivergent),
    )
  );
}

export interface LogSnapshot {
  marks: readonly RevisionMarkResolution[];
  /** Ordinary selection inputs waiting for their accepted navigation/identity boundary. */
  pendingMarkEdits?: number;
  /** Range keys wait for rows to load, so Esc has something to clear before a range shows. */
  rangeWaiting?: boolean;
  /** A jump or range key is still loading its target row. */
  navigating?: boolean;
  markStatus: RevisionMarkStatus;
  /** The last finished refresh failed with revisions selected; stays while the next one checks. */
  markRefreshFailed?: boolean;
  rows: readonly HistoryGraphRow[];
  selected: number;
  selectionAnchor: number | null;
  visualSelectionActive: boolean;
  top: number;
  /** Physical row offset inside a selected entry taller than the history body. */
  entryScroll: number;
  /** The wheel scrolled the view away from the selection; null while the view follows it. */
  detachedView?: LogDetachedView | null;
  /** The last submitted search query, repeated by next/previous match. */
  search: string;
  historyDone: boolean;
  loading: boolean;
  notice: string;
  presentation: LogPresentation;
  /** The highlighted revision's files show below it, unless an open action needs the rows. */
  filesShown?: boolean;
  /** The user's place in one change's files, and the ones they selected. */
  fileSelection?: FileSelection | null;
  /** Movement and selection keys go to the highlighted revision's files right now. */
  insideFiles?: boolean;
  scope?: HistoryRuntime["source"]["scope"];
  /** Always set by the controller; optional so hand-built snapshots stay valid. */
  query?: LogQueryState;
  /** Generation of the query whose range-review message has had its time on screen. */
  restrictionReadFor?: number;
  graphPreference?: ExtensionVcsHistoryGraphStyle;
  graphStyle?: ExtensionVcsHistoryGraphStyle;
  supportsNativeGraph?: boolean;
  stagingGraph?: boolean;
  /** A graph, refresh or query replacement is preparing a new accepted source. */
  sourceTransitionPending?: boolean;
  /** A revset query replacement is preparing a new accepted view. */
  queryTransitionPending?: boolean;
}

/**
 * What a refresh says when it worked: that it did, or only what the user must know. The last two
 * differ in the line that's already there: `problems-only` clears it, because the action it told of
 * is over, and `keep-notice` leaves it to be read.
 */
export type HistoryRefreshNotices = "all" | "problems-only" | "keep-notice";

/** Name the commit a mutation wrote in place of another, and the unchanged mark to carry there. */
interface HistoryMutationSuccessor {
  previousId: string;
  revisionId: string;
  captured?: { readonly mark: RevisionMark; readonly generation: number };
}

/** Find a row by immutable revision id, then by one unambiguous provider logical id. */
function findHistoryRowIndex(
  rows: readonly HistoryGraphRow[],
  identity: { revisionId: string; logicalId?: string } | undefined,
) {
  if (!identity) return -1;
  const exactIndex = rows.findIndex((row) => row.commit.revisionId === identity.revisionId);
  if (exactIndex >= 0 || !identity.logicalId) return exactIndex;
  let logicalIndex = -1;
  for (const [index, row] of rows.entries()) {
    if (row.commit.logicalId !== identity.logicalId) continue;
    if (logicalIndex >= 0) return -1;
    logicalIndex = index;
  }
  return logicalIndex;
}

/** Return the screen line to keep after a plan: where a fill moved the focused row, or `line`. */
function lineToKeep(geometry: LogViewportGeometry, line: number | null) {
  return geometry.backfilled && line !== null ? geometry.selectedRowOffset : line;
}

/** What a refresh keeps track of, with its graph parents when it was a row. */
type RefreshIdentity = Pick<HistoryCommit, "revisionId" | "logicalId"> &
  Partial<Pick<HistoryCommit, "parentRevisionIds" | "graphParentRevisionIds">>;

/**
 * Tell whether more pages could still say something new about an identity.
 *
 * A provider lists children before their parents. So once a parent is read, a revision that wasn't
 * read before it is gone. A logical id can still come back further down, or twice, so that needs
 * the complete history.
 */
function isHistoryIdentitySettled(
  rows: readonly HistoryGraphRow[],
  identity: RefreshIdentity,
  historyDone: boolean,
) {
  if (historyDone || rows.some((row) => row.commit.revisionId === identity.revisionId)) return true;
  if (identity.logicalId) return false;
  const parents = identity.graphParentRevisionIds ?? identity.parentRevisionIds ?? [];
  return rows.some((row) => parents.includes(row.commit.revisionId));
}

/** Distinguish an exact selection-preservation refusal from a provider failure. */
class HistoryGraphSwitchRefusal extends Error {}

interface HistoryRefreshCandidate {
  abort: AbortController;
  source?: HistoryRuntime["source"];
  accepted: boolean;
  closePromise?: Promise<void>;
}

/** Report candidates that can still replace the accepted source. */
function isPendingHistoryCandidate(candidate: HistoryRefreshCandidate | null) {
  return Boolean(candidate && !candidate.accepted && !candidate.abort.signal.aborted);
}

/** Where the list stood when an operation opened. */
interface OperationView {
  revisionId: string;
  logicalId?: string;
  top: number;
  /** How far the selected entry was scrolled to reach its description (an entry taller than the body). */
  entryScroll: number;
  selectedRowOffset: number | null;
  anchor: number | null;
  /** The scrolled view the operation opened with, if the wheel had detached it. */
  detachedView: LogDetachedView | null;
  bodyHeight: number;
  /** The review range the operation took over, by the revision at its other end. */
  takenRange?: { anchorId: string; isVisual: boolean };
  /** The user moved the highlight since: closing the operation leaves it where they put it. */
  userMoved?: boolean;
}

/** Retain interactive log state independently of renderer mount/unmount cycles. */
export class LogController {
  private source: HistoryRuntime["source"];
  private checkpoint: HistoryLaneCheckpoint = createHistoryLaneCheckpoint();
  private listeners = new Set<() => void>();
  private generation = 0;
  private abort = new AbortController();
  private loadingPromise: Promise<boolean> | null = null;
  private refreshPromise: Promise<boolean> | null = null;
  private handRefresh: Promise<boolean> | null = null;
  private acceptedRefreshCount = 0;
  private readonly beforeClose = new Set<() => void>();
  private refreshCandidate: HistoryRefreshCandidate | null = null;
  private navigationTarget: number | null = null;
  /** True while `last()` or `findMatch()` is still loading pages to find its target row. */
  private navigationSeeking = false;
  /** Range keys that wait for rows, and whether one of them is loading its own row now. */
  private waitingRange: { keys: number; loading: boolean } | null = null;
  private navigationPromise: Promise<void> | null = null;
  private navigationWaiters = new Set<() => void>();
  private selectionGeneration = 0;
  private closed = false;
  private admissionOpen = true;
  private pausePromise: Promise<void> | null = null;
  private pendingTransitions = new Set<Promise<unknown>>();
  private closePromise: Promise<void> | null = null;
  private pendingCleanup = new Set<Promise<void>>();
  private markGeneration = 0;
  private markEditGeneration = 0;
  private markEditFailures = 0;
  private markEditQueue: Promise<void> = Promise.resolve();
  private operationGeneration = 0;
  /** Traversal input the rows on screen were read under; a new mark records it with the scope. */
  private acceptedTraversalKey: string;
  /** The query the rows on screen came from: the launch input until an expression is applied. */
  private acceptedInput: HistoryAcceptedInput;
  private queryToken = 0;
  private queryCandidate: HistoryRefreshCandidate | null = null;
  private viewportBodyHeight = 1;
  private rebasePresentation: LogRebasePresentation | null = null;
  private readonly files = new HistoryFiles(() => this.repaintFiles());
  /** An open action hides the file list without closing it. */
  private filesHidden = false;
  /** An action is open: its keys and moves must not touch the file selection. */
  private filesSuspended = false;
  /** The revision whose files the user asked to go into before they were read. */
  private enterWhenRead: string | null = null;
  /** Said once the current change of rows has had its own say. */
  private fileNotice = "";
  private viewportWidth = 80;
  private viewportAnchorOffset: number | null = null;
  /** The view the current operation opened with; one per visit, consumed by its restore. */
  private operationView: OperationView | null = null;
  /** Told whenever the user moves the highlight, so an operation can let go of the history. */
  userNavigationListener: (() => void) | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  /** The range-review message's timer, kept with its query so one query starts only one. */
  private restrictionTimer: {
    generation: number;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  /** Every startup notice ever added, so that none shows twice. */
  private readonly startupNotices: Set<string>;
  /** What the snapshot's `notice` is made from; `publish` derives it. */
  private notices: HistoryNotices;
  /** Names the latest graph switch, so that one which waited gives way to it. */
  private graphSwitchToken = 0;
  /** A failed page ends paging as the last one does, but then nobody knows whether history is empty. */
  private pageFailed = false;
  private graphPreference: ExtensionVcsHistoryGraphStyle = "default";
  private graphCandidate:
    | (HistoryRefreshCandidate & { graph: boolean; preference: ExtensionVcsHistoryGraphStyle })
    | null = null;
  private snapshot: LogSnapshot;

  constructor(private readonly runtime: HistoryRuntime) {
    this.source = runtime.source;
    this.acceptedInput = runtime.initialHistoryInput ?? runtime.input;
    this.acceptedTraversalKey = revisionMarkTraversalKey(this.acceptedInput);
    const initialGraphStyle = runtime.source.graphStyle ?? "default";
    this.graphPreference = initialGraphStyle;
    const startupNotices = runtime.notices.map(sanitizeTerminalLine).filter(Boolean);
    this.startupNotices = new Set(startupNotices);
    this.notices = { ...NO_NOTICES, startup: startupNotices };
    this.snapshot = {
      rows: [],
      marks: [],
      markStatus: "ready",
      selected: 0,
      selectionAnchor: null,
      visualSelectionActive: false,
      top: 0,
      entryScroll: 0,
      search: "",
      historyDone: false,
      loading: false,
      notice: startupNotices.join(" • "),
      query: {
        editable: Boolean(runtime.queryReplacement),
        mode: runtime.initialHistoryInput ? "custom" : "launch",
        ...(runtime.source.expression !== undefined
          ? { expression: runtime.source.expression }
          : {}),
        ...(runtime.input.maxCount !== undefined ? { limit: runtime.input.maxCount } : {}),
        generation: 0,
      },
      graphPreference: this.graphPreference,
      graphStyle: initialGraphStyle,
      supportsNativeGraph: Boolean(runtime.source.openGraph),
      stagingGraph: false,
      sourceTransitionPending: false,
      queryTransitionPending: false,
      presentation: {
        graph: runtime.initialGraphView ?? false,
        unicode: !runtime.input.ascii && process.env.TERM !== "dumb",
        author: runtime.initialShowAuthor ?? true,
        date: runtime.initialShowDate ?? true,
        decorations: runtime.initialShowDecorations ?? true,
        workspaceNames: runtime.initialViewPreferences.historyWorkspaceNames ?? true,
        minimal: runtime.initialMinimal ?? false,
      },
    };
  }

  /** Pause new history work, join candidates and keep the accepted cursor available to resume. */
  quiesce() {
    if (this.pausePromise) return this.pausePromise;
    this.admissionOpen = false;
    this.beginRequest();
    this.navigationTarget = null;
    this.queryToken += 1;
    this.queryCandidate?.abort.abort();
    this.refreshCandidate?.abort.abort();
    this.files.rest();
    this.cancelStagingGraph();
    const settling = (async () => {
      for (;;) {
        const marks = this.markEditQueue;
        const work = [
          this.loadingPromise,
          this.refreshPromise,
          this.navigationPromise,
          marks,
          ...this.pendingTransitions,
          ...this.pendingCleanup,
          this.files.settled(),
        ].filter((item): item is Promise<unknown> => item !== null);
        await Promise.allSettled(work);
        if (
          !this.loadingPromise &&
          !this.refreshPromise &&
          !this.navigationPromise &&
          !this.pendingTransitions.size &&
          !this.pendingCleanup.size &&
          marks === this.markEditQueue
        )
          return;
      }
    })();
    this.pausePromise = settling;
    this.publishDroppedRange(true);
    void settling.finally(() => {
      if (this.pausePromise === settling) this.pausePromise = null;
    });
    return settling;
  }

  /** Reopen the same accepted history after the switch chooser cancels or fails. */
  resume() {
    if (this.closed) throw new Error("The history session is closed.");
    if (this.pausePromise) throw new Error("History is still finishing current work.");
    this.admissionOpen = true;
    this.readFilesNearHighlight();
  }

  /** Retain async source transitions until even their late-opened cursors have closed. */
  private trackTransition<T>(work: Promise<T>) {
    this.pendingTransitions.add(work);
    const settled = () => {
      this.pendingTransitions.delete(work);
    };
    void work.then(settled, settled);
    return work;
  }

  /** Return the immutable render snapshot. */
  getSnapshot = () => this.snapshot;

  /** Report navigation that has been requested but has not reached its row yet. */
  isNavigating() {
    return this.navigationTarget !== null || this.waitingRange !== null;
  }

  /** Subscribe one mounted surface to controller changes. */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private publish(patch: Partial<Omit<LogSnapshot, "notice">>, transitionOnly = false) {
    if (this.closed) return;
    const next = { ...this.snapshot, ...patch };
    const sourceTransitionPending = [
      this.graphCandidate,
      this.refreshCandidate,
      this.queryCandidate,
    ].some(isPendingHistoryCandidate);
    const queryTransitionPending = isPendingHistoryCandidate(this.queryCandidate);
    this.snapshot = {
      ...next,
      markRefreshFailed:
        next.marks.length > 0 &&
        (next.markStatus === "checking"
          ? this.snapshot.markRefreshFailed
          : next.markStatus === "refresh-failed"),
      notice: historyNoticeText(this.notices, {
        rowCount: next.rows.length,
        done: next.historyDone && !this.pageFailed,
        isAppliedQuery: next.query?.mode === "custom" && next.query.generation > 0,
      }),
      sourceTransitionPending,
      queryTransitionPending,
      rangeWaiting: this.waitingRange !== null,
      navigating: this.isNavigating(),
    };
    this.settleFileSelection();
    this.operationGeneration += 1;
    this.readFilesNearHighlight();
    for (const listener of this.listeners) {
      if (!transitionOnly) listener();
      else {
        try {
          listener();
        } catch {
          // A transition observer cannot cancel source preparation or override its accepted result.
        }
      }
    }
  }

  /** Read the files around the highlight while a list shows. An action never waits for them. */
  private readFilesNearHighlight() {
    const { rows, selected } = this.snapshot;
    const highlighted = rows[selected]?.commit;
    const selection = this.snapshot.fileSelection;
    const needsAll = Boolean(
      highlighted &&
      selection &&
      (selection.inside || selection.selected.size > 0) &&
      isSameChange(selection.change, highlighted),
    );
    const hasRoom = this.fileListRoom() > 0;
    if (
      !highlighted ||
      !this.admissionOpen ||
      this.filesHidden ||
      this.filesSuspended ||
      !this.source.readChangedFiles ||
      (!hasRoom && !needsAll)
    )
      return this.files.rest();
    // Files selected in a closed list still have to follow a new version of their change.
    if (!hasRoom) return this.files.want(this.source, [highlighted], true);
    const neighbors: HistoryCommit[] = [];
    for (let distance = 1; distance <= FILES_READ_AHEAD; distance += 1)
      for (const row of [rows[selected + distance], rows[selected - distance]])
        if (row) neighbors.push(row.commit);
    this.files.want(this.source, [highlighted, ...neighbors], needsAll);
  }

  /** Draw a new answer. No row above it moves and nothing is decided anew, so no generation counts it. */
  private repaintFiles() {
    if (this.closed) return;
    if (this.enterWhenRead && this.enterWhenRead === this.getSelectedRow()?.commit.revisionId)
      this.enterFiles();
    this.snapshot = { ...this.snapshot };
    this.settleFileSelection();
    this.clampViewport(this.viewportBodyHeight);
    for (const listener of this.listeners) listener();
  }

  /**
   * Bring the file selection in line with the rows, the highlight and the files read so far, after
   * every change to one of them. It writes to the snapshot and tells nobody.
   */
  private settleFileSelection() {
    const { rows, selected, historyDone } = this.snapshot;
    let selection = this.snapshot.fileSelection ?? null;
    let insideFiles = false;
    const highlighted = rows[selected]?.commit;
    if (this.enterWhenRead !== highlighted?.revisionId || !this.snapshot.filesShown)
      this.enterWhenRead = null;
    if (selection && !this.filesSuspended) {
      const { change } = selection;
      const isHighlighted = highlighted !== undefined && isSameChange(change, highlighted);
      const hasRoom = this.fileListRoom() > 0;
      if (!isHighlighted) {
        const isGone = historyDone && !rows.some((row) => isSameChange(change, row.commit));
        if (isGone && selection.selected.size > 0)
          this.sayAboutFiles("The selected files' revision is no longer shown.");
        // One selection at a time: a list that opens under another change takes its place.
        selection = isGone || hasRoom ? null : { ...selection, inside: false };
      } else {
        const state = this.files.stateFor(highlighted);
        if (
          selection.inside &&
          (!this.snapshot.filesShown || this.files.hasFailed(highlighted.revisionId))
        )
          selection = { ...selection, inside: false };
        if (
          change.revisionId !== highlighted.revisionId &&
          state.kind === "read" &&
          state.isCurrent &&
          state.isFull
        ) {
          const next = reconcileFiles(selection, highlighted, historyFileEntries(state.files));
          selection = next.selection;
          if (next.lost > 0)
            this.sayAboutFiles(
              next.lost === 1
                ? "1 selected file is no longer in this revision."
                : `${next.lost} selected files are no longer in this revision.`,
            );
        }
        insideFiles = selection.inside && hasRoom && state.kind === "read";
      }
    }
    this.snapshot = { ...this.snapshot, fileSelection: selection, insideFiles };
  }

  /** Say what happened to selected files, after what the same change of rows says for itself. */
  private sayAboutFiles(notice: string) {
    const isWaiting = this.fileNotice !== "";
    this.fileNotice = notice;
    if (isWaiting) return;
    queueMicrotask(() => {
      const said = this.fileNotice;
      this.fileNotice = "";
      this.setNotice([this.notices.said, said].filter(Boolean).join(" "));
    });
  }

  /** Wake the file selection once an action has its result or is closed. */
  resumeFiles() {
    if (!this.filesSuspended) return;
    this.filesSuspended = false;
    // Nothing holds the list's rows any more, and the next key can come before history is drawn.
    this.filesHidden = false;
    this.publish({});
  }

  /** Go into the open file list. Without files of this exact version there's nothing to go into. */
  enterFiles() {
    const highlighted = this.getSelectedRow()?.commit;
    if (!highlighted || !this.admissionOpen || this.filesSuspended || !this.fileListRoom()) return;
    this.files.retry(highlighted.revisionId);
    const state = this.files.stateFor(highlighted);
    const entries = state.kind === "read" && state.isCurrent ? historyFileEntries(state.files) : [];
    if (entries.length === 0) {
      // Two quick keys can be ahead of the provider, so the second one waits for the files.
      const isWaiting = state.kind === "reading" || (state.kind === "read" && !state.isCurrent);
      this.enterWhenRead = isWaiting ? highlighted.revisionId : null;
      return this.publish({});
    }
    this.enterWhenRead = null;
    this.clearNotice();
    this.rejoinSelection();
    // Read after those two: they may have brought the selection to a new version.
    const selection = enterFiles(this.snapshot.fileSelection, highlighted, entries);
    // Inside, the movement keys mean files, so a review range can't go on.
    this.publish({
      fileSelection: selection,
      selectionAnchor: null,
      visualSelectionActive: false,
    });
  }

  /** Go back out to the revision; its selected files stay selected. Returns whether it did. */
  leaveFiles() {
    this.enterWhenRead = null;
    const selection = this.snapshot.fileSelection;
    if (!selection?.inside || !this.snapshot.insideFiles) return false;
    this.publish({ fileSelection: { ...selection, inside: false } });
    return true;
  }

  /** Highlight a file by its path, going into the list when the user is outside. */
  focusFile(path: string) {
    if (!this.snapshot.insideFiles) this.enterFiles();
    const entries = this.fileEntries();
    const index = entries.findIndex((entry) => entry.path === path);
    if (!this.snapshot.insideFiles || index < 0) return false;
    this.moveToFile(index);
    return true;
  }

  /** Select or unselect the highlighted file. It waits until this exact version's files are read. */
  toggleFile() {
    const { fileSelection, insideFiles } = this.snapshot;
    const highlighted = this.getSelectedRow()?.commit;
    if (!fileSelection || !insideFiles || !highlighted) return;
    this.clearNotice();
    this.rejoinSelection();
    if (fileSelection.change.revisionId !== highlighted.revisionId) return;
    const entry = this.fileEntries().find(({ path }) => path === fileSelection.focusPath);
    if (!entry) return;
    if (!entry.file) return this.setNotice("This revision doesn't change that file.");
    this.publish({ fileSelection: toggleFile(fileSelection, entry.file) });
  }

  /**
   * Hand out the files an action on files takes. `checking` means a new version is still being
   * read, so nothing may act on them yet; `failed` that it couldn't be; `none` that the highlighted
   * revision has none in play. Ask before the action opens: that takes the user out of the files.
   */
  getFileSelection() {
    const selection = this.snapshot.fileSelection;
    const highlighted = this.getSelectedRow()?.commit;
    const isInside = Boolean(this.snapshot.insideFiles);
    if (
      !selection ||
      !highlighted ||
      !isSameChange(selection.change, highlighted) ||
      (!isInside && selection.selected.size === 0)
    )
      return Object.freeze({ kind: "none" as const });
    if (this.files.hasFailed(highlighted.revisionId))
      return Object.freeze({ kind: "failed" as const });
    const state = this.files.stateFor(highlighted);
    if (
      selection.change.revisionId !== highlighted.revisionId ||
      state.kind !== "read" ||
      !state.isCurrent ||
      !state.isFull
    )
      return Object.freeze({ kind: "checking" as const });
    const focused = historyFileEntries(state.files).find(
      ({ path }) => path === selection.focusPath,
    );
    return Object.freeze({
      kind: "ready" as const,
      commit: highlighted,
      files: Object.freeze([...selection.selected.values()]),
      highlightedFile: isInside ? focused?.file : undefined,
      changedCount: state.files.total,
    });
  }

  /** Tell whether the highlighted revision's list has room on screen. */
  hasFileList() {
    return this.fileListRoom() > 0;
  }

  /** Let go of the selected files, once an action has moved them. */
  clearFileSelection() {
    if (this.snapshot.fileSelection) this.publish({ fileSelection: null });
  }

  /** Tell whether the list draws the user's file: they're in it, or were when an action opened. */
  hasHighlightedFile() {
    const { insideFiles, fileSelection } = this.snapshot;
    if (insideFiles) return true;
    const highlighted = this.getSelectedRow()?.commit;
    return Boolean(
      this.filesSuspended &&
      fileSelection?.inside &&
      highlighted &&
      isSameChange(fileSelection.change, highlighted) &&
      this.hasFileList(),
    );
  }

  /** The places in the highlighted revision's list, also while only its last version is known. */
  private fileEntries() {
    const highlighted = this.getSelectedRow()?.commit;
    const state = highlighted && this.files.stateFor(highlighted);
    return state?.kind === "read" ? historyFileEntries(state.files) : [];
  }

  /** Highlight a file by its place, scrolling the list no more than it takes. */
  private moveToFile(index: number) {
    const selection = this.snapshot.fileSelection;
    const highlighted = this.getSelectedRow()?.commit;
    const state = highlighted && this.files.stateFor(highlighted);
    if (!selection || state?.kind !== "read") return;
    const entries = historyFileEntries(state.files);
    const target = Math.max(0, Math.min(entries.length - 1, index));
    this.clearNotice();
    this.rejoinSelection();
    const { start } = planFileWindow(
      {
        named: entries.length,
        all: state.files.total + (state.files.inheritedConflicts?.total ?? 0),
      },
      this.fileListRoom(),
      selection.top,
      target,
    );
    this.publish({
      fileSelection: { ...selection, focusPath: entries[target]!.path, top: start },
    });
  }

  /** Move through the files when keys go there. Returns whether they did. */
  private moveInFiles(target: (index: number, count: number) => number) {
    if (!this.admissionOpen || !this.snapshot.insideFiles) return false;
    const entries = this.fileEntries();
    const focusPath = this.snapshot.fileSelection?.focusPath;
    const index = Math.max(
      0,
      entries.findIndex((entry) => entry.path === focusPath),
    );
    this.moveToFile(target(index, entries.length));
    return true;
  }

  /** Return the rows a file list may take in this body, or 0 while none shows. */
  private fileListRoom(bodyHeight = this.viewportBodyHeight) {
    return this.snapshot.filesShown && !this.filesHidden && this.source.readChangedFiles
      ? changedFilesRoom(bodyHeight)
      : 0;
  }

  /** Plan the file list under a commit, the highlighted one unless a replacement asks for its own. */
  getFileList(
    bodyHeight = this.viewportBodyHeight,
    commit = this.snapshot.rows[this.snapshot.selected]?.commit,
  ): LogFileList | null {
    const room = this.fileListRoom(bodyHeight);
    return room && commit
      ? {
          revisionId: commit.revisionId,
          rows: planChangedFileRows(this.files.stateFor(commit), room, this.fileView(commit)),
          room,
        }
      : null;
  }

  /** What a commit's list draws of the user's place and selection, when both are its own. */
  private fileView(commit: HistoryCommit) {
    const selection = this.snapshot.fileSelection;
    return selection && isSameChange(selection.change, commit)
      ? { ...selection, isActive: this.hasHighlightedFile() }
      : undefined;
  }

  /** Report whether this history can name a revision's files. */
  canListFiles() {
    return Boolean(this.source.readChangedFiles);
  }

  /**
   * Show or hide the highlighted revision's files. The highlight keeps its screen line, unless a
   * full list wouldn't fit below it: then it moves up once, and closing the list leaves it there.
   * Near the end of history closing fills the blank rows, which can move it down once.
   */
  setFilesShown(shown: boolean) {
    if (!this.admissionOpen || shown === Boolean(this.snapshot.filesShown)) return;
    if (shown && !this.canListFiles())
      return this.setNotice("This history can't list a revision's files.");
    if (shown && !changedFilesRoom(this.viewportBodyHeight))
      return this.setNotice("The window is too small for a file list.");
    this.clearNotice();
    // A list opens where it can be seen, so a view the wheel moved comes back to the highlight.
    this.publish({ filesShown: shown, ...(shown ? { detachedView: null, entryScroll: 0 } : {}) });
    this.clampViewport(this.viewportBodyHeight);
    this.viewportAnchorOffset = this.planViewport().selectedRowOffset;
  }

  /** Load a bounded page; startup can reject the raw error, while later pages retain their notice. */
  async loadMore({ throwOnError = false }: { throwOnError?: boolean } = {}) {
    if (!this.admissionOpen) return false;
    if (this.loadingPromise) return this.loadingPromise;
    if (this.closed) return false;
    if (this.snapshot.historyDone) return true;
    const generation = this.generation;
    const source = this.source;
    const signal = this.abort.signal;
    this.publish({ loading: true });
    const loading = (async () => {
      try {
        const page = await source.read({ limit: 256, signal });
        if (generation !== this.generation || this.closed) return false;
        if (!page.done && page.commits.length === 0)
          throw new Error("VCS history returned an empty page before EOF.");
        const planned = planHistoryPage(this.graphCommits(page.commits), this.checkpoint);
        this.checkpoint = planned.checkpoint;
        const rows = [...this.snapshot.rows, ...planned.rows];
        this.publish({
          rows,
          scope: source.scope,
          historyDone: page.done,
        });
        return true;
      } catch (error) {
        if (!signal.aborted && generation === this.generation && !this.closed) {
          const rawMessage = error instanceof Error ? error.message : String(error);
          const notice =
            this.snapshot.graphStyle === "native"
              ? `Could not load more history: ${rawMessage.replace(/[.!?]$/, "")}. Loaded revisions kept.`
              : sanitizeTerminalLine(rawMessage);
          this.waitingRange = null;
          this.pageFailed = true;
          this.notices = { ...NO_NOTICES, pageError: sanitizeTerminalLine(notice) };
          this.publish({ historyDone: true });
          if (throwOnError) throw error;
          return false;
        }
        return false;
      } finally {
        if (generation === this.generation && !this.closed) {
          this.publish({ loading: false });
          // The last page, or a failed one, ends loading, so blank rows at the end now fill. Any page
          // can fill those of a scrolled view.
          if (this.snapshot.historyDone || this.snapshot.detachedView?.blankRows)
            this.clampViewport(this.viewportBodyHeight);
        }
      }
    })();
    this.loadingPromise = loading;
    try {
      return await loading;
    } finally {
      if (this.loadingPromise === loading) this.loadingPromise = null;
    }
  }

  /** Plan the mounted viewport with its current responsive heights and optional reading anchor. */
  planViewport(bodyHeight = this.viewportBodyHeight, width = this.viewportWidth) {
    return planLogViewportGeometry({
      detachedView: this.detachedPosition(),
      rows: this.snapshot.rows,
      selected: this.snapshot.selected,
      requestedTop: this.snapshot.top,
      bodyHeight,
      width,
      presentation: this.snapshot.presentation,
      rebase: this.rebasePresentation,
      files: this.getFileList(bodyHeight),
      groupByDay: !this.snapshot.presentation.graph,
      requestedSelectedRowOffset: this.viewportAnchorOffset,
      rowsComplete: this.snapshot.historyDone,
    });
  }

  /** Expose the exact row context currently used by viewport geometry. */
  getRebasePresentation() {
    return this.rebasePresentation;
  }

  /** Release view-local row presentation when history unmounts. */
  clearRebasePresentation() {
    this.setViewport(this.viewportWidth, this.viewportBodyHeight, null);
  }

  /** Keep the selected row near its screen line on resize, unless blank rows at the end fill. */
  setViewport(
    width: number,
    bodyHeight: number,
    rebase = this.rebasePresentation,
    filesHidden = this.filesHidden,
  ) {
    const safeWidth = Math.max(1, width),
      safeHeight = Math.max(1, bodyHeight);
    const changedPresentation =
      rebasePresentationKey(rebase) !== rebasePresentationKey(this.rebasePresentation) ||
      filesHidden !== this.filesHidden;
    if (
      safeWidth === this.viewportWidth &&
      safeHeight === this.viewportBodyHeight &&
      !changedPresentation
    )
      return;
    // Keep the line through a size too small for it, so the next size gives it back. Navigation
    // clears it.
    this.viewportAnchorOffset ??= this.planViewport().selectedRowOffset;
    this.viewportWidth = safeWidth;
    this.rebasePresentation = rebase;
    this.filesHidden = filesHidden;
    this.viewportBodyHeight = safeHeight;
    const { fileSelection = null, insideFiles = false } = this.snapshot;
    this.settleFileSelection();
    this.clampViewport(safeHeight);
    const isSettled =
      fileSelection === this.snapshot.fileSelection && insideFiles === this.snapshot.insideFiles;
    this.readFilesNearHighlight();
    if (changedPresentation || !isSettled) this.publish({});
  }

  /** Supply the same width/presentation to every geometry and oversized-entry calculation. */
  private entryDimensions(bodyHeight = this.viewportBodyHeight) {
    return {
      width: this.viewportWidth,
      presentation: this.snapshot.presentation,
      rebase: this.rebasePresentation,
      files: this.getFileList(bodyHeight),
    };
  }

  /** Keep the selected commit visible across grouped and graph viewport projections. */
  clampViewport(bodyHeight: number) {
    const safeHeight = Math.max(1, bodyHeight);
    this.viewportBodyHeight = safeHeight;
    const selected = Math.max(
      0,
      Math.min(Math.max(0, this.snapshot.rows.length - 1), this.snapshot.selected),
    );
    const detached = this.detachedPosition();
    const geometry = planLogViewportGeometry({
      ...this.entryDimensions(),
      requestedSelectedRowOffset: this.viewportAnchorOffset,
      rowsComplete: this.snapshot.historyDone,
      rows: this.snapshot.rows,
      selected,
      requestedTop: this.snapshot.top,
      bodyHeight: safeHeight,
      groupByDay: !this.snapshot.presentation.graph,
      detachedView: detached,
    });
    this.viewportAnchorOffset = lineToKeep(geometry, this.viewportAnchorOffset);
    // A resize or dock change keeps a scrolled view on its revision, re-clamped inside history. Blank
    // rows that filled up don't come back. A body too short to show any entry plans nothing, so it
    // can't say where the view belongs.
    const blankRows = Math.min(
      detached?.blankRows ?? 0,
      blankRowsBelow(geometry, this.snapshot.rows.length, safeHeight),
    );
    const detachedView = !detached
      ? null
      : geometry.entries.length &&
          (geometry.top !== detached.index ||
            geometry.topClip !== detached.offset ||
            blankRows !== (this.snapshot.detachedView?.blankRows ?? 0))
        ? detachedViewAt(this.snapshot.rows[geometry.top]!, geometry.topClip, blankRows)
        : (this.snapshot.detachedView ?? null);
    const selectionAnchor =
      this.snapshot.selectionAnchor === null
        ? null
        : Math.max(
            0,
            Math.min(Math.max(0, this.snapshot.rows.length - 1), this.snapshot.selectionAnchor),
          );
    const row = this.snapshot.rows[selected];
    const maximumScroll = row
      ? Math.max(
          0,
          commitEntryHeight(row, !this.snapshot.presentation.graph, this.entryDimensions()) -
            safeHeight,
        )
      : 0;
    const entryScroll = Math.min(this.snapshot.entryScroll, maximumScroll);
    if (
      entryScroll !== this.snapshot.entryScroll ||
      selected !== this.snapshot.selected ||
      selectionAnchor !== this.snapshot.selectionAnchor ||
      geometry.top !== this.snapshot.top ||
      detachedView !== (this.snapshot.detachedView ?? null)
    )
      this.publish({ selected, selectionAnchor, top: geometry.top, entryScroll, detachedView });
  }

  /** Resolve the scrolled view to a row index, or null when it is unset or its revision is gone. */
  private detachedPosition(snapshot: LogSnapshot = this.snapshot) {
    const view = snapshot.detachedView;
    if (!view) return null;
    const index = snapshot.rows.findIndex((row) => row.commit.revisionId === view.revisionId);
    if (index < 0) return null;
    // Only an open file list leaves blank rows, so closing it fills them.
    return { index, offset: view.offset, blankRows: this.fileListRoom() ? view.blankRows : 0 };
  }

  /**
   * Keep a scrolled view across replaced rows while its top revision is still among them, by
   * commit ID and then by one unambiguous logical ID, as the following view keeps its top.
   */
  private keptDetachedView(
    rows: readonly HistoryGraphRow[],
    view: LogDetachedView | null | undefined,
  ) {
    const index = view ? findHistoryRowIndex(rows, view) : -1;
    if (!view || index < 0) return null;
    return rows[index]!.commit.revisionId === view.revisionId
      ? view
      : detachedViewAt(rows[index]!, view.offset, view.blankRows);
  }

  /** Read more history once the given row and the rows after it reach the end of what is loaded. */
  private prefetchNear(index: number, visibleCount: number) {
    if (index + visibleCount >= this.snapshot.rows.length && !this.snapshot.historyDone)
      void this.loadMore();
  }

  /**
   * Scroll the view by wheel rows without moving the selection: inside the selected entry while it
   * is taller than the body and the view follows it, otherwise by moving the detached view. A turn
   * that moved the view reports user navigation once; a turn at a bound reports nothing.
   */
  scrollView(delta: number, viewportBodyHeight: number) {
    if (!this.admissionOpen || !delta) return false;
    const moved =
      (!this.snapshot.detachedView && this.shiftEntryScroll(delta, viewportBodyHeight)) ||
      this.shiftDetachedView(delta, viewportBodyHeight);
    if (moved) this.userNavigationListener?.();
    return moved;
  }

  /**
   * Move the detached view by `delta` rows, starting it from the current view when unset. Reaching
   * the selected entry taller than the body hands the rest to its `entryScroll`, so the entry has
   * one in-entry scroll. Like any navigation it clears the reading anchor.
   */
  private shiftDetachedView(delta: number, viewportBodyHeight: number) {
    const bodyHeight = Math.max(1, viewportBodyHeight);
    this.viewportBodyHeight = bodyHeight;
    const rows = this.snapshot.rows;
    if (!rows.length) return false;
    const groupByDay = !this.snapshot.presentation.graph;
    const { commitHeight, entryHeight } = measureLogEntries({
      ...this.entryDimensions(),
      rows,
      groupByDay,
      bodyHeight,
    });
    const height = (index: number) => entryHeight(index, 0);
    const current = this.planViewport(bodyHeight);
    // A body too short to show any entry has nothing to scroll.
    if (!current.entries.length) return false;
    // Leaving the selected tall entry carries its in-entry scroll into the detached view.
    const fromEntry =
      !this.snapshot.detachedView && current.top === this.snapshot.selected
        ? this.snapshot.entryScroll
        : 0;
    // A view that follows the selection repeats the day heading on its top entry; the detached
    // view lists headings only where days start, so that heading stands for the rows just above.
    const repeatedHeading =
      !this.snapshot.detachedView &&
      Boolean(current.entries[0]?.showDayHeader) &&
      height(current.top) === commitHeight(current.top)
        ? LOG_DAY_HEADER_HEIGHT
        : 0;
    /** Express a row position as its entry and the rows of it above the view. */
    const normalize = (startIndex: number, startOffset: number) => {
      let index = startIndex;
      let offset = startOffset;
      while (offset < 0 && index > 0) {
        index -= 1;
        offset += height(index);
      }
      offset = Math.max(0, offset);
      while (index < rows.length - 1 && offset >= height(index)) {
        offset -= height(index);
        index += 1;
      }
      return { index, offset };
    };
    const start = normalize(current.top, current.topClip + fromEntry - repeatedHeading);
    const { index, offset } = normalize(start.index, start.offset + delta);
    const planned = planLogViewportGeometry({
      ...this.entryDimensions(),
      rows,
      selected: this.snapshot.selected,
      requestedTop: index,
      bodyHeight,
      groupByDay,
      // The wheel shows more history, never more blank rows.
      detachedView: { index, offset, blankRows: blankRowsBelow(current, rows.length, bodyHeight) },
    });
    const moved = planned.top !== start.index || planned.topClip !== start.offset;
    this.prefetchNear(planned.entries.at(-1)?.index ?? planned.top, planned.entries.length);
    if (!moved) return false;
    this.viewportAnchorOffset = null;
    this.clearNotice();
    const selected = this.snapshot.selected;
    const entryScrollLimit = commitHeight(selected) - bodyHeight;
    if (planned.top === selected && entryScrollLimit > 0 && planned.topClip <= entryScrollLimit) {
      // The view reached the selected tall entry: the entry's own scroll takes over from here.
      this.publish({ detachedView: null, top: selected, entryScroll: planned.topClip });
      return true;
    }
    this.publish({
      detachedView: detachedViewAt(
        rows[planned.top]!,
        planned.topClip,
        blankRowsBelow(planned, rows.length, bodyHeight),
      ),
      top: planned.top,
      entryScroll: 0,
    });
    return true;
  }

  /**
   * Hands a scrolled view back to the selection, revealing the highlighted row, when the current
   * layout can't keep it (a Rebase destination step with no room for its pin). This isn't the
   * user's navigation: no listener fires and the selection stays, so an operation's opening view
   * still restores on Esc. A row taller than the body scrolls back to its first line. Returns
   * whether a scrolled view was rejoined.
   */
  rejoinSelection(viewportBodyHeight = this.viewportBodyHeight) {
    if (!this.snapshot.detachedView && !this.snapshot.entryScroll) return false;
    this.viewportAnchorOffset = null;
    this.publish({ detachedView: null, entryScroll: 0 });
    this.clampViewport(viewportBodyHeight);
    return true;
  }

  /** Select a target, optionally extending a contiguous range from the current focus. */
  select(index: number, viewportBodyHeight: number, { extend = false }: { extend?: boolean } = {}) {
    const unloaded = index >= this.snapshot.rows.length && !this.snapshot.historyDone;
    if (extend && (unloaded || this.isNavigating()))
      return this.extendWhenLoaded(() => index, viewportBodyHeight);
    return this.performSelect(index, viewportBodyHeight, extend);
  }

  /**
   * Start a request that replaces the current one, along with any range keys waiting for it. The
   * caller publishes that once its own state is complete, through `publishDroppedRange` when it
   * has nothing else to publish.
   */
  private beginRequest() {
    this.waitingRange = null;
    this.navigationSeeking = false;
    return ++this.selectionGeneration;
  }

  /** Tell subscribers that no range key waits any more, unless they already know. */
  private publishDroppedRange(transitionOnly = false) {
    if (this.snapshot.rangeWaiting && !this.waitingRange) this.publish({}, transitionOnly);
  }

  /**
   * Extend a range once its rows are loaded and any jump before it has landed, as if the keys had
   * come slowly. A plain navigation replaces the jump and its range keys. Esc, a failed load and a
   * Find without a match drop only the range keys.
   */
  private extendWhenLoaded(target: () => number, viewportBodyHeight: number) {
    if (!this.admissionOpen) return Promise.resolve();
    if (!this.isNavigating()) {
      this.beginRequest();
      this.clearNotice();
    }
    const range = (this.waitingRange ??= { keys: 0, loading: false });
    range.keys += 1;
    const run = async () => {
      try {
        if (this.closed || this.waitingRange !== range) return;
        range.loading = true;
        await this.performSelect(target(), viewportBodyHeight, true, true);
      } finally {
        range.keys -= 1;
        if (range.keys === 0 && this.waitingRange === range) {
          this.waitingRange = null;
          this.publish({});
        }
      }
    };
    const extending = this.trackNavigation(
      (this.navigationPromise ?? Promise.resolve()).then(run, run),
    );
    this.publish({});
    return extending;
  }

  /** Select a row as a request of its own, or as a later step (`continues`) of the current one. */
  private performSelect(
    index: number,
    viewportBodyHeight: number,
    extend: boolean,
    continues = false,
  ): Promise<void> {
    if (!this.admissionOpen) return Promise.resolve();
    this.userNavigationListener?.();
    // A later step keeps what the request already reported, such as a page that failed to load.
    if (!continues) this.clearNotice();
    this.viewportAnchorOffset = null;
    if (extend && historyInputCanHideIntermediateCommits(this.acceptedInput)) {
      this.setNotice(MULTI_COMMIT_SELECTION_REFUSAL_NOTICE);
      return Promise.resolve();
    }
    this.viewportBodyHeight = Math.max(1, viewportBodyHeight);
    const target = Math.max(0, index);
    const anchor = extend ? (this.snapshot.selectionAnchor ?? this.snapshot.selected) : null;
    if (anchor !== null && this.snapshot.rows.length > 0) {
      const loadedTarget = Math.max(0, Math.min(this.snapshot.rows.length - 1, target));
      if (!rowsFormParentChain(this.snapshot.rows, anchor, loadedTarget)) {
        if (
          this.snapshot.selectionAnchor === null ||
          this.snapshot.selectionAnchor === this.snapshot.selected
        ) {
          this.publish({ selectionAnchor: null, visualSelectionActive: false });
        }
        this.setNotice(MULTI_COMMIT_SELECTION_REFUSAL_NOTICE);
        return Promise.resolve();
      }
    }
    const requestGeneration = continues ? this.selectionGeneration : this.beginRequest();
    const deferExtendPublish = extend && target >= this.snapshot.rows.length;
    if (!deferExtendPublish) {
      this.publish({
        entryScroll: 0,
        detachedView: null,
        selectionAnchor: anchor,
        ...(!extend ? { visualSelectionActive: false } : {}),
      });
    }
    this.navigationTarget = target;
    const navigation = (async () => {
      while (
        target >= this.snapshot.rows.length &&
        !this.snapshot.historyDone &&
        !this.closed &&
        this.admissionOpen &&
        requestGeneration === this.selectionGeneration
      ) {
        await this.loadMore();
      }
      if (this.closed || !this.admissionOpen || requestGeneration !== this.selectionGeneration)
        return;
      if (extend && continues && !this.waitingRange) {
        this.navigationTarget = null;
        return;
      }
      const selected = Math.max(0, Math.min(this.snapshot.rows.length - 1, target));
      if (
        anchor !== null &&
        this.snapshot.rows.length > 0 &&
        !rowsFormParentChain(this.snapshot.rows, anchor, selected)
      ) {
        if (
          this.snapshot.selectionAnchor === null ||
          this.snapshot.selectionAnchor === this.snapshot.selected
        ) {
          this.publish({ selectionAnchor: null, visualSelectionActive: false });
        }
        this.setNotice(MULTI_COMMIT_SELECTION_REFUSAL_NOTICE);
        if (this.navigationTarget === target) this.navigationTarget = null;
        return;
      }
      // The wheel may have scrolled the old row while this one was loading.
      if (this.navigationTarget === target) this.navigationTarget = null;
      this.publish({
        selected,
        entryScroll: 0,
        detachedView: null,
        selectionAnchor:
          anchor === selected && !this.snapshot.visualSelectionActive ? null : anchor,
      });
      this.clampViewport(this.viewportBodyHeight);
      const visibleCount = planLogViewportGeometry({
        ...this.entryDimensions(),
        rows: this.snapshot.rows,
        selected: this.snapshot.selected,
        requestedTop: this.snapshot.top,
        bodyHeight: this.viewportBodyHeight,
        groupByDay: !this.snapshot.presentation.graph,
      }).entries.length;
      this.prefetchNear(target, visibleCount);
    })();
    return continues ? navigation : this.trackNavigation(navigation);
  }

  /**
   * Remember the view an operation opens with: the list top, where the selected row sits and which
   * row it is. Called once per operation, after queued navigation has settled and before the
   * operation's dock is first published, so the geometry is still the ordinary one.
   */
  beginOperationView() {
    // Keys that waited for the action replay at once, so its files let go before anything is drawn.
    this.filesSuspended = true;
    this.enterWhenRead = null;
    this.settleFileSelection();
    const row = this.getSelectedRow();
    this.operationView = row
      ? {
          revisionId: row.commit.revisionId,
          ...(row.commit.logicalId ? { logicalId: row.commit.logicalId } : {}),
          top: this.snapshot.top,
          entryScroll: this.snapshot.entryScroll,
          selectedRowOffset: this.planViewport().selectedRowOffset,
          anchor: this.viewportAnchorOffset,
          detachedView: this.snapshot.detachedView ?? null,
          bodyHeight: this.viewportBodyHeight,
        }
      : null;
  }

  /** End a review range that an operation took over; `restoreOperationView` gives it back. */
  releaseRange() {
    const { rows, selectionAnchor, visualSelectionActive } = this.snapshot;
    if (selectionAnchor === null) return;
    if (this.operationView)
      this.operationView = {
        ...this.operationView,
        takenRange: {
          anchorId: rows[selectionAnchor]!.commit.revisionId,
          isVisual: visualSelectionActive,
        },
      };
    this.publish({ selectionAnchor: null, visualSelectionActive: false });
  }

  /** Forget the captured view: the operation may have changed history, so its view is not coming back. */
  endOperationView() {
    this.operationView = null;
  }

  /**
   * The user moved the highlight while a finished operation's result was still docked: keep the
   * opening body height (a later operation key needs it) but never restore the opening view.
   */
  markOperationViewNavigated() {
    if (this.operationView) this.operationView = { ...this.operationView, userMoved: true };
  }

  /**
   * Take the captured view away without restoring it, for a user navigation that closes the
   * operation: the caller lands the clicked row at the body height the dock is giving back.
   */
  releaseOperationView() {
    const view = this.operationView;
    this.operationView = null;
    return view;
  }

  /**
   * Close an operation known to have left history unchanged: select the row that was highlighted
   * when it opened and put the list top back, at the full body height the dock is about to give
   * back. Runs once, in the pass that unmounts the dock; nothing stays pending, so later browsing
   * is never undone. Returns false when nothing was captured, so a stale visit restores nothing.
   */
  restoreOperationView() {
    const view = this.operationView;
    this.operationView = null;
    if (!view || view.userMoved || !this.admissionOpen || this.closed) return false;
    // The refresh matches rows by change identity; so does the restore, when the commit moved.
    let index = this.snapshot.rows.findIndex((row) => row.commit.revisionId === view.revisionId);
    if (index < 0 && view.logicalId)
      index = this.snapshot.rows.findIndex((row) => row.commit.logicalId === view.logicalId);
    // The operation closes, so its row annotations (a Rebase caption) go with its dock, and an open
    // file list is back; the saved offsets were measured that way.
    this.rebasePresentation = null;
    this.filesHidden = false;
    // A refresh while the operation was open may have rewritten or dropped the scrolled view's top.
    const detachedView = this.keptDetachedView(this.snapshot.rows, view.detachedView);
    if (index >= 0) {
      this.beginRequest();
      this.navigationTarget = null;
      this.setNavigationPromise(null);
      this.publish({
        selected: index,
        entryScroll: view.entryScroll,
        top: view.top,
        detachedView,
        ...this.returnRange(view, index),
      });
    } else {
      // The row left the list while the operation ran: keep the selection the refresh chose, and
      // still hand back the dock's scroll.
      this.publish({ top: view.top, detachedView });
    }
    this.viewportAnchorOffset = index >= 0 ? view.selectedRowOffset : null;
    this.clampViewport(view.bodyHeight);
    this.viewportAnchorOffset = view.anchor;
    return index >= 0;
  }

  /** Find the range an operation took over again, unless its other end has left the rows. */
  private returnRange({ takenRange }: OperationView, selected: number) {
    if (!takenRange) return {};
    const anchor = this.snapshot.rows.findIndex(
      (row) => row.commit.revisionId === takenRange.anchorId,
    );
    // Rows that changed meanwhile must not come into a range nobody made.
    return anchor < 0 || !rowsFormParentChain(this.snapshot.rows, anchor, selected)
      ? {}
      : { selectionAnchor: anchor, visualSelectionActive: takenRange.isVisual };
  }

  /** Highlight an exact loaded operation endpoint using current geometry and retained range state. */
  highlightLoadedRevision(revisionId: string) {
    if (!this.admissionOpen) return false;
    if (this.closed) return false;
    const index = this.snapshot.rows.findIndex((row) => row.commit.revisionId === revisionId);
    if (index < 0) return false;
    if (index === this.snapshot.selected) {
      // The row is highlighted already, but the wheel may have scrolled it out of view.
      this.rejoinSelection(this.viewportBodyHeight);
      return true;
    }
    this.beginRequest();
    this.navigationTarget = null;
    this.setNavigationPromise(null);
    // A jump to another row is navigation: it fills normally, never inheriting the old row's line.
    this.viewportAnchorOffset = null;
    this.publish({ selected: index, entryScroll: 0, detachedView: null });
    this.clampViewport(this.viewportBodyHeight);
    return true;
  }

  /** Track only the latest request so refresh cannot restore ahead of pending input. */
  private trackNavigation(navigation: Promise<void>) {
    this.setNavigationPromise(navigation);
    void navigation.then(
      () => {
        if (this.navigationPromise === navigation) this.setNavigationPromise(null);
      },
      () => {
        if (this.navigationPromise === navigation) this.setNavigationPromise(null);
      },
    );
    return navigation;
  }

  /** Start a persistent contiguous selection at the focused commit. */
  beginVisualSelection() {
    if (!this.admissionOpen) return;
    this.clearNotice();
    if (historyInputCanHideIntermediateCommits(this.acceptedInput)) {
      this.setNotice(MULTI_COMMIT_SELECTION_REFUSAL_NOTICE);
      return;
    }
    const hasSelectedRow = Boolean(this.snapshot.rows[this.snapshot.selected]);
    if (!hasSelectedRow && !this.refreshPromise) return;
    this.beginRequest();
    this.navigationTarget = null;
    this.setNavigationPromise(null);
    this.publish({
      selectionAnchor: hasSelectedRow ? this.snapshot.selected : null,
      visualSelectionActive: true,
    });
  }

  /** Capture existing explicit intent before dispatch; later mark edits invalidate this token. */
  captureRevisionMark(revisionId: string) {
    const entry = this.snapshot.marks.find(
      (value) => value.kind === "resolved" && value.revisionId === revisionId,
    );
    return entry ? Object.freeze({ mark: entry.mark, generation: this.markGeneration }) : null;
  }

  /** Toggle exactly one displayed revision without changing focus or review range. */
  toggleMark(index = this.snapshot.selected) {
    const row = this.snapshot.rows[index];
    if (this.closed || !row || this.snapshot.markStatus !== "ready") return false;
    const existing = this.snapshot.marks.findIndex(
      (entry) => entry.kind === "resolved" && entry.revisionId === row.commit.revisionId,
    );
    const marks =
      existing >= 0
        ? this.snapshot.marks.filter((_, entryIndex) => entryIndex !== existing)
        : [
            ...this.snapshot.marks,
            Object.freeze({
              kind: "resolved" as const,
              mark: revisionMark(
                row.commit,
                revisionMarkSeenUnder(this.acceptedTraversalKey, this.source.scope),
              ),
              revisionId: row.commit.revisionId,
            }),
          ];
    this.markGeneration += 1;
    this.publish({ marks: Object.freeze(marks) });
    return true;
  }

  /** Capture an exact navigation target now and resolve it after queued navigation settles. */
  captureRevisionTarget(expected?: { revisionId: string | null }) {
    const navigation = this.selectionGeneration;
    const revisionId = expected
      ? expected.revisionId
      : this.waitingRange || this.navigationSeeking
        ? undefined
        : this.snapshot.rows[this.navigationTarget ?? this.snapshot.selected]?.commit.revisionId;
    return () => {
      if (this.closed) return null;
      const identity =
        revisionId === undefined && navigation === this.selectionGeneration
          ? this.getSelectedRow()?.commit.revisionId
          : revisionId;
      return this.snapshot.rows.find((row) => row.commit.revisionId === identity)?.commit ?? null;
    };
  }

  /**
   * Find the row a queued mark edit belongs to. Before a refresh only its exact revision ID
   * counts; after a refresh one non-divergent new version of the same change counts too.
   */
  private resolveMarkTargetIndex(target: HistoryCommit, refreshed: boolean) {
    const rows = this.snapshot.rows;
    const exact = rows.findIndex((row) => row.commit.revisionId === target.revisionId);
    if (exact >= 0 || !refreshed || !target.logicalId || target.isDivergent) return exact;
    const index = findHistoryRowIndex(rows, target);
    return index >= 0 && !rows[index]!.commit.isDivergent ? index : -1;
  }

  /** Count queued mark edits that could not resolve their target revision. */
  failedMarkEdits() {
    return this.markEditFailures;
  }

  /** Queue ordinary selection against the accepted identity, with Clear invalidating late edits. */
  queueRevisionSelection(expected?: { revisionId: string | null }) {
    if (!this.admissionOpen) return Promise.resolve("cancelled" as const);
    const epoch = this.markEditGeneration;
    const refreshesAtKey = this.acceptedRefreshCount;
    const resolveTarget = this.captureRevisionTarget(expected);
    const targetLoaded =
      Boolean(expected) ||
      (!this.waitingRange &&
        !this.navigationSeeking &&
        (this.navigationTarget ?? this.snapshot.selected) < this.snapshot.rows.length);
    let captured = targetLoaded ? resolveTarget() : null;
    if (!targetLoaded && this.navigationPromise) {
      // Lock the landed row when the jump pending at this key ends, before a later range or refresh moves it.
      const capture = () => {
        if (this.acceptedRefreshCount === refreshesAtKey) captured ??= resolveTarget();
      };
      void this.navigationPromise.then(capture, capture);
    }
    this.publish({ pendingMarkEdits: (this.snapshot.pendingMarkEdits ?? 0) + 1 });
    const task = this.markEditQueue
      .then(async (): Promise<"changed" | "cancelled" | "unavailable"> => {
        await this.settleNavigation();
        if (this.acceptedRefreshCount === refreshesAtKey) captured ??= resolveTarget();
        if (this.closed || epoch !== this.markEditGeneration) return "cancelled";
        await this.settleRefresh();
        if (this.closed || epoch !== this.markEditGeneration) return "cancelled";
        if (
          !captured ||
          this.snapshot.markStatus !== "ready" ||
          this.snapshot.marks.some((mark) => mark.kind === "unresolved")
        ) {
          this.markEditFailures += 1;
          return "unavailable";
        }
        const index = this.resolveMarkTargetIndex(
          captured,
          this.acceptedRefreshCount !== refreshesAtKey,
        );
        if (index >= 0 && this.toggleMark(index)) return "changed";
        this.markEditFailures += 1;
        return "unavailable";
      })
      .finally(() => {
        if (!this.closed && epoch === this.markEditGeneration)
          this.publish({
            pendingMarkEdits: Math.max(0, (this.snapshot.pendingMarkEdits ?? 0) - 1),
          });
      });
    this.markEditQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /** Drain already accepted ordinary selection before capturing an operation's fixed sources. */
  async settleRevisionSelection() {
    while (true) {
      const queue = this.markEditQueue;
      await queue;
      if (queue === this.markEditQueue) return;
    }
  }

  /** Remove only unresolved intent, retaining valid marks and reading position. */
  removeUnresolvedMarks() {
    if (this.snapshot.markStatus === "checking") return false;
    const marks = this.snapshot.marks.filter((entry) => entry.kind === "resolved");
    if (marks.length === this.snapshot.marks.length) return false;
    this.markGeneration += 1;
    this.publish({
      marks: Object.freeze(marks),
      ...(marks.length === 0 ? { markStatus: "ready" as const } : {}),
    });
    return true;
  }

  /** Remove one revision's mark without changing other marks, review ranges or reading position. */
  removeRevisionMark(revisionId: string) {
    if (this.closed) return false;
    const marks = this.snapshot.marks.filter(
      (entry) =>
        entry.mark.revisionId !== revisionId &&
        (entry.kind !== "resolved" || entry.revisionId !== revisionId),
    );
    if (marks.length === this.snapshot.marks.length) return false;
    this.markGeneration += 1;
    this.publish({
      marks: Object.freeze(marks),
      ...(marks.length === 0 && this.snapshot.markStatus !== "checking"
        ? { markStatus: "ready" as const }
        : {}),
    });
    return true;
  }

  /** Clear mark intent without changing review ranges, queued navigation or reading position. */
  clearRevisionMarks() {
    if (this.closed) return false;
    this.markEditGeneration += 1;
    if (this.snapshot.marks.length === 0 && !this.snapshot.pendingMarkEdits) return false;
    this.markGeneration += 1;
    this.publish({
      marks: Object.freeze([]),
      pendingMarkEdits: 0,
      markStatus: this.snapshot.markStatus === "checking" ? "checking" : "ready",
    });
    return true;
  }

  /** Return a detached immutable operation snapshot, independently of review endpoints. */
  getOperationTargets() {
    if (this.snapshot.pendingMarkEdits)
      return Object.freeze({
        kind: "blocked" as const,
        reason: "checking" as const,
        unresolved: Object.freeze([]),
      });
    return historyOperationTargets({
      ...this.snapshot,
      status: this.snapshot.markStatus,
      generation: this.operationGeneration,
    });
  }

  /** Clear only the review range, preserving independent revision intent and focus. */
  clearReviewRange() {
    if (this.closed) return false;
    const hasRange = this.snapshot.selectionAnchor !== null || this.snapshot.visualSelectionActive;
    if (!hasRange && !this.waitingRange) return false;
    if (!hasRange && !this.waitingRange?.loading) {
      // Range keys that still wait for a jump go away; the jump itself lands.
      this.waitingRange = null;
      this.publish({});
      return true;
    }
    this.beginRequest();
    this.navigationTarget = null;
    this.setNavigationPromise(null);
    this.publish({ selectionAnchor: null, visualSelectionActive: false });
    return true;
  }

  /** Clear marks and any range without moving the focus or reading position. */
  clearSelection() {
    if (
      !this.waitingRange &&
      this.snapshot.marks.length === 0 &&
      this.snapshot.selectionAnchor === null &&
      !this.snapshot.visualSelectionActive
    )
      return false;
    this.markGeneration += 1;
    this.beginRequest();
    this.navigationTarget = null;
    this.setNavigationPromise(null);
    this.publish({
      selectionAnchor: null,
      visualSelectionActive: false,
      marks: [],
      markStatus: this.snapshot.markStatus === "checking" ? "checking" : "ready",
    });
    return true;
  }

  /** Wake settlement waiters whenever the latest request completes or is superseded. */
  private setNavigationPromise(navigation: Promise<void> | null) {
    this.navigationPromise = navigation;
    for (const wake of this.navigationWaiters) wake();
    this.navigationWaiters.clear();
  }

  /** Whether a queued selection is still resolving, so the highlight is not final yet. */
  hasPendingNavigation() {
    return this.navigationPromise !== null;
  }

  /** Tell whether a refresh is still reading, waiting its turn by hand, or applying what it read. */
  isRefreshing() {
    return this.refreshPromise !== null || this.handRefresh !== null;
  }

  /** Wait until no refresh runs, including a refresh by hand queued behind an earlier read. */
  async settleRefresh() {
    while (this.refreshPromise || this.handRefresh)
      await (this.handRefresh ?? this.refreshPromise)?.catch(() => undefined);
  }

  /** Wait for the latest selection, rechecking immediately when an older request is canceled. */
  async settleNavigation() {
    while (this.navigationPromise) {
      const navigation = this.navigationPromise;
      let wake!: () => void;
      const changed = new Promise<void>((resolve) => {
        wake = resolve;
      });
      this.navigationWaiters.add(wake);
      try {
        await Promise.race([navigation, changed]);
      } finally {
        this.navigationWaiters.delete(wake);
      }
    }
  }

  move(delta: number, viewportBodyHeight: number, options: { extend?: boolean } = {}) {
    // A range is made of revisions, so its keys go out first.
    if (options.extend) this.leaveFiles();
    else if (this.moveInFiles((index) => index + delta)) return Promise.resolve();
    if (options.extend && this.isNavigating())
      return this.extendWhenLoaded(() => this.snapshot.selected + delta, viewportBodyHeight);
    return this.select(
      (this.navigationTarget ?? this.snapshot.selected) + delta,
      viewportBodyHeight,
      options,
    );
  }

  /** Scroll an oversized entry through the page keys without selecting its stubs. */
  scrollEntry(delta: number, viewportBodyHeight: number) {
    if (!this.admissionOpen) return false;
    this.userNavigationListener?.();
    if (!this.shiftEntryScroll(delta, viewportBodyHeight)) return false;
    // A page key is navigation, so it replaces a jump that is still loading.
    this.beginRequest();
    this.navigationTarget = null;
    this.setNavigationPromise(null);
    this.publishDroppedRange();
    return true;
  }

  /**
   * Move the selected oversized entry's in-entry scroll; returns whether it moved. It leaves a jump
   * that is still loading alone: a wheel turn only scrolls, so it may never decide which row an
   * operation takes.
   */
  private shiftEntryScroll(delta: number, viewportBodyHeight: number) {
    const row = this.snapshot.rows[this.snapshot.selected];
    // Native connectors remain scrollable when the viewport clips the three detail rows.
    if (!row || (viewportBodyHeight < LOG_ENTRY_HEIGHT && !row.commit.nativeGraph)) return false;
    const maximum = Math.max(
      0,
      commitEntryHeight(
        row,
        !this.snapshot.presentation.graph,
        this.entryDimensions(viewportBodyHeight),
      ) - Math.max(1, viewportBodyHeight),
    );
    const entryScroll = Math.max(0, Math.min(maximum, this.snapshot.entryScroll + delta));
    if (entryScroll === this.snapshot.entryScroll) return false;
    this.clearNotice();
    this.viewportBodyHeight = Math.max(1, viewportBodyHeight);
    this.publish({ entryScroll });
    return true;
  }

  page(delta: number, viewportBodyHeight: number, fraction = 1) {
    const drawnFiles = this.getFileList()?.rows.filter((row) => row.kind === "file").length ?? 1;
    const fileStep = delta * Math.max(1, Math.floor(drawnFiles * fraction));
    if (this.moveInFiles((index) => index + fileStep)) return Promise.resolve();
    // After a scroll away, a page key moves the selection a page from where it is and reveals it;
    // it never scrolls a tall selected entry that is out of view.
    if (
      !this.snapshot.detachedView &&
      this.scrollEntry(
        delta * Math.max(1, Math.floor(viewportBodyHeight * fraction)),
        viewportBodyHeight,
      )
    )
      return Promise.resolve();
    // At either end a page key only scrolls the entry, so it must not reset that scroll. A jump
    // still loading isn't at an end yet.
    if (
      !this.isNavigating() &&
      !this.snapshot.detachedView &&
      ((delta > 0 &&
        this.snapshot.historyDone &&
        this.snapshot.selected >= this.snapshot.rows.length - 1) ||
        (delta < 0 && this.snapshot.selected <= 0))
    )
      return Promise.resolve();
    const visibleCount = planLogViewportGeometry({
      ...this.entryDimensions(viewportBodyHeight),
      rows: this.snapshot.rows,
      selected: this.snapshot.selected,
      requestedTop: this.snapshot.top,
      bodyHeight: viewportBodyHeight,
      groupByDay: !this.snapshot.presentation.graph,
    }).entries.length;
    return this.move(delta * Math.max(1, Math.floor(visibleCount * fraction)), viewportBodyHeight);
  }

  /** Move the history focus by half of the visible commit rows. */
  halfPage(delta: number, viewportBodyHeight: number) {
    return this.page(delta, viewportBodyHeight, 0.5);
  }

  first(viewportBodyHeight: number) {
    if (this.moveInFiles(() => 0)) return Promise.resolve();
    return this.select(0, viewportBodyHeight);
  }

  /** Resolve the last row only while this remains the latest navigation request. */
  last(viewportBodyHeight: number) {
    if (this.moveInFiles((_index, count) => count - 1)) return Promise.resolve();
    if (!this.admissionOpen) return Promise.resolve();
    const requestGeneration = this.beginRequest();
    this.viewportBodyHeight = Math.max(1, viewportBodyHeight);
    this.navigationTarget = this.snapshot.selected;
    this.navigationSeeking = true;
    this.clearNotice();
    const jump = this.trackNavigation(
      (async () => {
        try {
          while (
            !this.snapshot.historyDone &&
            !this.closed &&
            requestGeneration === this.selectionGeneration
          )
            await this.loadMore();
          if (this.closed || requestGeneration !== this.selectionGeneration) return;
          this.navigationSeeking = false;
          await this.performSelect(
            this.snapshot.rows.length - 1,
            this.viewportBodyHeight,
            false,
            true,
          );
        } finally {
          if (requestGeneration === this.selectionGeneration) this.navigationSeeking = false;
        }
      })(),
    );
    this.publishDroppedRange();
    if (!this.snapshot.navigating && this.isNavigating()) this.publish({});
    return jump;
  }

  /** Replace the repeatable query without filtering topology; the host prompt owns editing. */
  setSearch(search: string) {
    if (!this.admissionOpen) return;
    this.clearNotice();
    this.publish({ search });
  }

  /** Select the next match of one submitted query, in `direction`. */
  async search(query: string, direction: 1 | -1 = 1, viewportHeight = this.viewportBodyHeight) {
    this.setSearch(query);
    await this.findMatch(direction, viewportHeight);
  }

  /** Resolve the submitted match only while its navigation request remains current. */
  findMatch(direction: 1 | -1, viewportHeight = this.viewportBodyHeight) {
    if (!this.admissionOpen) return Promise.resolve();
    this.viewportAnchorOffset = null;
    const needle = this.snapshot.search.toLocaleLowerCase();
    const requestGeneration = this.beginRequest();
    if (!needle) {
      this.navigationTarget = null;
      this.setNavigationPromise(null);
      this.publishDroppedRange();
      return Promise.resolve();
    }
    this.viewportBodyHeight = Math.max(1, viewportHeight);
    this.navigationTarget = this.snapshot.selected;
    this.navigationSeeking = true;
    const jump = this.trackNavigation(
      (async () => {
        try {
          while (
            !this.snapshot.historyDone &&
            !this.closed &&
            requestGeneration === this.selectionGeneration
          )
            await this.loadMore();
          if (this.closed || requestGeneration !== this.selectionGeneration) return;
          this.navigationSeeking = false;
          const rows = this.snapshot.rows;
          for (let step = 1; step <= rows.length; step += 1) {
            const index = (this.snapshot.selected + direction * step + rows.length) % rows.length;
            const commit = rows[index]!.commit;
            const haystack = [
              commit.revisionId,
              commit.displayId,
              commit.subject,
              commit.body ?? "",
              commit.authorName,
              commit.authorEmail ?? "",
              ...commit.decorations.map((entry) => entry.label),
            ]
              .join(" ")
              .toLocaleLowerCase();
            if (haystack.includes(needle)) {
              // Finding a match is the user moving the highlight, like any other navigation.
              this.userNavigationListener?.();
              this.notices = NO_NOTICES;
              this.navigationTarget = null;
              this.publish({
                selected: index,
                entryScroll: 0,
                detachedView: null,
                selectionAnchor: null,
                visualSelectionActive: false,
              });
              this.clampViewport(this.viewportBodyHeight);
              return;
            }
          }
          this.navigationTarget = null;
          this.waitingRange = null;
          this.setNotice(`No match for ${this.snapshot.search}`);
        } finally {
          if (requestGeneration === this.selectionGeneration) this.navigationSeeking = false;
        }
      })(),
    );
    this.publishDroppedRange();
    if (!this.snapshot.navigating && this.isNavigating()) this.publish({});
    return jump;
  }

  private clearNotice() {
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = null;
    this.notices = NO_NOTICES;
    if (this.snapshot.notice) this.publish({});
  }

  /** Add startup diagnostics without replacing notices gathered before the UI mounted. */
  addStartupNotices(notices: readonly string[]) {
    const additions = notices
      .map(sanitizeTerminalLine)
      .filter((notice) => notice && !this.startupNotices.has(notice));
    if (additions.length === 0) return;
    for (const notice of additions) this.startupNotices.add(notice);
    this.notices = { ...this.notices, startup: [...this.notices.startup, ...additions] };
    this.publish({});
  }

  setNotice(notice: string) {
    if (this.closed) return;
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    const safe = sanitizeTerminalLine(notice);
    this.notices = { ...NO_NOTICES, said: safe };
    this.publish({});
    if (safe) {
      this.noticeTimer = setTimeout(() => {
        this.noticeTimer = null;
        if (this.closed || this.notices.said !== safe) return;
        this.notices = { ...this.notices, said: "" };
        this.publish({});
      }, historyNoticeLifetimeMs());
      this.noticeTimer.unref?.();
    }
  }

  /**
   * Give the custom query's range-review message its one time on screen, counted from the first
   * call for that query. The controller owns the timer, because a review replaces the history
   * screen: the message neither starts over nor waits while a review is open.
   */
  startQueryRestrictionTimer() {
    const query = this.snapshot.query;
    if (this.closed || query?.mode !== "custom") return;
    const { generation } = query;
    if (this.restrictionTimer?.generation === generation) return;
    if (this.restrictionTimer) clearTimeout(this.restrictionTimer.timer);
    const timer = setTimeout(() => {
      if (this.snapshot.query?.generation === generation)
        this.publish({ restrictionReadFor: generation });
    }, historyNoticeLifetimeMs());
    timer.unref?.();
    this.restrictionTimer = { generation, timer };
  }

  /** Toggle detail fields immediately, or select Hunk graph and toggle it off when already visible. */
  togglePresentation(key: keyof LogPresentation) {
    if (!this.admissionOpen) return;
    if (key !== "graph") {
      this.viewportAnchorOffset = this.planViewport().selectedRowOffset;
      this.publish({
        presentation: { ...this.snapshot.presentation, [key]: !this.snapshot.presentation[key] },
      });
      this.clampViewport(this.viewportBodyHeight);
      return;
    }
    const graph = !this.snapshot.presentation.graph || this.snapshot.graphStyle !== "default";
    void this.stageGraph("default", { graph, preference: "default" });
  }

  /** Select JJ graph from grouped or Hunk history, and return to Hunk when JJ is already visible. */
  toggleNativeGraph() {
    if (!this.admissionOpen) return;
    if (!this.snapshot.supportsNativeGraph) {
      this.setNotice("Graph view (jj style) is available only for JJ history.");
      return;
    }
    const preference =
      this.snapshot.presentation.graph && this.snapshot.graphStyle === "native"
        ? "default"
        : "native";
    void this.stageGraph(preference, { graph: true, preference });
  }

  /** Cancel a presentation candidate while leaving the accepted presentation untouched. */
  cancelStagingGraph() {
    const candidate = this.graphCandidate;
    if (!candidate) return;
    this.graphCandidate = null;
    candidate.abort.abort();
    void this.discardCandidate(candidate).catch(() => {});
    this.notices = NO_NOTICES;
    this.publish({ stagingGraph: false });
  }

  /**
   * Stage graph rows privately while navigation and marks continue on the accepted view.
   * Query/refresh replacement owns new context; this transaction only changes presentation.
   */
  stageGraph(
    targetStyle: ExtensionVcsHistoryGraphStyle,
    request = {
      graph: this.snapshot.presentation.graph || targetStyle === "native",
      preference: targetStyle,
    },
  ): Promise<boolean> {
    if (!this.admissionOpen) return Promise.resolve(false);
    return this.trackTransition(this.performGraphSwitch(targetStyle, request));
  }

  /** Prepare one graph candidate under the controller's existing cancellation generations. */
  private async performGraphSwitch(
    targetStyle: ExtensionVcsHistoryGraphStyle,
    request: { graph: boolean; preference: ExtensionVcsHistoryGraphStyle },
  ): Promise<boolean> {
    if (this.closed || !this.admissionOpen) return false;
    const switchToken = ++this.graphSwitchToken;
    this.cancelStagingGraph();
    if (targetStyle === this.snapshot.graphStyle) {
      this.viewportAnchorOffset = this.planViewport().selectedRowOffset;
      this.graphPreference = request.preference;
      this.publish({
        presentation: { ...this.snapshot.presentation, graph: request.graph },
        graphPreference: request.preference,
      });
      this.clampViewport(this.viewportBodyHeight);
      return true;
    }
    if (isPendingHistoryCandidate(this.queryCandidate)) return false;
    if (isPendingHistoryCandidate(this.refreshCandidate)) {
      // The refresh is about to replace the rows and would discard the switch, so the key waits.
      await this.refreshPromise?.catch(() => undefined);
      if (switchToken !== this.graphSwitchToken || isPendingHistoryCandidate(this.refreshCandidate))
        return false;
      return this.performGraphSwitch(targetStyle, request);
    }
    const source = this.source;
    const openGraph = source.openGraph;
    if (!openGraph) {
      this.setNotice("Graph view (jj style) is available only for JJ history.");
      return false;
    }
    const candidate = {
      abort: new AbortController(),
      accepted: false,
      ...request,
    } as HistoryRefreshCandidate & typeof request;
    this.graphCandidate = candidate;
    const generation = this.generation;
    const queryToken = this.queryToken;
    const canApply = () =>
      !this.closed &&
      this.graphCandidate === candidate &&
      !candidate.abort.signal.aborted &&
      generation === this.generation &&
      queryToken === this.queryToken &&
      this.source === source;
    this.notices = { ...NO_NOTICES, said: "Switching graph… Esc cancel" };
    this.publish({ stagingGraph: true });
    try {
      candidate.source = await openGraph(targetStyle, { signal: candidate.abort.signal });
      if (!canApply()) return false;
      let rows: HistoryGraphRow[] = [];
      let checkpoint = createHistoryLaneCheckpoint();
      let done = false;
      let needsPage = true;
      while (canApply()) {
        if (needsPage) {
          const page = await candidate.source.read({ limit: 256, signal: candidate.abort.signal });
          if (!canApply()) return false;
          if (!page.done && page.commits.length === 0)
            throw new Error("VCS history returned an empty page before EOF.");
          const planned = planHistoryPage(this.graphCommits(page.commits), checkpoint);
          rows = [...rows, ...planned.rows];
          checkpoint = planned.checkpoint;
          done = page.done;
        }
        await this.settleNavigation();
        await this.settleRevisionSelection();
        if (!canApply()) return false;
        const current = this.snapshot;
        // A selection queued after the drain still belongs to the accepted source's identities.
        if (current.pendingMarkEdits) {
          needsPage = false;
          continue;
        }
        const selectedId = current.rows[current.selected]?.commit.revisionId;
        const anchorId =
          current.selectionAnchor === null
            ? undefined
            : current.rows[current.selectionAnchor]?.commit.revisionId;
        const indexOf = (id: string | undefined) =>
          id === undefined ? -1 : rows.findIndex((row) => row.commit.revisionId === id);
        const selected = indexOf(selectedId);
        const anchor = indexOf(anchorId);
        const missingSelection =
          (selectedId !== undefined && selected < 0) || (anchorId !== undefined && anchor < 0);
        const missingMarks = current.marks.some(
          (mark) => mark.kind === "resolved" && indexOf(mark.revisionId) < 0,
        );
        const missingDetachedView = Boolean(
          current.detachedView && !isDetachedViewSettled(rows, current.detachedView, done),
        );
        needsPage = !done && (missingSelection || missingMarks || missingDetachedView);
        if (needsPage) continue;
        if (missingSelection)
          throw new HistoryGraphSwitchRefusal(
            "selection is outside the history limit. Reopen with a higher --max-count.",
          );
        if (missingMarks)
          throw new HistoryGraphSwitchRefusal(
            "marked revisions are outside the history limit. Clear the marks or reopen with a higher --max-count.",
          );
        if (anchor >= 0 && selected >= 0 && anchor !== selected) {
          const oldFrom = Math.min(current.selected, current.selectionAnchor!);
          const oldTo = Math.max(current.selected, current.selectionAnchor!);
          const oldIds = new Set(
            current.rows.slice(oldFrom, oldTo + 1).map((row) => row.commit.revisionId),
          );
          const newRows = rows.slice(Math.min(selected, anchor), Math.max(selected, anchor) + 1);
          if (
            newRows.length !== oldIds.size ||
            newRows.some((row) => !oldIds.has(row.commit.revisionId))
          )
            throw new HistoryGraphSwitchRefusal(
              "selected range would change. Clear the range and retry.",
            );
        }
        const bodyHeight = this.viewportBodyHeight;
        const nextSelected = Math.max(0, selected);
        const width = this.viewportWidth;
        const { geometry, entryScroll, needsMoreBelow, keptLine } = this.planReplacementViewport(
          current,
          rows,
          nextSelected,
          bodyHeight,
          selected >= 0,
          done,
          request.graph,
        );
        if (!done && geometry.entries.length > 0 && needsMoreBelow) {
          needsPage = true;
          continue;
        }
        if (!canApply()) return false;
        if (
          current !== this.snapshot ||
          bodyHeight !== this.viewportBodyHeight ||
          width !== this.viewportWidth ||
          this.navigationPromise
        ) {
          needsPage = false;
          continue;
        }
        const cleanup = this.acceptCandidate(
          candidate,
          checkpoint,
          () => this.runtime.acceptSource?.(candidate.source!) ?? Promise.resolve(source.close()),
        );
        this.viewportAnchorOffset = keptLine;
        this.graphPreference = request.preference;
        this.graphCandidate = null;
        // A scrolled view stays on its top revision; it follows the selection again if that is gone.
        const detachedView = this.keptDetachedView(rows, current.detachedView);
        this.notices = NO_NOTICES;
        this.publish({
          detachedView,
          rows,
          marks: current.marks,
          markStatus: current.markStatus,
          selected: nextSelected,
          selectionAnchor:
            anchor >= 0 ? anchor : current.visualSelectionActive ? nextSelected : null,
          visualSelectionActive: current.visualSelectionActive && rows.length > 0,
          top: detachedView
            ? rows.findIndex((row) => row.commit.revisionId === detachedView.revisionId)
            : geometry.top,
          entryScroll,
          historyDone: done,
          scope: candidate.source.scope,
          graphPreference: request.preference,
          graphStyle: targetStyle,
          presentation: { ...current.presentation, graph: request.graph },
          supportsNativeGraph: Boolean(candidate.source.openGraph),
          stagingGraph: false,
          loading: false,
        });
        // The new rows can fill the blank ones a scrolled view had.
        if (detachedView?.blankRows) this.clampViewport(this.viewportBodyHeight);
        this.reportCleanup(cleanup, candidate.source);
        return true;
      }
      return false;
    } catch (error) {
      if (canApply()) {
        const message = error instanceof Error ? error.message : String(error);
        this.setNotice(
          message.includes("configuration")
            ? "JJ configuration changed. Refresh history before switching graph."
            : error instanceof HistoryGraphSwitchRefusal
              ? `Cannot switch graph: ${message}`
              : `Could not switch graph: ${message.replace(/[.!?]$/, "")}. Current view kept.`,
        );
      }
      return false;
    } finally {
      await this.discardCandidate(candidate).catch(() => {});
      if (this.graphCandidate === candidate) {
        this.graphCandidate = null;
        this.publish({ stagingGraph: false });
      }
    }
  }

  /** Transfer cursor ownership synchronously before publishing any accepted replacement. */
  private acceptCandidate(
    candidate: HistoryRefreshCandidate,
    checkpoint: HistoryLaneCheckpoint,
    accept: () => Promise<void>,
  ) {
    const cleanup = this.trackCleanup(accept());
    candidate.accepted = true;
    const previousAbort = this.abort;
    this.generation += 1;
    this.source = candidate.source!;
    this.abort = candidate.abort;
    this.checkpoint = checkpoint;
    this.loadingPromise = null;
    this.pageFailed = false;
    previousAbort.abort();
    return cleanup;
  }

  /** Retain unfinished cleanup so shutdown joins resources whose transaction already ended. */
  private trackCleanup(cleanup: Promise<void>) {
    this.pendingCleanup.add(cleanup);
    const forget = () => this.pendingCleanup.delete(cleanup);
    void cleanup.then(forget, forget);
    return cleanup;
  }

  /** Report cleanup failures without rolling back the cursor already accepted by its owner. */
  private reportCleanup(cleanup: Promise<void>, source: HistoryRuntime["source"]) {
    void cleanup.catch((error) => {
      if (!this.closed && this.source === source)
        this.setNotice(error instanceof Error ? error.message : String(error));
    });
  }

  /** Count the refreshes that reached the screen, whoever asked for them. */
  acceptedRefreshes() {
    return this.acceptedRefreshCount;
  }

  /** Run a callback before closing touches any source; returns how to take it back. */
  onBeforeClose(callback: () => void) {
    this.beforeClose.add(callback);
    return () => void this.beforeClose.delete(callback);
  }

  /**
   * Reconcile refreshed selection and optionally suppress routine acknowledgments while retaining
   * problems. `onFailure` gets an error that would otherwise go to the status line.
   */
  async refresh(
    shouldApply: () => boolean = () => true,
    removedRevisionIds: readonly string[] = [],
    noticePolicy: HistoryRefreshNotices = "all",
    successor?: HistoryMutationSuccessor,
    options: { byHand?: boolean; onFailure?: (error: unknown) => void } = {},
  ) {
    if (!this.admissionOpen) return false;
    if (this.refreshPromise) return this.refreshPromise;
    const refreshing = this.performRefresh(
      shouldApply,
      new Set(removedRevisionIds),
      noticePolicy,
      successor,
      options,
    );
    this.refreshPromise = refreshing;
    try {
      return await refreshing;
    } finally {
      if (this.refreshPromise === refreshing) this.refreshPromise = null;
    }
  }

  /**
   * Refresh because the user asked for it, with edits the provider has not recorded yet.
   *
   * A read already in flight may be older than those edits, so this one starts after it. Asking
   * again meanwhile joins the refresh that is waiting or running. `shouldApply` is asked before it
   * records anything too: what the user opened while it waited must not lose its rows.
   */
  refreshByHand(shouldApply: () => boolean = () => true): Promise<boolean> {
    this.handRefresh ??= (async () => {
      while (this.refreshPromise) await this.refreshPromise.catch(() => undefined);
      return this.refresh(shouldApply, undefined, undefined, undefined, { byHand: true });
    })().finally(() => {
      this.handRefresh = null;
    });
    return this.handRefresh;
  }

  /**
   * Refresh with a read that begins after this call.
   *
   * `refresh` joins a read already in flight, and that read may have started
   * before a history change recorded its operation. This waits it out first.
   * An optional signal discards queued automatic work before it opens another source.
   */
  async refreshAfterMutation(
    shouldApply: () => boolean = () => true,
    removedRevisionIds: readonly string[] = [],
    signal?: AbortSignal,
    noticePolicy: HistoryRefreshNotices = "all",
    successor?: HistoryMutationSuccessor,
    onFailure?: (error: unknown) => void,
  ) {
    // Another waiter may start a read as the previous one settles, and queued mark edits wait
    // for the current refresh to end before applying. Let both drain before opening the next read.
    while (this.refreshPromise || this.handRefresh || this.snapshot.pendingMarkEdits) {
      if (this.closed || signal?.aborted || !shouldApply()) return false;
      if (this.refreshPromise || this.handRefresh)
        await (this.handRefresh ?? this.refreshPromise)!.catch(() => undefined);
      else await this.settleRevisionSelection();
    }
    if (this.closed || signal?.aborted || !shouldApply()) return false;
    return this.refresh(shouldApply, removedRevisionIds, noticePolicy, successor, { onFailure });
  }

  /** Close an unaccepted candidate once, including when quit races its read. */
  private discardCandidate(candidate: HistoryRefreshCandidate) {
    if (candidate.accepted) return Promise.resolve();
    candidate.abort.abort();
    if (candidate.source && !candidate.closePromise)
      candidate.closePromise = this.trackCleanup(
        Promise.resolve().then(() => candidate.source!.close()),
      );
    return candidate.closePromise ?? Promise.resolve();
  }

  /** Stage replacement pages privately while active paging and newer navigation continue. */
  private async performRefresh(
    shouldApply: () => boolean,
    removedRevisionIds: ReadonlySet<string>,
    noticePolicy: HistoryRefreshNotices,
    successor: HistoryMutationSuccessor | undefined,
    { byHand, onFailure }: { byHand?: boolean; onFailure?: (error: unknown) => void },
  ): Promise<boolean> {
    if (this.closed) return false;
    // A caller's guard that turns the refresh away defers it; it never fails the marks.
    if (!shouldApply()) return false;
    this.cancelStagingGraph();
    const previousMarkStatus = this.snapshot.markStatus;
    const traversalKey = revisionMarkTraversalKey(this.acceptedInput);
    const candidate: HistoryRefreshCandidate = { abort: new AbortController(), accepted: false };
    this.refreshCandidate = candidate;
    this.publish({ markStatus: "checking" });
    const generation = this.generation;
    const canApply = () => {
      if (this.closed || generation !== this.generation || candidate.abort.signal.aborted)
        return false;
      return shouldApply();
    };
    let rows: HistoryGraphRow[] = [];
    let checkpoint = createHistoryLaneCheckpoint();
    let historyDone = false;
    let unrecorded: string | undefined;
    try {
      if (byHand)
        try {
          await this.runtime.recordWorkingCopy?.(candidate.abort.signal);
        } catch (error) {
          // A stale working copy, say: history can still be read, without the latest edits.
          unrecorded = error instanceof Error ? error.message : String(error);
        }
      let replacement = await this.runtime.reopenSource(candidate.abort.signal);
      candidate.source = replacement;
      if (
        replacement.openGraph &&
        (replacement.graphStyle ?? "default") !== this.snapshot.graphStyle
      ) {
        const graphReplacement = await replacement.openGraph(
          this.snapshot.graphStyle ?? "default",
          {
            signal: candidate.abort.signal,
          },
        );
        const intermediate = replacement;
        replacement = graphReplacement;
        candidate.source = replacement;
        await intermediate.close().catch(() => {});
      }
      candidate.source = replacement;
      if (!canApply()) return false;
      let needsPage = true;
      while (true) {
        if (needsPage) {
          const page = await replacement.read({ limit: 256, signal: candidate.abort.signal });
          if (!canApply()) return false;
          if (!page.done && page.commits.length === 0)
            throw new Error("VCS history returned an empty page before EOF.");
          const planned = planHistoryPage(this.graphCommits(page.commits), checkpoint);
          rows = [...rows, ...planned.rows];
          checkpoint = planned.checkpoint;
          historyDone = page.done;
        }
        await this.settleNavigation();
        if (!canApply()) return false;
        const current = this.snapshot;
        // Another version of a divergent revision has the same logical ID, so only the exact
        // successor can keep the highlight on the revision that changed.
        const follow = (commit: HistoryCommit | undefined): RefreshIdentity | undefined =>
          commit && successor && commit.revisionId === successor.previousId
            ? { revisionId: successor.revisionId, logicalId: commit.logicalId }
            : commit;
        const selectedIdentity = follow(current.rows[current.selected]?.commit);
        const anchorIdentity =
          current.selectionAnchor === null
            ? undefined
            : follow(current.rows[current.selectionAnchor]?.commit);
        const markGeneration = this.markGeneration;
        const markIntents = current.marks.map((entry) => entry.mark);
        const identities = [selectedIdentity, anchorIdentity, ...markIntents].filter(
          (identity): identity is NonNullable<typeof identity> => Boolean(identity),
        );
        // A scrolled view's top revision is read too, so the view can stay on it.
        needsPage =
          !historyDone &&
          (identities.some((identity) => !isHistoryIdentitySettled(rows, identity, historyDone)) ||
            Boolean(
              current.detachedView &&
              !isDetachedViewSettled(rows, current.detachedView, historyDone),
            ));
        if (needsPage) continue;
        // A completed mutation may attest one exact successor even among divergent peers.
        // Apply it in the accepted publication, never through logical fallback or new intent.
        const captured = successor?.captured;
        const endpoint = captured
          ? rows.find((row) => row.commit.revisionId === successor.revisionId)?.commit
          : undefined;
        const markedIndex = captured
          ? markIntents.findIndex((mark) => mark.revisionId === captured.mark.revisionId)
          : -1;
        const seenUnder = revisionMarkSeenUnder(traversalKey, replacement.scope);
        if (
          captured &&
          endpoint &&
          markedIndex >= 0 &&
          captured.generation === markGeneration &&
          captured.mark.seenUnder === seenUnder &&
          markIntents[markedIndex]!.seenUnder === seenUnder &&
          endpoint.logicalId === captured.mark.logicalId &&
          !rows.some((row) => row.commit.revisionId === captured.mark.revisionId) &&
          !markIntents.some(
            (mark, index) => index !== markedIndex && mark.revisionId === endpoint.revisionId,
          )
        ) {
          markIntents[markedIndex] = revisionMark(endpoint, seenUnder);
        }
        // Each mark compares these rows with where its own revision was last seen, so a mark
        // left behind by a moved bound or a changed traversal stays unchecked on later refreshes.
        const reconciled = reconcileRevisionMarks(markIntents, rows, {
          seenUnder: revisionMarkSeenUnder(traversalKey, replacement.scope),
          complete: historyDone && revisionMarkLogicalFallbackEligible(this.acceptedInput),
        });
        // Pair each reconciled result with its original intent: logical fallback may rename it.
        const marks = Object.freeze(
          reconciled.filter((_, index) => !removedRevisionIds.has(markIntents[index]!.revisionId)),
        );
        const selectedIndex = findHistoryRowIndex(rows, selectedIdentity);
        const anchorIndex = findHistoryRowIndex(rows, anchorIdentity);
        const selectedWasRemoved = Boolean(
          selectedIdentity && removedRevisionIds.has(selectedIdentity.revisionId),
        );
        const selected = selectedWasRemoved
          ? Math.max(0, Math.min(current.selected, rows.length - 1))
          : selectedIndex >= 0
            ? selectedIndex
            : Math.max(0, anchorIndex);
        const anchor =
          selectedIndex >= 0 && anchorIndex >= 0 && rowsFormParentChain(rows, anchorIndex, selected)
            ? anchorIndex
            : null;
        const hasSelection = Boolean(rows[selected]);
        const visualSelectionActive =
          hasSelection && current.visualSelectionActive && (!anchorIdentity || anchor !== null);
        const selectionAnchor =
          anchor ?? (visualSelectionActive && !anchorIdentity ? selected : null);
        const bodyHeight = this.viewportBodyHeight;
        const width = this.viewportWidth;
        const { geometry, entryScroll, needsMoreBelow, keptLine } = this.planReplacementViewport(
          current,
          rows,
          selected,
          bodyHeight,
          selectedIndex >= 0,
          historyDone,
        );
        if (!historyDone && geometry.entries.length > 0 && needsMoreBelow) {
          needsPage = true;
          continue;
        }
        // Revalidate after the caller's guard; acceptance and publication remain synchronous.
        if (!canApply()) return false;
        if (
          current !== this.snapshot ||
          markGeneration !== this.markGeneration ||
          bodyHeight !== this.viewportBodyHeight ||
          width !== this.viewportWidth ||
          this.navigationPromise
        )
          continue;
        if (traversalKey !== revisionMarkTraversalKey(this.acceptedInput))
          throw new Error("History traversal changed during refresh.");
        this.acceptedRefreshCount += 1;
        const previousSource = this.source;
        const accepted = this.acceptCandidate(
          candidate,
          checkpoint,
          () => this.runtime.acceptSource?.(replacement) ?? Promise.resolve(previousSource.close()),
        );
        this.acceptedTraversalKey = traversalKey;
        this.viewportAnchorOffset = keptLine;
        // A watch refresh or reload keeps a scrolled view on its top revision; when that revision
        // is gone, the view follows the selection again.
        const detachedView = this.keptDetachedView(rows, current.detachedView);
        this.notices =
          noticePolicy === "keep-notice" ? { ...this.notices, pageError: "" } : NO_NOTICES;
        this.publish({
          detachedView,
          rows,
          marks,
          markStatus: "ready",
          selected,
          selectionAnchor:
            selectionAnchor !== selected || visualSelectionActive ? selectionAnchor : null,
          visualSelectionActive,
          top: detachedView
            ? rows.findIndex((row) => row.commit.revisionId === detachedView.revisionId)
            : geometry.top,
          entryScroll,
          historyDone,
          scope: replacement.scope,
          graphPreference: this.graphPreference,
          graphStyle: replacement.graphStyle ?? "default",
          supportsNativeGraph: Boolean(replacement.openGraph),
          loading: false,
        });
        if (detachedView?.blankRows) this.clampViewport(this.viewportBodyHeight);
        const outcome =
          current.selectionAnchor !== null &&
          current.selectionAnchor !== current.selected &&
          anchor === null &&
          selectedIndex >= 0
            ? "Couldn’t keep the selected range; kept only the selected change."
            : selectedIdentity && selectedIndex < 0 && !selectedWasRemoved
              ? `Couldn’t uniquely identify selected change; moved to ${anchorIndex >= 0 ? "range anchor" : "newest change"}.`
              : noticePolicy !== "all"
                ? ""
                : unrecorded !== undefined
                  ? `History refreshed without your latest edits: ${unrecorded}`
                  : rows.length === 0 && historyDone
                    ? ""
                    : "History refreshed.";
        // A kept notice leaves when its own timer ends.
        if (outcome || noticePolicy !== "keep-notice") this.setNotice(outcome);
        if (accepted)
          void accepted.catch((error) => {
            if (!this.closed && this.source === replacement)
              this.setNotice(error instanceof Error ? error.message : String(error));
          });
        return true;
      }
    } catch (error) {
      const isStopped = candidate.abort.signal.aborted && !candidate.accepted;
      if (!this.closed && !isStopped && (candidate.accepted || generation === this.generation)) {
        if (this.snapshot.marks.length > 0) this.publish({ markStatus: "refresh-failed" });
        if (onFailure) onFailure(error);
        else this.setNotice(error instanceof Error ? error.message : String(error));
      }
      return false;
    } finally {
      try {
        await this.discardCandidate(candidate);
      } catch (error) {
        if (!this.closed) this.setNotice(error instanceof Error ? error.message : String(error));
      }
      if (this.refreshCandidate === candidate) {
        this.refreshCandidate = null;
        this.publish({}, true);
      }
      if (
        !this.closed &&
        !candidate.accepted &&
        generation === this.generation &&
        this.snapshot.markStatus === "checking"
      )
        this.publish({
          // A failure is recorded above. A refresh put off, or stopped by a pause, says nothing
          // about the selection, and without a selection there is nothing to distrust.
          markStatus: this.snapshot.marks.length ? previousMarkStatus : "ready",
        });
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Query replacement                                                          */
  /* ------------------------------------------------------------------------ */

  /**
   * Plan where replacement rows sit. A tall selected entry keeps its scroll only when it is the
   * same entry (`keepEntryScroll`).
   */
  private planReplacementViewport(
    current: LogSnapshot,
    rows: readonly HistoryGraphRow[],
    selected: number,
    bodyHeight: number,
    keepEntryScroll: boolean,
    rowsComplete: boolean,
    graph = current.presentation.graph,
  ) {
    const width = this.viewportWidth;
    const previousTop = findHistoryRowIndex(rows, current.rows[current.top]?.commit);
    const requestedTop =
      previousTop >= 0
        ? Math.min(selected, previousTop)
        : Math.max(0, selected - (current.selected - current.top));
    const currentGeometry = planLogViewportGeometry({
      width,
      presentation: current.presentation,
      rebase: this.rebasePresentation,
      files: this.getFileList(bodyHeight, current.rows[current.selected]?.commit),
      requestedSelectedRowOffset: this.viewportAnchorOffset,
      rowsComplete: current.historyDone,
      rows: current.rows,
      selected: current.selected,
      requestedTop: current.top,
      bodyHeight,
      groupByDay: !current.presentation.graph,
    });
    const files = this.getFileList(bodyHeight, rows[selected]?.commit);
    const geometry = planLogViewportGeometry({
      width,
      presentation: { ...current.presentation, graph },
      rebase: this.rebasePresentation,
      files,
      rows,
      selected,
      requestedTop,
      bodyHeight,
      groupByDay: !graph,
      requestedSelectedRowOffset: currentGeometry.selectedRowOffset,
      rowsComplete,
    });
    const entryScroll = Math.min(
      keepEntryScroll ? current.entryScroll : 0,
      rows[selected]
        ? Math.max(
            0,
            commitEntryHeight(rows[selected]!, !graph, {
              width,
              presentation: { ...current.presentation, graph },
              rebase: this.rebasePresentation,
              files,
            }) - bodyHeight,
          )
        : 0,
    );
    // A scrolled view needs its own rows below it, or a page boundary would push it upward.
    const detachedView = this.keptDetachedView(rows, current.detachedView);
    let missingBelowView = 0;
    if (detachedView) {
      const { entryHeight } = measureLogEntries({
        width,
        presentation: { ...current.presentation, graph },
        rebase: this.rebasePresentation,
        files,
        rows,
        groupByDay: !graph,
        bodyHeight,
      });
      const top = findHistoryRowIndex(rows, detachedView);
      // The top entry may be shorter now, and the plan clips its offset the same way.
      missingBelowView = bodyHeight + Math.min(detachedView.offset, entryHeight(top, 0) - 1);
      for (let index = top; index < rows.length && missingBelowView > 0; index += 1)
        missingBelowView -= entryHeight(index, 0);
    }
    const needsMoreBelow =
      missingBelowView > 0 ||
      (geometry.entries.at(-1)?.index === rows.length - 1 && geometry.usedHeight < bodyHeight);
    return {
      geometry,
      entryScroll,
      needsMoreBelow,
      keptLine: lineToKeep(geometry, currentGeometry.selectedRowOffset),
    };
  }

  /**
   * Preserve provider omission boundaries under custom queries while refusing projected
   * ancestors that are not direct parents. Range eligibility stays in its separate input policy.
   */
  private graphCommits(commits: Parameters<typeof directGraphLinks>[0]) {
    return this.acceptedInput.kind === "expression" ? directGraphLinks(commits) : [...commits];
  }

  /**
   * Run an Apply or a Reset: read one page of the replacement query, then swap rows, source,
   * accepted input and watch together, or change nothing.
   *
   * The editor keeps its draft, so a failure, an abort and a newer request all leave the accepted
   * source, rows, marks and focus exactly as they were. A newer request or quit wins: an older
   * candidate closes its own cursor and reports `obsolete`. Focus survives only on the exact
   * revision that held it; marks go through the same reconciliation as refresh.
   */
  replaceQuery(request: LogQueryRequest, signal?: AbortSignal): Promise<LogQueryResult> {
    if (!this.admissionOpen) return Promise.resolve({ status: "obsolete" });
    return this.trackTransition(this.performQueryReplacement(request, signal));
  }

  /** Join the whole query transaction, including late source creation and disposal. */
  private async performQueryReplacement(
    request: LogQueryRequest,
    signal?: AbortSignal,
  ): Promise<LogQueryResult> {
    const replacement = this.runtime.queryReplacement;
    if (this.closed) return { status: "obsolete" };
    if (!replacement)
      return { status: "failed", reason: "This VCS provider does not support custom revsets." };
    let target: HistoryQueryTarget;
    if (request.kind === "reset") {
      target = { kind: "launch" };
    } else {
      const expression = request.expression.trim();
      if (!expression) return { status: "failed", reason: HISTORY_QUERY_BLANK_MESSAGE };
      const maxCount = this.runtime.input.maxCount;
      target = { kind: "expression", expression, ...(maxCount !== undefined ? { maxCount } : {}) };
    }
    const nextInput: HistoryAcceptedInput =
      target.kind === "launch" ? (this.runtime.initialHistoryInput ?? this.runtime.input) : target;
    if (signal?.aborted) return { status: "aborted" };

    this.cancelStagingGraph();
    const token = ++this.queryToken;
    this.queryCandidate?.abort.abort();
    const candidate: HistoryRefreshCandidate = { abort: new AbortController(), accepted: false };
    this.queryCandidate = candidate;
    const relayAbort = () => candidate.abort.abort(signal?.reason);
    signal?.addEventListener("abort", relayAbort, { once: true });
    const current = () =>
      !this.closed && token === this.queryToken && !candidate.abort.signal.aborted;
    const unfinished = (): LogQueryResult =>
      signal?.aborted && token === this.queryToken && !this.closed
        ? { status: "aborted" }
        : { status: "obsolete" };
    // Set the moment the view is published, so a later throw cannot report an applied view failed.
    let applied: LogQueryResult | undefined;
    try {
      // Install cancellation before notifying observers; they can abort, quit or start a newer query.
      this.publish({}, true);
      if (!current()) return unfinished();
      let opened = await replacement.open(target, candidate.abort.signal);
      candidate.source = opened;
      if (opened.openGraph && (opened.graphStyle ?? "default") !== this.snapshot.graphStyle) {
        const graphOpened = await opened.openGraph(this.snapshot.graphStyle ?? "default", {
          signal: candidate.abort.signal,
        });
        const intermediate = opened;
        opened = graphOpened;
        candidate.source = opened;
        await intermediate.close().catch(() => {});
      }
      candidate.source = opened;
      if (!current()) return unfinished();
      const page = await opened.read({
        limit: historyQueryPageLimit(this.runtime.input.maxCount),
        signal: candidate.abort.signal,
      });
      if (!current()) return unfinished();
      if (!page.done && page.commits.length === 0)
        throw new Error("VCS history returned an empty page before EOF.");

      // Everything below is synchronous: the focus and marks it reads are the ones on screen now.
      const planned = planHistoryPage(
        nextInput.kind === "expression" ? directGraphLinks(page.commits) : page.commits,
      );
      const rows = planned.rows;
      const before = this.snapshot;
      const previous = before.rows[before.selected]?.commit;
      const focus = chooseHistoryQueryFocus(rows, previous?.revisionId);
      const traversalKey = revisionMarkTraversalKey(nextInput);
      const marks = reconcileRevisionMarks(
        before.marks.map((entry) => entry.mark),
        rows,
        {
          seenUnder: revisionMarkSeenUnder(traversalKey, opened.scope),
          complete: page.done && revisionMarkLogicalFallbackEligible(nextInput),
        },
      );
      const { geometry, entryScroll, keptLine } = this.planReplacementViewport(
        before,
        rows,
        focus.selected,
        this.viewportBodyHeight,
        focus.outcome === "kept",
        page.done,
      );

      const accepted = this.acceptCandidate(candidate, planned.checkpoint, () =>
        replacement.accept(target, opened),
      );
      const mode = nextInput.kind === "expression" ? "custom" : "launch";
      applied = {
        status: "applied",
        mode,
        ...(opened.expression !== undefined ? { expression: opened.expression } : {}),
      };
      this.beginRequest();
      this.markGeneration += 1;
      this.navigationTarget = null;
      this.setNavigationPromise(null);
      // A refresh still in flight read the previous query. Abort it, and forget its promise so the
      // next refresh starts fresh instead of joining one that can no longer publish.
      this.refreshCandidate?.abort.abort();
      this.refreshPromise = null;
      this.acceptedInput = nextInput;
      this.acceptedTraversalKey = traversalKey;
      this.viewportAnchorOffset = keptLine;
      // An applied revset's own list says that nothing matches, so the status line stays quiet.
      this.notices = NO_NOTICES;
      this.publish({
        rows,
        marks,
        markStatus: "ready",
        selected: focus.selected,
        selectionAnchor: null,
        visualSelectionActive: false,
        top: geometry.top,
        entryScroll,
        detachedView: null,
        historyDone: page.done,
        scope: opened.scope,
        graphPreference: this.graphPreference,
        graphStyle: opened.graphStyle ?? "default",
        supportsNativeGraph: Boolean(opened.openGraph),
        loading: false,
        query: {
          editable: true,
          mode,
          ...(opened.expression !== undefined ? { expression: opened.expression } : {}),
          ...(this.runtime.input.maxCount !== undefined
            ? { limit: this.runtime.input.maxCount }
            : {}),
          generation: (before.query?.generation ?? 0) + 1,
        },
      });
      if (focus.outcome === "newest") this.setNotice(HISTORY_QUERY_NEWEST_NOTICE);
      void accepted.catch((error) => {
        if (!this.closed && this.source === opened)
          this.setNotice(error instanceof Error ? error.message : String(error));
      });
      return applied;
    } catch (error) {
      // Past the commit point the view is applied, whatever a later step threw.
      if (applied) return applied;
      return current()
        ? { status: "failed", reason: historyQueryFailureReason(error) }
        : unfinished();
    } finally {
      signal?.removeEventListener("abort", relayAbort);
      try {
        await this.discardCandidate(candidate);
      } catch {
        // The accepted view is unchanged; a cursor that fails to close has nothing left to report.
      }
      if (this.queryCandidate === candidate) {
        this.queryCandidate = null;
        this.publish({}, true);
      }
    }
  }

  /** Return the focused row and normalized inclusive selection endpoints. */
  getSelection() {
    const focus = this.snapshot.rows[this.snapshot.selected];
    if (!focus) return undefined;
    const anchor = this.snapshot.selectionAnchor ?? this.snapshot.selected;
    const newestIndex = Math.min(anchor, this.snapshot.selected);
    const oldestIndex = Math.max(anchor, this.snapshot.selected);
    return {
      focus,
      newest: this.snapshot.rows[newestIndex]!,
      oldest: this.snapshot.rows[oldestIndex]!,
      newestIndex,
      oldestIndex,
      count: oldestIndex - newestIndex + 1,
    };
  }

  /** Return at most `limit` selected rows in newest-first display order. */
  getSelectedRows(limit = Number.POSITIVE_INFINITY) {
    const selection = this.getSelection();
    if (!selection) return [];
    const boundedLimit = Math.max(0, Math.floor(limit));
    return this.snapshot.rows.slice(
      selection.newestIndex,
      Math.min(selection.oldestIndex + 1, selection.newestIndex + boundedLimit),
    );
  }

  /** Return the currently focused immutable provider history row. */
  getSelectedRow() {
    return this.getSelection()?.focus;
  }

  /** Close active cursors and join cleanup retained by completed or cancelled transactions. */
  close() {
    if (this.closePromise) return this.closePromise;
    for (const callback of this.beforeClose) callback();
    this.closed = true;
    this.generation += 1;
    this.beginRequest();
    this.navigationTarget = null;
    this.abort.abort();
    this.files.rest();
    this.graphCandidate?.abort.abort();
    this.setNavigationPromise(null);
    if (this.restrictionTimer) clearTimeout(this.restrictionTimer.timer);
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = null;
    const activeCleanup = [
      this.queryCandidate ? this.discardCandidate(this.queryCandidate) : Promise.resolve(),
      this.refreshCandidate ? this.discardCandidate(this.refreshCandidate) : Promise.resolve(),
      this.graphCandidate ? this.discardCandidate(this.graphCandidate) : Promise.resolve(),
      this.runtime.acceptSource ? Promise.resolve() : Promise.resolve(this.source.close()),
      this.runtime.close(),
    ];
    this.closePromise = Promise.allSettled([
      ...activeCleanup,
      // Accepted cleanup failures already have a notice; shutdown still waits for their resources.
      ...[...this.pendingCleanup].map((cleanup) => cleanup.catch(() => {})),
    ]).then((results) => {
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    });
    return this.closePromise;
  }
}
