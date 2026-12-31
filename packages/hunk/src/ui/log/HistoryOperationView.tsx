/** Draw the retained source/destination docks and shared mutation confirmation/result slot. */
import { TextAttributes } from "@opentui/core";
import { RebaseInlineView } from "./RebaseInlineView";
import { RevisionIdControl } from "../components/RevisionIdControl";
import type { ExtensionVcsHistoryCommit } from "../../extension-api/types";
import { formatHistoryRevisionId } from "./formatting";
import { revisionIdentityCopy } from "./historyCopyNotice";
import {
  resolveChangeIdColors,
  resolveHistoryErrorColor,
  resolveInteractiveLogPalette,
  readableThemeOn,
} from "./colorPolicy";
import { HistoryDestinationSearchPanel } from "./HistoryDestinationSearchPanel";
import { chosenDestination, isHistoryRecoveryOperation } from "./historyOperationTypes";
import type { HistoryOperationSnapshot, HistoryOperationViewFlow } from "./historyOperationTypes";
import { hidesHistoryFiles } from "./commands";
import { MINIMUM_BODY_ROWS } from "./changedFileRows";
import { historyShowsDestination, type HistoryMutationModalFrame } from "./mutationFlow";
import {
  ConfirmDialog,
  DialogActionRow,
  confirmDialogHeight,
  type ConfirmDialogAction,
} from "../components/chrome/ConfirmDialog";
import { fitText, measureTextWidth, wrapText } from "../lib/text";
import { resolveModalGeometry } from "../lib/modalGeometry";
import { layoutDialogActionRows } from "../lib/dialogActions";
import { sanitizeTerminalLine, sanitizeTerminalText } from "../../lib/terminalText";
import {
  abandonConsequenceLines,
  mutationConfirmationLines,
  mutationResultLines,
  mutationOutcomeLines,
  squashOutcomePresentation,
  HISTORY_REFRESH_FAILURE,
  mutationSafeLines,
  HISTORY_BUSY_NOTICE,
  splitOutcomeLines,
} from "./mutationPresentation";
import { HISTORY_NO_DESCRIPTION } from "../history/title";
import { questionLineRoles, questionRuns, type QuestionRoles } from "./questionStyle";

/** Reflow a factual notice and optional dismissal without adding operation chrome. */
export function historyResultNoticeLayout(text: string, terminalWidth: number) {
  const width = Math.max(1, terminalWidth - 2);
  const lines = wrapText(text, width);
  const inline = measureTextWidth(lines.at(-1) ?? "") + measureTextWidth(" · Esc Dismiss") <= width;
  return { lines, inline, rows: lines.length + (inline ? 0 : 1) };
}

/** Draw success while ordinary history keeps ownership of navigation and review. */
export function HistoryResultNotice({
  text,
  frame,
  dismiss,
}: {
  text: string;
  frame: HistoryMutationModalFrame;
  dismiss: () => void;
}) {
  const theme = readableThemeOn(frame.theme, frame.theme.panel);
  const layout = historyResultNoticeLayout(text, frame.terminalWidth);
  return (
    <box
      style={{
        width: frame.terminalWidth,
        height: layout.rows,
        paddingLeft: 1,
        paddingRight: 1,
        flexDirection: "column",
        backgroundColor: theme.panel,
      }}
    >
      {layout.lines.map((line, index) => (
        <box key={index} style={{ height: 1, flexDirection: "row", flexShrink: 0 }}>
          <text fg={theme.text} style={{ flexShrink: 0 }}>
            {line}
          </text>
          {layout.inline && index === layout.lines.length - 1 ? (
            <>
              <text fg={theme.muted} style={{ flexShrink: 0 }}>
                {" "}
                ·{" "}
              </text>
              <box style={{ width: measureTextWidth("Esc Dismiss"), height: 1, flexShrink: 0 }}>
                <DialogActionRow
                  actions={[{ id: "dismiss", keyLabel: "Esc", label: "Dismiss", run: dismiss }]}
                  theme={theme}
                  primaryMouseOnly
                  compact
                />
              </box>
            </>
          ) : null}
        </box>
      ))}
      {layout.inline ? null : (
        <DialogActionRow
          actions={[{ id: "dismiss", keyLabel: "Esc", label: "Dismiss", run: dismiss }]}
          theme={theme}
          primaryMouseOnly
          compact
        />
      )}
    </box>
  );
}

/** Use one visibility rule for the rendered Apply affordance and its keyboard route. */
export function historyOperationTooSmall(
  frame: HistoryMutationModalFrame,
  hasToggles: boolean,
  details = false,
) {
  return (
    frame.terminalWidth < (details ? 24 : hasToggles ? 33 : 32) ||
    frame.terminalHeight < (details ? 12 : hasToggles ? 13 : 12)
  );
}
/** Withhold execution when the compact graph dock cannot retain targets and actions. */
export function squashDockTooSmall(frame: HistoryMutationModalFrame) {
  return frame.terminalWidth < 28 || frame.terminalHeight < 14;
}

/** Fit dock messages above their actions, scrolling them once they would crowd out history. */
function dockBody(
  all: readonly string[],
  scroll: number,
  frame: HistoryMutationModalFrame,
  chromeRows: number,
  scrollHint = "PgUp/PgDn",
  /** The most rows the messages may take, when something in history needs its own. */
  maximumRows = Number.POSITIVE_INFINITY,
) {
  // Leave room for existing chrome and one complete focused history card.
  const budget = Math.max(
    1,
    Math.min(maximumRows, frame.terminalHeight - 8 - chromeRows - (frame.historyHeaderRows ?? 0)),
  );
  const overflow = all.length > budget;
  const bodyRows = overflow ? Math.max(1, budget - 1) : all.length;
  const maxScroll = Math.max(0, all.length - bodyRows);
  const top = Math.min(Math.max(0, scroll), maxScroll);
  const lines = all.slice(top, top + bodyRows);
  if (overflow)
    lines.push(
      fitText(
        `${scrollHint} · ${top + 1}–${Math.min(all.length, top + bodyRows)}/${all.length}`,
        Math.max(1, frame.terminalWidth - 2),
        "…",
      ),
    );
  return { lines, overflow, bodyRows, maxScroll, top };
}

