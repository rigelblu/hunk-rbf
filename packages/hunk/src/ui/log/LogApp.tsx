import { useSessionActivity } from "../session/useSessionActivity";
import { RebaseHistoryRow } from "./RebaseHistoryRow";
import type { LogRebasePresentation } from "./rebasePresentation";
import { HistoryResultNotice, historyResultNoticeLayout } from "./HistoryOperationView";
import {
  MouseButton,
  TextAttributes,
  type KeyEvent,
  type MouseEvent as TuiMouseEvent,
} from "@opentui/core";
import {
  flushSync,
  useKeyboard,
  usePaste,
  useRenderer,
  useTerminalDimensions,
} from "@opentui/react";
import { basename } from "node:path";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { APP_COMMAND_NAMES } from "../../core/run/commandCatalog";
import type { PersistedViewPreferences } from "../../core/run/config";
import type {
  ExtensionVcsHistoryCommit,
  ExtensionVcsHistoryRangeSelection,
} from "../../extension-api/types";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import { resolveExtensionSessionOptions } from "../../extensions/apply";
import { HelpDialog } from "../components/chrome/HelpDialog";
import { MenuBar } from "../components/chrome/MenuBar";
import { MenuDropdown } from "../components/chrome/MenuDropdown";
import type { AppMenus, MenuEntry } from "../components/chrome/menu";
import { ThemeSelectorDialog } from "../components/chrome/ThemeSelectorDialog";
import { CommitMetadataText } from "../components/CommitMetadataText";
import { RevisionIdControl } from "../components/RevisionIdControl";
import { ViewPreferenceQuitDialog } from "../components/chrome/ViewPreferenceQuitDialog";
import { useMenuController } from "../hooks/useMenuController";
import { useThemeSelectorController } from "../hooks/useThemeSelectorController";
import {
  useViewPreferenceQuitController,
  type ViewPreferenceQuitScheduler,
} from "../hooks/useViewPreferenceQuitController";
import { fitText, measureTextWidth, wrapText } from "../lib/text";
import { blendHex } from "../lib/color";
import { DialogActionRow } from "../components/chrome/ConfirmDialog";
import { planHistorySelectionFooter } from "./historySelectionFooter";
import { handleViewPreferenceQuitPromptKey } from "../lib/viewPreferenceQuitKeys";
import type { ThemeController } from "../theme/controller";
import type { PreviousInputs } from "../session/previousInputs";
import { StatusLine } from "../statusLine/StatusLine";
import type { StatusItem } from "../statusLine/types";
import { useStatusLine } from "../statusLine/useStatusLine";
import type { InteractiveHistoryRuntime } from "../history/types";
import { createWatchController } from "../../core/watch/controller";
import { createWatchEventSource } from "../../core/watch/observer";
import type { LogController } from "./controller";
import { dispatchAppCommand, executeAppCommand, findAppCommandById } from "../lib/appCommands";
import { resolveCommandKeys } from "../lib/keymap";
import { buildSessionCommands } from "../lib/sessionRegistrations";
import {
  buildHistoryCommands,
  buildHistoryHelpSections,
  historyCommandKeyDefaults,
  type HistoryCommandHandlers,
  type HistoryCommandId,
} from "./commands";
import {
  RevisionMarksDialog,
  revisionMarksEntries,
  revisionMarksVisibleCount,
} from "./RevisionMarksDialog";
import { ParentSelectorDialog } from "./ParentSelectorDialog";
import {
  monochromeLogTheme,
  resolveInteractiveLogPalette,
  resolveSquashRolePalette,
} from "./colorPolicy";
import { formatHistoryTitle, splitHistoryTitle, planHistoryTitlePrefix } from "../history/title";
import { resolveHistoryTitlePalette } from "../history/titlePalette";
import { formatHistoryDay } from "./formatting";
import { LOG_DAY_HEADER_HEIGHT } from "./geometry";
import { projectResponsiveLogRow, resolveLogViewportBodyHeight } from "./responsiveLayout";
import { historyQueryViewRows, planHistoryQueryView } from "./historyQueryView";
import { RevsetEditorDialog, type FieldHandle } from "./RevsetEditorDialog";
import {
  beginRequest,
  decideApply,
  editDraft,
  editRevsetStatusHint,
  endRequest,
  failureNotice,
  highlightRow,
  insertHighlighted,
  moveHighlight,
  openRevsetEditor,
  planRevsetEditor,
  scrollNotice,
  type EditorActionId,
  type RevsetEditorState,
} from "./revsetEditor";
import {
  HistoryMutationFlowController,
  type HistoryInspectionToken,
} from "./HistoryMutationFlowController";
import type { HistoryMutationModalFrame } from "./mutationFlow";
import { HistorySummaryField } from "./HistorySummaryView";
import { RevisionSourceMark } from "./RevisionSourcePanel";
import { historyScopeText } from "../history/staticProjection";

/** Reserve the review-range rail and Rebase-only focus marker before revision rows. */
const LOG_FOCUS_CELLS_WIDTH = 2;
/** Cells for operation membership, between the focus cells and graph. */
const LOG_REVISION_MARK_WIDTH = 4;
/** Cells every revision row spends before its graph; lines drawn under the graph skip them too. */
const LOG_MARK_COLUMN_WIDTH = LOG_FOCUS_CELLS_WIDTH + LOG_REVISION_MARK_WIDTH;

/** Render graph cells with stable semantic colors from the active Hunk theme. */
function HistoryGraphLine({ text, colors }: { text: string; colors: readonly string[] }) {
  if (colors.length === 1) {
    return (
      <text style={{ height: 1, flexShrink: 0 }} fg={colors[0]}>
        {text}
      </text>
    );
  }
  return (
    <text style={{ height: 1, flexShrink: 0 }}>
      {Array.from({ length: Math.ceil(text.length / 2) }, (_, lane) => (
        <span key={lane} fg={colors[lane % colors.length]!}>
          {text.slice(lane * 2, lane * 2 + 2)}
        </span>
      ))}
    </text>
  );
}

export type LogAppOutcome =
  | { kind: "quit"; exitCode?: number }
  | { kind: "cancel-open-review" }
  | {
      kind: "open-review";
      selection: ExtensionVcsHistoryRangeSelection;
      commits: readonly ExtensionVcsHistoryCommit[];
      count: number;
      parentRevisionId?: string;
      inspectionToken?: HistoryInspectionToken;
    };

