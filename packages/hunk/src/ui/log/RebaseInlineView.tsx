/** Keep the built-in Rebase preview and actual attention beside ordinary history. */
import { chosenDestination, type HistoryOperationViewFlow } from "./historyOperationTypes";
import { historyShowsDestination, type HistoryMutationModalFrame } from "./mutationFlow";
import { DialogActionRow, type ConfirmDialogAction } from "../components/chrome/ConfirmDialog";
import { RevisionIdControl } from "../components/RevisionIdControl";
import { HistoryDestinationSearchPanel } from "./HistoryDestinationSearchPanel";
import { layoutDialogActionRows } from "../lib/dialogActions";
import { fitText, wrapText, measureTextWidth } from "../lib/text";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import { resolveLogViewportBodyHeight } from "./responsiveLayout";
import { readableThemeOn, resolveHistoryErrorColor } from "./colorPolicy";
import { formatHistoryRevisionId } from "./formatting";
import { revisionIdentityCopy } from "./historyCopyNotice";
import {
  rebaseOutcomePresentation,
  mutationSafeLines,
  rebasePreviewLines,
  HISTORY_REFRESH_FAILURE,
} from "./mutationPresentation";

/**
 * Lists the Onto/After/Before choices a choosing Rebase dock offers, and With descendants where the
 * provider can do it. What is on is bracketed.
 */