/**
 * Wrap a question into the lines the footer both draws and styles. It is sanitized whole, so a
 * control sequence cannot survive in halves across its lines.
 */
function wrapQuestion(headline: string, width: number) {
  return mutationSafeLines([sanitizeTerminalText(headline)])
    .filter(Boolean)
    .flatMap((line) => wrapText(line, width));
}

/** Ask about the captured revision by change id and title, worded as Undo names a commit. */
function abandonQuestion(source: ExtensionVcsHistoryCommit) {
  const verb = "Abandon ";
  const title = source.subject === HISTORY_NO_DESCRIPTION ? source.subject : `"${source.subject}"`;
  return {
    headline: `${verb}${source.displayId} ${title}?`,
    changeIds: source.displayIdUniqueLength
      ? [
          {
            start: verb.length,
            length: source.displayId.length,
            uniqueLength: source.displayIdUniqueLength,
          },
        ]
      : [],
  };
}

/**
 * Lay out Undo and Redo's footer: `Preparing…` while Hunk reads the repository, the question once
 * it is ready (JJ's operation named by change id, then JJ's warnings, then the key line), and
 * problems after a run. A clean run takes no rows. Below the confirmation minimum the question's
 * lines give way to `Resize to continue.` and only Esc stays. While preparing or asking, the busy
 * refusal takes one plain line above the keys, since the dock hides the status line that would
 * show it; other notices wait for the status line to return.
 */
export function recoveryDockLayout(
  flow: HistoryOperationViewFlow,
  frame: HistoryMutationModalFrame,
) {
  const s = flow.getSnapshot();
  const width = Math.max(1, frame.terminalWidth - 2);
  const attention = s.phase === "result";
  const preparing = s.phase === "preparing";
  const asking = s.phase === "confirmation" && s.prepared?.request.kind === s.operation;
  const tooSmall = asking && historyOperationTooSmall(frame, false);
  const label = s.operation === "redo" ? "Redo" : "Undo";
  const cancel: ConfirmDialogAction = {
    id: "cancel",
    keyLabel: "Esc",
    label: "Cancel",
    run: () => void flow.cancelVisit(s.visit!, s.attempt),
  };
  const actions: ConfirmDialogAction[] = attention
    ? [
        ...(s.refreshFailed
          ? [
              {
                id: "retry",
                keyLabel: "r",
                label: "Retry refresh",
                run: () => void flow.retryRefresh(s.attempt),
              },
            ]
          : []),
        { id: "close", keyLabel: "Esc", label: "Close", run: () => flow.closeResult(s.attempt) },
      ]
    : preparing
      ? [cancel]
      : asking
        ? [
            ...(tooSmall
              ? []
              : [
                  {
                    id: s.operation,
                    keyLabel: "Enter",
                    label,
                    run: () => {
                      // A resize can precede React's next paint and leave an old mouse target mounted.
                      if (!historyOperationTooSmall(frame, false)) flow.apply(s.visit!, s.attempt);
                    },
                  },
                ]),
            cancel,
          ]
        : [];
  const diagnostics = [
    s.reason,
    s.providerText,
    ...(s.refreshFailed && !s.reason && !s.providerText ? ["History couldn’t be refreshed."] : []),
  ];
  const question = asking && !tooSmall ? s.prepared!.projection : null;
  const messages = attention
    ? mutationOutcomeLines(s.result, diagnostics)
    : preparing
      ? ["Preparing…"]
      : asking
        ? tooSmall
          ? ["Resize to continue."]
          : s.prepared!.projection.warnings
        : [];
  const wrapMessages = (texts: readonly string[]) =>
    texts.filter(Boolean).flatMap((line) => wrapText(line, width));
  const headlineLines = question ? wrapQuestion(question.headline, width) : [];
  const all = [
    ...headlineLines,
    ...wrapMessages(attention ? messages : mutationSafeLines(messages)),
  ];
  const actionRows = layoutDialogActionRows(actions, width, 0);
  // A clean run takes no rows, and a result already words its own problems.
  const busy = (preparing || asking) && flow.getNotice() === HISTORY_BUSY_NOTICE;
  const body = dockBody(all, s.scroll, frame, actionRows.length + (busy ? 1 : 0));
  const lines = busy ? [...body.lines, fitText(HISTORY_BUSY_NOTICE, width, "…")] : body.lines;
  // The headline leads the messages, so its lines are the first ones.
  const questionRoles = question
    ? questionLineRoles(question, headlineLines).slice(body.top, body.top + body.bodyRows)
    : [];
  return {
    ...body,
    lines,
    actions,
    actionRows,
    rows: lines.length + actionRows.length,
    /** How many leading lines are the question, which sit on the band; a scroll hint never does. */
    questionRows: asking && !tooSmall ? body.lines.length - (body.overflow ? 1 : 0) : 0,
    questionRoles,
    tooSmall,
    destinationHint: null,
    inlineHint: false,
  };
}

/**
 * Count the rows a Split's dock may take without closing the file list it's about. Null: no list
 * stands beside this dock.
 */
function rowsBesideFileList(s: HistoryOperationSnapshot, frame: HistoryMutationModalFrame) {
  if (!s.splitFiles || hidesHistoryFiles(s) || frame.historyBodyRows === undefined) return null;
  return frame.historyBodyRows - MINIMUM_BODY_ROWS;
}
/** Tell whether a Split by files has too little room for its list, one message and the keys. */
function splitFilesTooSmall(s: HistoryOperationSnapshot, frame: HistoryMutationModalFrame) {
  const rows = rowsBesideFileList(s, frame);
  // Three rows: a message line, how to scroll the rest, and the keys.
  return s.phase === "confirmation" && rows !== null && rows < 3;
}