/** Render the bounded history list inside Hunk's shared desktop chrome. */
export function LogApp({
  controller,
  runtime,
  onOutcome,
  onSwitchRepository,
  onFirstFrameReady,
  sessionViewPreferences,
  onViewPreferencesChange,
  autoRefreshEnabled,
  onAutoRefreshEnabledChange,
  onAutoRefreshOverride,
  refreshOnMountGeneration,
  themeController,
  useColor,
  quitScheduler,
  previousInputs,
  claimInterrupt,
  mutationFlow,
}: {
  controller: LogController;
  mutationFlow?: HistoryMutationFlowController;
  runtime: InteractiveHistoryRuntime;
  onOutcome: (outcome: LogAppOutcome) => void | Promise<void>;
  onSwitchRepository?: () => void;
  onFirstFrameReady?: () => void;
  /** Latest review preferences retained by the routed interactive session. */
  sessionViewPreferences: PersistedViewPreferences;
  onViewPreferencesChange?: (preferences: PersistedViewPreferences) => void;
  autoRefreshEnabled: boolean;
  onAutoRefreshEnabledChange: (enabled: boolean) => void;
  /** Record only a direct user watcher choice, never a fallback after watcher failure. */
  onAutoRefreshOverride?: (enabled: boolean) => void;
  refreshOnMountGeneration: number;
  themeController: ThemeController;
  useColor: boolean;
  quitScheduler?: ViewPreferenceQuitScheduler;
  /** Session-lifetime list of applied revsets the editor offers again. */
  previousInputs?: PreviousInputs;
  /** Registers this surface's claim on raw-mode Ctrl-C, which would otherwise quit the session. */
  claimInterrupt?: (claim: () => boolean) => () => void;
}) {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [localMutationFlow] = useState(
    () =>
      mutationFlow ??
      new HistoryMutationFlowController(
        controller,
        runtime.mutations,
        undefined,
        runtime.destinationLookup,
      ),
  );
  const operations = mutationFlow ?? localMutationFlow;
  const operation = useSyncExternalStore(operations.subscribe, operations.getSnapshot);
  useEffect(() => {
    if (!mutationFlow)
      return () => {
        void operations.shutdown();
      };
  }, [mutationFlow, operations]);
  const terminal = useTerminalDimensions();
  const { activity, phase } = useSessionActivity();
  const renderer = useRenderer();
  const firstFrameReported = useRef(false);
  useEffect(() => {
    if (!onFirstFrameReady || firstFrameReported.current) return;
    let mounted = true;
    renderer.requestRender();
    void renderer.idle().then(() => {
      if (mounted && !firstFrameReported.current) {
        firstFrameReported.current = true;
        onFirstFrameReady();
      }
    });
    return () => {
      mounted = false;
    };
  }, [onFirstFrameReady, renderer]);
  const [showHelp, setShowHelp] = useState(false);
  const [marksDialogIndex, setMarksDialogIndex] = useState<number | null>(null);
  const [parentSelectorIndex, setParentSelectorIndex] = useState<number | null>(null);
  const [transientNotice, setTransientNotice] = useState("");
  const [relativeTimeNow, setRelativeTimeNow] = useState(() => Date.now());
  const [openingCommit, setOpeningCommit] = useState<{
    id: string;
    subject: string;
    count: number;
  } | null>(null);
  const lastClick = useRef({ index: -1, at: 0 });
  const selectionMenuIdentity = useRef<string | null>(null);
  // Lock synchronously before requesting review preparation so coalesced input cannot
  // open two child reviews. Quit remains available while the host settles pending work.
  const reviewPending = useRef(false);
  const reviewQuitEnabled = useRef(false);
  const interactionActive = useRef(false);
  const deferredAutoRefresh = useRef(false);
  const historyWatchSignal = useRef<AbortSignal | undefined>(undefined);
  const historyWatchStop = useRef<(() => void) | undefined>(undefined);
  const historyWatchWork = useRef(new Set<Promise<unknown>>());
  const trackHistoryWatch = useCallback(
    <T,>(run: () => T | Promise<T>) => {
      if (!activity.active) return Promise.reject(new Error("Repository history watch is paused."));
      const work = Promise.resolve().then(run);
      historyWatchWork.current.add(work);
      const done = () => {
        historyWatchWork.current.delete(work);
      };
      void work.then(done, done);
      return work;
    },
    [activity],
  );
  useLayoutEffect(
    () =>
      activity.registerDrain(async () => {
        historyWatchStop.current?.();
        while (historyWatchWork.current.size) await Promise.allSettled(historyWatchWork.current);
      }),
    [activity],
  );
  const deferredRefreshResolvers = useRef<Array<(applied: boolean) => void>>([]);
  const quitRequestCaptured = useRef(false);
  const pendingExitCode = useRef<number | undefined>(undefined);
  const themeSelector = useThemeSelectorController({
    onTransientNotice: setTransientNotice,
    themeController,
    transparentBackground: false,
  });
  const { store: statusLineStore, snapshot: statusLineState } = useStatusLine();
  const terminalThemeMode = renderer.themeMode ?? "dark";
  const theme = useColor
    ? themeSelector.activeTheme
    : monochromeLogTheme(themeSelector.activeTheme, terminalThemeMode);
  const chromeTheme = useColor
    ? themeSelector.baseTheme
    : monochromeLogTheme(themeSelector.baseTheme, terminalThemeMode);
  const logPalette = resolveInteractiveLogPalette(theme);
  const graphColors =
    snapshot.presentation.graph && snapshot.graphStyle !== "native"
      ? logPalette.graphLanes
      : [logPalette.timeline];
  const selection = controller.getSelection();
  const parentRow = selection?.oldest;
  const scopeText = historyScopeText(
    snapshot.scope,
    snapshot.rows.some((row) => Boolean(row.cutoffLanes?.length)),
    snapshot.graphStyle,
  );
  const queryView = planHistoryQueryView(snapshot.query, terminal, snapshot.graphStyle);
  let scopeLines =
    scopeText && !queryView.replacesScopeLine
      ? wrapText(scopeText, Math.max(1, terminal.width - 2))
      : [];
  const inactiveHistoryCommandNames = useMemo(() => {
    const names = new Set(APP_COMMAND_NAMES);
    for (const registered of buildSessionCommands(runtime.extensionSession.current.registry)) {
      names.add(`${registered.extensionId}.${registered.command.id}`);
    }
    return names;
  }, [runtime.extensionSession]);
  const historyKeymap = useMemo(
    () =>
      resolveCommandKeys({
        defaults: historyCommandKeyDefaults(),
        inactiveCommandNames: inactiveHistoryCommandNames,
        userBindings: runtime.keybindings,
      }),
    [inactiveHistoryCommandNames, runtime.keybindings],
  );
  const operationFrame = (): HistoryMutationModalFrame => {
    const visit = operations.getSnapshot().visit;
    return {
      theme,
      get terminalWidth() {
        return renderer.width;
      },
      get terminalHeight() {
        return renderer.height;
      },
      historyHeaderRows: queryRows + historyContextLines.length,
      highlighted: controller.getSelectedRow()?.commit ?? null,
      inspectHighlighted: () => {
        void requestInspectHighlighted(visit);
      },
      reviewMarks: () => {
        if (operations.getSnapshot().visit === visit) setMarksDialogIndex(0);
      },
    };
  };
  const desiredRebasePresentation = useMemo<LogRebasePresentation | null>(() => {
    if (!operations.hasBuiltInRebasePresentation()) return null;
    if (operation.phase === "result")
      return {
        selectingSources: false,
        sourceRevisionIds: [],
        sourceLabels: [],
        placement: operation.placement,
      };
    const selectingSources = operation.phase === "sources";
    const destination = selectingSources
      ? null
      : operations.destinationCandidate(snapshot.rows[snapshot.selected]?.commit ?? null);
    const targetIndex = snapshot.rows.findIndex(
      (row) => row.commit.revisionId === destination?.revisionId,
    );
    const previous =
      targetIndex > 0 ? snapshot.rows[targetIndex - 1]?.commit.nativeGraph : undefined;
    return {
      selectingSources,
      sourceRevisionIds: selectingSources
        ? snapshot.marks.flatMap((mark) => (mark.kind === "resolved" ? [mark.revisionId] : []))
        : operation.sources.map((source) => source.revisionId),
      sourceLabels: operation.sources.map((source) => sanitizeTerminalLine(source.displayId)),
      destinationRevisionId: destination?.revisionId,
      destinationLabel: destination ? sanitizeTerminalLine(destination.displayId) : undefined,
      placement: operation.placement,
      annotationPrefix: previous ? (previous.after.at(-1) ?? previous.body[2]) : undefined,
    };
  }, [operations, operation, snapshot.marks, snapshot.rows, snapshot.selected]);
  // Geometry and paint consume the same adopted context; layout effects settle changes before paint.
  const rebasePresentation = controller.getRebasePresentation();
  const operationDocked = operation.modal?.presentation === "docked" && !operation.suspended;
  const reservesOperationRows = operationDocked || Boolean(operation.rebaseScopeOpen);
  const replacesStatus =
    reservesOperationRows &&
    !operations.hasCustomModal() &&
    (operation.phase !== "destination" ||
      operation.operation === "squash" ||
      operation.operation === "describe" ||
      Boolean(desiredRebasePresentation)) &&
    !statusLineState.prompt;
  const resultNotice = !operation.modal ? operation.resultNotice : null;
  const resultNoticeRows = resultNotice
    ? historyResultNoticeLayout(resultNotice, terminal.width).rows
    : 0;
  if (operationDocked && operation.operation === "describe") scopeLines = [];
  const selectionFooter =
    !operation.modal && !statusLineState.prompt
      ? planHistorySelectionFooter(
          snapshot,
          terminal.width,
          historyKeymap.keys,
          (id) => executeCommand(id),
          () => menu.openMenu("file"),
          () => setMarksDialogIndex(0),
          snapshot.selectionAnchor !== null || snapshot.visualSelectionActive
            ? (selection?.count ?? 0)
            : null,
          {
            provider: runtime.providerName,
            editableQuery: Boolean(snapshot.query?.editable),
          },
        )
      : null;
  const squashContext =
    operationDocked &&
    operation.operation === "squash" &&
    (operation.phase === "destination" || operation.phase === "preparing") &&
    !operation.details;
  const capturedAbandonSource =
    operationDocked &&
    operation.operation === "abandon" &&
    operation.sources.length === 1 &&
    (operation.phase !== "result" || (!operation.result && operation.sources[0]!.isImmutable))
      ? operation.sources[0]!
      : null;
  const abandonIdentity = capturedAbandonSource
    ? `Abandon · ${sanitizeTerminalLine(capturedAbandonSource.displayId).slice(0, 8)} / ${sanitizeTerminalLine(capturedAbandonSource.revisionId).slice(0, 8)}`
    : "Abandon";
  const contextWidth = Math.max(1, terminal.width - 2);
  // Keep both captured IDs when the graph row scrolls away; the title yields first.
  const abandonContext = fitText(
    capturedAbandonSource && contextWidth > measureTextWidth(abandonIdentity) + 3
      ? `${abandonIdentity} · ${capturedAbandonSource.subject || "(no description)"}`
      : abandonIdentity,
    contextWidth,
    "…",
  );
  const rebaseContext = Boolean(desiredRebasePresentation);
  const actionContext = squashContext || Boolean(capturedAbandonSource) || rebaseContext;
  const historyContextLines = [
    ...(rebaseContext
      ? [
          operation.phase === "result"
            ? `Rebase · Result${operation.refreshFailed ? " · History may be out of date" : ""}`
            : `Rebase · ${operation.phase === "sources" ? operations.sourceState().selectedCount : operation.sources.length} source${(operation.phase === "sources" ? operations.sourceState().selectedCount : operation.sources.length) === 1 ? "" : "s"} · Scope: Revisions`,
        ]
      : squashContext
        ? ["Squash"]
        : operationDocked && operation.operation === "abandon"
          ? [
              operation.phase === "result"
                ? operation.result
                  ? "Abandon · Result"
                  : capturedAbandonSource
                    ? abandonContext
                    : "Cannot abandon"
                : abandonContext,
            ]
          : operationDocked && operation.operation === "describe"
            ? ["Edit summary"]
            : selectionFooter
              ? wrapText(selectionFooter.status, Math.max(1, terminal.width - 2))
              : []),
    ...(operation.operation === "abandon" && operation.refreshFailed
      ? ["History out of date"]
      : []),
  ];
  // Reuse the query's trailing breathing row for context instead of adding another blank row.
  const queryTop = queryView.top.filter(
    (row, index) =>
      !(historyContextLines.length && row.kind === "blank" && index === queryView.top.length - 1),
  );
  const queryRows = historyQueryViewRows(queryView) - (queryView.top.length - queryTop.length);
  const operationRows = reservesOperationRows
    ? (operation.modal?.rows?.(operationFrame()) ?? 0)
    : 0;
  const selectionStatusLines: string[] = [];
  if (selectionFooter && (snapshot.search || transientNotice || snapshot.notice)) {
    const room = Math.max(
      0,
      terminal.height -
        scopeLines.length -
        queryRows -
        selectionFooter.actionRows.length -
        resultNoticeRows -
        historyContextLines.length -
        2 -
        5,
    );
    const notice = [
      ...(snapshot.search
        ? [
            fitText(
              `/${sanitizeTerminalLine(snapshot.search)}`,
              Math.max(1, terminal.width - 2),
              "…",
            ),
          ]
        : []),
      ...(transientNotice || snapshot.notice
        ? wrapText(transientNotice || snapshot.notice, Math.max(1, terminal.width - 2))
        : []),
    ];
    const visible = notice.slice(0, room);
    if (visible.length && notice.length > visible.length)
      visible[visible.length - 1] = fitText(
        notice.slice(visible.length - 1).join(" "),
        terminal.width - 2,
        "…",
      );
    selectionStatusLines.push(...visible);
  }
  if (resultNotice || (operationDocked && operation.operation === "describe")) {
    // Yield repeated launch context before required actions or the complete focused entry.
    const scopeBudget = Math.max(
      0,
      terminal.height -
        queryRows -
        operationRows -
        resultNoticeRows -
        (selectionFooter?.actionRows.length ?? 0) -
        selectionStatusLines.length -
        historyContextLines.length -
        5,
    );
    scopeLines = scopeLines.slice(0, scopeBudget);
  }
  const markColumnWidth =
    operation.visit &&
    operation.operation === "rebase" &&
    (!desiredRebasePresentation || operation.phase === "sources")
      ? LOG_MARK_COLUMN_WIDTH
      : LOG_FOCUS_CELLS_WIDTH;
  // Render and measure the same effective width when Rebase adds its source rail.
  const rowProjectionWidth = terminal.width - markColumnWidth + LOG_FOCUS_CELLS_WIDTH;
  const viewportBodyHeight = resolveLogViewportBodyHeight(
    terminal.height -
      scopeLines.length -
      queryRows -
      operationRows -
      resultNoticeRows -
      (selectionFooter?.actionRows.length ?? 0) -
      selectionStatusLines.length -
      historyContextLines.length +
      (replacesStatus || selectionFooter ? 1 : 0),
  );
  const currentViewPreferences = useMemo(
    () => ({
      ...sessionViewPreferences,
      theme: themeSelector.themeId,
      historyWorkspaceNames: snapshot.presentation.workspaceNames ?? true,
    }),
    [sessionViewPreferences, themeSelector.themeId, snapshot.presentation.workspaceNames],
  );
  useEffect(() => {
    onViewPreferencesChange?.(currentViewPreferences);
  }, [currentViewPreferences, onViewPreferencesChange]);
  const viewPreferenceQuit = useViewPreferenceQuitController({
    currentPreferences: currentViewPreferences,
    initialPreferences: {
      ...runtime.initialViewPreferences,
      historyWorkspaceNames: runtime.initialViewPreferences.historyWorkspaceNames ?? true,
      theme: themeController.initialThemeId,
    },
    configPath: runtime.viewPreferencesConfigPath,
    pagerMode: false,
    promptSaveViewPreferences: runtime.promptSaveViewPreferences,
    transientViewPreferences: resolveExtensionSessionOptions(
      runtime.extensionSession.current.registry,
    ).transientViewPreferences,
    onQuit: () => {
      const exitCode = pendingExitCode.current;
      pendingExitCode.current = undefined;
      quitRequestCaptured.current = false;
      void onOutcome({ kind: "quit", ...(exitCode === undefined ? {} : { exitCode }) });
    },
    showNotice: setTransientNotice,
    showError: setTransientNotice,
    closeHelp: () => setShowHelp(false),
    homeDirectory: process.env.HOME,
    quitScheduler,
  });

  /** Copy the retained original identity even when its mark no longer resolves. */
  const copyMark = (revisionId: string) => {
    if (renderer.isOsc52Supported?.() && typeof renderer.copyToClipboardOSC52 === "function") {
      renderer.copyToClipboardOSC52(revisionId);
      setTransientNotice(`Copied ${sanitizeTerminalLine(revisionId.slice(0, 8))}`);
    } else setTransientNotice("Clipboard is unavailable in this terminal.");
  };
  const copySelected = (row = controller.getSelectedRow()) => {
    const currentRow = row;
    if (!currentRow) return;
    if (renderer.isOsc52Supported?.() && typeof renderer.copyToClipboardOSC52 === "function") {
      renderer.copyToClipboardOSC52(currentRow.commit.revisionId);
      setTransientNotice(`Copied ${currentRow.commit.displayId}`);
    } else {
      setTransientNotice("Clipboard is unavailable in this terminal.");
    }
  };
  const openSelected = async (
    parentRevisionId?: string,
    pending = false,
    inspectionToken?: HistoryInspectionToken,
  ) => {
    if (reviewPending.current && !pending) return;
    reviewPending.current = true;
    interactionActive.current = true;
    reviewQuitEnabled.current = false;
    await controller.settleNavigation();
    const highlighted = controller.getSelectedRow();
    const currentSelection =
      inspectionToken && highlighted
        ? { newest: highlighted, oldest: highlighted, focus: highlighted, count: 1 }
        : controller.getSelection();
    if (!currentSelection) {
      reviewPending.current = false;
      return;
    }
    setOpeningCommit({
      id: sanitizeTerminalLine(currentSelection.focus.commit.displayId),
      subject: sanitizeTerminalLine(currentSelection.focus.commit.subject),
      count: currentSelection.count,
    });
    try {
      // Commit the loading surface and consume input coalesced with the opening key/click before
      // provider planning starts. Deliberate quit input remains available after this boundary.
      await new Promise<void>((resolve) => setImmediate(resolve));
      reviewQuitEnabled.current = true;
      await onOutcome({
        kind: "open-review",
        selection: {
          newestCommit: currentSelection.newest.commit,
          oldestCommit: currentSelection.oldest.commit,
        },
        commits: inspectionToken
          ? [currentSelection.focus.commit]
          : controller.getSelectedRows(8).map((row) => row.commit),
        ...(inspectionToken ? { inspectionToken } : {}),
        count: currentSelection.count,
        ...(parentRevisionId === undefined ? {} : { parentRevisionId }),
      });
    } catch (error) {
      controller.setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      // A repository pause can cancel preparation without leaving this mounted history.
      reviewPending.current = false;
      reviewQuitEnabled.current = false;
      setOpeningCommit(null);
    }
  };

  useEffect(() => {
    if (!transientNotice) return;
    const timeout = setTimeout(() => setTransientNotice(""), 2500);
    return () => clearTimeout(timeout);
  }, [transientNotice]);

  const clearTransientNotice = () => setTransientNotice("");
  /** Stop pending review preparation before beginning the history-owned quit decision. */
  const requestLogQuit = (exitCode?: number) => {
    if (operations.requestSummaryClose(() => requestLogQuit(exitCode))) return;
    if (!quitRequestCaptured.current) {
      quitRequestCaptured.current = true;
      pendingExitCode.current = exitCode;
    }
    if (reviewPending.current && reviewQuitEnabled.current) {
      reviewQuitEnabled.current = false;
      void Promise.resolve(onOutcome({ kind: "cancel-open-review" })).then(
        () => {
          reviewPending.current = false;
          setOpeningCommit(null);
        },
        (error) => {
          reviewPending.current = false;
          setOpeningCommit(null);
          controller.setNotice(error instanceof Error ? error.message : String(error));
        },
      );
    }
    viewPreferenceQuit.requestQuit();
  };
  const closeLogSaveConfigPrompt = () => {
    quitRequestCaptured.current = false;
    pendingExitCode.current = undefined;
    viewPreferenceQuit.closeSaveConfigPrompt();
  };
  const logViewPreferenceQuit = {
    ...viewPreferenceQuit,
    closeSaveConfigPrompt: closeLogSaveConfigPrompt,
  };
  const requestOpenSelected = async () => {
    if (reviewPending.current) return;
    reviewPending.current = true;
    reviewQuitEnabled.current = false;
    await controller.settleNavigation();
    const currentSelection = controller.getSelection();
    if (
      currentSelection &&
      currentSelection.count > 1 &&
      currentSelection.oldest.commit.parentRevisionIds.length > 1
    ) {
      reviewPending.current = false;
      setParentSelectorIndex(0);
      return;
    }
    await openSelected(undefined, true);
  };
  /** Inspect only the highlight, retaining any unrelated review range and operation sources. */
  const requestInspectHighlighted = async (expectedVisit: symbol | null) => {
    if (reviewPending.current || !expectedVisit) return;
    operations.inspectSource(expectedVisit, async (token) => {
      if (!controller.getSelectedRow()) {
        operations.finishInspection(token);
        return;
      }
      await openSelected(undefined, false, token);
    });
  };
  // The revset editor. Its state lives here while it is open; applying goes through the controller.
  const queryGeneration = snapshot.query?.generation ?? 0;
  const watchedQueryGeneration = useRef(queryGeneration);
  const [editor, setEditor] = useState<RevsetEditorState | null>(null);
  // Keys in one stdin chunk read the draft the previous key wrote without waiting for a render.
  // Opening and closing commit synchronously so those keys reach the correct native field.
  const editorRef = useRef<RevsetEditorState | null>(null);
  const editorAbort = useRef<AbortController | null>(null);
  const editorField = useRef<FieldHandle | null>(null);
  const updateEditor = (
    next:
      | RevsetEditorState
      | null
      | ((current: RevsetEditorState | null) => RevsetEditorState | null),
  ) => {
    const value = typeof next === "function" ? next(editorRef.current) : next;
    editorRef.current = value;
    // Close before a later opening key can reuse the old native field and its caret.
    if (value === null) flushSync(() => setEditor(null));
    else setEditor(value);
    // The field has its own buffer, which only follows React at the next commit. Keep it level
    // with the draft now, so a key later in the same chunk edits the text this change made.
    const field = editorField.current;
    if (value && field) {
      // The input puts its caret after the text it is given.
      if (field.value !== value.draft) field.value = value.draft;
      if (value.phase === "editing") field.focus();
      else field.blur();
    }
  };
  const editorLayout = editor ? planRevsetEditor(editor, terminal) : null;
  const openEditor = () => {
    const query = controller.getSnapshot().query;
    if (!query?.editable || editorRef.current || reviewPending.current) return;
    // Mount and focus the native input before the next key or paste in this stdin chunk.
    flushSync(() => updateEditor(openRevsetEditor(query, previousInputs?.list() ?? [])));
  };
  /** Esc, Ctrl+C and an outside click: abort a busy request first, close the editor second. */
  const cancelEditor = () => {
    const current = editorRef.current;
    if (!current) return;
    if (current.phase === "editing") {
      updateEditor(null);
      return;
    }
    editorAbort.current?.abort();
    editorAbort.current = null;
    updateEditor(endRequest(current));
  };
  // Raw-mode Ctrl-C reaches the session before any key handler, so an open editor claims it there.
  const cancelEditorRef = useRef(cancelEditor);
  cancelEditorRef.current = cancelEditor;
  useEffect(
    () =>
      claimInterrupt?.(() => {
        if (!activity.active) return false;
        if (reviewPending.current) return false;
        const currentOperation = operations.getSnapshot();
        if (currentOperation.modal) {
          if (currentOperation.visit) void operations.cancelVisit(currentOperation.visit);
          else operations.closeResult();
          return true;
        }
        if (!editorRef.current) return false;
        cancelEditorRef.current();
        return true;
      }),
    [activity, claimInterrupt, operations],
  );
  /** Read current bounds for input events that precede React's resize commit. */
  const planEditorForInput = (state: RevsetEditorState) =>
    planRevsetEditor(state, { width: renderer.width, height: renderer.height });
  const runEditorRequest = (request: Parameters<typeof beginRequest>[1]) => {
    const current = editorRef.current;
    if (!current || current.phase !== "editing") return;
    const layout = planEditorForInput(current);
    if (layout.kind === "too-small") return;
    const abort = new AbortController();
    editorAbort.current = abort;
    updateEditor(
      beginRequest(current, request, {
        height: layout.frame.height,
        top: layout.frame.top,
        compact: layout.compact,
      }),
    );
    void controller.replaceQuery(request, abort.signal).then((result) => {
      if (editorAbort.current === abort) editorAbort.current = null;
      // An Esc already returned the editor to its draft.
      if (abort.signal.aborted) return;
      if (result.status === "applied") {
        previousInputs?.recordOutcome(request, result);
        updateEditor(null);
      } else if (result.status === "failed") {
        updateEditor(
          (latest) => latest && endRequest(latest, failureNotice(request, result.reason)),
        );
      } else {
        updateEditor((latest) => latest && endRequest(latest));
      }
    });
  };
  const applyEditor = () => {
    const current = editorRef.current;
    if (!current || current.phase !== "editing") return;
    if (planEditorForInput(current).kind === "too-small") return;
    const decision = decideApply(current);
    if (decision.kind === "reject")
      updateEditor({ ...current, notice: decision.notice, noticeOffset: 0 });
    else if (decision.kind === "noop") updateEditor(null);
    else runEditorRequest(decision.request);
  };
  const runEditorAction = (id: EditorActionId) => {
    if (id === "cancel") cancelEditor();
    else if (id === "apply") applyEditor();
    else runEditorRequest({ kind: "reset" });
  };
  const insertEditorRow = (index: number) => {
    const current = editorRef.current;
    if (!current || current.phase !== "editing") return;
    if (planEditorForInput(current).kind === "too-small") return;
    updateEditor(insertHighlighted(highlightRow(current, index)));
    // Insertion places the caret at the end even when the field already held this text.
    editorField.current?.gotoBufferEnd();
  };
  /** Handle one key for the open editor; false leaves it to the focused field. */
  const handleEditorKey = (key: KeyEvent) => {
    const current = editorRef.current;
    if (!current) return false;
    const layout = planEditorForInput(current);
    const name = key.name;
    const busy = current.phase !== "editing";
    if (name === "escape" || (key.ctrl && name === "c")) return (cancelEditor(), true);
    // The too-small screen has no field: nothing edits the draft or acts on it, and only a cancel
    // gets through. The draft is kept for when the terminal grows again.
    if (layout.kind === "too-small") return true;
    if (name === "f2") return (applyEditor(), true);
    if (name === "f3") return (runEditorAction("reset"), true);
    if (name === "return" || name === "enter") {
      if (busy) return true;
      if (current.highlight !== null) insertEditorRow(current.highlight);
      else applyEditor();
      return true;
    }
    const step =
      name === "tab"
        ? key.shift
          ? -1
          : 1
        : name === "down" || (key.ctrl && name === "n")
          ? 1
          : name === "up" || (key.ctrl && name === "p")
            ? -1
            : 0;
    if (step !== 0) {
      if (!busy && layout.kind === "layout" && layout.listVisible)
        updateEditor(moveHighlight(current, step));
      return true;
    }
    if (name === "pageup" || name === "pagedown") {
      if (layout.kind === "layout" && layout.noticeScroll) {
        const page = layout.noticeScroll.visible;
        updateEditor(scrollNotice(current, layout, name === "pageup" ? -page : page));
      }
      return true;
    }
    // While busy the field is read-only, and a key that follows Apply in the same chunk must not
    // edit it before the field loses focus.
    if (busy) return true;
    // A layout without a field consumes editing keys; the native field handles every other edit.
    return !editorField.current;
  };
  // Keep paste away from a busy or hidden field, including one awaiting the resize commit.
  usePaste((event) => {
    if (!activity.active) {
      event.preventDefault();
      return;
    }
    const summary = operations.getSnapshot();
    if (summary.operation === "describe" && summary.modal) {
      event.preventDefault();
      event.stopPropagation();
      operations.pasteSummary(event.bytes, operationFrame());
      return;
    }
    const current = editorRef.current;
    if (!current) return;
    if (
      current.phase !== "editing" ||
      planEditorForInput(current).kind === "too-small" ||
      !editorField.current
    )
      event.preventDefault();
  });
  /** Open the host prompt on the status line; Enter selects the next match of the typed query. */
  const beginSearch = () => {
    void statusLineStore
      .requestPrompt({ prefix: "/", placeholder: "search commits", initial: snapshot.search })
      .then((query) => {
        if (query !== null) void controller.search(query);
      });
  };
  /** Refuse repository changes until active history editing and cleanup have finished. */
  const requestRepositorySwitch = () => {
    if (!activity.active) return;
    const reason = operations.repositorySwitchRefusal();
    if (reason) {
      setTransientNotice(reason);
      return;
    }
    menu.closeMenu();
    onSwitchRepository?.();
  };
  const commandHandlers: HistoryCommandHandlers = {
    "hunk.history.openSelection": () => void requestOpenSelected(),
    "hunk.history.copyRevision": () => copySelected(),
    "hunk.history.refresh": () => {
      if (operations.getSnapshot().refreshFailed) void operations.retryRefresh();
      else void controller.refresh();
    },
    "hunk.app.switchRepository": requestRepositorySwitch,
    "hunk.app.quit": (key) => requestLogQuit(key.ctrl && key.name === "c" ? 130 : undefined),
    "hunk.view.openThemeSelector": () => themeSelector.openThemeSelector(),
    "hunk.history.editRevset": () => openEditor(),
    "hunk.history.editSummary": () => {
      void operations.beginSources("describe");
    },
    "hunk.history.editDescription": () => {
      void operations.beginSources("describe-editor");
    },
    "hunk.history.toggleGraph": () => controller.togglePresentation("graph"),
    "hunk.history.toggleNativeGraph": () => controller.toggleNativeGraph(),
    "hunk.history.toggleUnicode": () => controller.togglePresentation("unicode"),
    "hunk.history.toggleAuthor": () => controller.togglePresentation("author"),
    "hunk.history.toggleDate": () => controller.togglePresentation("date"),
    "hunk.history.toggleDecorations": () => controller.togglePresentation("decorations"),
    "hunk.history.toggleWorkspaceNames": () => {
      // Commit the preference before a following quit key reads the dirty-state hook.
      flushSync(() => controller.togglePresentation("workspaceNames"));
      // Retain synchronously before a following key opens a review in the same input chunk.
      onViewPreferencesChange?.({
        ...currentViewPreferences,
        historyWorkspaceNames: controller.getSnapshot().presentation.workspaceNames ?? true,
      });
    },
    "hunk.history.startVisualSelection": () => controller.beginVisualSelection(),
    "hunk.history.create": () => {
      void operations.createRevision();
    },
    "hunk.history.createBetween": () => {
      void operations.beginCreation();
    },
    "hunk.history.squash": () => {
      void operations.beginSources("squash");
    },
    "hunk.history.rebaseScope": () => operations.openRebaseScope(),
    "hunk.history.rebase": () => {
      void operations.beginSources("rebase");
    },
    "hunk.history.undo": () => {
      void operations.beginSources("undo");
    },
    "hunk.history.redo": () => {
      void operations.beginSources("redo");
    },
    "hunk.history.abandon": () => {
      void operations.beginSources("abandon");
    },
    "hunk.history.clearSelection": () => void controller.clearReviewRange(),
    "hunk.history.toggleRevisionSelection": () => {
      const expected =
        menu.getActiveMenuId() === "navigate"
          ? { revisionId: selectionMenuIdentity.current }
          : undefined;
      void controller
        .queueRevisionSelection(expected)
        .then((result) => {
          if (result === "unavailable")
            setTransientNotice("Revision changed; selection unchanged.");
        })
        .catch(() => setTransientNotice("Revision changed; selection unchanged."));
    },
    "hunk.history.clearRevisionSelection": () => {
      controller.clearRevisionMarks();
    },
    "hunk.history.previousCommit": () =>
      void controller.move(-1, viewportBodyHeight, {
        extend:
          (!operations.getSnapshot().visit || operations.getSnapshot().phase === "sources") &&
          controller.getSnapshot().visualSelectionActive,
      }),
    "hunk.history.nextCommit": () =>
      void controller.move(1, viewportBodyHeight, {
        extend:
          (!operations.getSnapshot().visit || operations.getSnapshot().phase === "sources") &&
          controller.getSnapshot().visualSelectionActive,
      }),
    "hunk.history.extendPrevious": () =>
      void controller.move(-1, viewportBodyHeight, { extend: true }),
    "hunk.history.extendNext": () => void controller.move(1, viewportBodyHeight, { extend: true }),
    "hunk.history.pageUp": () => void controller.page(-1, viewportBodyHeight),
    "hunk.history.pageDown": () => void controller.page(1, viewportBodyHeight),
    "hunk.history.halfPageUp": () => void controller.halfPage(-1, viewportBodyHeight),
    "hunk.history.halfPageDown": () => void controller.halfPage(1, viewportBodyHeight),
    "hunk.history.jumpToFirst": () => void controller.first(viewportBodyHeight),
    "hunk.history.jumpToLast": () => void controller.last(viewportBodyHeight),
    "hunk.history.search": () => beginSearch(),
    "hunk.history.nextMatch": () => void controller.findMatch(1, viewportBodyHeight),
    "hunk.history.previousMatch": () => void controller.findMatch(-1, viewportBodyHeight),
    "hunk.history.openFirstParent": () => {
      const parent = controller.getSelectedRow()?.commit.parentRevisionIds[0];
      if (parent) void openSelected(parent);
    },
    "hunk.history.openParent": () => setParentSelectorIndex(0),
    "hunk.app.toggleHelp": () => setShowHelp(true),
    "hunk.history.showAbout": () => setTransientNotice("Hunk · terminal-native code review"),
  };
  const commands = buildHistoryCommands({
    getSnapshot: controller.getSnapshot,
    getOperation: operations.getSnapshot,
    canRebaseScope: () =>
      operations.hasBuiltInRebasePresentation() &&
      ["sources", "destination"].includes(operations.getSnapshot().phase) &&
      !operations.getSnapshot().find,
    handlers: Object.fromEntries(
      Object.entries(commandHandlers).map(([id, handler]) => [
        id,
        (key: KeyEvent, entry: Parameters<HistoryCommandHandlers[HistoryCommandId]>[1]) => {
          // Repository switching refuses editing before any summary-close intent is stored.
          if (
            ![
              "hunk.history.copyRevision",
              "hunk.view.openThemeSelector",
              "hunk.app.switchRepository",
            ].includes(id) &&
            operations.requestSummaryClose(() => handler(key, entry))
          )
            return;
          handler(key, entry);
        },
      ]),
    ) as HistoryCommandHandlers,
    resolvedKeys: historyKeymap.keys,
    canSwitchRepository: Boolean(onSwitchRepository),
  });
  const reportedKeymapIssues = useRef(new Set<string>());
  useEffect(() => {
    const unreported = historyKeymap.issues.filter(
      (issue) => !reportedKeymapIssues.current.has(issue.message),
    );
    const first = unreported[0];
    if (!first) return;
    for (const issue of unreported) reportedKeymapIssues.current.add(issue.message);
    const remaining = unreported.length - 1;
    controller.addStartupNotices([
      remaining > 0
        ? `${first.message} (+${remaining} more keybinding issue${remaining === 1 ? "" : "s"})`
        : first.message,
    ]);
  }, [controller, historyKeymap]);
  const executeCommand = (id: HistoryCommandId) => {
    clearTransientNotice();
    return executeAppCommand(commands, id);
  };
  const commandItem = (
    id: HistoryCommandId,
    options: Pick<Extract<MenuEntry, { kind: "item" }>, "checked"> = {},
  ): Extract<MenuEntry, { kind: "item" }> => {
    const command = findAppCommandById(commands, id)!;
    return {
      kind: "item",
      commandId: id,
      label: command.title,
      ...(command.keyLabels.length ? { hint: command.keyLabels.join(" / ") } : {}),
      disabled: command.isEnabled ? !command.isEnabled() : false,
      action: () => executeCommand(id),
      ...options,
    };
  };
  const menus: AppMenus = {
    file: [
      commandItem("hunk.history.openSelection"),
      commandItem("hunk.history.copyRevision"),
      commandItem("hunk.history.refresh"),
      {
        kind: "item",
        label: `Auto-refresh history: ${autoRefreshEnabled ? "on" : "off"}`,
        disabled: !runtime.historyWatchSignature,
        action: () => {
          if (!activity.active) return;
          onAutoRefreshEnabledChange(!autoRefreshEnabled);
          onAutoRefreshOverride?.(!autoRefreshEnabled);
        },
      },
      { kind: "separator" },
      commandItem("hunk.app.quit"),
    ],
    view: [
      commandItem("hunk.view.openThemeSelector"),
      { kind: "separator" },
      commandItem("hunk.history.toggleGraph", {
        checked: snapshot.presentation.graph && snapshot.graphStyle === "default",
      }),
      commandItem("hunk.history.toggleNativeGraph", {
        checked: snapshot.presentation.graph && snapshot.graphStyle === "native",
      }),
      commandItem("hunk.history.toggleUnicode", { checked: snapshot.presentation.unicode }),
      commandItem("hunk.history.toggleAuthor", { checked: snapshot.presentation.author }),
      commandItem("hunk.history.toggleDate", { checked: snapshot.presentation.date }),
      commandItem("hunk.history.toggleWorkspaceNames", {
        checked: snapshot.presentation.workspaceNames ?? true,
      }),
      commandItem("hunk.history.toggleDecorations", {
        checked: snapshot.presentation.decorations,
      }),
      ...(snapshot.query?.editable
        ? [{ kind: "separator" } as const, commandItem("hunk.history.editRevset")]
        : []),
    ],
    navigate: [
      commandItem("hunk.history.toggleRevisionSelection"),
      commandItem("hunk.history.clearRevisionSelection"),
      { kind: "separator" },
      commandItem("hunk.history.previousCommit"),
      commandItem("hunk.history.nextCommit"),
      commandItem("hunk.history.startVisualSelection"),
      commandItem("hunk.history.clearSelection"),
      commandItem("hunk.history.extendPrevious"),
      commandItem("hunk.history.extendNext"),
      commandItem("hunk.history.pageUp"),
      commandItem("hunk.history.pageDown"),
      commandItem("hunk.history.halfPageUp"),
      commandItem("hunk.history.halfPageDown"),
      commandItem("hunk.history.jumpToFirst"),
      commandItem("hunk.history.jumpToLast"),
      { kind: "separator" },
      commandItem("hunk.history.search"),
      commandItem("hunk.history.nextMatch"),
      commandItem("hunk.history.previousMatch"),
    ],
    commit: [
      commandItem("hunk.history.undo"),
      commandItem("hunk.history.redo"),
      { kind: "separator" },
      commandItem("hunk.history.editSummary"),
      commandItem("hunk.history.editDescription"),
      commandItem("hunk.history.squash"),
      commandItem("hunk.history.rebase"),
      commandItem("hunk.history.create"),
      commandItem("hunk.history.createBetween"),
      { kind: "separator" },
      commandItem("hunk.history.openSelection"),
      commandItem("hunk.history.copyRevision"),
      { kind: "separator" },
      commandItem("hunk.history.abandon"),
      { kind: "separator" },
      commandItem("hunk.history.openFirstParent"),
      commandItem("hunk.history.openParent"),
      { kind: "separator" },
      commandItem("hunk.history.rebaseScope"),
    ],
    help: [commandItem("hunk.app.toggleHelp"), commandItem("hunk.history.showAbout")],
  };
  if (onSwitchRepository) {
    const reason = operations.repositorySwitchRefusal();
    const item = commandItem("hunk.app.switchRepository");
    menus.file?.unshift({
      ...item,
      disabled: reason !== null,
      action: requestRepositorySwitch,
    });
  }
  const menu = useMenuController(menus, (id) => {
    selectionMenuIdentity.current =
      id === "navigate" ? (controller.getSelectedRow()?.commit.revisionId ?? null) : null;
  });
  let menuLeft = 1;
  const historyMenuSpecs =
    terminal.width >= 42
      ? menu.menuSpecs
      : menu.menuSpecs
          .filter((spec) => spec.id !== "view")
          .map((spec) => {
            const compact = { ...spec, left: menuLeft, width: measureTextWidth(spec.label) + 1 };
            menuLeft += compact.width;
            return compact;
          });

  const activeInteraction = Boolean(
    operation.visit ||
    editor ||
    menu.activeMenuId ||
    statusLineState.prompt ||
    parentSelectorIndex !== null ||
    marksDialogIndex !== null ||
    themeSelector.themeSelectorOpen ||
    showHelp ||
    viewPreferenceQuit.saveConfigPromptOpen ||
    openingCommit ||
    reviewPending.current ||
    controller.isNavigating(),
  );
  interactionActive.current = activeInteraction;

  useEffect(() => {
    // Consume the restart flag even while auto-refresh is off, so a later enable is not mistaken
    // for a restart caused by an Apply.
    const queryRestart = watchedQueryGeneration.current !== queryGeneration;
    watchedQueryGeneration.current = queryGeneration;
    if (!activity.active || !autoRefreshEnabled) return;
    if (!runtime.historyWatchPlan || !runtime.historyWatchSignature) {
      controller.setNotice("This VCS provider supports manual history refresh only.");
      onAutoRefreshEnabledChange(false);
      return;
    }
    const abort = new AbortController();
    let closed = false;
    historyWatchSignal.current = abort.signal;
    let watchController: ReturnType<typeof createWatchController> | undefined;
    /** Start a fresh automatic read after the baseline, deferring it during history interaction. */
    const refreshWhenIdle = () => {
      if (closed || !activity.active) return Promise.resolve(false);
      if (!interactionActive.current) {
        let deferred: Promise<boolean> | undefined;
        return controller
          .refreshAfterMutation(
            () => {
              if (closed) return false;
              if (!interactionActive.current) return true;
              // Queue the resolver in the same step that sets `deferredAutoRefresh`: the resume
              // effect below can drain the queue while this candidate is still closing, and a
              // resolver queued after that is never resolved.
              deferred ??= new Promise<boolean>((resolve) =>
                deferredRefreshResolvers.current.push(resolve),
              );
              deferredAutoRefresh.current = true;
              controller.setNotice(
                "History changed; refresh will run when the current interaction ends.",
              );
              return false;
            },
            [],
            abort.signal,
          )
          .then((applied) => (!closed && deferred ? deferred : applied));
      }
      deferredAutoRefresh.current = true;
      controller.setNotice("History changed; refresh will run when the current interaction ends.");
      return new Promise<boolean>((resolve) => deferredRefreshResolvers.current.push(resolve));
    };
    const start = async () => {
      try {
        // Cover changes after the return read pins its rows with a pre-load watch baseline.
        let baseline: { signature: string } | { error: unknown };
        try {
          baseline = {
            signature: await trackHistoryWatch(() => runtime.historyWatchSignature!(abort.signal)),
          };
        } catch (error) {
          // A failed watch probe must not skip the independent return-from-review refresh.
          baseline = { error };
        }
        if (closed) return;
        // A new accepted query restarts the watch without a refresh: Apply already read it.
        const returnedFromReview = refreshOnMountGeneration > 0 && !queryRestart;
        const refreshedOnReturn = returnedFromReview ? await refreshWhenIdle() : true;
        if ("error" in baseline) throw baseline.error;
        const initialSignature = refreshedOnReturn ? baseline.signature : undefined;
        if (closed) return;
        watchController = createWatchController({
          initialSignature,
          getSignature: (signal) => trackHistoryWatch(() => runtime.historyWatchSignature!(signal)),
          createEventSource: createWatchEventSource(runtime.historyWatchPlan!),
          refresh: refreshWhenIdle,
          reportError: (error) => {
            if (!closed) {
              controller.setNotice(
                `Auto-refresh check failed: ${sanitizeTerminalLine(error instanceof Error ? error.message : String(error))}`,
              );
            }
          },
        });
      } catch (error) {
        if (closed || abort.signal.aborted) return;
        controller.setNotice(
          `Auto-refresh unavailable: ${sanitizeTerminalLine(error instanceof Error ? error.message : String(error))}`,
        );
        onAutoRefreshEnabledChange(false);
      }
    };
    const starting = start();
    historyWatchWork.current.add(starting);
    void starting.finally(() => historyWatchWork.current.delete(starting));
    const stop = () => {
      closed = true;
      abort.abort();
      if (historyWatchSignal.current === abort.signal) historyWatchSignal.current = undefined;
      watchController?.close();
      deferredAutoRefresh.current = false;
      for (const resolve of deferredRefreshResolvers.current.splice(0)) resolve(false);
    };
    historyWatchStop.current = stop;
    return () => {
      stop();
      if (historyWatchStop.current === stop) historyWatchStop.current = undefined;
    };
  }, [
    trackHistoryWatch,
    activity,
    phase,
    autoRefreshEnabled,
    controller,
    onAutoRefreshEnabledChange,
    refreshOnMountGeneration,
    queryGeneration,
    runtime,
  ]);

  useEffect(() => {
    if (!activity.active || activeInteraction || !deferredAutoRefresh.current) return;
    const signal = historyWatchSignal.current;
    if (!signal || signal.aborted) return;
    deferredAutoRefresh.current = false;
    const resolvers = deferredRefreshResolvers.current.splice(0);
    void controller
      .refreshAfterMutation(
        () => {
          if (signal.aborted) return false;
          if (!interactionActive.current) return true;
          deferredAutoRefresh.current = true;
          return false;
        },
        [],
        signal,
      )
      .then((applied) => {
        for (const resolve of resolvers) resolve(applied);
      });
  }, [activity, phase, activeInteraction, controller]);

  useEffect(() => {
    if (activity.active) void controller.loadMore();
  }, [activity, phase, controller]);
  useEffect(() => {
    const timer = setInterval(() => setRelativeTimeNow(Date.now()), 60_000);
    timer.unref?.();
    return () => clearInterval(timer);
  }, []);
  useLayoutEffect(() => () => controller.clearRebasePresentation(), [controller]);
  useLayoutEffect(() => {
    controller.setViewport(rowProjectionWidth, viewportBodyHeight, desiredRebasePresentation);
    const geometry = controller.planViewport(viewportBodyHeight, rowProjectionWidth);
    if (
      geometry.entries.at(-1)?.index !== undefined &&
      geometry.entries.at(-1)!.index + 8 >= snapshot.rows.length &&
      !snapshot.historyDone
    ) {
      void controller.loadMore();
    }
  }, [
    controller,
    snapshot.historyDone,
    snapshot.presentation,
    rowProjectionWidth,
    desiredRebasePresentation,
    snapshot.rows,
    snapshot.selected,
    snapshot.top,
    viewportBodyHeight,
  ]);

  useKeyboard((key: KeyEvent) => {
    if (!activity.active) return;
    clearTransientNotice();
    const consume = () => {
      key.preventDefault();
      key.stopPropagation();
    };
    const name = key.name;
    const sequence = key.sequence ?? "";
    if (viewPreferenceQuit.saveConfigPromptOpen) {
      handleViewPreferenceQuitPromptKey(key, logViewPreferenceQuit);
      consume();
      return;
    }
    if (reviewPending.current) {
      if (!reviewQuitEnabled.current) {
        const quit = findAppCommandById(commands, "hunk.app.quit");
        if (quit?.match(key) && key.ctrl && key.name === "c") {
          quit.run(key, 1);
        }
        consume();
        return;
      }
      if (menu.getActiveMenuId()) {
        if (name === "escape") menu.closeMenu();
        else if (name === "left") menu.switchMenu(-1);
        else if (name === "right" || name === "tab") menu.switchMenu(1);
        else if (name === "up") menu.moveMenuItem(-1);
        else if (name === "down") menu.moveMenuItem(1);
        else if (name === "return" || name === "enter") menu.activateCurrentMenuItem();
        else {
          const quit = findAppCommandById(commands, "hunk.app.quit");
          if (quit?.match(key)) {
            menu.closeMenu();
            quit.run(key, 1);
          }
        }
        consume();
        return;
      }
      if (name === "f10") menu.openMenu("file");
      else {
        const quit = findAppCommandById(commands, "hunk.app.quit");
        if (quit?.match(key)) quit.run(key, 1);
      }
      consume();
      return;
    }
    const findOperation = operations.getSnapshot();
    if (findOperation.find && findOperation.modal) {
      if (findOperation.modal.handleKey(key, operationFrame())) consume();
      return;
    }
    const liveSummary = operations.getSnapshot();
    if (
      liveSummary.operation === "describe" &&
      liveSummary.modal &&
      !menu.getActiveMenuId() &&
      !(name === "f10" && liveSummary.modal.presentation === "docked")
    ) {
      operations.handleKey(key, operationFrame());
      consume();
      return;
    }
    if (operation.modal?.presentation === "overlay") {
      operation.modal.handleKey(key, operationFrame());
      consume();
      return;
    }
    if (editorRef.current) {
      // The open editor owns every key; typing it does not handle goes to the focused field.
      if (handleEditorKey(key)) consume();
      return;
    }
    if (marksDialogIndex !== null) {
      const entries = revisionMarksEntries(snapshot.marks);
      const current = Math.min(marksDialogIndex, Math.max(0, entries.length - 1));
      const page = revisionMarksVisibleCount(terminal.height, entries.length);
      if (name === "escape") setMarksDialogIndex(null);
      else if (name === "up" || name === "pageup")
        setMarksDialogIndex(Math.max(0, current - (name === "up" ? 1 : page)));
      else if (name === "down" || name === "pagedown")
        setMarksDialogIndex(Math.min(entries.length - 1, current + (name === "down" ? 1 : page)));
      else if (name === "y" && entries[current]) copyMark(entries[current]!.mark.revisionId);
      else if (name === "r" && snapshot.markStatus !== "checking") {
        controller.removeUnresolvedMarks();
        setMarksDialogIndex(null);
      }
      consume();
      return;
    }
    if (parentSelectorIndex !== null) {
      const parents = controller.getSelection()?.oldest.commit.parentRevisionIds ?? [];
      if (name === "escape") setParentSelectorIndex(null);
      else if (name === "up")
        setParentSelectorIndex((parentSelectorIndex - 1 + parents.length) % parents.length);
      else if (name === "down" || name === "tab")
        setParentSelectorIndex(
          (parentSelectorIndex + (key.shift ? -1 : 1) + parents.length) % parents.length,
        );
      else if (name === "return" || name === "enter") {
        const parent = parents[parentSelectorIndex];
        setParentSelectorIndex(null);
        if (parent) void openSelected(parent);
      } else return;
      consume();
      return;
    }
    if (themeSelector.themeSelectorOpen) {
      if (name === "escape") themeSelector.closeThemeSelector();
      else if (name === "up") themeSelector.moveThemeSelector(-1);
      else if (name === "down" || name === "tab")
        themeSelector.moveThemeSelector(key.shift ? -1 : 1);
      else if (name === "return" || name === "enter") themeSelector.acceptThemeSelector();
      else return;
      consume();
      return;
    }
    if (showHelp) {
      if (name === "escape" || name === "q" || sequence === "q") setShowHelp(false);
      else return;
      consume();
      return;
    }
    if (menu.getActiveMenuId()) {
      if (name === "escape") menu.closeMenu();
      else if (name === "left") menu.switchMenu(-1);
      else if (name === "right" || name === "tab") menu.switchMenu(1);
      else if (name === "up") menu.moveMenuItem(-1);
      else if (name === "down") menu.moveMenuItem(1);
      else if (name === "return" || name === "enter") menu.activateCurrentMenuItem();
      else {
        const command = dispatchAppCommand(commands, key);
        if (!command) return;
        menu.closeMenu();
      }
      consume();
      return;
    }
    const prompt = statusLineStore.getSnapshot().prompt;
    if (prompt) {
      // The focused status-line input owns typing, Enter, and the two-step Escape; only the
      // host's Ctrl-C escape hatch is handled here so a search can never trap the terminal.
      if (key.ctrl && name === "c") {
        statusLineStore.cancelPrompt(prompt.id);
        const active = operations.getSnapshot();
        if (operations.hasCustomModal() && active.visit) void operations.cancelVisit(active.visit);
        consume();
      }
      return;
    }
    if (name === "f10") {
      if (!operations.hasCustomModal()) menu.openMenu("file");
      consume();
      return;
    }
    // Foreground prompts/menus own Escape first; consume notice dismissal before range clearing.
    const noticeState = operations.getSnapshot();
    if (
      noticeState.resultNotice &&
      !noticeState.modal &&
      name === "escape" &&
      !key.ctrl &&
      !key.option &&
      !key.meta &&
      !key.super &&
      !key.hyper &&
      !key.shift &&
      key.eventType !== "release" &&
      key.eventType !== "repeat" &&
      !key.repeated
    ) {
      operations.dismissResultNotice(noticeState.attempt);
      consume();
      return;
    }
    const activeModal = operations.getSnapshot().modal;
    if (activeModal && activeModal.handleKey(key, operationFrame())) {
      consume();
      return;
    }
    if (
      !operation.visit &&
      name === "r" &&
      !key.ctrl &&
      !key.shift &&
      !key.option &&
      !key.meta &&
      !key.super &&
      !key.hyper &&
      snapshot.marks.some((mark) => mark.kind === "unresolved")
    ) {
      setMarksDialogIndex(0);
      consume();
      return;
    }
    if (snapshot.stagingGraph) {
      if (name === "escape") {
        controller.cancelStagingGraph();
        consume();
        return;
      }
    }
    const summaryCommand = findAppCommandById(commands, "hunk.history.editSummary");
    if (summaryCommand?.match(key) && summaryCommand.isEnabled?.() === false) {
      const current = controller.getSnapshot();
      const highlighted = current.rows[current.selected]?.commit;
      setTransientNotice(
        !highlighted
          ? "No revision is highlighted."
          : highlighted.isImmutable
            ? "This revision is immutable."
            : "Finish the current history action before editing a summary.",
      );
      consume();
      return;
    }
    const customNavigation = operations.hasCustomModal();
    const command = dispatchAppCommand(
      customNavigation
        ? commands.filter((command) =>
            [
              "hunk.history.previousCommit",
              "hunk.history.nextCommit",
              "hunk.history.pageUp",
              "hunk.history.pageDown",
              "hunk.history.halfPageUp",
              "hunk.history.halfPageDown",
              "hunk.history.jumpToFirst",
              "hunk.history.jumpToLast",
              "hunk.history.search",
              "hunk.history.nextMatch",
              "hunk.history.previousMatch",
            ].includes(command.id),
          )
        : commands,
      key,
    );
    if (!command) return;
    consume();
  });

  // Input focus follows the captured edit row without changing the stored browsing highlight.
  const inlineSummaryRevisionId =
    operation.operation === "describe" && operation.summary?.draft && !operation.summary.hidden
      ? operation.sources[0]?.revisionId
      : undefined;
  const viewportGeometry = controller.planViewport(viewportBodyHeight, rowProjectionWidth);
  const visible = viewportGeometry.entries;
  const visualSelectionKey = findAppCommandById(commands, "hunk.history.startVisualSelection")
    ?.keyLabels[0];
  const statusHint =
    terminal.width >= 120
      ? `↑↓ move · ${visualSelectionKey ? `${visualSelectionKey} or ` : ""}Shift-↑↓ select · Enter open · / search · F10 menu`
      : terminal.width >= 60
        ? `${visualSelectionKey ? `${visualSelectionKey} select · ` : ""}Enter open · F10 menu`
        : "";
  const statusText =
    transientNotice ||
    snapshot.notice ||
    `${runtime.providerName} · ${snapshot.rows.length}${snapshot.historyDone ? " commits" : "+ commits"}`;
  const statusHintShown = editRevsetStatusHint(
    statusHint,
    snapshot.query?.editable
      ? findAppCommandById(commands, "hunk.history.editRevset")?.keyLabels[0]
      : undefined,
    statusText,
    terminal.width,
  );
  const statusItems: StatusItem[] = [
    { id: "log:status", spans: [{ text: statusText, tone: "muted" }], priority: 1 },
  ];
  if (snapshot.selectionAnchor !== null || snapshot.visualSelectionActive) {
    statusItems.push({
      id: "log:range",
      spans: [
        {
          text: `${selection?.count ?? 0} in review range`,
          tone: "muted",
        },
      ],
      priority: 2,
    });
  }
  if (snapshot.selectionAnchor !== null || snapshot.visualSelectionActive) {
    statusItems.push({
      id: "log:clear",
      spans: [{ text: "Clear selection", tone: "muted" }],
      priority: 0,
    });
  }
  if (snapshot.search) {
    statusItems.push({ id: "log:search", spans: [{ text: `/${snapshot.search}`, tone: "muted" }] });
  }
  if (statusHintShown) {
    statusItems.push({
      id: "log:hint",
      spans: [{ text: statusHintShown, tone: "muted" }],
      alignment: "right",
      priority: -1,
    });
  }
  /** Scroll history from its rows or breathing space in very short terminals. */
  const scrollHistory = (event: TuiMouseEvent) => {
    if (!activity.active || operations.getSnapshot().find) {
      event.stopPropagation();
      return;
    }
    menu.closeMenu();
    const direction = event.scroll?.direction;
    const delta = direction === "up" ? -3 : direction === "down" ? 3 : 0;
    const navigate = () => {
      if (delta && !controller.scrollEntry(delta, viewportBodyHeight))
        void controller.move(delta, viewportBodyHeight);
    };
    const current = operations.getSnapshot();
    if (current.operation === "describe" && current.modal?.presentation === "overlay") {
      event.stopPropagation();
      return;
    }
    if (delta && operations.requestSummaryClose(navigate)) {
      event.stopPropagation();
      return;
    }
    navigate();
  };
  return (
    <box
      style={{
        width: "100%",
        height: "100%",
        flexDirection: "column",
        backgroundColor: theme.background,
      }}
    >
      <MenuBar
        activeMenuId={menu.activeMenuId}
        menuSpecs={historyMenuSpecs}
        compact={terminal.width < 42}
        terminalWidth={terminal.width}
        theme={theme}
        topTitle={`${sanitizeTerminalLine(basename(runtime.repoRoot))} · ${sanitizeTerminalLine(runtime.providerName)} history`}
        onHoverMenu={(id) => {
          if (menu.activeMenuId && !operations.hasCustomModal()) menu.openMenu(id);
        }}
        onToggleMenu={(id) => {
          if (!operations.hasCustomModal()) menu.toggleMenu(id);
        }}
      />

      {queryTop.length ? (
        <box
          style={{
            height: queryTop.length,
            width: "100%",
            flexDirection: "column",
            paddingLeft: 1,
            paddingRight: 1,
          }}
        >
          {queryTop.map((row, index) =>
            row.kind === "blank" ? (
              <box key={index} style={{ width: "100%", height: 1 }} />
            ) : (
              <text key={index} fg={row.kind === "revset" ? theme.text : theme.muted}>
                {row.text}
              </text>
            ),
          )}
        </box>
      ) : null}
      {historyContextLines.length ? (
        <box
          style={{
            width: "100%",
            height: historyContextLines.length,
            paddingLeft: 1,
            paddingRight: 1,
            flexDirection: "column",
          }}
        >
          {historyContextLines.map((line, index) => (
            <text
              key={index}
              onMouseUp={(event: TuiMouseEvent) => {
                if (desiredRebasePresentation && event.button === MouseButton.LEFT) {
                  event.stopPropagation();
                  executeCommand("hunk.history.rebaseScope");
                }
              }}
              fg={actionContext && index === 0 ? theme.text : theme.muted}
              style={{ height: 1 }}
            >
              {actionContext && index === 0 ? <b>{line}</b> : line}
            </text>
          ))}
        </box>
      ) : null}
      <box style={{ width: "100%", height: 1 }} onMouseScroll={scrollHistory} />
      <box
        style={{
          width: "100%",
          height: viewportBodyHeight,
          flexDirection: "column",
          paddingLeft: 1,
          paddingRight: 1,
        }}
        onMouseUp={() => menu.closeMenu()}
        onMouseScroll={scrollHistory}
      >
        {openingCommit ? (
          <box
            style={{
              width: "100%",
              height: viewportBodyHeight,
              flexDirection: "column",
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <text fg={theme.text}>
              {openingCommit.count > 1
                ? `Opening ${openingCommit.count} commits`
                : "Opening commit"}
            </text>
            <text fg={theme.accent}>
              {fitText(
                `${openingCommit.id} · ${openingCommit.subject}`,
                Math.max(1, terminal.width - 4),
              )}
            </text>
            <text fg={theme.muted}>Preparing review…</text>
          </box>
        ) : snapshot.historyDone && visible.length === 0 ? (
          <text fg={theme.muted}>
            {snapshot.query?.mode === "custom" ? "No revisions match this revset." : "No commits"}
          </text>
        ) : (
          visible.map(({ index, row, showDayHeader, height }) => {
            const inlineSummaryRow = inlineSummaryRevisionId === row.commit.revisionId;
            const selected =
              selection !== undefined &&
              index >= selection.newestIndex &&
              index <= selection.oldestIndex;
            const projected = projectResponsiveLogRow({
              row,
              presentation: snapshot.presentation,
              width: rowProjectionWidth,
              now: relativeTimeNow,
              rebase: rebasePresentation,
            });
            const operationMark =
              (operation.operation === "abandon" && !operation.details) ||
              (operation.operation === "create" && !operation.details) ||
              operation.phase === "destination" ||
              (operation.operation === "squash" && operation.phase === "preparing")
                ? operation.modal?.rowMark?.(row.commit, operationFrame())
                : null;
            const persistentSelected = snapshot.marks.some(
              (mark) => mark.kind === "resolved" && mark.revisionId === row.commit.revisionId,
            );
            // Preview removal on the captured exact source, independently of the moving highlight.
            const abandonPreview =
              capturedAbandonSource?.revisionId === row.commit.revisionId &&
              ["preparing", "confirmation", "applying"].includes(operation.phase);
            const contentAttributes = abandonPreview
              ? TextAttributes.STRIKETHROUGH
              : TextAttributes.NONE;
            /** Resolve the clicked exact row after the stored close intent, never an obsolete array index. */
            const selectCapturedRow = (after?: () => void, extend = false) => {
              const navigate = () => {
                if (!activity.active || operations.getSnapshot().find) return;
                const current = controller
                  .getSnapshot()
                  .rows.findIndex((entry) => entry.commit.revisionId === row.commit.revisionId);
                if (current < 0) {
                  controller.setNotice("The clicked revision is no longer in this history view.");
                  return;
                }
                void controller.select(current, viewportBodyHeight, { extend }).then(() => {
                  if (activity.active) after?.();
                });
              };
              if (!operations.requestSummaryClose(navigate)) navigate();
            };
            /** Apply revision-cell actions without treating source selection as review navigation. */
            const handleRevisionMouseUp = (event: TuiMouseEvent) => {
              event.stopPropagation();
              if (!activity.active || operations.getSnapshot().find) return;
              if (event.button !== MouseButton.LEFT) return;
              clearTransientNotice();
              if (event.modifiers.ctrl) {
                lastClick.current = { index: -1, at: 0 };
                const visit = operation.visit;
                if (visit && operations.getSnapshot().phase === "sources")
                  operations.toggleSource(visit, row.commit.revisionId);
                return;
              }
              if (event.modifiers.shift) {
                if (operations.getSnapshot().visit && operations.getSnapshot().phase !== "sources")
                  return;
                lastClick.current = { index: -1, at: 0 };
                selectCapturedRow(undefined, true);
                return;
              }
              const copyIconStart =
                1 +
                markColumnWidth +
                projected.graphWidth +
                projected.leftWidth +
                projected.columnGap +
                projected.rightWidth -
                measureTextWidth(projected.copyIcon);
              const copy = event.x >= copyIconStart;
              if (copy && controller.getSelectedRow()?.commit.revisionId === row.commit.revisionId)
                copySelected(row);
              else
                selectCapturedRow(() => {
                  if (copy) copySelected(row);
                  else if (!operations.getSnapshot().visit) void openSelected();
                });
            };
            const sourceSelected =
              operationMark?.tags.includes("from") || Boolean(projected.rebase?.role);
            const rowBackground = (
              inlineSummaryRevisionId !== undefined ? inlineSummaryRow : index === snapshot.selected
            )
              ? theme.selectedHunk
              : useColor && (persistentSelected || sourceSelected)
                ? blendHex(theme.selectedHunk, theme.background, 0.4)
                : selected &&
                    (inlineSummaryRevisionId === undefined ||
                      snapshot.selectionAnchor !== null ||
                      snapshot.visualSelectionActive)
                  ? blendHex(theme.selectedHunk, theme.background, 0.2)
                  : theme.background;
            const squashRole =
              operation.operation === "squash"
                ? operationMark?.tags.find((tag) => tag === "from" || tag === "into")
                : undefined;
            // Description entry keeps real selection labels before a draft or native editor is ready.
            // Other operations retain their existing role cues on the measured row.
            const membership = projected.rebase
              ? ""
              : [
                  squashRole === "from"
                    ? "From"
                    : squashRole === "into"
                      ? "Into"
                      : persistentSelected &&
                          (!operation.visit ||
                            operation.operation === "describe" ||
                            operation.operation === "describe-editor")
                        ? "Selected"
                        : "",
                  ...(operationMark?.tags
                    .filter((tag) => tag !== squashRole)
                    .map((tag) => (tag === "Abandon" ? tag : `[${tag}]`)) ?? []),
                ]
                  .filter(Boolean)
                  .join(" ");
            const title = membership
              ? formatHistoryTitle(
                  row.commit,
                  Math.max(0, projected.leftWidth - measureTextWidth(membership) - 1),
                )
              : projected.title;
            const rolePalette = squashRole
              ? resolveSquashRolePalette(theme, squashRole, rowBackground, useColor)
              : undefined;
            const titlePalette = resolveHistoryTitlePalette(theme, rowBackground, useColor);
            const titlePrefix = planHistoryTitlePrefix(row.commit);
            const handleRowMouseUp = (event: TuiMouseEvent) => {
              if (!activity.active) return;
              clearTransientNotice();
              if (
                event.button !== MouseButton.LEFT ||
                operations.getSnapshot().find ||
                operation.modal?.presentation === "overlay"
              )
                return;
              if (event.modifiers.ctrl) {
                lastClick.current = { index: -1, at: 0 };
                const visit = operations.getSnapshot().visit;
                if (visit && operations.getSnapshot().phase === "sources")
                  operations.toggleSource(visit, row.commit.revisionId);
                return;
              }
              if (event.modifiers.shift) {
                if (operations.getSnapshot().visit && operations.getSnapshot().phase !== "sources")
                  return;
                lastClick.current = { index: -1, at: 0 };
                selectCapturedRow(undefined, true);
                return;
              }
              const now = Date.now();
              const shouldOpen =
                lastClick.current.index === index && now - lastClick.current.at < 400;
              selectCapturedRow(() => {
                if (shouldOpen && !operations.getSnapshot().visit) void openSelected();
              });
              lastClick.current = { index, at: now };
            };
            const revisionControl = (
              <RevisionIdControl
                displayRevision={projected.displayId}
                strikethrough={abandonPreview}
                revisionColor={logPalette.commitId}
                copyColor={logPalette.copyAction}
                copyIcon={projected.copyIcon}
                onRevisionClick={() => {
                  if (!activity.active || operations.getSnapshot().find) return;
                  clearTransientNotice();
                  selectCapturedRow(() => {
                    if (!operations.getSnapshot().visit) void openSelected();
                  });
                }}
                attributes={
                  projected.rebase && index === snapshot.selected
                    ? TextAttributes.BOLD | TextAttributes.UNDERLINE
                    : TextAttributes.NONE
                }
                primaryMouseOnly
                onMarkClick={() => {
                  if (!activity.active) return;
                  lastClick.current = { index: -1, at: 0 };
                  const visit = operations.getSnapshot().visit;
                  if (visit && operations.getSnapshot().phase === "sources")
                    operations.toggleSource(visit, row.commit.revisionId);
                }}
                onShiftClick={() => {
                  if (!activity.active || operations.getSnapshot().find) return;
                  if (
                    operations.getSnapshot().visit &&
                    operations.getSnapshot().phase !== "sources"
                  )
                    return;
                  clearTransientNotice();
                  lastClick.current = { index: -1, at: 0 };
                  selectCapturedRow(undefined, true);
                }}
                onCopy={() => {
                  if (!activity.active || operations.getSnapshot().find) return;
                  clearTransientNotice();
                  if (controller.getSelectedRow()?.commit.revisionId === row.commit.revisionId)
                    copySelected(row);
                  else selectCapturedRow(() => copySelected(row));
                }}
              />
            );
            return (
              <box
                key={row.commit.revisionId}
                style={{
                  width: "100%",
                  height,
                  overflow: "hidden",
                  flexShrink: 0,
                  flexDirection: "column",
                }}
              >
                <box
                  style={{
                    position: "absolute",
                    top: index === snapshot.selected ? -snapshot.entryScroll : 0,
                    width: "100%",
                    height: projected.commitHeight + (showDayHeader ? LOG_DAY_HEADER_HEIGHT : 0),
                    flexDirection: "column",
                  }}
                >
                  {showDayHeader ? (
                    <box
                      style={{
                        height: LOG_DAY_HEADER_HEIGHT,
                        flexShrink: 0,
                        flexDirection: "column",
                        paddingLeft: markColumnWidth,
                      }}
                    >
                      <text>
                        <span fg={logPalette.timeline}>
                          {snapshot.presentation.unicode ? "○─" : "o-"}
                        </span>
                        <span fg={logPalette.separator}> </span>
                        <span fg={logPalette.dayHeading}>
                          {fitText(
                            formatHistoryDay(row.commit.authoredAt),
                            Math.max(1, terminal.width - markColumnWidth - 5),
                          )}
                        </span>
                      </text>
                      <text fg={logPalette.timeline}>
                        {snapshot.presentation.unicode ? "│" : "|"}
                      </text>
                    </box>
                  ) : null}
                  {projected.rebase ? (
                    <RebaseHistoryRow
                      projected={projected}
                      margin={markColumnWidth}
                      background={rowBackground}
                      theme={theme}
                      onMouseUp={handleRowMouseUp}
                      revisionControl={revisionControl}
                      renderGraph={(text) => <HistoryGraphLine text={text} colors={graphColors} />}
                      title={splitHistoryTitle(row.commit, title).map((span, spanIndex) => (
                        <span key={spanIndex} fg={titlePalette[span.role]}>
                          {span.text}
                        </span>
                      ))}
                      sourceMark={
                        operation.phase === "sources" ? (
                          <RevisionSourceMark
                            selected={operations.indicator(row.commit.revisionId) === "✓"}
                            editable={
                              !operation.suspended &&
                              !menu.activeMenuId &&
                              marksDialogIndex === null &&
                              !statusLineState.prompt
                            }
                            height={projected.textRowCount}
                            theme={theme}
                            onMouseGesture={() => {
                              lastClick.current = { index: -1, at: 0 };
                            }}
                            onToggle={() => {
                              const visit = operations.getSnapshot().visit;
                              if (visit) operations.toggleSource(visit, row.commit.revisionId);
                            }}
                          />
                        ) : undefined
                      }
                    />
                  ) : (
                    <>
                      <box
                        style={{
                          height: projected.textRowCount,
                          width: "100%",
                          flexDirection: "row",
                          backgroundColor: rowBackground,
                        }}
                        onMouseUp={(event: TuiMouseEvent) => {
                          clearTransientNotice();
                          if (
                            event.button !== MouseButton.LEFT ||
                            operation.modal?.presentation === "overlay"
                          )
                            return;
                          if (
                            operations.requestSummaryClose(() => {
                              const currentIndex = controller
                                .getSnapshot()
                                .rows.findIndex(
                                  (current) => current.commit.revisionId === row.commit.revisionId,
                                );
                              if (currentIndex >= 0)
                                void controller.select(currentIndex, viewportBodyHeight);
                              else
                                controller.setNotice(
                                  "The clicked revision is no longer in this history view.",
                                );
                            })
                          ) {
                            event.stopPropagation();
                            return;
                          }
                          if (event.modifiers.ctrl) {
                            lastClick.current = { index: -1, at: 0 };
                            const visit = operation.visit;
                            if (visit && operations.getSnapshot().phase === "sources")
                              operations.toggleSource(visit, row.commit.revisionId);
                            return;
                          }
                          if (event.modifiers.shift) {
                            if (
                              operations.getSnapshot().visit &&
                              operations.getSnapshot().phase !== "sources"
                            )
                              return;
                            lastClick.current = { index: -1, at: 0 };
                            void controller.select(index, viewportBodyHeight, { extend: true });
                            return;
                          }
                          const now = Date.now();
                          const shouldOpen =
                            lastClick.current.index === index && now - lastClick.current.at < 400;
                          void controller.select(index, viewportBodyHeight).then(() => {
                            if (shouldOpen && !operations.getSnapshot().visit) void openSelected();
                          });
                          lastClick.current = { index, at: now };
                        }}
                      >
                        <box
                          style={{
                            width: LOG_FOCUS_CELLS_WIDTH,
                            height: projected.textRowCount,
                            flexShrink: 0,
                          }}
                        >
                          <text
                            fg={theme.accent}
                          >{`${operation.operation === "rebase" && operation.visit && index === snapshot.selected ? ">" : " "}${selected && (snapshot.selectionAnchor !== null || snapshot.visualSelectionActive) ? "|" : " "}`}</text>
                        </box>
                        {operation.visit && operation.operation === "rebase" ? (
                          <RevisionSourceMark
                            selected={operations.indicator(row.commit.revisionId) === "✓"}
                            editable={
                              operation.phase === "sources" &&
                              !operation.suspended &&
                              !menu.activeMenuId &&
                              marksDialogIndex === null &&
                              !statusLineState.prompt
                            }
                            height={projected.textRowCount}
                            theme={theme}
                            onMouseGesture={() => {
                              lastClick.current = { index: -1, at: 0 };
                            }}
                            onToggle={() => {
                              const visit = operation.visit;
                              if (visit) operations.toggleSource(visit, row.commit.revisionId);
                            }}
                          />
                        ) : null}
                        {projected.graphWidth ? (
                          <box
                            style={{
                              width: projected.graphWidth,
                              height: projected.textRowCount,
                              flexDirection: "column",
                            }}
                          >
                            <HistoryGraphLine text={projected.graph} colors={graphColors} />
                            <HistoryGraphLine text={projected.continuation} colors={graphColors} />
                            {projected.textRowCount === 3 ? (
                              <HistoryGraphLine text={projected.convergence} colors={graphColors} />
                            ) : null}
                          </box>
                        ) : null}
                        <box
                          style={{
                            width: projected.textWidth,
                            height: projected.textRowCount,
                            flexDirection: "column",
                          }}
                        >
                          <box
                            style={{ width: projected.textWidth, height: 1, flexDirection: "row" }}
                          >
                            <box
                              style={{
                                width: projected.leftWidth,
                                height: 1,
                                flexDirection: "row",
                              }}
                            >
                              {inlineSummaryRow && operation.summary?.draft ? (
                                <>
                                  {membership ? (
                                    <text fg={theme.text}>
                                      <b>{membership}</b>{" "}
                                    </text>
                                  ) : null}
                                  {titlePrefix.width ? (
                                    <text>
                                      {titlePrefix.spans.map((span, index) => (
                                        <span key={index} fg={titlePalette[span.role]}>
                                          {span.text}
                                        </span>
                                      ))}{" "}
                                    </text>
                                  ) : null}
                                  <HistorySummaryField
                                    draft={operation.summary.draft}
                                    width={Math.max(
                                      1,
                                      projected.leftWidth -
                                        (membership ? measureTextWidth(membership) + 1 : 0) -
                                        (titlePrefix.width ? titlePrefix.width + 1 : 0),
                                    )}
                                    theme={theme}
                                    flow={operations}
                                    onFocus={menu.closeMenu}
                                    visit={operation.visit}
                                    attempt={operation.attempt}
                                    enabled={() =>
                                      renderer.width >= 60 &&
                                      renderer.height >= 16 &&
                                      operations.getSnapshot().summary?.draft ===
                                        operation.summary?.draft &&
                                      !operation.details &&
                                      !operation.summary?.discard &&
                                      operation.phase !== "applying" &&
                                      operation.phase !== "result"
                                    }
                                  />
                                </>
                              ) : (
                                <text fg={theme.text} style={{ height: 1 }}>
                                  {membership ? (
                                    <>
                                      <span
                                        fg={rolePalette?.fg ?? theme.text}
                                        attributes={TextAttributes.BOLD}
                                      >
                                        {membership}
                                      </span>{" "}
                                    </>
                                  ) : null}
                                  {splitHistoryTitle(row.commit, title).map((span, spanIndex) => (
                                    <span
                                      key={spanIndex}
                                      fg={titlePalette[span.role]}
                                      attributes={contentAttributes}
                                    >
                                      {span.text}
                                    </span>
                                  ))}
                                </text>
                              )}
                            </box>
                            {projected.columnGap ? (
                              <box style={{ width: projected.columnGap }} />
                            ) : null}
                            <box
                              style={{
                                width: projected.rightWidth,
                                height: 1,
                                alignItems: "flex-end",
                              }}
                              onMouseUp={handleRevisionMouseUp}
                            >
                              <RevisionIdControl
                                displayRevision={projected.displayId}
                                strikethrough={abandonPreview}
                                revisionColor={logPalette.commitId}
                                copyColor={logPalette.copyAction}
                                copyIcon={projected.copyIcon}
                                onRevisionClick={() => {
                                  clearTransientNotice();
                                  selectCapturedRow(() => {
                                    if (!operations.getSnapshot().visit) void openSelected();
                                  });
                                }}
                                primaryMouseOnly
                                onMarkClick={() => {
                                  lastClick.current = { index: -1, at: 0 };
                                  const visit = operation.visit;
                                  if (visit && operations.getSnapshot().phase === "sources")
                                    operations.toggleSource(visit, row.commit.revisionId);
                                }}
                                onShiftClick={() => {
                                  if (
                                    operations.getSnapshot().visit &&
                                    operations.getSnapshot().phase !== "sources"
                                  )
                                    return;
                                  clearTransientNotice();
                                  lastClick.current = { index: -1, at: 0 };
                                  selectCapturedRow(undefined, true);
                                }}
                                onCopy={() => {
                                  clearTransientNotice();
                                  if (
                                    controller.getSelectedRow()?.commit.revisionId ===
                                    row.commit.revisionId
                                  )
                                    copySelected(row);
                                  else selectCapturedRow(() => copySelected(row));
                                }}
                              />
                            </box>
                          </box>
                          <box
                            style={{ width: projected.textWidth, height: 1, flexDirection: "row" }}
                          >
                            <box style={{ width: projected.metadataWidth, height: 1 }}>
                              <CommitMetadataText
                                author={projected.author}
                                strikethrough={abandonPreview}
                                relativeTime={projected.relativeTime}
                                authorColor={logPalette.author}
                                separatorColor={logPalette.separator}
                                relativeTimeColor={logPalette.relativeTime}
                              />
                            </box>
                            {projected.metadataGap ? (
                              <box style={{ width: projected.metadataGap }} />
                            ) : null}
                            {projected.inlineRefLine ? (
                              <text
                                style={{
                                  width: measureTextWidth(projected.inlineRefLine),
                                  height: 1,
                                }}
                                fg={logPalette.decoration}
                                attributes={contentAttributes}
                              >
                                {projected.inlineRefLine}
                              </text>
                            ) : null}
                            {projected.summaryGap ? (
                              <box style={{ width: projected.summaryGap }} />
                            ) : null}
                            {projected.secondary ? (
                              <box
                                style={{ width: projected.secondaryWidth, height: 1 }}
                                onMouseUp={handleRevisionMouseUp}
                              >
                                <text fg={logPalette.decoration} attributes={contentAttributes}>
                                  {projected.secondary}
                                </text>
                              </box>
                            ) : null}
                          </box>
                          {projected.textRowCount === 3 ? (
                            <text
                              style={{ width: projected.textWidth, height: 1 }}
                              fg={operationMark?.muted ? theme.muted : logPalette.decoration}
                              attributes={
                                projected.refLine ? contentAttributes : TextAttributes.NONE
                              }
                            >
                              {projected.refLine || " "}
                            </text>
                          ) : null}
                        </box>
                      </box>
                      {/* Cutoff markers are not revisions: they carry no checkbox and continue the
                      graph lanes, which start after the focus and mark cells. */}
                      <box
                        style={{
                          width: "100%",
                          flexDirection: "column",
                          paddingLeft: markColumnWidth,
                        }}
                      >
                        {projected.nativeAfter.map((line, afterIndex) => (
                          <HistoryGraphLine
                            key={`after-${afterIndex}`}
                            text={line}
                            colors={graphColors}
                          />
                        ))}
                        {projected.cutoffs.map((line, cut) => (
                          <HistoryGraphLine key={cut} text={line} colors={graphColors} />
                        ))}
                        {projected.cutoffConvergence ? (
                          <HistoryGraphLine
                            text={projected.cutoffConvergence}
                            colors={graphColors}
                          />
                        ) : null}
                      </box>
                    </>
                  )}
                </box>
              </box>
            );
          })
        )}
      </box>
      {queryView.bottom.length ? (
        <box
          style={{
            height: queryView.bottom.length,
            width: "100%",
            flexDirection: "column",
            paddingLeft: 1,
            paddingRight: 1,
          }}
        >
          {queryView.bottom.map((line, index) => (
            <text key={index} fg={theme.muted}>
              {line}
            </text>
          ))}
        </box>
      ) : null}
      {scopeLines.length ? (
        <box
          style={{
            height: scopeLines.length,
            width: "100%",
            flexDirection: "column",
            paddingLeft: 1,
            paddingRight: 1,
          }}
        >
          {scopeLines.map((line, index) => (
            <text key={index} fg={theme.muted}>
              {line}
            </text>
          ))}
        </box>
      ) : null}
      {operationDocked ? (
        operation.modal!.render(operationFrame())
      ) : operation.rebaseScopeOpen ? (
        <box style={{ height: operationRows, width: "100%" }} />
      ) : null}
      {resultNotice ? (
        <HistoryResultNotice
          text={resultNotice}
          frame={operationFrame()}
          dismiss={() => operations.dismissResultNotice(operation.attempt)}
        />
      ) : null}
      {replacesStatus ? null : selectionFooter ? (
        <box
          style={{
            width: "100%",
            height: selectionStatusLines.length + selectionFooter.actionRows.length,
            paddingLeft: 1,
            paddingRight: 1,
            flexDirection: "column",
          }}
        >
          {selectionStatusLines.map((line, index) => (
            <text key={index} fg={theme.muted} style={{ height: 1 }}>
              {line}
            </text>
          ))}
          {selectionFooter.actionRows.map((actions, index) => (
            <DialogActionRow key={index} actions={actions} theme={theme} primaryMouseOnly compact />
          ))}
        </box>
      ) : (
        <StatusLine
          badge={null}
          snapshot={{
            items: [
              ...(operationDocked
                ? [
                    {
                      id: "log:operation",
                      spans: [
                        {
                          text:
                            operation.reason ||
                            operation.modal?.statusLine?.(operationFrame()) ||
                            "",
                          tone: "muted" as const,
                        },
                      ],
                      priority: 1,
                    },
                  ]
                : statusItems),
              ...statusLineState.items,
            ],
            prompt: statusLineState.prompt,
          }}
          terminalWidth={terminal.width}
          theme={theme}
          onCloseMenu={menu.closeMenu}
          onItemClick={(id) => {
            menu.closeMenu();
            if (id === "log:marks") setMarksDialogIndex(0);
            else if (id === "log:clear") controller.clearSelection();
          }}
          onPromptCancel={statusLineStore.cancelPrompt}
          onPromptInput={statusLineStore.updatePromptValue}
          onPromptSubmit={statusLineStore.submitPrompt}
        />
      )}
      {operation.modal?.presentation === "overlay"
        ? operation.modal.render(operationFrame())
        : null}
      {menu.activeMenuId && menu.activeMenuSpec ? (
        <MenuDropdown
          activeMenuId={menu.activeMenuId}
          activeMenuEntries={menu.activeMenuEntries}
          activeMenuItemIndex={menu.activeMenuItemIndex}
          focusRequest={menu.menuFocusRequest}
          activeMenuSpec={
            historyMenuSpecs.find((spec) => spec.id === menu.activeMenuId) ?? menu.activeMenuSpec
          }
          activeMenuWidth={menu.activeMenuWidth}
          terminalHeight={terminal.height}
          terminalWidth={terminal.width}
          theme={chromeTheme}
          onHoverItem={menu.setActiveMenuItemIndex}
          onSelectItem={(entry: Extract<MenuEntry, { kind: "item" }>) => {
            if (!entry.disabled) entry.action();
            menu.closeMenu();
          }}
        />
      ) : null}
      {marksDialogIndex !== null ? (
        <RevisionMarksDialog
          marks={snapshot.marks}
          selectedIndex={marksDialogIndex}
          terminalWidth={terminal.width}
          terminalHeight={terminal.height}
          theme={chromeTheme}
          notice={transientNotice}
          status={snapshot.markStatus}
          onClose={() => setMarksDialogIndex(null)}
          onSelect={setMarksDialogIndex}
          onCopy={copyMark}
          onRemove={() => {
            controller.removeUnresolvedMarks();
            setMarksDialogIndex(null);
          }}
        />
      ) : null}
      {editor && editorLayout ? (
        <RevsetEditorDialog
          state={editor}
          layout={editorLayout}
          terminalWidth={terminal.width}
          terminalHeight={terminal.height}
          theme={chromeTheme}
          onDraftChange={(draft) => updateEditor((current) => current && editDraft(current, draft))}
          onInsert={insertEditorRow}
          onAction={runEditorAction}
          onScrollNotice={(delta) =>
            updateEditor((current) => current && scrollNotice(current, editorLayout, delta))
          }
          onClose={cancelEditor}
          fieldRef={editorField}
        />
      ) : null}
      {parentSelectorIndex !== null && parentRow ? (
        <ParentSelectorDialog
          parentRevisionIds={parentRow.commit.parentRevisionIds}
          selectedIndex={parentSelectorIndex}
          terminalHeight={terminal.height}
          terminalWidth={terminal.width}
          theme={chromeTheme}
          onAccept={(index) => {
            const parent = parentRow.commit.parentRevisionIds[index];
            setParentSelectorIndex(null);
            if (parent) void openSelected(parent);
          }}
          onClose={() => setParentSelectorIndex(null)}
          onSelect={setParentSelectorIndex}
        />
      ) : null}
      {themeSelector.themeSelectorOpen ? (
        <ThemeSelectorDialog
          items={themeSelector.themeSelectorItems}
          selectedIndex={themeSelector.themeSelectorSelectedIndex}
          terminalHeight={terminal.height}
          terminalWidth={terminal.width}
          theme={chromeTheme}
          onAcceptItem={themeSelector.acceptThemeSelectorItem}
          onClose={themeSelector.closeThemeSelector}
          onPreviewItem={themeSelector.previewThemeSelectorItem}
        />
      ) : null}
      {showHelp ? (
        <HelpDialog
          sections={buildHistoryHelpSections(
            snapshot.query?.editable
              ? commands
              : commands.filter((command) => command.id !== "hunk.history.editRevset"),
            operation,
          )}
          terminalHeight={terminal.height}
          terminalWidth={terminal.width}
          theme={chromeTheme}
          onClose={() => setShowHelp(false)}
        />
      ) : null}
      {viewPreferenceQuit.saveConfigPromptOpen ? (
        <ViewPreferenceQuitDialog
          controller={logViewPreferenceQuit}
          terminalHeight={terminal.height}
          terminalWidth={terminal.width}
          theme={chromeTheme}
        />
      ) : null}
    </box>
  );
}