function rebasePlacementActions(flow: HistoryOperationViewFlow): ConfirmDialogAction[] {
  const s = flow.getSnapshot();
  const placements = (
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
  if (!s.canMoveDescendants) return placements;
  return [
    ...placements,
    {
      id: "descendants",
      keyLabel: "s",
      label: s.withDescendants ? "[With descendants]" : "With descendants",
      run: () => flow.toggleDescendants(s.visit!, s.attempt),
    },
  ];
}

/** Says how many of the revisions that move the user can't see, because this view leaves them out. */
function hiddenMoveLine(flow: HistoryOperationViewFlow) {
  const { ids, hidden } = flow.movedRevisions();
  return hidden ? `${ids.length} revisions will move, ${hidden} of them not in this view.` : "";
}

/** Counts the rows a choosing dock keeps for its ready action extent, so readiness can't move history. */
function rebaseActionReserveRows(flow: HistoryOperationViewFlow, width: number) {
  return layoutDialogActionRows(
    [
      { id: "rebase", keyLabel: "Enter", label: "Rebase", run: () => {} },
      ...(flow.canFindDestination()
        ? [{ id: "find", keyLabel: "F", label: "Find", run: () => {} }]
        : []),
      { id: "cancel", keyLabel: "Esc", label: "Cancel", run: () => {} },
    ],
    width,
    0,
  ).length;
}

/** Returns the rows history can give the dock while keeping its focused entry whole. */
function rebaseDockBudget(frame: HistoryMutationModalFrame) {
  const historyRows =
    frame.historyBodyRows ??
    resolveLogViewportBodyHeight(frame.terminalHeight - (frame.historyHeaderRows ?? 0));
  return Math.max(0, historyRows - (frame.historyEntryRows ?? 5));
}

/** Measures the off-view pin for `commit` as its line paints it: one row for the ID, split in two when narrow. */
function rebasePinShape(width: number, commit: { displayId: string } | null | undefined) {
  const id = commit ? formatHistoryRevisionId(commit.displayId) : "";
  const split = measureTextWidth(id) + 29 > width;
  return { id, split, rows: split ? 3 : 2 };
}

/** Returns the rows a Rebase dock needs: its chrome and up to two message rows, at least 5 while choosing. */
function rebaseDockNeeds(choosing: boolean, chromeRows: number, messageRows: number) {
  return Math.max(choosing ? 5 : 1, chromeRows + Math.min(2, messageRows));
}

/**
 * Reports whether a Rebase destination step leaves room for the wheel's destination pin. It reads
 * the terminal size, the focused entry's height (its caption included, so a placement or an arrow
 * onto a taller row can change it), the pin's shape for the chosen destination's ID (the source's
 * while none is chosen), the dock's fixed rows and a fixed two-line message budget. It never reads
 * the scroll, whether the destination is in view, or the live preview. Where it says no, the
 * wheel does nothing and LogApp rejoins any scrolled view to the highlight, so no destination is
 * ever scrolled away without its pin.
 */
export function rebaseWheelPinFits(
  flow: HistoryOperationViewFlow,
  frame: HistoryMutationModalFrame,
) {
  const s = flow.getSnapshot();
  const width = Math.max(1, frame.terminalWidth - 2);
  const pin = rebasePinShape(
    width,
    chosenDestination(flow, flow.destinationCandidate(frame.highlighted)) ??
      s.sources[0] ??
      frame.highlighted,
  );
  return (
    width >= 31 &&
    measureTextWidth(pin.id) + 2 <= width &&
    rebaseDockBudget(frame) >=
      rebaseDockNeeds(
        true,
        layoutDialogActionRows(rebasePlacementActions(flow), width, 0).length +
          rebaseActionReserveRows(flow, width) +
          pin.rows,
        2,
      )
  );
}

/**
 * Reports whether the view may not be scrolled away: a built-in Rebase destination step is open
 * (Find included) and there is no room for the pin a scrolled-away destination would need. The
 * wheel then does nothing, and LogApp rejoins a view that was already scrolled away.
 */
export function rebaseWheelIgnored(
  flow: HistoryOperationViewFlow,
  frame: HistoryMutationModalFrame,
) {
  const s = flow.getSnapshot();
  return (
    Boolean(flow.hasBuiltInRebasePresentation?.()) &&
    s.visit !== null &&
    ["destination", "preparing"].includes(s.phase) &&
    !rebaseWheelPinFits(flow, frame)
  );
}

/**
 * Reports whether a scrolled view must rejoin the highlight: during a built-in Rebase destination
 * step a chosen destination (not a Find choice, which keeps its own pin rule) is scrolled away
 * where its pin can't fit. With no chosen destination yet (admission, or the source or a refused
 * row highlighted) the view keeps where it is.
 */
export function rebaseViewMustRejoin(
  flow: HistoryOperationViewFlow,
  frame: HistoryMutationModalFrame,
) {
  return (
    Boolean(frame.historyDetached) &&
    !flow.getSnapshot().foundDestination &&
    chosenDestination(flow, flow.destinationCandidate(frame.highlighted)) !== null &&
    rebaseWheelIgnored(flow, frame)
  );
}

/** Budget consequences independently of navigation while keeping exact actions and target context visible. */
export function rebaseDockLayout(flow: HistoryOperationViewFlow, frame: HistoryMutationModalFrame) {
  const s = flow.getSnapshot();
  const width = Math.max(1, frame.terminalWidth - 2);
  const result = s.phase === "result";
  const applying = s.phase === "applying";
  const destination = flow.destinationCandidate(frame.highlighted);
  const found = Boolean(s.foundDestination);
  // Only a chosen destination is pinned: never the source or a refused row. A Find choice keeps
  // its rows reserved; the wheel reserves them from its first turn, so history's height never
  // changes as the destination leaves or re-enters the view. Where that pin can't fit, the wheel
  // does nothing during the step (rebaseWheelIgnored), so a wheel pin never decides `tooSmall`.
  const pinCandidate =
    !result && !applying && (found || (frame.historyDetached && rebaseWheelPinFits(flow, frame)))
      ? chosenDestination(flow, destination)
      : null;
  const pinShape = rebasePinShape(width, pinCandidate);
  const pinnedId = pinCandidate ? pinShape.id : "";
  const splitPinned = Boolean(pinCandidate && pinShape.split);
  const pinnedRows = pinCandidate ? pinShape.rows : 0;
  const expected = { visit: s.visit, attempt: s.attempt, phase: s.phase };
  const placements = !result && !applying ? rebasePlacementActions(flow) : [];
  const placementRows = layoutDialogActionRows(placements, width, 0);
  const ready = !result && !applying && Boolean(flow.rebaseDestinationReady?.());
  const retryable = !result && !applying && Boolean(flow.rebasePreviewRetryable?.());
  const close = () =>
    result ? flow.closeResult(s.attempt) : void flow.cancelVisit(s.visit!, s.attempt);
  const actions: ConfirmDialogAction[] = applying
    ? []
    : [
        ...(ready || retryable
          ? [
              {
                id: ready ? "rebase" : "retry-preview",
                keyLabel: "Enter",
                label: ready ? "Rebase" : "Retry",
                run: () => flow.previewDestination(s.visit!, s.attempt),
              },
            ]
          : []),
        ...(!result && flow.canFindDestination()
          ? [
              {
                id: "find",
                keyLabel: "F",
                label: "Find",
                run: () => flow.openDestinationSearch(s.visit!, s.attempt),
              },
            ]
          : []),
        ...(result && s.refreshFailed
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
  let actionRows = layoutDialogActionRows(actions, width, 0);
  const outcome = result
    ? rebaseOutcomePresentation(
        s.result,
        [s.reason, s.providerText],
        s.refreshFailed ? s.reason || s.providerText || HISTORY_REFRESH_FAILURE : null,
      )
    : null;
  const resultError = Boolean(outcome?.errorPrefix);
  const messages = result
    ? outcome!.lines
    : applying
      ? [s.checkingVisible ? "Rebasing…" : ""]
      : s.phase === "preparing"
        ? [s.reason || (s.checkingVisible ? "Checking…" : "")]
        : [
            s.reason || flow.destinationRefusal(destination) || "",
            s.prepared ? hiddenMoveLine(flow) : "",
            ...(s.prepared ? rebasePreviewLines(s.prepared) : []),
            s.providerText !== s.reason ? s.providerText : "",
          ];
  const material = mutationSafeLines(messages)
    .filter(Boolean)
    .flatMap((line) => wrapText(line, width));
  const dockBudget = rebaseDockBudget(frame);
  // Reserve the ready action extent while checking or finding so asynchronous readiness cannot move history.
  const actionRowReserve =
    !result && !applying ? rebaseActionReserveRows(flow, width) : actionRows.length;
  const normalChrome = placementRows.length + actionRowReserve + pinnedRows + (applying ? 1 : 0);
  const tooSmall =
    width < 31 ||
    Boolean(pinCandidate && measureTextWidth(pinnedId) + 2 > width) ||
    dockBudget < rebaseDockNeeds(!result && !applying, normalChrome, material.length);
  const compact = tooSmall && !applying;
  const visiblePlacements = compact ? [] : placementRows;
  if (compact)
    actionRows = layoutDialogActionRows(
      [{ id: "cancel", keyLabel: "Esc", label: result ? "Close" : "Cancel", run: close }],
      width,
      0,
    );
  const chromeRows =
    visiblePlacements.length +
    (compact ? actionRows.length : actionRowReserve) +
    (applying ? 1 : 0) +
    (!compact ? pinnedRows : 0);
  // A reserved pin that is not painted leaves its rows to the spacer.
  const paintedChromeRows = visiblePlacements.length + actionRows.length + (applying ? 1 : 0);
  const budget = Math.max(1, dockBudget - chromeRows);
  const all = compact ? ["Resize to continue."] : material;
  const overflow = all.length > budget;
  const bodyRows = overflow ? Math.max(1, budget - 1) : all.length;
  const maxScroll = Math.max(0, all.length - bodyRows);
  const top = Math.max(0, Math.min(s.scroll, maxScroll));
  const lines = all.slice(top, top + bodyRows);
  if (overflow)
    lines.push(
      fitText(
        `PgUp/PgDn Messages · ${top + 1}–${Math.min(all.length, top + bodyRows)}/${all.length}`,
        width,
        "…",
      ),
    );
  const rows = Math.max(tooSmall || result || applying ? 1 : 5, lines.length + chromeRows);
  /** The chosen destination, while it is out of view; read at paint time, after rows settle. */
  const pinned = () =>
    !tooSmall &&
    pinCandidate &&
    !historyShowsDestination(frame, pinCandidate.revisionId, rows, Boolean(s.foundDestination))
      ? pinCandidate
      : null;
  return {
    rows,
    pinnedRows: !compact ? pinnedRows : 0,
    spacerRows: rows - lines.length - paintedChromeRows,
    lines,
    actionRows,
    placementRows: visiblePlacements,
    get pinned() {
      return pinned();
    },
    splitPinned,
    tooSmall,
    bodyRows,
    maxScroll,
    top,
    overflow,
    resultError,
    expected,
    applying,
  };
}

/** Render only current inline controls; Find borrows this same lower slot. */
export function RebaseInlineView({
  flow,
  frame,
}: {
  flow: HistoryOperationViewFlow;
  frame: HistoryMutationModalFrame;
}) {
  const s = flow.getSnapshot();
  const layout = rebaseDockLayout(flow, frame);
  const pinned = layout.pinned;
  // The reserved pin rows hold either the pin or blank space.
  const spacerRows = layout.spacerRows - (pinned ? layout.pinnedRows : 0);
  if (s.find && !layout.tooSmall)
    return <HistoryDestinationSearchPanel flow={flow} frame={frame} rows={layout.rows} />;
  const theme = readableThemeOn(frame.theme, frame.theme.background);
  return (
    <box
      style={{
        width: frame.terminalWidth,
        height: layout.rows,
        paddingLeft: 1,
        paddingRight: 1,
        flexDirection: "column",
        backgroundColor: theme.background,
      }}
    >
      {pinned ? (
        <>
          <box
            style={{
              height: layout.splitPinned ? 2 : 1,
              flexDirection: layout.splitPinned ? "column" : "row",
              flexShrink: 0,
            }}
          >
            <text fg={theme.muted} style={{ height: 1 }}>
              Destination (not in view):{" "}
            </text>
            <RevisionIdControl
              displayRevision={formatHistoryRevisionId(pinned.displayId)}
              revisionColor={theme.text}
              copyColor={theme.muted}
              primaryMouseOnly
              onCopy={() => {
                const current = flow.getSnapshot();
                // Copy only the identity this visit still pins, whatever pinned it.
                if (
                  current.visit === s.visit &&
                  current.attempt === s.attempt &&
                  rebaseDockLayout(flow, frame).pinned?.revisionId === pinned.revisionId
                ) {
                  const copy = revisionIdentityCopy(pinned);
                  frame.copyRevision?.(copy.text, copy.shownId);
                }
              }}
            />
          </box>
          <text fg={theme.text} style={{ height: 1 }}>
            {fitText(
              sanitizeTerminalLine(pinned.subject),
              Math.max(1, frame.terminalWidth - 2),
              "…",
            )}
          </text>
        </>
      ) : null}
      {layout.lines.map((line, i) => (
        <text key={i} fg={theme.text} style={{ height: 1, flexShrink: 0 }}>
          {layout.resultError && layout.top === 0 && i === 0 && line.startsWith("Error:") ? (
            <>
              <span fg={resolveHistoryErrorColor(theme, theme.background)}>Error:</span>
              {line.slice(6)}
            </>
          ) : (
            line
          )}
        </text>
      ))}
      {spacerRows > 0 ? <box style={{ height: spacerRows, flexShrink: 0 }} /> : null}
      {layout.placementRows.map((actions, i) => (
        <DialogActionRow
          key={`placement-${i}`}
          actions={actions}
          theme={theme}
          primaryMouseOnly
          compact
        />
      ))}
      {layout.applying ? (
        <text fg={theme.muted} style={{ height: 1 }}>
          Ctrl+C Interrupt
        </text>
      ) : null}
      {layout.actionRows.map((actions, i) => (
        <DialogActionRow
          key={`action-${i}`}
          actions={actions}
          theme={theme}
          primaryMouseOnly
          compact
        />
      ))}
    </box>
  );
}