/** Keep captured Abandon/Split targets and current diagnostics beside history. */
export function abandonDockLayout(
  flow: HistoryOperationViewFlow,
  frame: HistoryMutationModalFrame,
) {
  const s = flow.getSnapshot();
  const width = Math.max(1, frame.terminalWidth - 2);
  const split = s.operation === "split";
  const result = s.phase === "result";
  const actual = result && s.result?.kind === "ran";
  const tooSmall = historyOperationTooSmall(frame, false, actual) || splitFilesTooSmall(s, frame);
  const ready =
    !tooSmall &&
    s.phase === "confirmation" &&
    s.prepared?.request.kind === (split ? "split" : "abandon") &&
    (split || (flow.abandonTargetReady?.() ?? true));
  const question = ready && !split && s.sources[0] ? abandonQuestion(s.sources[0]) : null;
  const close = () =>
    result ? flow.closeResult(s.attempt) : void flow.cancelVisit(s.visit!, s.attempt);
  const review = () => {
    flow.closeResult(s.attempt);
    frame.reviewMarks?.();
  };
  const offered: ConfirmDialogAction[] =
    s.phase === "applying"
      ? s.reason === "Interrupting action…"
        ? []
        : [
            {
              id: "interrupt",
              keyLabel: "Ctrl+C",
              label: "Interrupt",
              run: () => void flow.cancelVisit(s.visit!, s.attempt),
            },
          ]
      : [
          ...(ready
            ? [
                {
                  id: split ? "split" : "abandon",
                  keyLabel: "Enter",
                  label: split ? "Split" : "Abandon",
                  run: () => {
                    // A resize can precede React's next paint and leave an old mouse target mounted.
                    if (!historyOperationTooSmall(frame, false) && !splitFilesTooSmall(s, frame))
                      flow.apply(s.visit!, s.attempt);
                  },
                },
              ]
            : []),
          ...(result && s.refreshFailed && !tooSmall
            ? [
                {
                  id: "retry",
                  keyLabel: "r",
                  label: "Retry refresh",
                  run: () => void flow.retryRefresh(s.attempt),
                },
              ]
            : []),
          ...(s.reviewUnresolved && !tooSmall
            ? [{ id: "review", keyLabel: "r", label: "Review unresolved", run: review }]
            : []),
          {
            id: "cancel",
            keyLabel: "Esc",
            label: result && s.result ? "Close" : "Cancel",
            run: close,
          },
        ];
  const messages =
    tooSmall && s.phase !== "applying"
      ? ["Resize to continue."]
      : s.phase === "applying"
        ? [s.reason || "Running action…"]
        : s.phase === "preparing"
          ? [s.reason || (s.checkingVisible ? (split ? "Checking split…" : "Preparing…") : "")]
          : ready
            ? split
              ? [
                  s.reason,
                  ...mutationConfirmationLines(
                    s.prepared!,
                    false,
                    undefined,
                    s.splitFiles?.sentence,
                  ),
                ]
              : [...abandonConsequenceLines(s.prepared!), s.reason]
            : result && s.result
              ? split
                ? splitOutcomeLines(
                    s.result,
                    [
                      s.reason,
                      s.providerText,
                      s.selectionNotice ?? "",
                      ...(s.prepared?.projection.warnings.filter((warning) =>
                        /has a conflict|visible revision/.test(warning),
                      ) ?? []),
                    ],
                    s.refreshFailed && Boolean(s.providerText),
                  )
                : [
                    ...(s.result.kind === "ran"
                      ? mutationOutcomeLines(s.result, [s.reason, s.providerText], s.operation).map(
                          (line, index) =>
                            index === 0 && s.refreshFailed && !s.reason
                              ? `${line} History couldn’t be refreshed.`
                              : line,
                        )
                      : mutationOutcomeLines(s.result, [s.reason, s.providerText], s.operation)),
                  ]
              : split
                ? [s.reason, s.providerText]
                : [s.reason];
  const headlineLines = question ? wrapQuestion(question.headline, width) : [];
  const all = [
    ...headlineLines,
    ...mutationSafeLines(messages)
      .filter(Boolean)
      .flatMap((line) => wrapText(line, width)),
  ];
  // Another width wraps the lines anew, and the old position would skip some: start at the top.
  const scroll = (s.scrollWidth ?? frame.terminalWidth) === frame.terminalWidth ? s.scroll : 0;
  const offeredRows = layoutDialogActionRows(offered, width, 0).length;
  const besideList = rowsBesideFileList(s, frame);
  const body = dockBody(
    all,
    scroll,
    frame,
    offeredRows,
    undefined,
    besideList === null ? undefined : besideList - offeredRows,
  );
  // What else goes, or what changed, can sit below the edge of a very small window. Enter waits
  // until it has been scrolled into view.
  const hasUnreadNotice = all.length > headlineLines.length && body.top < body.maxScroll;
  const actions = hasUnreadNotice ? offered.filter((action) => action.id !== "abandon") : offered;
  const actionRows = layoutDialogActionRows(actions, width, 0);
  return {
    ...body,
    actions,
    actionRows,
    rows: body.lines.length + actionRows.length,
    questionRows: question ? body.bodyRows : 0,
    questionRoles: question
      ? questionLineRoles(question, headlineLines).slice(body.top, body.top + body.bodyRows)
      : [],
    tooSmall,
    destinationHint: null,
    inlineHint: false,
  };
}

