import { JjMetadataRow } from "./JjMetadataRow";
import { RowLabel, SELECTED_SIGN } from "./RowLabel";
import { useSessionActivity } from "../session/useSessionActivity";
import type { LogRebasePresentation, RebaseCaptionLine } from "./rebasePresentation";
import { HistoryResultNotice, historyResultNoticeLayout } from "./HistoryOperationView";
import { rebaseViewMustRejoin, rebaseWheelIgnored } from "./RebaseInlineView";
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
import { withTransparentSurfaces, type AppTheme } from "../themes";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { HistoryGraphRow } from "../../core/history/types";
import { STATUS_COMMAND_NAMES } from "../../core/run/statusCommandCatalog";
import { APP_COMMAND_NAMES } from "../../core/run/commandCatalog";
import { DOCUMENT_COMMAND_NAMES } from "../../core/run/documentCommandCatalog";
import {
  WEB_LOCAL_COMMAND_NAMES,
  WEB_LOCAL_FIXED_COMMAND_NAMES,
} from "../../core/run/webLocalCommandCatalog";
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
import {
  responsiveActiveMenuSpec,
  responsiveMenuSpecs,
  type AppMenus,
  type MenuEntry,
} from "../components/chrome/menu";
import { ThemeSelectorDialog } from "../components/chrome/ThemeSelectorDialog";
import { CommitMetadataText } from "../components/CommitMetadataText";
import { RevisionIdControl } from "../components/RevisionIdControl";
import { ViewPreferenceQuitDialog } from "../components/chrome/ViewPreferenceQuitDialog";
import { useMenuController } from "../hooks/useMenuController";
import { useThemeSelectorController } from "../hooks/useThemeSelectorController";
import { useTimedNotice } from "../hooks/useTimedNotice";
import {
  useViewPreferenceQuitController,
  type ViewPreferenceQuitScheduler,
} from "../hooks/useViewPreferenceQuitController";
import { fitText, measureTextWidth, wrapText } from "../lib/text";
import { DialogActionRow } from "../components/chrome/ConfirmDialog";
import { planHistorySelectionFooter } from "./historySelectionFooter";
import { hasSummaryEditorRoom } from "./summaryEditorRoom";
import { handleViewPreferenceQuitPromptKey } from "../lib/viewPreferenceQuitKeys";
import type { ThemeController } from "../theme/controller";
import type { ThemePreference } from "../../core/themePreference";
import type { PreviousInputs } from "../session/previousInputs";
import { StatusLine } from "../statusLine/StatusLine";
import type { StatusItem } from "../statusLine/types";
import { useStatusLine } from "../statusLine/useStatusLine";
import type { InteractiveHistoryRuntime } from "../history/types";
import type { LogController } from "./controller";
import {
  dispatchAppCommand,
  executeAppCommand,
  findAppCommandById,
  type AppCommand,
} from "../lib/appCommands";
import { resolveCommandKeys } from "../lib/keymap";
import { buildSessionCommands } from "../lib/sessionRegistrations";
import {
  buildHistoryCommands,
  buildHistoryHelpSections,
  hidesHistoryFiles,
  type HistoryCommandHandlers,
  type HistoryCommandId,
  historyCommandKeyDefaults,
} from "./commands";
import {
  RevisionMarksDialog,
  revisionMarksEntries,
  revisionMarksVisibleCount,
} from "./RevisionMarksDialog";
import { ParentSelectorDialog } from "./ParentSelectorDialog";
import {
  monochromeLogTheme,
  resolveChangeIdColors,
  resolveInteractiveLogPalette,
  resolveOperationRolePalette,
  readableThemeOn,
} from "./colorPolicy";
import { mutationSafeLines } from "./mutationPresentation";
import { splitHistoryTitle, planHistoryTitlePrefix } from "../history/title";
import { resolveHistoryTitlePalette } from "../history/titlePalette";
import { formatHistoryDay } from "./formatting";
import { changeIdCaptionRoles, questionRuns } from "./questionStyle";
import { LOG_DAY_HEADER_HEIGHT, viewportShowsFirstLine } from "./geometry";
import { projectResponsiveLogRow, resolveLogViewportBodyHeight } from "./responsiveLayout";
import { ChangedFilesList } from "./ChangedFilesList";
import { planHistoryChrome } from "./historyChrome";
import { planHistoryQueryView } from "./historyQueryView";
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
import { HistoryMutationFlowController } from "./HistoryMutationFlowController";
import type { HistoryMutationModalFrame } from "./mutationFlow";
import { HistorySummaryField } from "./HistorySummaryView";
import { planHistoryRowColors, type HistoryRowBand } from "./rowPalette";
import { historyScopeText } from "../history/staticProjection";
import { startHistoryAutoRefresh, type HistoryAutoRefresh } from "./historyAutoRefresh";
import { historyNoticeLifetimeMs } from "./noticeLifetime";
import {
  commitCopyLabel,
  fitRebaseCopyNoticeSuffix,
  historyCopyNotice,
  historyCopyOutcome,
  rebaseCopyNoticeSuffix,
  revisionIdentityCopy,
} from "./historyCopyNotice";

/** Reserve the review-range rail and Rebase-only focus marker before revision rows. */
const LOG_FOCUS_CELLS_WIDTH = 2;
/** How often a watch check looks whether Hunk's own action is over. */
const UNSETTLED_RECHECK_MS = 50;
/** How long a check waits for what an action left behind. */
const UNSETTLED_LIMIT_MS = 3_000;

const JJ_WORKING_COPY_NODE = "@";

/** Tell whether any modifier key is held. */
function hasModifier(key: KeyEvent) {
  return key.ctrl || key.shift || key.option || key.meta || key.super || key.hyper;
}

/**
 * Render graph cells in their lane colors, and the words JJ writes on a graph line as text.
 * With `workingCopyBlock`, JJ's `@` stands on a filled block that takes the blank cell on each side.
 * When `@` comes first in the graph, its caller fills the cell before it, if there is one.
 */
