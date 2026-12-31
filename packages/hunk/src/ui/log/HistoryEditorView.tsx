/** Keep editor preparation and actual attention beside history without another Apply or result report. */
import type { HistoryOperationViewFlow } from "./historyOperationTypes";
import type { HistoryMutationModalFrame } from "./mutationFlow";
import { readableThemeOn } from "./colorPolicy";
import { DialogActionRow, type ConfirmDialogAction } from "../components/chrome/ConfirmDialog";
import { wrapText } from "../lib/text";
import { sanitizeTerminalLine } from "../../lib/terminalText";

/** Project only the current editor attempt's factual attention and read-only recovery actions. */
export function historyEditorLayout(
  flow: HistoryOperationViewFlow,
  frame: HistoryMutationModalFrame,
) {
  const state = flow.getSnapshot();
  if (state.phase === "preparing" && !state.summaryCheckingVisible)
    return {
      lines: [],
      actions: [] as ConfirmDialogAction[],
      rows: 0,
      top: 0,
      maxScroll: 0,
      bodyRows: 0,
    };
  const result = state.result;
  const unsettled = result?.kind === "ran" && !result.process.terminalRestored;
  const text =
    state.reason ||
    (result?.kind === "ran"
      ? result.verdict.headline
      : result?.kind === "not-run" && result.reason === "start-failed"
        ? "Could not open the editor."
        : state.phase === "result"
          ? "Edit result unknown."
          : "Preparing…");
  const message =
    state.refreshFailed && state.providerText && !unsettled
      ? `${text} History refresh failed.`
      : text;
  const allLines = wrapText(sanitizeTerminalLine(message), Math.max(1, frame.terminalWidth - 2));
  const bodyRows = Math.min(allLines.length, Math.max(1, frame.terminalHeight - 10));
  const maxScroll = Math.max(0, allLines.length - bodyRows);
  const top = Math.min(maxScroll, Math.max(0, state.scroll));
  const lines = allLines.slice(top, top + bodyRows);
  const actions: ConfirmDialogAction[] = unsettled
    ? []
    : state.phase === "result"
      ? [
          ...(state.refreshFailed
            ? [
                {
                  id: "refresh",
                  keyLabel: "r",
                  label: "Refresh",
                  run: () => void flow.retryRefresh(state.attempt),
                },
              ]
            : []),
          {
            id: "close",
            keyLabel: "Esc",
            label: "Close",
            run: () => flow.closeResult(state.attempt),
          },
        ]
      : [
          {
            id: "cancel",
            keyLabel: "Esc",
            label: state.phase === "applying" ? "Interrupt" : "Cancel",
            run: () => void flow.cancelVisit(state.visit!, state.attempt),
          },
        ];
  return {
    lines,
    actions,
    rows: lines.length + (actions.length ? 1 : 0),
    top,
    maxScroll,
    bodyRows,
  };
}

/** Render the editor's compact history dock; the native editor owns its own screen. */
export function HistoryEditorView({
  flow,
  frame,
}: {
  flow: HistoryOperationViewFlow;
  frame: HistoryMutationModalFrame;
}) {
  const layout = historyEditorLayout(flow, frame);
  const theme = readableThemeOn(frame.theme, frame.theme.panel);
  return (
    <box
      onMouseScroll={(event) => {
        const direction = event.scroll?.direction;
        if (direction === "up" || direction === "down")
          flow.updateView(
            {
              scroll: Math.max(
                0,
                Math.min(layout.maxScroll, layout.top + (direction === "up" ? -3 : 3)),
              ),
            },
            flow.getSnapshot(),
          );
      }}
      style={{
        height: layout.rows,
        width: frame.terminalWidth,
        paddingLeft: 1,
        paddingRight: 1,
        flexDirection: "column",
        backgroundColor: theme.panel,
      }}
    >
      {layout.lines.map((line, index) => (
        <text key={index} fg={theme.text}>
          {line}
        </text>
      ))}
      {layout.actions.length ? (
        <DialogActionRow actions={layout.actions} theme={theme} primaryMouseOnly compact />
      ) : null}
    </box>
  );
}