/** Keep Squash actions fixed while contextual messages scroll beside the graph. */
export function squashDockLayout(flow: HistoryOperationViewFlow, frame: HistoryMutationModalFrame) {
  const s = flow.getSnapshot();
  const width = Math.max(1, frame.terminalWidth - 2);
  const result = s.phase === "result";
  const tooSmall = result
    ? historyOperationTooSmall(frame, false, true)
    : squashDockTooSmall(frame);
  const close = () =>
    result ? flow.closeResult(s.attempt) : void flow.cancelVisit(s.visit!, s.attempt);
  const ready = !result && !tooSmall && flow.squashDestinationReady();
  const sourceCount =
    ready && s.prepared?.request.kind === "squash" ? s.prepared.request.sources.length : 0;
  const readySummary = sourceCount
    ? `${sourceCount} revision${sourceCount === 1 ? "" : "s"} will be squashed.`
    : null;
  const actions: ConfirmDialogAction[] = [
    ...(ready
      ? [
          {
            id: "squash",
            keyLabel: "Enter",
            label: "Squash",
            run: () => flow.previewDestination(s.visit!, s.attempt),
          },
        ]
      : []),
    ...(result && s.refreshFailed && !tooSmall
      ? [
          {
            id: "retry",
            keyLabel: "r",
            label: "Retry refresh",
            run: () => {
              void flow.retryRefresh(s.attempt);
            },
          },
        ]
      : []),
    { id: "cancel", keyLabel: "Esc", label: result ? "Close" : "Cancel", run: close },
  ];
  const actionRows = layoutDialogActionRows(actions, width, 0);
  const destinationHint = !result && !tooSmall ? "↑↓ Destination" : null;
  const inlineHint = Boolean(
    destinationHint &&
    actionRows.length === 1 &&
    measureTextWidth(destinationHint) +
      3 +
      actions.reduce((n, action) => n + measureTextWidth(`${action.keyLabel} ${action.label}`), 0) +
      Math.max(0, actions.length - 1) * 3 <=
      width,
  );
  const baseRows = (result ? 2 : 0) + actionRows.length + (destinationHint && !inlineHint ? 1 : 0);
  const refusal = flow.destinationRefusal(frame.highlighted);
  const outcome = result
    ? squashOutcomePresentation(
        s.result,
        [s.reason, s.providerText],
        s.refreshFailed ? s.reason || s.providerText || HISTORY_REFRESH_FAILURE : null,
        Boolean(s.reason),
      )
    : null;
  const messages = tooSmall
    ? ["Resize the terminal to continue."]
    : [
        ...(result
          ? outcome!.lines
          : s.phase === "preparing"
            ? s.checkingVisible
              ? ["Checking squash…"]
              : []
            : s.reason
              ? [s.reason]
              : refusal
                ? [refusal]
                : []),
        ...(readySummary ? [readySummary] : []),
        ...(!result && s.phase !== "preparing"
          ? (s.prepared?.projection.warnings ?? []).map((warning) => `Warning: ${warning}`)
          : []),
        ...(!result && s.phase !== "preparing"
          ? (s.prepared?.projection.notes ?? []).filter(
              (note) =>
                !/^The source revisions? (?:is|are) removed\.$/.test(note) &&
                !/^\d+ other revisions? will be rebased\.$/.test(note),
            )
          : []),
        ...(!result && s.providerText && s.providerText !== s.reason ? [s.providerText] : []),
        ...(!result && s.refreshFailed ? [HISTORY_REFRESH_FAILURE] : []),
      ];
  const all = mutationSafeLines(messages).flatMap((line) => wrapText(line, width));
  const fitBody = (rows: number) =>
    dockBody(all, s.scroll, frame, rows, width >= 38 ? "PgUp/PgDn Messages" : "PgUp/PgDn");
  // While the wheel has scrolled history, one row above the dock lines is reserved for the Into
  // pin of a chosen target, so the dock keeps its height as it leaves or re-enters the view. A
  // target taller than history keeps it reserved from the start: scrolling inside it passes
  // through "not scrolled" on the way.
  // The row only narrows the message budget: readiness here depends on the terminal size alone.
  const chosenInto = !result && !tooSmall ? chosenDestination(flow, frame.highlighted) : null;
  const tallInto =
    chosenInto !== null &&
    frame.historyEntryRows !== undefined &&
    frame.historyBodyRows !== undefined &&
    frame.historyEntryRows >
      frame.historyBodyRows - fitBody(baseRows + 1).lines.length - baseRows - 1;
  const intoCandidate = frame.historyDetached || tallInto ? chosenInto : null;
  const chromeRows = baseRows + (intoCandidate ? 1 : 0);
  const body = fitBody(chromeRows);
  return {
    errorPrefix: !tooSmall && Boolean(outcome?.errorPrefix),
    ...body,
    actions,
    actionRows,
    rows: body.lines.length + chromeRows,
    intoReserved: Boolean(intoCandidate),
    /** The chosen Into target while it is out of view; read at paint time, after rows settle. */
    get intoPin() {
      return intoCandidate &&
        !historyShowsDestination(
          frame,
          intoCandidate.revisionId,
          body.lines.length + chromeRows,
          false,
        )
        ? intoCandidate
        : null;
    },
    destinationHint,
    inlineHint,
    tooSmall,
  };
}

/**
 * Fit Squash's Into pin in one row: the whole ID always shows, so a narrow window first drops the
 * subject and then shortens the label.
 */
export function squashIntoPinText(
  width: number,
  pin: Pick<ExtensionVcsHistoryCommit, "displayId" | "subject">,
) {
  const id = formatHistoryRevisionId(pin.displayId);
  const idWidth = measureTextWidth(`${id} ⧉`);
  const full = "Into (not in view): ";
  const label = measureTextWidth(full) + idWidth <= width ? full : "Into: ";
  const subjectWidth = width - measureTextWidth(label) - idWidth - measureTextWidth(" · ");
  const text = sanitizeTerminalLine(pin.subject);
  // Fewer cells than this can't tell one subject from another.
  const subject = text && subjectWidth >= 4 ? ` · ${fitText(text, subjectWidth, "…")}` : "";
  return { label, id, subject };
}

/**
 * Paint Squash's Into target pin, `Into (not in view): <id> ⧉ · <subject>`, or keep its reserved
 * row blank while the target is in view. Its copy acts only on the target the dock still pins.
 */
function SquashIntoPin({
  flow,
  frame,
  pin,
  width,
}: {
  flow: HistoryOperationViewFlow;
  frame: HistoryMutationModalFrame;
  pin: ExtensionVcsHistoryCommit | null;
  width: number;
}) {
  if (!pin) return <box style={{ height: 1, flexShrink: 0 }} />;
  const theme = readableThemeOn(frame.theme, frame.theme.panel);
  const s = flow.getSnapshot();
  const { label, id, subject } = squashIntoPinText(width, pin);
  return (
    <box style={{ height: 1, flexShrink: 0, flexDirection: "row" }}>
      <text fg={theme.muted} style={{ height: 1, flexShrink: 0 }}>
        {label}
      </text>
      <box style={{ height: 1, flexShrink: 0 }}>
        <RevisionIdControl
          displayRevision={id}
          revisionColor={theme.text}
          copyColor={theme.muted}
          primaryMouseOnly
          onCopy={() => {
            const current = flow.getSnapshot();
            if (
              current.visit === s.visit &&
              current.attempt === s.attempt &&
              squashDockLayout(flow, frame).intoPin?.revisionId === pin.revisionId
            ) {
              const copy = revisionIdentityCopy(pin);
              frame.copyRevision?.(copy.text, copy.shownId);
            }
          }}
        />
      </box>
      {subject ? (
        <text fg={theme.text} style={{ height: 1, flexShrink: 1 }}>
          {subject}
        </text>
      ) : null}
    </box>
  );
}