function HistoryGraphLine({
  text,
  colors,
  textColor,
  workingCopyBlock,
  conflictColor,
}: {
  text: string;
  colors: readonly string[];
  textColor: string;
  workingCopyBlock?: { letter: string; fill: string };
  /** Set on a conflicted revision's own line in JJ's graph: the color of the sign JJ gives it. */
  conflictColor?: string;
}) {
  const at = workingCopyBlock ? text.indexOf(JJ_WORKING_COPY_NODE) : -1;
  if (workingCopyBlock && at >= 0) {
    // `projectResponsiveLogRow` ends the graph column in blank cells, so padding past the text fits.
    const start = text[at - 1] === " " ? at - 1 : at;
    const end = (text[at + 1] ?? " ") === " " ? at + 2 : at + 1;
    return (
      <text style={{ height: 1, flexShrink: 0 }} fg={colors[0]}>
        {text.slice(0, start)}
        <span fg={workingCopyBlock.letter} bg={workingCopyBlock.fill}>
          {text.slice(start, end).padEnd(end - start)}
        </span>
        {text.slice(end)}
      </text>
    );
  }
  if (colors.length === 1) {
    // Words start at the first `(`. A narrow screen can cut `(elided revisions)` before its end.
    const wordsAt = text.indexOf("(");
    // A template of the user's can draw words here, so an `x` counts only on its own.
    const signAt = conflictColor ? text.search(/(?<![\p{L}\p{N}])[×x](?![\p{L}\p{N}])/u) : -1;
    if (signAt >= 0 && (wordsAt < 0 || signAt < wordsAt)) {
      const end = wordsAt < 0 ? text.length : wordsAt;
      return (
        <text style={{ height: 1, flexShrink: 0 }} fg={colors[0]}>
          {text.slice(0, signAt)}
          <span fg={conflictColor}>
            <b>{text[signAt]}</b>
          </span>
          {text.slice(signAt + 1, end)}
          <span fg={textColor}>{text.slice(end)}</span>
        </text>
      );
    }
    if (wordsAt >= 0) {
      return (
        <text style={{ height: 1, flexShrink: 0 }}>
          <span fg={colors[0]}>{text.slice(0, wordsAt)}</span>
          <span fg={textColor}>{text.slice(wordsAt)}</span>
        </text>
      );
    }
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
    };

/** Commands that move the highlight without extending a selection; a custom modal keeps these. */
const HISTORY_CURSOR_COMMANDS = [
  "hunk.history.previousCommit",
  "hunk.history.nextCommit",
  "hunk.history.pageUp",
  "hunk.history.pageDown",
  "hunk.history.halfPageUp",
  "hunk.history.halfPageDown",
  "hunk.history.jumpToFirst",
  "hunk.history.jumpToLast",
  "hunk.history.nextMatch",
  "hunk.history.previousMatch",
];

/** Commands that only move the highlight: closing an operation's editor for one is plain navigation. */
const HISTORY_NAVIGATION_COMMANDS = new Set<string>([
  ...HISTORY_CURSOR_COMMANDS,
  "hunk.history.extendPrevious",
  "hunk.history.extendNext",
]);

/** Commands a custom modal still lets through: cursor movement plus search. */
const CUSTOM_MODAL_COMMANDS = new Set<string>([...HISTORY_CURSOR_COMMANDS, "hunk.history.search"]);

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
  configuredThemePreference,
  useColor,
  quitScheduler,
  previousInputs,
  claimInterrupt,
  mutationFlow,
  returnToStatus = false,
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
  /** Unresolved theme setting, which follows live appearance until the session picks a theme. */
  configuredThemePreference?: ThemePreference;
  useColor: boolean;
  quitScheduler?: ViewPreferenceQuitScheduler;
  /** Session-lifetime list of applied revsets the editor offers again. */
  previousInputs?: PreviousInputs;
  /** Registers this surface's claim on raw-mode Ctrl-C, which would otherwise quit the session. */
  claimInterrupt?: (claim: () => boolean) => () => void;
  returnToStatus?: boolean;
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
  /** Allow the inline summary editor only while its draft is current and the terminal can host it. */
  const summaryFieldEnabled = (current: typeof operation) =>
    hasSummaryEditorRoom(renderer.width, renderer.height) &&
    operations.getSnapshot().summary?.draft === current.summary?.draft &&
    !current.details &&
    !current.summary?.discard &&
    !current.summary?.saveRequested &&
    current.phase !== "applying" &&
    current.phase !== "result";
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
  // The Rebase line carries a copy's words, because Rebase replaces the footer that shows them.
  const rebaseCopyNotice = useTimedNotice(historyNoticeLifetimeMs());
  const [relativeTimeNow, setRelativeTimeNow] = useState(() => Date.now());
  const [openingCommit, setOpeningCommit] = useState<{
    id: string;
    subject: string;
    count: number;
  } | null>(null);
  const lastClick = useRef<{ revisionId: string | null; at: number; path?: string }>({
    revisionId: null,
    at: 0,
  });
  const selectionMenuIdentity = useRef<string | null>(null);
  // Lock synchronously before requesting review preparation so coalesced input cannot
  // open two child reviews. Quit remains available while the host settles pending work.
  const reviewPending = useRef(false);
  const reviewQuitEnabled = useRef(false);
  /** What the last render had open; `isInteractionActive` adds what no render has shown yet. */
  const renderedInteraction = useRef(false);
  const historyAutoRefresh = useRef<HistoryAutoRefresh | undefined>(undefined);
  /** Only the refresh right after a review says that it ran. */
  const returnedFromReview = useRef(refreshOnMountGeneration > 0);
  useLayoutEffect(
    () => activity.registerDrain(async () => historyAutoRefresh.current?.drain()),
    [activity],
  );
  const quitRequestCaptured = useRef(false);
  const pendingExitCode = useRef<number | undefined>(undefined);
  const themeSelector = useThemeSelectorController({
    configuredThemePreference,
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
  // Paints what the terminal's own background may show behind. No color is computed from this
  // theme: it has no background to choose one against.
  const surfaceTheme = runtime.transparentBackground ? withTransparentSurfaces(theme) : theme;
  const logPalette = resolveInteractiveLogPalette(theme);
  const graphColors = !snapshot.presentation.graph
    ? [logPalette.timeline]
    : snapshot.graphStyle === "native"
      ? [logPalette.nativeGraph]
      : logPalette.graphLanes;
  // The lines around the list stand on its background.
  const readableTheme = useMemo(() => readableThemeOn(theme, theme.background), [theme]);
  const highlightedFile = planHistoryRowColors({
    theme,
    palette: logPalette,
    graphColors,
    band: "highlighted",
    color: useColor,
  });
  // Day headings and the graph lines under a row sit on the ordinary background.
  const betweenRows = planHistoryRowColors({
    theme,
    palette: logPalette,
    graphColors,
    band: "none",
    color: useColor,
  });
  const selection = controller.getSelection();
  const parentRow = selection?.oldest;
  const scopeText = historyScopeText(
    snapshot.scope,
    snapshot.rows.some((row) => Boolean(row.cutoffLanes?.length)),
    snapshot.graphStyle,
  );
  const minimal = snapshot.presentation.minimal ?? false;
  // Minimal starts the graph in the first column, as jjui does. Color and labels (`<< move >>`, the
  // range's background) already say what the mark cells say; without color those cells stay.
  const listPaddingLeft = minimal ? 0 : 1;
  const markColumnWidth = minimal && useColor ? 0 : LOG_FOCUS_CELLS_WIDTH;
  /** The width rows are planned for: the cells given up on the left go to their text. */
  const rowWidthFor = (terminalWidth: number) =>
    terminalWidth + (1 - listPaddingLeft) + (LOG_FOCUS_CELLS_WIDTH - markColumnWidth);
  const rowProjectionWidth = rowWidthFor(terminal.width);
  // A custom revset can leave commits out between two rows, so no screen hint offers a range there.
  const canReviewRange = snapshot.query?.mode !== "custom";
  const queryView = planHistoryQueryView(snapshot.query, terminal, snapshot.graphStyle, {
    minimal,
    restrictionRead:
      snapshot.query !== undefined && snapshot.restrictionReadFor === snapshot.query.generation,
  });
  // The message starts its time once its query is on screen.
  useEffect(
    () => controller.startQueryRestrictionTimer(),
    [controller, snapshot.query?.mode, snapshot.query?.generation],
  );
  let scopeLines =
    scopeText && !minimal && !queryView.replacesScopeLine
      ? wrapText(scopeText, Math.max(1, terminal.width - 2))
      : [];
  const inactiveHistoryCommandNames = useMemo(() => {
    const names = new Set([
      ...APP_COMMAND_NAMES,
      ...DOCUMENT_COMMAND_NAMES,
      ...STATUS_COMMAND_NAMES,
      ...WEB_LOCAL_COMMAND_NAMES,
    ]);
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
        fixedCommandNames: WEB_LOCAL_FIXED_COMMAND_NAMES,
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
      historyHeaderRows: chrome.headerRows,
      get historyEntryRows() {
        const row = controller.getSelectedRow();
        return row
          ? projectResponsiveLogRow({
              row,
              presentation: controller.getSnapshot().presentation,
              width: rowWidthFor(renderer.width),
              rebase: desiredRebasePresentation,
            }).commitHeight
          : 2;
      },
      get historyBodyRows() {
        return resolveLogViewportBodyHeight(
          renderer.height - scopeLines.length - chrome.headerRows + (replacesStatus ? 1 : 0),
        );
      },
      highlighted: controller.getSelectedRow()?.commit ?? null,
      // A highlighted entry taller than history scrolls inside itself, which can hide its ID too.
      historyDetached:
        Boolean(controller.getSnapshot().detachedView) || controller.getSnapshot().entryScroll > 0,
      revisionInView: (revisionId, dockRows) => {
        const index = controller
          .getSnapshot()
          .rows.findIndex((row) => row.commit.revisionId === revisionId);
        if (index < 0) return false;
        // The same body height history gets beside a dock of `dockRows` (see viewportBodyHeight).
        const bodyHeight = resolveLogViewportBodyHeight(
          terminal.height -
            scopeLines.length -
            chrome.headerRows -
            dockRows -
            resultNoticeRows -
            (selectionFooter ? 1 : 0) +
            (replacesStatus || selectionFooter ? 1 : 0),
        );
        // A Rebase caption above the row is not its first line; the commit's own line is.
        const leadRows =
          projectResponsiveLogRow({
            row: controller.getSnapshot().rows[index]!,
            presentation: controller.getSnapshot().presentation,
            width: rowProjectionWidth,
            rebase: controller.getRebasePresentation(),
          }).rebase?.annotationBefore.length ?? 0;
        return viewportShowsFirstLine(
          controller.planViewport(bodyHeight, rowProjectionWidth),
          index,
          leadRows,
          index === controller.getSnapshot().selected ? controller.getSnapshot().entryScroll : 0,
        );
      },
      copyRevision: (text, shownId) => copyRevision(text, shownId ?? text.slice(0, 8)),
      reviewMarks: () => {
        if (operations.getSnapshot().visit === visit) setMarksDialogIndex(0);
      },
    };
  };
  const desiredRebasePresentation = useMemo<LogRebasePresentation | null>(() => {
    if (!operations.hasBuiltInRebasePresentation()) return null;
    if (operation.phase === "result")
      return {
        sourceRevisionIds: [],
        sourceLabels: [],
        placement: operation.placement,
      };
    const destination = operations.destinationCandidate(
      snapshot.rows[snapshot.selected]?.commit ?? null,
    );
    const targetIndex = snapshot.rows.findIndex(
      (row) => row.commit.revisionId === destination?.revisionId,
    );
    const previous =
      targetIndex > 0 ? snapshot.rows[targetIndex - 1]?.commit.nativeGraph : undefined;
    const moved = operations.movedRevisions();
    return {
      sourceRevisionIds: moved.ids,
      sourceLabels: moved.lowest.map((source) => sanitizeTerminalLine(source.displayId)),
      withDescendants: operation.withDescendants,
      destinationRevisionId: destination?.revisionId,
      destinationLabel: destination ? sanitizeTerminalLine(destination.displayId) : undefined,
      placement: operation.placement,
      annotationPrefix: previous ? (previous.after.at(-1) ?? previous.body[2]) : undefined,
    };
  }, [operations, operation, snapshot.rows, snapshot.selected]);
  // Geometry and paint consume the same adopted context; layout effects settle changes before paint.
  const rebasePresentation = controller.getRebasePresentation();
  const operationDocked = operation.modal?.presentation === "docked";
  const replacesStatus =
    operationDocked &&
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
          (id) => runFooterCommand(id),
          () => menu.openMenu("file"),
          () => setMarksDialogIndex(0),
          snapshot.selectionAnchor !== null || snapshot.visualSelectionActive
            ? (selection?.count ?? 0)
            : null,
          {
            provider: runtime.providerName,
            editableQuery: Boolean(snapshot.query?.editable),
            canReviewRange,
            hasOperations: Boolean(runtime.mutations),
            canSwitchRepository: Boolean(onSwitchRepository),
            isOutOfDate: operation.refreshFailed,
            canEditSummary: hasSummaryEditorRoom(terminal.width, terminal.height),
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
  const abandonPrefix = "Abandon · ";
  const abandonChangeId = capturedAbandonSource
    ? sanitizeTerminalLine(capturedAbandonSource.displayId).slice(0, 8)
    : "";
  const abandonIdentity = capturedAbandonSource
    ? `${abandonPrefix}${abandonChangeId} / ${sanitizeTerminalLine(capturedAbandonSource.revisionId).slice(0, 8)}`
    : "Abandon";
  const contextWidth = Math.max(1, terminal.width - 2);
  // Keep both captured IDs when the graph row scrolls away; the title yields first.
  const abandonCaption =
    capturedAbandonSource && contextWidth > measureTextWidth(abandonIdentity) + 3
      ? `${abandonIdentity} · ${capturedAbandonSource.subject || "(no description)"}`
      : abandonIdentity;
  const abandonContext = fitText(abandonCaption, contextWidth, "…");
  const abandonRuns = capturedAbandonSource
    ? questionRuns(
        abandonContext,
        abandonCaption,
        changeIdCaptionRoles(
          abandonPrefix.length,
          abandonChangeId.length,
          capturedAbandonSource.displayIdUniqueLength,
        ),
      )
    : null;
  const captionIdColors = resolveChangeIdColors(logPalette, theme.background);
  const rebaseContext = Boolean(desiredRebasePresentation);
  const movedCount = desiredRebasePresentation?.sourceRevisionIds.length ?? 0;
  const splitContext = operationDocked && operation.operation === "split";
  const actionContext =
    squashContext || Boolean(capturedAbandonSource) || rebaseContext || splitContext;
  const rebaseLine = !rebaseContext
    ? ""
    : operation.phase === "result"
      ? `Rebase · Result${operation.refreshFailed ? " · History may be out of date" : ""}`
      : `Rebase · ${movedCount} revision${movedCount === 1 ? "" : "s"}${operation.withDescendants ? ", with descendants" : ""}`;
  const rebaseCopySuffix = rebaseContext
    ? fitRebaseCopyNoticeSuffix(rebaseLine, rebaseCopyNotice.text ?? "", contextWidth)
    : "";
  const historyContextLines = [
    ...(rebaseContext
      ? [fitText(rebaseLine, contextWidth, "…")]
      : splitContext
        ? ["Split"]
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
                ? minimal
                  ? selectionFooter.selection
                    ? [fitText(selectionFooter.selection, Math.max(1, terminal.width - 2), "…")]
                    : []
                  : wrapText(selectionFooter.status, Math.max(1, terminal.width - 2))
                : []),
    ...(["abandon", "split"].includes(operation.operation ?? "") && operation.refreshFailed
      ? ["History out of date"]
      : []),
    ...(operation.operation === "split" && operation.refreshFailed && !operation.modal
      ? [
          ...mutationSafeLines([operation.reason, operation.providerText]).filter(Boolean),
          "Refresh history before changing it again.",
        ]
      : []),
  ];
  const chrome = planHistoryChrome({
    menuBar: sessionViewPreferences.showMenuBar,
    minimal,
    query: queryView,
    contextRows: historyContextLines.length,
  });
  const operationRows = operationDocked ? (operation.modal?.rows?.(operationFrame()) ?? 0) : 0;
  const selectionStatusLines: string[] = [];
  if (selectionFooter && (snapshot.search || transientNotice || snapshot.notice)) {
    const room = Math.max(0, terminal.height - chrome.headerRows - 1 - resultNoticeRows - 2 - 5);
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
  if (scopeLines.length > 0) {
    const reservedRows = resultNotice ? 5 : 5 - (replacesStatus || selectionFooter ? 1 : 0);
    // Yield repeated launch context before required actions or the complete focused entry.
    const scopeBudget = Math.max(
      0,
      terminal.height -
        chrome.headerRows -
        operationRows -
        resultNoticeRows -
        (selectionFooter ? 1 : 0) -
        selectionStatusLines.length -
        reservedRows,
    );
    const visibleScope = scopeLines.slice(0, scopeBudget);
    if (visibleScope.length && scopeLines.length > visibleScope.length)
      visibleScope[visibleScope.length - 1] = fitText(
        scopeLines.slice(visibleScope.length - 1).join(" "),
        Math.max(1, terminal.width - 2),
        "…",
      );
    scopeLines = visibleScope;
  }
  const viewportBodyHeight = resolveLogViewportBodyHeight(
    terminal.height -
      scopeLines.length -
      chrome.headerRows -
      operationRows -
      resultNoticeRows -
      (selectionFooter ? 1 : 0) -
      selectionStatusLines.length +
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
    promptSaveViewPreferences: runtime.promptSaveViewPreferences && !returnToStatus,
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

  /**
   * Copy one revision identity and name the ID the screen shows. During built-in Rebase the words
   * go only to the Rebase line, so leaving Rebase never restores a stale footer notice.
   */
  const copyRevision = (text: string, shownId: string) => {
    const copied =
      Boolean(renderer.isOsc52Supported?.()) && typeof renderer.copyToClipboardOSC52 === "function";
    if (copied) renderer.copyToClipboardOSC52(text);
    const outcome = historyCopyOutcome(copied, shownId);
    if (operations.hasBuiltInRebasePresentation())
      rebaseCopyNotice.show(rebaseCopyNoticeSuffix(outcome));
    else setTransientNotice(historyCopyNotice(outcome));
  };
  /** Copy the retained original identity even when its mark no longer resolves. */
  const copyMark = (revisionId: string) => copyRevision(revisionId, commitCopyLabel(revisionId));
  /** Copy the commit ID for `y` and Copy commit ID, and say it is a commit. */
  const copySelected = (row = controller.getSelectedRow()) => {
    if (row) copyRevision(row.commit.revisionId, commitCopyLabel(row.commit.revisionId));
  };
  /** Copy what a row's `⧉` names, so the clipboard always matches the notice. */
  const copyRowIdentity = (row: HistoryGraphRow) => {
    const copy = revisionIdentityCopy(row.commit);
    copyRevision(copy.text, copy.shownId);
  };
  const openSelected = async (parentRevisionId?: string, pending = false) => {
    if (operations.getSnapshot().operation === "split" && operations.getSnapshot().modal) return;
    if (reviewPending.current && !pending) return;
    reviewPending.current = true;
    reviewQuitEnabled.current = false;
    await controller.settleNavigation();
    const currentSelection = controller.getSelection();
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
        commits: controller.getSelectedRows(8).map((row) => row.commit),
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
    const timeout = setTimeout(() => setTransientNotice(""), historyNoticeLifetimeMs());
    return () => clearTimeout(timeout);
  }, [transientNotice]);

  const clearTransientNotice = () => {
    setTransientNotice("");
    rebaseCopyNotice.clear();
  };
  // Leaving the visit (Esc, a Cancel click, Enter) ends its copy notice with it.
  const clearRebaseCopyNotice = rebaseCopyNotice.clear;
  useEffect(() => clearRebaseCopyNotice(), [clearRebaseCopyNotice, operation.visit, rebaseContext]);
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
    if (operations.getSnapshot().operation === "split" && operations.getSnapshot().modal) return;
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
  // The revset editor. Its state lives here while it is open; applying goes through the controller.
  const queryGeneration = snapshot.query?.generation ?? 0;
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
  /** Whether the menu command running now was chosen with Enter. */
  const menuEnter = useRef(false);
  // Raw-mode Ctrl-C reaches the session before any key handler, so an open editor claims it there.
  const cancelEditorRef = useRef(cancelEditor);
  cancelEditorRef.current = cancelEditor;
  useEffect(
    () =>
      claimInterrupt?.(() => {
        if (!activity.active) return false;
        if (reviewPending.current) return false;
        if (operations.cancelAdmission()) return true;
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
    if (operations.isAdmitting()) {
      event.preventDefault();
      event.stopPropagation();
      const bytes = new Uint8Array(event.bytes);
      operations.holdInput(() => {
        const current = operations.getSnapshot();
        if (current.operation === "describe" && current.modal)
          operations.pasteSummary(bytes, operationFrame());
      });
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
  /** Go from the files back to their revision, and from there close the list. */
  const stepOutOfFiles = () => {
    if (!controller.leaveFiles()) controller.setFilesShown(false);
  };
  /** Open the host prompt on the status line; Enter selects the next match of the typed query. */
  const beginSearch = () => {
    controller.leaveFiles();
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
  /** The body height a navigation command lands at: the open one when it just closed an operation's dock. */
  const closedDockBodyHeight = useRef<number | undefined>(undefined);
  const navigationBodyHeight = () => closedDockBodyHeight.current ?? viewportBodyHeight;
  const commandHandlers: HistoryCommandHandlers = {
    "hunk.history.openSelection": () => void requestOpenSelected(),
    "hunk.history.copyRevision": () => copySelected(),
    "hunk.history.refresh": () => {
      const { visit } = operations.getSnapshot();
      const refresh = () =>
        controller.refreshByHand(() => operations.getSnapshot().visit === visit);
      if (!operations.getSnapshot().refreshFailed) void refresh();
      else
        void operations.retryRefresh().then(() => {
          // The retry only reads. This key also shows edits that aren't recorded yet.
          if (!operations.getSnapshot().refreshFailed) return refresh();
        });
    },
    "hunk.app.switchRepository": requestRepositorySwitch,
    "hunk.app.quit": (key) => requestLogQuit(key.ctrl && key.name === "c" ? 130 : undefined),
    "hunk.view.openThemeSelector": () => themeSelector.openThemeSelector(),
    "hunk.history.editRevset": () => openEditor(),
    "hunk.history.editSummary": () => {
      if (menuEnter.current) operations.noteMenuEnter();
      void operations.beginSources("describe");
    },
    "hunk.history.editDescription": () => {
      void operations.beginSources("describe-editor");
    },
    "hunk.history.showFiles": () => {
      if (controller.getSnapshot().filesShown) controller.enterFiles();
      else controller.setFilesShown(true);
    },
    "hunk.history.hideFiles": () => stepOutOfFiles(),
    "hunk.history.toggleGraph": () => controller.togglePresentation("graph"),
    "hunk.history.toggleNativeGraph": () => controller.toggleNativeGraph(),
    "hunk.history.toggleUnicode": () => controller.togglePresentation("unicode"),
    "hunk.history.toggleAuthor": () => controller.togglePresentation("author"),
    "hunk.history.toggleDate": () => controller.togglePresentation("date"),
    "hunk.history.toggleDecorations": () => controller.togglePresentation("decorations"),
    "hunk.history.toggleMinimal": () => controller.togglePresentation("minimal"),
    "hunk.history.toggleWorkspaceNames": () => {
      // Commit the preference before a following quit key reads the dirty-state hook.
      flushSync(() => controller.togglePresentation("workspaceNames"));
      // Retain synchronously before a following key opens a review in the same input chunk.
      onViewPreferencesChange?.({
        ...currentViewPreferences,
        historyWorkspaceNames: controller.getSnapshot().presentation.workspaceNames ?? true,
      });
    },
    "hunk.history.startVisualSelection": () => {
      controller.leaveFiles();
      controller.beginVisualSelection();
    },
    "hunk.history.changeWorkingCopy": (key) => {
      if (key.eventType === "repeat" || key.repeated) return;
      void operations.editRevision();
    },
    "hunk.history.create": (key) => {
      // New creates at once, so a held key would leave a revision for every repeat.
      if (key.eventType === "repeat" || key.repeated) return;
      void operations.createRevision();
    },
    "hunk.history.createBetween": () => {
      void operations.beginCreation();
    },
    "hunk.history.squash": () => {
      void operations.beginSources("squash");
    },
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
    "hunk.history.splitRevision": () => {
      void operations.beginSplit();
    },
    "hunk.history.splitFiles": (key) => {
      if (key.eventType === "repeat" || key.repeated) return;
      void operations.beginSplitFiles(
        findAppCommandById(commands, "hunk.history.showFiles")?.keyLabels[0],
      );
    },
    "hunk.history.clearSelection": () => void controller.clearReviewRange(),
    "hunk.history.toggleRevisionSelection": () => {
      if (controller.getSnapshot().insideFiles) return controller.toggleFile();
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
      void controller.move(-1, navigationBodyHeight(), {
        extend: !operations.getSnapshot().visit && controller.getSnapshot().visualSelectionActive,
      }),
    "hunk.history.nextCommit": () =>
      void controller.move(1, navigationBodyHeight(), {
        extend: !operations.getSnapshot().visit && controller.getSnapshot().visualSelectionActive,
      }),
    "hunk.history.extendPrevious": () =>
      void controller.move(-1, navigationBodyHeight(), { extend: true }),
    "hunk.history.extendNext": () =>
      void controller.move(1, navigationBodyHeight(), { extend: true }),
    "hunk.history.pageUp": () => void controller.page(-1, navigationBodyHeight()),
    "hunk.history.pageDown": () => void controller.page(1, navigationBodyHeight()),
    "hunk.history.halfPageUp": () => void controller.halfPage(-1, navigationBodyHeight()),
    "hunk.history.halfPageDown": () => void controller.halfPage(1, navigationBodyHeight()),
    "hunk.history.jumpToFirst": () => void controller.first(navigationBodyHeight()),
    "hunk.history.jumpToLast": () => void controller.last(navigationBodyHeight()),
    "hunk.history.search": () => beginSearch(),
    "hunk.history.nextMatch": () => void controller.findMatch(1, navigationBodyHeight()),
    "hunk.history.previousMatch": () => void controller.findMatch(-1, navigationBodyHeight()),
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
            operations.requestSummaryClose((openBodyHeight) => {
              closedDockBodyHeight.current = openBodyHeight;
              try {
                handler(key, entry);
              } finally {
                closedDockBodyHeight.current = undefined;
              }
            }, HISTORY_NAVIGATION_COMMANDS.has(id))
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
    // Like clicks on rows: nothing may change what an opening operation acts on.
    if (operations.isAdmitting()) return;
    clearTransientNotice();
    return executeAppCommand(commands, id);
  };
  /**
   * Answer an edit the ordinary command can't take: one pressed during a jump waits for the row it
   * lands on, and one the highlighted revision refuses says why. Return whether it answered.
   */
  const answerEditCommand = (command: AppCommand) => {
    const current = controller.getSnapshot();
    if (
      controller.hasPendingNavigation() &&
      !operations.getSnapshot().visit &&
      !current.stagingGraph &&
      !current.queryTransitionPending
    ) {
      void operations.beginSources(
        command.id === "hunk.history.editSummary" ? "describe" : "describe-editor",
      );
      return true;
    }
    if (command.isEnabled?.() !== false) return false;
    const highlighted = current.rows[current.selected]?.commit;
    setTransientNotice(
      !highlighted
        ? "No revision is highlighted."
        : highlighted.isImmutable
          ? "This revision is immutable."
          : "Finish the current history action before editing a description.",
    );
    return true;
  };
  /** Run a key of the footer as if it had been pressed, refusals included. */
  const runFooterCommand = (id: HistoryCommandId) => {
    const command =
      id === "hunk.history.editSummary" ? findAppCommandById(commands, id) : undefined;
    if (command && !operations.isAdmitting()) {
      clearTransientNotice();
      if (answerEditCommand(command)) return;
    }
    executeCommand(id);
  };
  const commandItem = (
    id: HistoryCommandId,
    options: Partial<
      Pick<Extract<MenuEntry, { kind: "item" }>, "checked" | "label" | "disabled" | "action">
    > = {},
  ): Extract<MenuEntry, { kind: "item" }> => {
    const command = findAppCommandById(commands, id)!;
    return {
      kind: "item",
      commandId: id,
      label: id === "hunk.app.quit" && returnToStatus ? "Back to status" : command.title,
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
      commandItem("hunk.history.toggleMinimal", { checked: minimal }),
      commandItem("hunk.history.toggleUnicode", { checked: snapshot.presentation.unicode }),
      commandItem("hunk.history.toggleAuthor", { checked: snapshot.presentation.author }),
      commandItem("hunk.history.toggleDate", { checked: snapshot.presentation.date }),
      commandItem("hunk.history.toggleWorkspaceNames", {
        checked: snapshot.presentation.workspaceNames ?? true,
      }),
      commandItem("hunk.history.toggleDecorations", {
        checked: snapshot.presentation.decorations,
      }),
      commandItem(snapshot.filesShown ? "hunk.history.hideFiles" : "hunk.history.showFiles", {
        label: "Changed files",
        checked: Boolean(snapshot.filesShown),
        // The check is about the list, so taking it away closes the list from inside too.
        ...(snapshot.filesShown
          ? {
              action: () => {
                controller.leaveFiles();
                controller.setFilesShown(false);
              },
            }
          : {}),
        ...(controller.canListFiles() ? {} : { disabled: true }),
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
      commandItem("hunk.history.changeWorkingCopy"),
      commandItem("hunk.history.create"),
      commandItem("hunk.history.createBetween"),
      commandItem("hunk.history.splitRevision"),
      commandItem("hunk.history.splitFiles"),
      { kind: "separator" },
      commandItem("hunk.history.openSelection"),
      commandItem("hunk.history.copyRevision"),
      { kind: "separator" },
      commandItem("hunk.history.abandon"),
      { kind: "separator" },
      commandItem("hunk.history.openFirstParent"),
      commandItem("hunk.history.openParent"),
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
    snapshot.stagingGraph ||
    controller.isNavigating(),
  );
  renderedInteraction.current = activeInteraction;
  /** Whether replacing rows now would pull something away from the user. */
  const isInteractionActive = useCallback(
    () =>
      renderedInteraction.current ||
      reviewPending.current ||
      editorRef.current !== null ||
      operations.isAdmitting() ||
      // A refresh accepted now would discard the graph view being prepared.
      controller.getSnapshot().stagingGraph === true ||
      controller.isNavigating(),
    [controller, operations],
  );

  useEffect(() => {
    const returned = returnedFromReview.current;
    returnedFromReview.current = false;
    if (!activity.active || !autoRefreshEnabled) return;
    if (!runtime.planHistoryWatch || !runtime.historyWatchSignature) {
      controller.setNotice("This VCS provider supports manual history refresh only.");
      onAutoRefreshEnabledChange(false);
      return;
    }
    const watch = startHistoryAutoRefresh(
      {
        planWatch: () => runtime.planHistoryWatch!(),
        /**
         * Hunk's own action writes history while it runs, and reads are refused until it's over.
         * What an action leaves unsettled may stay so, and then the check says why it can't run.
         */
        async readSignature(signal) {
          let actionEnded = Date.now();
          while (runtime.mutations?.hasUnsettledReads?.() && !signal.aborted) {
            if (isInteractionActive()) actionEnded = Date.now();
            else if (Date.now() - actionEnded > UNSETTLED_LIMIT_MS) break;
            await new Promise((resolve) => setTimeout(resolve, UNSETTLED_RECHECK_MS));
          }
          return runtime.historyWatchSignature!(signal);
        },
        /**
         * After a failed post-run refresh this runs as that refresh's retry, so its success clears
         * `History out of date` and applies the attempt's removals without rerunning the action.
         */
        async refresh({ shouldApply, signal, notices, onFailure }) {
          if (!operations.getSnapshot().refreshFailed)
            return controller.refreshAfterMutation(
              shouldApply,
              [],
              signal,
              notices,
              undefined,
              onFailure,
            );
          await operations.retryRefresh(undefined, shouldApply, onFailure);
          return !operations.getSnapshot().refreshFailed;
        },
        acceptedRefreshes: () => controller.acceptedRefreshes(),
        isInteractionActive,
        notify: (message) => controller.setNotice(message),
        onBeforeSourceClose: (close) => controller.onBeforeClose(close),
      },
      { firstRefreshNotices: returned ? "all" : "keep-notice" },
    );
    historyAutoRefresh.current = watch;
    return () => {
      watch.close();
      if (historyAutoRefresh.current === watch) historyAutoRefresh.current = undefined;
    };
  }, [
    activity,
    phase,
    autoRefreshEnabled,
    controller,
    operations,
    isInteractionActive,
    onAutoRefreshEnabledChange,
    queryGeneration,
    runtime,
  ]);

  useEffect(() => {
    if (!activeInteraction) historyAutoRefresh.current?.interactionChanged();
  }, [activeInteraction]);

  useEffect(() => {
    if (activity.active) void controller.loadMore();
  }, [activity, phase, controller]);
  useEffect(() => {
    const timer = setInterval(() => setRelativeTimeNow(Date.now()), 60_000);
    timer.unref?.();
    return () => clearInterval(timer);
  }, []);
  useLayoutEffect(() => () => controller.clearRebasePresentation(), [controller]);
  // During a Rebase destination step a chosen destination is never scrolled away where its pin
  // can't fit. Read on every render, so whatever takes the room away (a resize, a placement, a
  // refresh, an arrow, a preview's messages) re-runs the layout pass below, which rejoins the view.
  const mustRejoin = rebaseViewMustRejoin(operations, operationFrame());
  useLayoutEffect(() => {
    controller.setViewport(
      rowProjectionWidth,
      viewportBodyHeight,
      desiredRebasePresentation,
      hidesHistoryFiles(operation),
    );
    if (rebaseViewMustRejoin(operations, operationFrame()))
      controller.rejoinSelection(viewportBodyHeight);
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
    snapshot.detachedView,
    snapshot.entryScroll,
    operation,
    mustRejoin,
    viewportBodyHeight,
  ]);

  const handleKeyRef = useRef<(key: KeyEvent) => void>(() => {});
  const handleKey = (key: KeyEvent) => {
    if (!activity.active) return;
    clearTransientNotice();
    const consume = () => {
      key.preventDefault();
      key.stopPropagation();
    };
    const name = key.name;
    const sequence = key.sequence ?? "";
    // An operation that is opening owns the keyboard: Esc and Ctrl+C drop it. Other keys wait until
    // it has read which rows it acts on, so none of them can change that or reach ordinary history.
    if (operations.isAdmitting()) {
      if (name === "escape" || (key.ctrl && name === "c")) operations.cancelAdmission();
      else operations.holdInput(() => handleKeyRef.current(key));
      consume();
      return;
    }
    if (operations.isFindOpening() && !(key.ctrl && name === "c")) {
      if (name === "escape") operations.cancelFindOpening();
      consume();
      return;
    }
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
      !(
        name === "f10" &&
        liveSummary.modal.presentation === "docked" &&
        !liveSummary.summary?.saveRequested
      )
    ) {
      operations.handleKey(key, operationFrame());
      consume();
      return;
    }
    // Read live: a key of the same burst may have opened it since the last render.
    if (liveSummary.modal?.presentation === "overlay") {
      liveSummary.modal.handleKey(key, operationFrame());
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
      else if (name === "r" && !hasModifier(key) && snapshot.markStatus !== "checking") {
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
      else if (name === "return" || name === "enter") {
        menuEnter.current = true;
        menu.activateCurrentMenuItem();
        menuEnter.current = false;
      } else {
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
      !hasModifier(key) &&
      key.eventType !== "release" &&
      key.eventType !== "repeat" &&
      !key.repeated
    ) {
      operations.dismissResultNotice(noticeState.attempt);
      consume();
      return;
    }
    const activeModal = operations.getSnapshot().modal;
    // The question of a Split by files stands beside a list that looks like ordinary history, so
    // quitting works as it does there. Esc and Ctrl+C belong to the question.
    if (
      activeModal &&
      operations.getSnapshot().splitFiles &&
      operations.getSnapshot().phase !== "applying" &&
      name !== "escape" &&
      !(key.ctrl && name === "c")
    ) {
      const quit = findAppCommandById(commands, "hunk.app.quit");
      if (quit?.match(key)) {
        quit.run(key, 1);
        consume();
        return;
      }
    }
    if (activeModal && activeModal.handleKey(key, operationFrame())) {
      consume();
      return;
    }
    if (operations.isHeldSummaryEnter(key)) {
      consume();
      return;
    }
    if (
      !operations.getSnapshot().visit &&
      name === "r" &&
      !hasModifier(key) &&
      snapshot.marks.some((mark) => mark.kind === "unresolved")
    ) {
      setMarksDialogIndex(0);
      consume();
      return;
    }
    // Read live: Esc may come before the switch it cancels is on screen.
    if (controller.getSnapshot().stagingGraph) {
      if (name === "escape") {
        controller.cancelStagingGraph();
        consume();
        return;
      }
    }
    if (name === "escape" && !hasModifier(key) && key.eventType !== "release") {
      // A held Esc does what its first press did, and nothing more.
      if (key.eventType === "repeat" || key.repeated) {
        consume();
        return;
      }
      // An open file list closes before a review range behind it is cleared.
      if (controller.getFileList()) {
        stepOutOfFiles();
        consume();
        return;
      }
    }
    const editCommand = [
      findAppCommandById(commands, "hunk.history.editSummary"),
      findAppCommandById(commands, "hunk.history.editDescription"),
    ].find((command) => command?.match(key));
    if (editCommand && answerEditCommand(editCommand)) {
      consume();
      return;
    }
    const customNavigation = operations.hasCustomModal();
    const command = dispatchAppCommand(
      customNavigation
        ? commands.filter((command) => CUSTOM_MODAL_COMMANDS.has(command.id))
        : commands,
      key,
    );
    if (!command) return;
    consume();
  };
  handleKeyRef.current = handleKey;
  useKeyboard(handleKey);

  // Input focus follows the captured edit row without changing the stored browsing highlight.
  const inlineSummaryRevisionId =
    operation.operation === "describe" && operation.summary?.draft && !operation.summary.hidden
      ? operation.sources[0]?.revisionId
      : undefined;
  const viewportGeometry = controller.planViewport(viewportBodyHeight, rowProjectionWidth);
  const visible = viewportGeometry.entries;
  const fileList = controller.getFileList(viewportBodyHeight);
  const visualSelectionKey = canReviewRange
    ? findAppCommandById(commands, "hunk.history.startVisualSelection")?.keyLabels[0]
    : undefined;
  const statusHint =
    terminal.width >= 120
      ? `↑↓ move · ${canReviewRange ? `${visualSelectionKey ? `${visualSelectionKey} or ` : ""}Shift-↑↓ select · ` : ""}Enter open · / search · F10 menu`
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
  /**
   * Scroll the history view with the wheel in every history state. It never moves the highlight
   * or a chosen destination, so it ends no operation and never asks to leave a summary draft.
   * During a Rebase destination step with no room for the destination's pin (the terminal size
   * and the focused entry's height decide), it does nothing at all; the layout pass rejoins a view
   * scrolled away earlier, so no destination is ever scrolled away without its pin. Split's caption
   * doesn't name its revision, so for the same reason it does nothing until Split has a result.
   */
  const scrollHistory = (event: TuiMouseEvent) => {
    if (!activity.active) {
      event.stopPropagation();
      return;
    }
    const current = operations.getSnapshot();
    if (
      (current.operation === "describe" && current.modal?.presentation === "overlay") ||
      rebaseWheelIgnored(operations, operationFrame())
    ) {
      event.stopPropagation();
      return;
    }
    if (current.operation === "split" && current.modal && current.phase !== "result") return;
    menu.closeMenu();
    const direction = event.scroll?.direction;
    const delta = direction === "up" ? -3 : direction === "down" ? 3 : 0;
    if (delta) controller.scrollView(delta, viewportBodyHeight);
  };
  const contextBlock = historyContextLines.length ? (
    <box
      style={{
        width: "100%",
        height: historyContextLines.length,
        paddingLeft: 1,
        paddingRight: 1,
        flexDirection: "column",
      }}
    >
      {historyContextLines.map((line, index) => {
        const copyWords = index === 0 ? rebaseCopySuffix : "";
        return (
          <box key={index} style={{ height: 1, flexDirection: "row" }}>
            <text
              fg={actionContext && index === 0 ? theme.text : readableTheme.muted}
              style={{ height: 1, flexGrow: copyWords ? 0 : 1, flexShrink: 0 }}
            >
              {actionContext && index === 0 ? (
                abandonRuns ? (
                  abandonRuns.map((run, at) =>
                    run.role ? (
                      <span
                        key={at}
                        fg={captionIdColors[run.role === "idUnique" ? "unique" : "rest"]}
                        attributes={
                          run.role === "idUnique" ? TextAttributes.BOLD : TextAttributes.NONE
                        }
                      >
                        {run.text}
                      </span>
                    ) : (
                      <b key={at}>{run.text}</b>
                    ),
                  )
                ) : (
                  <b>{line}</b>
                )
              ) : (
                line
              )}
            </text>
            {copyWords ? (
              <text fg={readableTheme.muted} style={{ height: 1, flexGrow: 1 }}>
                {copyWords}
              </text>
            ) : null}
          </box>
        );
      })}
    </box>
  ) : null;
  const topTitle = `${sanitizeTerminalLine(basename(runtime.repoRoot))} · ${sanitizeTerminalLine(runtime.providerName)} history`;
  const responsiveMenuLayout = responsiveMenuSpecs(historyMenuSpecs, terminal.width, topTitle);
  const activeMenuSpec = menu.activeMenuId
    ? (responsiveActiveMenuSpec(responsiveMenuLayout, menu.activeMenuId) ?? menu.activeMenuSpec)
    : undefined;

  const renderMenuBar = (barTheme: AppTheme) => (
    <MenuBar
      activeMenuId={menu.activeMenuId}
      menuSpecs={historyMenuSpecs}
      compact={terminal.width < 42}
      terminalWidth={terminal.width}
      theme={barTheme}
      topTitle={topTitle}
      onHoverMenu={(id) => {
        if (operations.isAdmitting()) return;
        if (menu.activeMenuId && !operations.hasCustomModal()) menu.openMenu(id);
      }}
      onToggleMenu={(id) => {
        if (!operations.hasCustomModal() && !operations.isAdmitting()) menu.toggleMenu(id);
      }}
    />
  );

  return (
    <box
      style={{
        width: "100%",
        height: "100%",
        flexDirection: "column",
        backgroundColor: surfaceTheme.background,
      }}
    >
      {chrome.hasMenuRow ? renderMenuBar(surfaceTheme) : null}

      {chrome.top.length ? (
        <box
          style={{
            height: chrome.top.length,
            width: "100%",
            flexDirection: "column",
            paddingLeft: 1,
            paddingRight: 1,
          }}
        >
          {chrome.top.map((row, index) =>
            row.kind === "blank" ? (
              <box key={index} style={{ width: "100%", height: 1 }} />
            ) : (
              <text key={index} fg={row.kind === "revset" ? theme.text : readableTheme.muted}>
                {row.text}
              </text>
            ),
          )}
        </box>
      ) : null}
      {minimal ? null : contextBlock}
      {chrome.hasSpacer ? (
        <box style={{ width: "100%", height: 1 }} onMouseScroll={scrollHistory} />
      ) : null}
      <box
        style={{
          width: "100%",
          height: viewportBodyHeight,
          flexDirection: "column",
          paddingLeft: listPaddingLeft,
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
            <text fg={readableTheme.accent}>
              {fitText(
                `${openingCommit.id} · ${openingCommit.subject}`,
                Math.max(1, terminal.width - 4),
              )}
            </text>
            <text fg={readableTheme.muted}>Preparing review…</text>
          </box>
        ) : snapshot.historyDone && visible.length === 0 ? (
          <text fg={readableTheme.muted}>
            {snapshot.query?.mode === "custom" ? "No revisions match this revset." : "No commits"}
          </text>
        ) : (
          visible.map(({ index, row, showDayHeader, height }) => {
            const inlineSummaryRow = inlineSummaryRevisionId === row.commit.revisionId;
            const selected =
              selection !== undefined &&
              index >= selection.newestIndex &&
              index <= selection.oldestIndex;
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
            const squashRole =
              operation.operation === "squash"
                ? operationMark?.tags.find((tag) => tag === "from" || tag === "into")
                : undefined;
            const isBuiltInRebase = operations.hasBuiltInRebasePresentation();
            // Description entry keeps real selection labels before a draft or native editor is ready.
            // Other operations retain their existing role cues on the measured row.
            // Built-in Rebase never passes rowMark tags ([source]/[destination]): its rows show
            // the `✓` only when there is no active visit, and the projection puts the source's
            // `<< move >>` role ahead of that in every view.
            const operationLabel = isBuiltInRebase
              ? persistentSelected && !operation.visit
                ? SELECTED_SIGN
                : ""
              : [
                  squashRole === "from"
                    ? "From"
                    : squashRole === "into"
                      ? "Into"
                      : persistentSelected &&
                          (!operation.visit ||
                            operation.operation === "describe" ||
                            operation.operation === "describe-editor")
                        ? SELECTED_SIGN
                        : "",
                  ...(operationMark?.tags
                    .filter((tag) => tag !== squashRole)
                    .map((tag) => (tag === "Abandon" ? tag : `[${tag}]`)) ?? []),
                ]
                  .filter(Boolean)
                  .join(" ");
            const fileRows = fileList?.revisionId === row.commit.revisionId ? fileList.rows : [];
            const projected = projectResponsiveLogRow({
              row,
              presentation: snapshot.presentation,
              width: rowProjectionWidth,
              now: relativeTimeNow,
              rebase: rebasePresentation,
              operationLabel,
              hasFilesBelow: fileRows.length > 0,
            });
            // Preview removal on the exact target: the highlighted row, or the one marked revision.
            const abandonPreview =
              capturedAbandonSource?.revisionId === row.commit.revisionId &&
              ["preparing", "confirmation", "applying"].includes(operation.phase);
            const strikeAttributes = abandonPreview
              ? TextAttributes.STRIKETHROUGH
              : TextAttributes.NONE;
            // The current JJ workspace's working copy, or the commit Git's HEAD is on.
            const isWorkingCopy = row.commit.decorations.some((entry) => entry.kind === "head");
            const contentAttributes = isWorkingCopy
              ? strikeAttributes | TextAttributes.BOLD
              : strikeAttributes;
            // Without color, only weight tells a change id's unique letters from the rest.
            const idAttributes =
              useColor || !projected.displayIdUniqueLength ? contentAttributes : strikeAttributes;
            /** Resolve the clicked exact row after the stored close intent, never an obsolete array index. */
            const selectCapturedRow = (after?: () => void, extend = false) => {
              const navigate = (openBodyHeight?: number) => {
                if (!activity.active || operations.getSnapshot().find) return;
                const current = controller
                  .getSnapshot()
                  .rows.findIndex((entry) => entry.commit.revisionId === row.commit.revisionId);
                if (current < 0) {
                  controller.setNotice("The clicked revision is no longer in this history view.");
                  return;
                }
                void controller
                  .select(current, openBodyHeight ?? viewportBodyHeight, { extend })
                  .then(() => {
                    if (activity.active) after?.();
                  });
              };
              if (!operations.requestSummaryClose(navigate, true)) navigate();
            };
            /**
             * Hold a plain click made while an operation opens: like a key, it chooses this row once
             * the operation has read what it acts on. Where a click chooses nothing by then, as in
             * the summary, it's dropped. Returns whether an operation is opening.
             */
            const holdClickWhileOpening = (plain: boolean) => {
              if (!operations.isAdmitting()) return false;
              if (plain)
                operations.holdInput(() => {
                  if (operations.clickChoosesTarget()) selectCapturedRow();
                });
              return true;
            };
            const isPlainClick = ({ button, modifiers }: TuiMouseEvent) =>
              button === MouseButton.LEFT && !modifiers.ctrl && !modifiers.shift;
            /**
             * Select the clicked row, and open it outside an operation visit, for clicks on row
             * cells around the revision control. Copying belongs to `RevisionIdControl`, which
             * covers its whole box and stops propagation.
             */
            const handleRevisionMouseUp = (event: TuiMouseEvent) => {
              event.stopPropagation();
              if (!activity.active || operations.getSnapshot().find || operations.isFindOpening())
                return;
              if (holdClickWhileOpening(isPlainClick(event))) return;
              if (
                event.button !== MouseButton.LEFT ||
                (operations.getSnapshot().operation === "split" && operations.getSnapshot().modal)
              )
                return;
              clearTransientNotice();
              if (event.modifiers.ctrl) {
                lastClick.current = { revisionId: null, at: 0 };
                return;
              }
              if (event.modifiers.shift) {
                if (operations.getSnapshot().visit) return;
                lastClick.current = { revisionId: null, at: 0 };
                selectCapturedRow(undefined, true);
                return;
              }
              selectCapturedRow(() => {
                if (!operations.getSnapshot().visit) void openSelected();
              });
            };
            // Only a jj-style row's first line uses these cells; its other lines paint them blank.
            const outdent = projected.metadataHeader?.outdent ?? 0;
            const sourceSelected =
              operationMark?.tags.includes("from") || Boolean(projected.rebase?.role);
            const rangeRail =
              selected && (snapshot.selectionAnchor !== null || snapshot.visualSelectionActive);
            // Without the rail only the background shows a range; a marked row still has its `✓`.
            const showsRangeByBand = rangeRail && !markColumnWidth;
            const band: HistoryRowBand = (
              inlineSummaryRevisionId !== undefined ? inlineSummaryRow : index === snapshot.selected
            )
              ? // Inside its files the highlight is on one of them.
                controller.hasHighlightedFile()
                ? "range"
                : "highlighted"
              : useColor && !showsRangeByBand && (persistentSelected || sourceSelected)
                ? "marked"
                : selected &&
                    (inlineSummaryRevisionId === undefined ||
                      snapshot.selectionAnchor !== null ||
                      snapshot.visualSelectionActive)
                  ? "range"
                  : "none";
            const rowColors = planHistoryRowColors({
              theme,
              palette: logPalette,
              graphColors,
              band,
              color: useColor,
            });
            const rowBackground = rowColors.background;
            const workingCopyBlock = isWorkingCopy
              ? { letter: rowBackground, fill: rowColors.palette.decoration }
              : undefined;
            const blockBeforeGraph = projected.graph.startsWith(JJ_WORKING_COPY_NODE)
              ? workingCopyBlock?.fill
              : undefined;
            const rolePalette = squashRole
              ? resolveOperationRolePalette(theme, squashRole, rowBackground, useColor)
              : projected.rebase?.role
                ? resolveOperationRolePalette(theme, "move", rowBackground, useColor)
                : undefined;
            const titlePalette = {
              ...resolveHistoryTitlePalette(theme, rowBackground, useColor),
              text: rowColors.text,
            };
            const idColors = resolveChangeIdColors(logPalette, rowBackground);
            const titlePrefix = planHistoryTitlePrefix(projected.titleCommit);
            /** Choose the clicked row, extend a range with Shift, or open it on a second click. */
            const handleRowMouseUp = (event: TuiMouseEvent) => {
              clearTransientNotice();
              if (
                !activity.active ||
                event.button !== MouseButton.LEFT ||
                operations.getSnapshot().find ||
                operations.isFindOpening() ||
                operation.modal?.presentation === "overlay" ||
                holdClickWhileOpening(isPlainClick(event)) ||
                (operation.operation === "split" && Boolean(operation.modal))
              )
                return;
              if (
                operations.requestSummaryClose((openBodyHeight) => {
                  const currentIndex = controller
                    .getSnapshot()
                    .rows.findIndex(
                      (current) => current.commit.revisionId === row.commit.revisionId,
                    );
                  if (currentIndex >= 0)
                    void controller.select(currentIndex, openBodyHeight ?? viewportBodyHeight);
                  else
                    controller.setNotice("The clicked revision is no longer in this history view.");
                }, true)
              ) {
                event.stopPropagation();
                return;
              }
              if (event.modifiers.ctrl) {
                lastClick.current = { revisionId: null, at: 0 };
                return;
              }
              if (event.modifiers.shift) {
                if (operations.getSnapshot().visit) return;
                lastClick.current = { revisionId: null, at: 0 };
                selectCapturedRow(undefined, true);
                return;
              }
              const now = Date.now();
              const shouldOpen =
                lastClick.current.revisionId === row.commit.revisionId &&
                lastClick.current.path === undefined &&
                now - lastClick.current.at < 400;
              selectCapturedRow(() => {
                if (shouldOpen && !operations.getSnapshot().visit) void openSelected();
              });
              lastClick.current = { at: now, revisionId: row.commit.revisionId };
            };
            /** Highlight a clicked file, select it at its mark, or open the review on a second click. */
            const handleFileMouseUp = (
              event: TuiMouseEvent,
              path: string | null,
              isOnMark: boolean,
            ) => {
              // Anything but a plain click between actions means the revision, as on its title.
              if (
                path === null ||
                !activity.active ||
                !isPlainClick(event) ||
                operations.isAdmitting() ||
                operations.getSnapshot().visit ||
                operations.getSnapshot().modal ||
                operations.getSnapshot().find ||
                operations.isFindOpening()
              )
                return handleRowMouseUp(event);
              clearTransientNotice();
              const { revisionId } = row.commit;
              if (!controller.focusFile(path)) return;
              if (isOnMark) {
                controller.toggleFile();
                lastClick.current = { revisionId: null, at: 0 };
                return;
              }
              const now = Date.now();
              const shouldOpen =
                lastClick.current.revisionId === revisionId &&
                lastClick.current.path === path &&
                now - lastClick.current.at < 400;
              lastClick.current = { at: now, revisionId, path };
              if (shouldOpen) void openSelected();
            };
            /** Paint only measured placement rows around the unchanged ordinary commit body. */
            const renderRebaseAnnotations = (
              lines: readonly RebaseCaptionLine[],
              position: string,
            ) =>
              lines.map((line, annotationIndex) => (
                <box
                  key={`${position}-${annotationIndex}`}
                  style={{
                    height: 1,
                    flexShrink: 0,
                    paddingLeft: markColumnWidth,
                    flexDirection: "row",
                  }}
                >
                  <box
                    style={{
                      width: projected.graphWidth - projected.rebase!.annotationOutdent,
                      height: 1,
                      flexShrink: 0,
                    }}
                  >
                    <HistoryGraphLine
                      text={projected.rebase!.annotationPrefix}
                      colors={betweenRows.graphColors}
                      textColor={betweenRows.graphText}
                    />
                  </box>
                  <text fg={betweenRows.text} style={{ width: projected.textWidth, height: 1 }}>
                    {line.map((run, runIndex) =>
                      run.role === "id" ? (
                        <span
                          key={runIndex}
                          fg={betweenRows.accentText}
                          attributes={TextAttributes.BOLD}
                        >
                          {run.text}
                        </span>
                      ) : (
                        <span key={runIndex} fg={betweenRows.text}>
                          {run.text}
                        </span>
                      ),
                    )}
                  </text>
                </box>
              ));
            /** Line content for the title: its generated markers and subject, or the inline summary editor. */
            const titleBlock =
              inlineSummaryRow && operation.summary?.draft ? (
                <>
                  {titlePrefix.width ? (
                    <text>
                      {titlePrefix.spans.map((span, spanIndex) => (
                        <span key={spanIndex} fg={titlePalette[span.role]}>
                          {span.text}
                        </span>
                      ))}{" "}
                    </text>
                  ) : null}
                  <HistorySummaryField
                    draft={operation.summary.draft}
                    width={Math.max(
                      1,
                      projected.titleWidth - (titlePrefix.width ? titlePrefix.width + 1 : 0),
                    )}
                    theme={theme}
                    flow={operations}
                    onFocus={menu.closeMenu}
                    visit={operation.visit}
                    attempt={operation.attempt}
                    enabled={() => summaryFieldEnabled(operation)}
                  />
                </>
              ) : (
                <text fg={rowColors.text} style={{ height: 1 }}>
                  {splitHistoryTitle(projected.titleCommit, projected.title).map(
                    (span, spanIndex) => (
                      <span
                        key={spanIndex}
                        fg={titlePalette[span.role]}
                        attributes={contentAttributes}
                      >
                        {span.text}
                      </span>
                    ),
                  )}
                </text>
              );
            /** Timeline and Hunk graph rows carry the operation label before the subject. */
            const labelBlock = projected.label ? (
              <RowLabel
                text={`${projected.label} `}
                color={rolePalette?.fg ?? rowColors.text}
                signColor={rowColors.accentText}
              />
            ) : null;
            const revisionControl = (
              <RevisionIdControl
                displayRevision={projected.displayId}
                attributes={idAttributes}
                revisionColor={idColors.unique}
                restColor={idColors.rest}
                uniqueLength={projected.displayIdUniqueLength}
                copyColor={rowColors.palette.copyAction}
                copyIcon={projected.copyIcon}
                onRevisionClick={() => {
                  if (
                    !activity.active ||
                    operations.getSnapshot().find ||
                    operations.isFindOpening()
                  )
                    return;
                  // The control reports only plain left clicks here.
                  if (holdClickWhileOpening(true)) return;
                  if (
                    operations.getSnapshot().operation === "split" &&
                    operations.getSnapshot().modal
                  )
                    return;
                  clearTransientNotice();
                  selectCapturedRow(() => {
                    if (!operations.getSnapshot().visit) void openSelected();
                  });
                }}
                primaryMouseOnly
                // Ctrl-click is intentionally inert (does not toggle marks or mutate selection)
                // in ordinary history and across operation steps; it clears double-click state only.
                onMarkClick={() => {
                  if (!activity.active || operations.isAdmitting() || operations.getSnapshot().find)
                    return;
                  lastClick.current = { revisionId: null, at: 0 };
                }}
                onShiftClick={() => {
                  if (!activity.active || operations.isAdmitting() || operations.getSnapshot().find)
                    return;
                  if (operations.getSnapshot().visit) return;
                  clearTransientNotice();
                  lastClick.current = { revisionId: null, at: 0 };
                  selectCapturedRow(undefined, true);
                }}
                onCopy={() => {
                  if (!activity.active || operations.isAdmitting() || operations.getSnapshot().find)
                    return;
                  clearTransientNotice();
                  // While an operation is open, the highlight names its target: copy only.
                  if (
                    operations.copyLeavesHighlight() ||
                    controller.getSelectedRow()?.commit.revisionId === row.commit.revisionId
                  )
                    copyRowIdentity(row);
                  else selectCapturedRow(() => copyRowIdentity(row));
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
                    // The selected tall entry scrolls inside itself; a scrolled view clips its top entry.
                    top:
                      (index === snapshot.selected ? -snapshot.entryScroll : 0) -
                      (index === viewportGeometry.top ? viewportGeometry.topClip : 0),
                    width: "100%",
                    height:
                      projected.commitHeight +
                      fileRows.length +
                      (showDayHeader ? LOG_DAY_HEADER_HEIGHT : 0),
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
                        <span fg={betweenRows.palette.timeline}>
                          {snapshot.presentation.unicode ? "○─" : "o-"}
                        </span>
                        <span fg={betweenRows.palette.separator}> </span>
                        <span fg={betweenRows.palette.dayHeading}>
                          {fitText(
                            formatHistoryDay(row.commit.authoredAt),
                            Math.max(1, terminal.width - markColumnWidth - 5),
                          )}
                        </span>
                      </text>
                      <text fg={betweenRows.palette.timeline}>
                        {snapshot.presentation.unicode ? "│" : "|"}
                      </text>
                    </box>
                  ) : null}
                  <>
                    {renderRebaseAnnotations(projected.rebase?.annotationBefore ?? [], "before")}
                    <box
                      style={{
                        height: projected.textRowCount,
                        width: "100%",
                        flexDirection: "row",
                        backgroundColor: band === "none" ? surfaceTheme.background : rowBackground,
                      }}
                      onMouseUp={handleRowMouseUp}
                    >
                      {markColumnWidth ? (
                        <box
                          style={{
                            width: LOG_FOCUS_CELLS_WIDTH,
                            height: projected.textRowCount,
                            flexShrink: 0,
                            flexDirection: "row",
                          }}
                        >
                          <box
                            style={{ width: 1, height: projected.textRowCount }}
                            onMouseUp={(event: TuiMouseEvent) => {
                              const current = operations.getSnapshot();
                              if (
                                !activity.active ||
                                current.operation !== "rebase" ||
                                !current.visit
                              )
                                return;
                              event.stopPropagation();
                              lastClick.current = { revisionId: null, at: 0 };
                            }}
                          >
                            <text fg={rowColors.accent}>
                              {operation.operation === "rebase" &&
                              operation.visit &&
                              operations.indicator(row.commit.revisionId) === "✓"
                                ? "✓"
                                : // Built-in Rebase marks its destination with the caption alone;
                                  // an extension's own Rebase keeps the `>` focus mark.
                                  operation.operation === "rebase" &&
                                    operation.visit &&
                                    !isBuiltInRebase &&
                                    index === snapshot.selected
                                  ? ">"
                                  : " "}
                            </text>
                          </box>
                          <text fg={rowColors.accent} bg={rangeRail ? undefined : blockBeforeGraph}>
                            {rangeRail ? "|" : " "}
                          </text>
                        </box>
                      ) : null}
                      {projected.graphWidth ? (
                        <box
                          style={{
                            width: projected.graphWidth - outdent,
                            height: projected.textRowCount,
                            flexDirection: "column",
                          }}
                        >
                          <HistoryGraphLine
                            text={projected.graph}
                            colors={rowColors.graphColors}
                            textColor={rowColors.graphText}
                            workingCopyBlock={workingCopyBlock}
                            conflictColor={
                              useColor &&
                              projected.metadataHeader &&
                              row.commit.hasConflict === true
                                ? titlePalette.conflict
                                : undefined
                            }
                          />
                          <HistoryGraphLine
                            text={projected.continuation}
                            colors={rowColors.graphColors}
                            textColor={rowColors.graphText}
                          />
                          {projected.textRowCount === 3 ? (
                            <HistoryGraphLine
                              text={projected.convergence}
                              colors={rowColors.graphColors}
                              textColor={rowColors.graphText}
                            />
                          ) : null}
                        </box>
                      ) : null}
                      <box
                        style={{
                          width: projected.textWidth + outdent,
                          height: projected.textRowCount,
                          flexDirection: "column",
                        }}
                      >
                        {projected.metadataHeader ? (
                          <JjMetadataRow
                            projected={projected}
                            palette={rowColors.palette}
                            roleColor={rolePalette?.fg ?? rowColors.text}
                            signColor={rowColors.accentText}
                            conflictColor={titlePalette.conflict}
                            attributes={contentAttributes}
                            mutedRefs={
                              operationMark?.muted ? rowColors.muted : rowColors.palette.decoration
                            }
                            revisionControl={revisionControl}
                            onIdentityMouseUp={handleRevisionMouseUp}
                            onBookmarkMouseUp={handleRevisionMouseUp}
                            title={titleBlock}
                          />
                        ) : (
                          <>
                            <box
                              style={{
                                width: projected.textWidth,
                                height: 1,
                                flexDirection: "row",
                              }}
                            >
                              <box
                                style={{
                                  width: projected.leftWidth,
                                  height: 1,
                                  flexDirection: "row",
                                }}
                              >
                                {labelBlock}
                                {titleBlock}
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
                                {revisionControl}
                              </box>
                            </box>
                            <box
                              style={{
                                width: projected.textWidth,
                                height: 1,
                                flexDirection: "row",
                              }}
                            >
                              <box style={{ width: projected.metadataWidth, height: 1 }}>
                                <CommitMetadataText
                                  author={projected.author}
                                  attributes={contentAttributes}
                                  relativeTime={projected.relativeTime}
                                  authorColor={rowColors.palette.author}
                                  separatorColor={rowColors.palette.separator}
                                  relativeTimeColor={rowColors.palette.relativeTime}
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
                                  fg={rowColors.palette.decoration}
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
                                  // Line 2 never draws `⧉`: a click here chooses the row.
                                  onMouseUp={handleRevisionMouseUp}
                                >
                                  <text
                                    fg={rowColors.palette.decoration}
                                    attributes={contentAttributes}
                                  >
                                    {projected.secondary}
                                  </text>
                                </box>
                              ) : null}
                            </box>
                            {projected.textRowCount === 3 ? (
                              <text
                                style={{ width: projected.textWidth, height: 1 }}
                                fg={
                                  operationMark?.muted
                                    ? rowColors.muted
                                    : rowColors.palette.decoration
                                }
                                attributes={
                                  projected.refLine ? contentAttributes : TextAttributes.NONE
                                }
                              >
                                {projected.refLine || " "}
                              </text>
                            ) : null}
                          </>
                        )}
                      </box>
                    </box>
                    {fileRows.length ? (
                      <ChangedFilesList
                        rows={fileRows}
                        lanes={
                          <HistoryGraphLine
                            text={projected.lanesBelow}
                            colors={betweenRows.graphColors}
                            textColor={betweenRows.graphText}
                          />
                        }
                        graphWidth={projected.graphWidth}
                        textWidth={projected.textWidth}
                        paddingLeft={markColumnWidth}
                        theme={theme}
                        color={useColor}
                        highlight={highlightedFile}
                        colors={{
                          text: betweenRows.text,
                          sign: betweenRows.accentText,
                          muted: readableTheme.muted,
                          conflict: resolveHistoryTitlePalette(theme, undefined, useColor).conflict,
                        }}
                        onFileMouseUp={handleFileMouseUp}
                      />
                    ) : null}
                    {/* Cutoff markers are not revisions: they carry no checkbox and continue the
                      graph lanes, which start after the mark cells when those are drawn. */}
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
                          colors={betweenRows.graphColors}
                          textColor={betweenRows.graphText}
                        />
                      ))}
                      {projected.cutoffs.map((line, cut) => (
                        <HistoryGraphLine
                          key={cut}
                          text={line}
                          colors={betweenRows.graphColors}
                          textColor={betweenRows.graphText}
                        />
                      ))}
                      {projected.cutoffConvergence ? (
                        <HistoryGraphLine
                          text={projected.cutoffConvergence}
                          colors={betweenRows.graphColors}
                          textColor={betweenRows.graphText}
                        />
                      ) : null}
                    </box>
                    {renderRebaseAnnotations(projected.rebase?.annotationAfter ?? [], "after")}
                  </>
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
            <text key={index} fg={readableTheme.muted}>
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
            <text key={index} fg={readableTheme.muted}>
              {line}
            </text>
          ))}
        </box>
      ) : null}
      {minimal ? contextBlock : null}
      {operationDocked ? operation.modal!.render(operationFrame()) : null}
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
            height: selectionStatusLines.length + 1,
            paddingLeft: 1,
            paddingRight: 1,
            flexDirection: "column",
          }}
        >
          {selectionStatusLines.map((line, index) => (
            <text key={index} fg={readableTheme.muted} style={{ height: 1 }}>
              {line}
            </text>
          ))}
          <DialogActionRow
            actions={selectionFooter.actions}
            theme={readableTheme}
            primaryMouseOnly
            compact
          />
        </box>
      ) : (
        <StatusLine
          badge={null}
          promptCovered={showHelp}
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
          theme={readableThemeOn(theme, theme.panelAlt)}
          backgroundColor={surfaceTheme.panelAlt}
          onCloseMenu={menu.closeMenu}
          onItemClick={(id) => {
            menu.closeMenu();
            if (operations.isAdmitting()) return;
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
      {/* A hidden menu row shows over the first row while a menu is open, so the list stays put. */}
      {!chrome.hasMenuRow && menu.activeMenuId ? (
        <box
          style={{ position: "absolute", top: 0, left: 0, width: "100%", height: 1, zIndex: 40 }}
        >
          {renderMenuBar(theme)}
        </box>
      ) : null}
      {menu.activeMenuId && activeMenuSpec ? (
        <MenuDropdown
          activeMenuId={menu.activeMenuId}
          activeMenuEntries={menu.activeMenuEntries}
          activeMenuItemIndex={menu.activeMenuItemIndex}
          focusRequest={menu.menuFocusRequest}
          activeMenuSpec={activeMenuSpec}
          activeMenuWidth={menu.activeMenuWidth}
          terminalHeight={terminal.height}
          terminalWidth={terminal.width}
          theme={chromeTheme}
          onHoverItem={menu.setActiveMenuItemIndex}
          onSelectItem={(entry: Extract<MenuEntry, { kind: "item" }>) => {
            if (!entry.disabled && !operations.isAdmitting()) entry.action();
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
