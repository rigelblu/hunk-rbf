/** Keep the built-in Rebase preview and actual attention beside ordinary history. */
import type { HistoryOperationViewFlow } from "./historyOperationTypes";
import type { HistoryMutationModalFrame } from "./mutationFlow";
import { DialogActionRow, type ConfirmDialogAction } from "../components/chrome/ConfirmDialog";
import { RevisionIdControl } from "../components/RevisionIdControl";
import { HistoryDestinationSearchPanel } from "./HistoryDestinationSearchPanel";
import { layoutDialogActionRows } from "../lib/dialogActions";
import { fitText, wrapText, measureTextWidth } from "../lib/text";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import { resolveLogViewportBodyHeight } from "./responsiveLayout";
import { resolveHistoryErrorColor } from "./colorPolicy";
import { formatHistoryRevisionId } from "./formatting";
import { revisionIdentityCopy } from "./historyCopyNotice";
import {
  rebaseOutcomePresentation,
  mutationSafeLines,
  rebasePreviewLines,
  rebaseEmptySourceChoice,
  HISTORY_REFRESH_FAILURE,
} from "./mutationPresentation";

/** Budget consequences independently of navigation while keeping exact actions and target context visible. */
export function rebaseDockLayout(flow: HistoryOperationViewFlow, frame: HistoryMutationModalFrame) {
  const s = flow.getSnapshot();
  const width = Math.max(1, frame.terminalWidth - 2);
  const result = s.phase === "result";
  const applying = s.phase === "applying";
  const destination = flow.destinationCandidate(frame.highlighted);
  const pinned = !result && !applying && Boolean(s.foundDestination) ? destination : null;
  // Measure the pinned ID as its line paints it.
  const pinnedId = pinned ? formatHistoryRevisionId(pinned.displayId) : "";
  const splitPinned = Boolean(pinned && measureTextWidth(pinnedId) + 29 > width);
  const pinnedRows = pinned ? (splitPinned ? 3 : 2) : 0;
  const expected = { visit: s.visit, attempt: s.attempt, phase: s.phase };
  const placements: ConfirmDialogAction[] =
    !result && !applying
      ? (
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
        }))
      : [];
  const placementRows = layoutDialogActionRows(placements, width, 0);
  const emptyChoice = !result && !applying ? rebaseEmptySourceChoice(s.prepared) : null;
  const emptyAction: ConfirmDialogAction | null = emptyChoice
    ? {
        id: "empty",
        keyLabel: "e",
        label: emptyChoice === "leave" ? "Let it leave history" : "Keep it in history",
        run: () => flow.toggleRebaseEmpty?.(s.visit!, s.attempt),
      }
    : null;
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
            ...(s.prepared ? rebasePreviewLines(s.prepared) : []),
            s.providerText !== s.reason ? s.providerText : "",
          ];
  const material = mutationSafeLines(messages)
    .filter(Boolean)
    .flatMap((line) => wrapText(line, width));
  const historyRows =
    frame.historyBodyRows ??
    resolveLogViewportBodyHeight(frame.terminalHeight - (frame.historyHeaderRows ?? 0));
  const focusedRows = frame.historyEntryRows ?? 5;
  const dockBudget = Math.max(0, historyRows - focusedRows);
  // Reserve the ready action extent while checking or finding so asynchronous readiness cannot move history.
  const actionRowReserve =
    !result && !applying
      ? layoutDialogActionRows(
          [
            { id: "rebase", keyLabel: "Enter", label: "Rebase", run: () => {} },
            ...(flow.canFindDestination()
              ? [{ id: "find", keyLabel: "F", label: "Find", run: () => {} }]
              : []),
            { id: "cancel", keyLabel: "Esc", label: "Cancel", run: () => {} },
          ],
          width,
          0,
        ).length
      : actionRows.length;
  const emptyReserve = !result && !applying ? 1 : 0;
  const normalChrome =
    placementRows.length + actionRowReserve + pinnedRows + emptyReserve + (applying ? 1 : 0);
  const tooSmall =
    width < 31 ||
    Boolean(pinned && measureTextWidth(pinnedId) + 2 > width) ||
    dockBudget <
      Math.max(!result && !applying ? 5 : 1, normalChrome + Math.min(2, material.length));
  const compact = tooSmall && !applying;
  const visiblePlacements = compact ? [] : placementRows;
  const emptyRows = compact || !emptyAction ? [] : layoutDialogActionRows([emptyAction], width, 0);
  if (compact)
    actionRows = layoutDialogActionRows(
      [{ id: "cancel", keyLabel: "Esc", label: result ? "Close" : "Cancel", run: close }],
      width,
      0,
    );
  const chromeRows =
    visiblePlacements.length +
    emptyRows.length +
    (compact ? actionRows.length : actionRowReserve) +
    (applying ? 1 : 0) +
    (!compact ? pinnedRows : 0);
  const paintedChromeRows =
    visiblePlacements.length +
    emptyRows.length +
    actionRows.length +
    (applying ? 1 : 0) +
    (!compact ? pinnedRows : 0);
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
  return {
    rows,
    spacerRows: rows - lines.length - paintedChromeRows,
    lines,
    actionRows,
    placementRows: visiblePlacements,
    emptyRows,
    pinned: tooSmall ? null : pinned,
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
  if (s.find && !layout.tooSmall)
    return <HistoryDestinationSearchPanel flow={flow} frame={frame} rows={layout.rows} />;
  const theme = frame.theme;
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
      {layout.pinned ? (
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
              displayRevision={formatHistoryRevisionId(layout.pinned.displayId)}
              revisionColor={theme.text}
              copyColor={theme.muted}
              primaryMouseOnly
              onCopy={() => {
                const current = flow.getSnapshot();
                const pinned = layout.pinned!;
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
              sanitizeTerminalLine(layout.pinned.subject),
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
              <span fg={resolveHistoryErrorColor(theme)}>Error:</span>
              {line.slice(6)}
            </>
          ) : (
            line
          )}
        </text>
      ))}
      {layout.emptyRows.map((actions, i) => (
        <DialogActionRow
          key={`empty-${i}`}
          actions={actions}
          theme={theme}
          primaryMouseOnly
          compact
        />
      ))}
      {layout.spacerRows > 0 ? <box style={{ height: layout.spacerRows, flexShrink: 0 }} /> : null}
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