/** Keep destination header/actions in one row where they fit and reflow them at narrow widths. */
export function destinationLayout(
  flow: HistoryOperationViewFlow,
  frame: HistoryMutationModalFrame,
) {
  const s = flow.getSnapshot();
  const width = Math.max(1, frame.terminalWidth - 2);
  const title = fitText(`Choose ${s.operation} destination`, width, "…");
  const refusal = flow.destinationRefusal(flow.destinationCandidate(frame.highlighted));
  const matchingRebase = Boolean(flow.hasBuiltInRebasePresentation?.());
  let tooSmall =
    matchingRebase &&
    (frame.terminalWidth < 33 || frame.terminalHeight - (frame.historyHeaderRows ?? 0) < 9);
  const hasDetails = Boolean(s.providerText || (matchingRebase && s.reason));
  let actions: ConfirmDialogAction[] = [
    ...(!refusal && !tooSmall
      ? [
          {
            id: "preview",
            keyLabel: "Enter",
            label: "Preview",
            run: () => flow.previewDestination(s.visit!, s.attempt),
          },
        ]
      : []),
    ...(flow.canFindDestination() && !tooSmall
      ? [
          {
            id: "find",
            keyLabel: "F",
            label: "Find",
            run: () => flow.openDestinationSearch(s.visit!, s.attempt),
          },
        ]
      : []),
    {
      id: "cancel",
      keyLabel: "Esc",
      label: s.focus === 1 && hasDetails ? "[Cancel]" : "Cancel",
      run: () => {
        void flow.cancelVisit(s.visit!, s.attempt);
      },
    },
    ...(hasDetails && !tooSmall
      ? [
          {
            id: "details",
            keyLabel: "",
            label: s.focus === 2 ? "[Details]" : "Details",
            run: () => flow.updateView({ details: true, scroll: 0 }, s),
          },
        ]
      : []),
  ];
  const actionWidth =
    actions.reduce(
      (n, action) => n + measureTextWidth(`${action.keyLabel} ${action.label}`) + 2,
      0,
    ) +
    (actions.length - 1) * 3;
  const split = measureTextWidth(title) + actionWidth + 1 > width;
  let actionRows = layoutDialogActionRows(actions, width);
  const placements: ConfirmDialogAction[] = (
    [
      ["onto", "o", "Onto"],
      ["after", "A", "After"],
      ["before", "B", "Before"],
    ] as const
  ).map(([placement, keyLabel, label]) => ({
    id: placement,
    keyLabel,
    label: s.placement === placement ? `[${label}]` : label,
    run: () => flow.choosePlacement(s.visit!, placement, s.attempt),
  }));
  let placementRows = tooSmall ? [] : layoutDialogActionRows(placements, width);
  const candidate = flow.destinationCandidate(frame.highlighted);
  const chosen = chosenDestination(flow, candidate);
  const availableContextRows = () =>
    Math.max(
      1,
      frame.terminalHeight -
        (frame.historyHeaderRows ?? 0) -
        8 -
        placementRows.length -
        actionRows.length,
    );
  // The pin's lines are reserved once the wheel scrolls (or Find chooses), and painted only while
  // the destination is out of view, so this dock keeps one height while the view is scrolled.
  // Only a chosen destination is pinned.
  const pinnedLines =
    matchingRebase && (frame.historyDetached || s.foundDestination) && chosen
      ? [
          fitText(
            `Destination (not in view): ${sanitizeTerminalLine(chosen.displayId)} · ${sanitizeTerminalLine(chosen.subject)}`,
            width,
            "…",
          ),
          ...wrapText(
            `<< ${s.placement} >> rebase revisions ${s.sources.map((source) => source.displayId).join(" ")} ${s.placement} ${chosen.displayId}`,
            width,
          ),
        ]
      : [];
  const requiredContextLines = [...pinnedLines, ...wrapText(refusal ?? "", width).filter(Boolean)];
  // Keep the exact target complete; a diagnostic excerpt must never replace them.
  if (matchingRebase && !tooSmall && requiredContextLines.length > availableContextRows()) {
    tooSmall = true;
    actions = actions.filter((action) => action.id === "cancel");
    actionRows = layoutDialogActionRows(actions, width);
    placementRows = [];
  }
  const allContextLines = !matchingRebase
    ? []
    : tooSmall
      ? wrapText("Enlarge terminal to preview.", width)
      : [...requiredContextLines, ...(!refusal ? wrapText(s.reason, width).filter(Boolean) : [])];
  // Retain the complete native reason in Details while keeping pointer actions on screen.
  const contextBudget = availableContextRows();
  const contextOverflow = !tooSmall && allContextLines.length > contextBudget;
  let contextLines = contextOverflow
    ? requiredContextLines.length === contextBudget
      ? requiredContextLines
      : [
          ...allContextLines.slice(0, contextBudget - 1),
          fitText("More… Details shows the full message.", width, "…"),
        ]
    : allContextLines;
  const compactRows = Math.max(
    tooSmall ? 2 : 4,
    contextLines.length + placementRows.length + actionRows.length,
  );
  if (
    pinnedLines.length &&
    contextLines[0] === pinnedLines[0] &&
    historyShowsDestination(frame, chosen!.revisionId, compactRows, Boolean(s.foundDestination))
  )
    contextLines = [...pinnedLines.map(() => ""), ...contextLines.slice(pinnedLines.length)];
  return {
    title,
    matchingRebase,
    tooSmall,
    contextLines,
    contextOverflow,
    actions,
    actionRows,
    placementRows,
    split,
    actionWidth,
    rows: matchingRebase
      ? compactRows
      : 3 +
        (s.operation === "rebase" ? placementRows.length + 1 : 0) +
        (split ? actionRows.length : 0),
  };
}
/** Plan the same provider body bounds for visible rows, scroll cues, mouse and keyboard. */
export function planHistoryOperationOverlay(
  flow: HistoryOperationViewFlow,
  frame: HistoryMutationModalFrame,
) {
  const s = flow.getSnapshot();
  const detailsAllowed =
    s.operation !== "squash" &&
    s.operation !== "abandon" &&
    !["squash", "abandon"].includes(s.prepared?.request.kind ?? s.request?.kind ?? "");
  const confirming =
    s.prepared &&
    (s.phase === "confirmation" || (s.operation === "squash" && s.phase === "destination"));
  const modalWidth = Math.min(88, Math.max(1, frame.terminalWidth - 4));
  const innerWidth = Math.max(1, modalWidth - 4);
  const busy = s.phase === "preparing" || s.phase === "applying";
  const toggles = confirming ? flow.confirmationToggles() : [];
  const toggleActions: ConfirmDialogAction[] = s.details
    ? []
    : toggles.map((toggle) => ({
        id: toggle.id,
        keyLabel: toggle.key,
        label: `${toggle.shortLabel}: ${toggle.isOn(s.prepared!.request) ? "on" : "off"}`,
        run: () => {
          void flow.toggleConfirmation(toggle.id, s.visit!, s.attempt);
        },
      }));
  const toggleRows = layoutDialogActionRows(toggleActions, innerWidth);
  const raw = [
    ...(s.reason ? mutationSafeLines([s.reason]) : []),
    ...(s.phase === "result" && s.selectionNotice ? [s.selectionNotice] : []),
    ...(busy
      ? s.reason
        ? []
        : [s.phase === "preparing" ? "Preparing…" : "Running…"]
      : confirming
        ? mutationConfirmationLines(
            s.prepared!,
            s.details,
            mutationSafeLines(
              toggles.map(
                (toggle) => `${toggle.label}: ${toggle.isOn(s.prepared!.request) ? "on" : "off"}`,
              ),
            ),
          )
        : s.visit && !s.result && s.reason
          ? []
          : mutationResultLines(s.result, s.prepared, s.details)),
    ...(s.providerText && (s.details || s.operation !== "abandon")
      ? mutationSafeLines([s.providerText])
      : []),
    ...(s.refreshFailed
      ? [
          "History could not be refreshed. The actual result is retained. Retry refresh before starting another action.",
        ]
      : []),
  ];
  const lines = raw.flatMap((line) => wrapText(line, innerWidth));
  const tooSmall =
    historyOperationTooSmall(frame, Boolean(toggles.length), s.details) ||
    (!s.details && toggleRows.length > 1 && frame.terminalHeight < 13 + toggleRows.length - 1);
  const cancel = () => {
    if (s.details) flow.updateView({ details: false, scroll: 0 }, s);
    else if (s.phase === "result") flow.closeResult(s.attempt);
    else if (s.visit) void flow.cancelConfirmation(s.visit, s.attempt);
    else flow.closeResult(s.attempt);
  };
  const action = (
    id: string,
    label: string,
    index: number,
    run: () => void,
  ): ConfirmDialogAction => ({
    id,
    keyLabel: "",
    label: s.focus === index ? `[${label}]` : label,
    focused: s.focus === index,
    run,
  });
  const actions = busy
    ? []
    : s.details || tooSmall
      ? [action("back", s.details ? "Back" : "Cancel", 0, cancel)]
      : confirming
        ? [
            action("cancel", "Cancel", 0, cancel),
            action("apply", "Apply", 1, () => flow.apply(s.visit!, s.attempt)),
            ...(detailsAllowed
              ? [
                  action("details", "Details", 2, () =>
                    flow.updateView({ details: true, scroll: 0 }, s),
                  ),
                ]
              : []),
          ]
        : [
            action("close", "Close", 0, cancel),
            ...(detailsAllowed
              ? [
                  action("details", "Details", 1, () =>
                    flow.updateView({ details: true, scroll: 0 }, s),
                  ),
                ]
              : []),
            ...(s.refreshFailed
              ? [
                  action("retry", "Retry refresh", detailsAllowed ? 2 : 1, () => {
                    void flow.retryRefresh(s.attempt);
                  }),
                ]
              : []),
          ];
  const actionRows = layoutDialogActionRows(actions, innerWidth);
  const availableBodyRows = Math.max(
    1,
    frame.terminalHeight -
      2 -
      confirmDialogHeight(0) -
      toggleRows.length -
      1 -
      (actionRows.length - 1),
  );
  // Reserve a visible cue before clipping, so omitted consequences are discoverable before Apply.
  const overflow = lines.length > availableBodyRows;
  const cueRows = overflow && availableBodyRows > 1 ? 1 : 0;
  const bodyRows = Math.max(1, Math.min(lines.length || 1, availableBodyRows - cueRows));
  const top = Math.min(s.scroll, Math.max(0, lines.length - bodyRows));
  const scrollHint = `${innerWidth >= 48 ? "↑↓ / PgUp / PgDn Scroll" : "↑↓ Scroll"} · ${top + 1}–${Math.min(lines.length, top + bodyRows)}/${lines.length}`;
  return {
    lines,
    toggleRows,
    tooSmall,
    cancel,
    actions,
    actionRows,
    bodyRows,
    overflow,
    cueRows,
    top,
    maxScroll: Math.max(0, lines.length - bodyRows),
    scrollHint,
  };
}

/** Render one complete operation phase without inventing provider facts or results. */
export function HistoryOperationView({
  flow,
  frame,
}: {
  flow: HistoryOperationViewFlow;
  frame: HistoryMutationModalFrame;
}) {
  const s = flow.getSnapshot();
  const theme = frame.theme;
  const width = Math.max(1, frame.terminalWidth - 2);
  if (
    flow.hasBuiltInRebasePresentation?.() &&
    ["destination", "preparing", "applying", "result"].includes(s.phase)
  )
    return <RebaseInlineView flow={flow} frame={frame} />;
  const recovery = isHistoryRecoveryOperation(s.operation);
  if (
    recovery ||
    (s.operation === "squash" && ["destination", "preparing", "result"].includes(s.phase)) ||
    ((s.operation === "abandon" || s.operation === "split") &&
      ["confirmation", "preparing", "applying", "result"].includes(s.phase))
  ) {
    const theme = readableThemeOn(frame.theme, frame.theme.panel);
    const layout = recovery
      ? recoveryDockLayout(flow, frame)
      : s.operation !== "squash"
        ? abandonDockLayout(flow, frame)
        : squashDockLayout(flow, frame);
    // The bookmark color inside comes from the terminal, so this can't be part of the theme.
    const questionIdColors = resolveChangeIdColors(
      resolveInteractiveLogPalette(theme),
      theme.questionBand,
    );
    return (
      <box
        style={{
          width: frame.terminalWidth,
          height: layout.rows,
          paddingLeft: 1,
          paddingRight: 1,
          flexDirection: "column",
          backgroundColor: theme.panel,
        }}
        onMouseScroll={(event) => {
          event.stopPropagation();
          const direction = event.scroll?.direction;
          // Split and Abandon can receive a burst before React paints the preceding wheel event.
          const current =
            s.operation === "split" || s.operation === "abandon"
              ? abandonDockLayout(flow, frame)
              : layout;
          if (current.overflow && (direction === "up" || direction === "down"))
            flow.updateView(
              {
                scroll: Math.min(
                  current.maxScroll,
                  Math.max(0, current.top + (direction === "up" ? -1 : 1)),
                ),
                scrollWidth: frame.terminalWidth,
              },
              s,
            );
        }}
      >
        {"intoReserved" in layout && layout.intoReserved ? (
          <SquashIntoPin flow={flow} frame={frame} pin={layout.intoPin} width={width} />
        ) : null}
        {s.phase === "result" && s.operation === "squash" ? (
          <>
            <text fg={theme.text} style={{ height: 1, flexShrink: 0 }}>
              Squash
            </text>
            <box style={{ height: 1, flexShrink: 0 }} />
          </>
        ) : null}
        {layout.lines.map((line, index) =>
          index < (("questionRows" in layout ? layout.questionRows : 0) as number) ? (
            // The band spans the whole footer row, so it cancels the footer's side padding.
            <box
              key={index}
              style={{
                height: 1,
                flexShrink: 0,
                marginLeft: -1,
                marginRight: -1,
                paddingLeft: 1,
                paddingRight: 1,
                backgroundColor: theme.questionBand,
              }}
            >
              <text fg={theme.text} style={{ height: 1, flexShrink: 0 }}>
                {questionRuns(
                  fitText(line, width, "…"),
                  line,
                  (("questionRoles" in layout ? layout.questionRoles : []) as QuestionRoles[])[
                    index
                  ],
                ).map(({ text, role }, run) =>
                  role ? (
                    <span
                      key={run}
                      fg={
                        {
                          verb: theme.questionVerb,
                          idUnique: questionIdColors.unique,
                          idRest: questionIdColors.rest,
                        }[role]
                      }
                      attributes={role === "idRest" ? TextAttributes.NONE : TextAttributes.BOLD}
                    >
                      {text}
                    </span>
                  ) : (
                    text
                  ),
                )}
              </text>
            </box>
          ) : (
            <text key={index} fg={theme.text} style={{ height: 1, flexShrink: 0 }}>
              {"errorPrefix" in layout && layout.errorPrefix && layout.top === 0 && index === 0 ? (
                <>
                  <span fg={resolveHistoryErrorColor(theme, theme.panel)}>Error:</span>
                  {fitText(line, width, "…").slice(6)}
                </>
              ) : (
                fitText(line, width, "…")
              )}
            </text>
          ),
        )}
        {layout.destinationHint && !layout.inlineHint ? (
          <text fg={theme.muted} style={{ height: 1, flexShrink: 0 }}>
            {layout.destinationHint}
          </text>
        ) : null}
        {layout.actionRows.map((actions, index) => (
          <box key={index} style={{ height: 1, flexShrink: 0, flexDirection: "row" }}>
            {layout.inlineHint && index === 0 ? (
              <text fg={theme.muted} style={{ flexShrink: 0 }}>
                {layout.destinationHint} ·{" "}
              </text>
            ) : null}
            <box
              style={{
                width: layout.inlineHint
                  ? width - measureTextWidth(layout.destinationHint!) - 3
                  : width,
                height: 1,
              }}
            >
              <DialogActionRow actions={actions} theme={theme} primaryMouseOnly compact />
            </box>
          </box>
        ))}
      </box>
    );
  }
  if (s.phase === "destination" && !s.details) {
    const layout = destinationLayout(flow, frame);
    if (s.find)
      return <HistoryDestinationSearchPanel flow={flow} frame={frame} rows={layout.rows} />;
    // Rebase's own dock has the list's background, the others a panel's.
    const theme = readableThemeOn(
      frame.theme,
      layout.matchingRebase ? frame.theme.background : frame.theme.panel,
    );
    if (layout.matchingRebase)
      return (
        <box
          style={{
            height: layout.rows,
            width: frame.terminalWidth,
            paddingLeft: 1,
            paddingRight: 1,
            flexDirection: "column",
            backgroundColor: theme.background,
          }}
        >
          <box
            style={{
              height: layout.rows - layout.actionRows.length - layout.placementRows.length,
              flexDirection: "column",
              flexShrink: 0,
            }}
          >
            {layout.contextLines.map((text, index) => (
              <text key={index} fg={theme.muted} style={{ height: 1 }}>
                {text}
              </text>
            ))}
          </box>
          {layout.placementRows.map((actions, index) => (
            <DialogActionRow
              key={`placement-${index}`}
              actions={actions}
              theme={theme}
              primaryMouseOnly
              compact
            />
          ))}
          {layout.actionRows.map((actions, index) => (
            <DialogActionRow
              key={`action-${index}`}
              actions={actions}
              theme={theme}
              primaryMouseOnly
              compact
            />
          ))}
        </box>
      );
    const source = s.sources[0]!;
    const candidate = chosenDestination(flow, frame.highlighted);
    const line = (text: string) => fitText(sanitizeTerminalLine(text), width, "…");
    return (
      <box
        style={{
          width: frame.terminalWidth,
          height: layout.rows,
          paddingLeft: 1,
          paddingRight: 1,
          flexDirection: "column",
          backgroundColor: theme.panel,
        }}
      >
        <box style={{ height: 1, flexDirection: "row" }}>
          <text
            fg={theme.text}
            style={{ width: layout.split ? width : Math.max(1, width - layout.actionWidth) }}
          >
            {layout.title}
          </text>
          {layout.split ? null : (
            <DialogActionRow actions={layout.actions} theme={theme} primaryMouseOnly />
          )}
        </box>
        {layout.split
          ? layout.actionRows.map((actions, index) => (
              <DialogActionRow key={index} actions={actions} theme={theme} primaryMouseOnly />
            ))
          : null}
        <text style={{ height: 1 }} fg={theme.muted}>
          {line(`Source: ${source.displayId} ${source.subject} · ${source.revisionId.slice(0, 8)}`)}
        </text>
        <text style={{ height: 1 }} fg={theme.muted}>
          {line(
            `Destination: ${!candidate ? "not chosen" : `${!historyShowsDestination(frame, candidate.revisionId, layout.rows, Boolean(s.foundDestination)) ? "(not in view) " : ""}${candidate.displayId} ${candidate.subject} · ${candidate.revisionId.slice(0, 8)}`}`,
          )}
        </text>
        {s.operation === "rebase" ? (
          <>
            {layout.placementRows.map((actions, index) => (
              <DialogActionRow key={index} actions={actions} theme={theme} primaryMouseOnly />
            ))}
            <text style={{ height: 1 }} fg={theme.muted}>
              {line(
                s.placement === "onto"
                  ? "Source becomes a child of the destination."
                  : s.placement === "after"
                    ? "Source goes between the destination and its children."
                    : "Source goes between the destination and its parents.",
              )}
            </text>
          </>
        ) : null}
      </box>
    );
  }
  const busy = s.phase === "preparing" || s.phase === "applying";
  if (busy && s.operation !== "abandon")
    return (
      <text
        style={{ height: 1, paddingLeft: 1 }}
        fg={readableThemeOn(theme, theme.background).muted}
      >
        {s.reason === "Cancelling action…"
          ? s.reason
          : s.phase === "applying"
            ? "Running action…"
            : "Preparing action…"}
      </text>
    );
  const confirming =
    s.prepared &&
    (s.phase === "confirmation" || (s.operation === "squash" && s.phase === "destination"));
  const modalWidth = Math.min(88, Math.max(1, frame.terminalWidth - 4));
  const innerWidth = Math.max(1, modalWidth - 4);
  const plan = planHistoryOperationOverlay(flow, frame);
  const cancelSmall = plan.cancel;
  if (!busy && plan.tooSmall) {
    const message = wrapText(
      "Terminal is too small to show this action. Resize to continue.",
      innerWidth,
    );
    const geometry = resolveModalGeometry({
      width: modalWidth,
      height: confirmDialogHeight(message.length, true),
      terminalWidth: frame.terminalWidth,
      terminalHeight: frame.terminalHeight,
      compact: true,
    });
    const visible = Math.max(
      0,
      Math.min(message.length, geometry.height - confirmDialogHeight(0, true)),
    );
    const clipped = message.slice(0, visible);
    if (visible && visible < message.length)
      clipped[visible - 1] = fitText("Resize to continue.", innerWidth, "…");
    return (
      <ConfirmDialog
        compact
        title="Action"
        width={modalWidth}
        height={geometry.height}
        terminalWidth={frame.terminalWidth}
        terminalHeight={frame.terminalHeight}
        theme={theme}
        actions={[
          { id: "cancel", keyLabel: "", label: "[Cancel]", focused: true, run: cancelSmall },
        ]}
        primaryMouseOnly
        onClose={cancelSmall}
      >
        <box
          style={{ height: visible, flexDirection: "column", overflow: "hidden", flexShrink: 0 }}
        >
          {clipped.map((line, index) => (
            <text key={index} fg={theme.text} style={{ height: 1, flexShrink: 0 }}>
              {line}
            </text>
          ))}
        </box>
      </ConfirmDialog>
    );
  }
  const {
    lines,
    toggleRows,
    tooSmall,
    cancel,
    actions,
    actionRows,
    bodyRows,
    overflow,
    cueRows,
    top,
    scrollHint,
  } = plan;
  return (
    <ConfirmDialog
      title={
        tooSmall
          ? "Action"
          : s.details
            ? "Action details"
            : confirming
              ? s.operation === "abandon"
                ? "Abandon revision?"
                : `Confirm ${s.operation}`
              : busy
                ? "Action"
                : s.visit && !s.result && s.request
                  ? `Cannot ${s.request.kind}`
                  : "Action result"
      }
      width={modalWidth}
      height={confirmDialogHeight(bodyRows + toggleRows.length + cueRows + actionRows.length)}
      terminalWidth={frame.terminalWidth}
      terminalHeight={frame.terminalHeight}
      theme={theme}
      actions={actions}
      actionRows={actionRows}
      primaryMouseOnly
      onClose={cancel}
      onMouseScroll={(event) => {
        const direction = event.scroll?.direction;
        if (direction === "up" || direction === "down")
          flow.updateView({ scroll: Math.max(0, top + (direction === "up" ? -1 : 1)) }, s);
      }}
    >
      <box style={{ height: bodyRows, flexDirection: "column" }}>
        {(tooSmall
          ? wrapText("Terminal is too small to show this action. Resize to continue.", innerWidth)
          : lines.slice(top, top + bodyRows)
        ).map((line, index) => (
          <text key={index} fg={theme.text} style={{ height: 1 }}>
            {fitText(line, innerWidth, "…")}
          </text>
        ))}
      </box>
      {cueRows ? (
        <text style={{ height: 1, flexShrink: 0 }} fg={theme.muted}>
          {fitText(scrollHint, innerWidth, "…")}
        </text>
      ) : null}
      {!tooSmall
        ? toggleRows.map((row, index) => (
            <DialogActionRow key={index} actions={row} theme={theme} primaryMouseOnly />
          ))
        : null}
      <text style={{ height: 1 }} fg={theme.muted}>
        {fitText(
          overflow && !cueRows
            ? scrollHint
            : s.details
              ? "Enter Back · Esc Back"
              : `Tab Choose · Enter Select · Esc ${confirming ? "Cancel" : "Close"}`,
          innerWidth,
          "…",
        )}
      </text>
    </ConfirmDialog>
  );
}
