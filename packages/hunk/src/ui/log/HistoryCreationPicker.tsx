/** Keeps the controls, warnings and actual feedback of New and Edit beside live history. */
import { readableThemeOn } from "./colorPolicy";
import type { HistoryOperationSnapshot } from "./historyOperationTypes";
import type { HistoryMutationModalFrame } from "./mutationFlow";
import { DialogActionRow, type ConfirmDialogAction } from "../components/chrome/ConfirmDialog";
import { layoutDialogActionRows } from "../lib/dialogActions";
import { fitText, wrapText } from "../lib/text";
import { creationOutcomeLines, mutationSafeLines } from "./mutationPresentation";

export interface CreationPickerActions {
  ready: boolean;
  selectBefore(): void;
  create(): void;
  cancel(): void;
  retry(): void;
  scroll(top: number): void;
}

/** Withhold creation when the graph and actions cannot remain visible. */
export function creationPickerTooSmall(frame: HistoryMutationModalFrame) {
  return frame.terminalWidth < 32 || frame.terminalHeight < 16;
}

/** Bound scrollable facts while retaining the same visible execution guard for mouse and keyboard. */
export function creationPickerLayout(
  state: HistoryOperationSnapshot,
  frame: HistoryMutationModalFrame,
  actions: CreationPickerActions,
) {
  const width = Math.max(1, frame.terminalWidth - 2);
  const draft = state.creation;
  const direct = state.creationEntry === "direct";
  const title =
    !direct || state.phase === "result"
      ? ""
      : state.operation === "edit"
        ? "Changing working copy…"
        : "Creating revision…";
  const result = state.phase === "result";
  const running = state.phase === "applying";
  const editable =
    !direct && Boolean(draft) && ["creation", "preparing", "confirmation"].includes(state.phase);
  const close: ConfirmDialogAction = {
    keyLabel: running ? "Ctrl+C" : "Esc",
    label: running ? "Interrupt" : result ? "Close" : "Cancel",
    run: actions.cancel,
  };
  const small = () => ({
    title,
    lines: wrapText(
      direct ? "Enlarge terminal to view the action." : "Enlarge terminal to choose targets.",
      width,
    ),
    actionRows: [[close]],
    rows:
      wrapText(
        direct ? "Enlarge terminal to view the action." : "Enlarge terminal to choose targets.",
        width,
      ).length + 1,
    tooSmall: true,
    overflow: false,
    top: 0,
    bodyRows: 0,
    maxScroll: 0,
  });
  if (
    !running &&
    (result
      ? frame.terminalWidth < 24 || frame.terminalHeight < 12
      : !direct && creationPickerTooSmall(frame))
  )
    return small();
  const selectionAction: ConfirmDialogAction[] = editable
    ? [
        {
          keyLabel: "Space",
          label: `${draft!.before.some((ref) => ref.revisionId === frame.highlighted?.revisionId) ? "Remove" : "Select"} Before`,
          run: actions.selectBefore,
        },
      ]
    : [];
  const footer: ConfirmDialogAction[] = running
    ? state.reason === "Interrupting action…"
      ? []
      : [close]
    : [
        ...(editable && actions.ready
          ? [{ keyLabel: "Enter", label: "Create", run: actions.create }]
          : []),
        ...(result && state.refreshFailed
          ? [{ keyLabel: "r", label: "Retry refresh", run: actions.retry }]
          : []),
        close,
      ];
  const actionRows = layoutDialogActionRows([...selectionAction, ...footer], width, 0);
  const messages = running
    ? [state.reason || "Running action…"]
    : result
      ? creationOutcomeLines(state.result, [
          state.reason,
          state.providerText,
          state.refreshFailed && !state.providerText ? "History couldn’t be refreshed." : "",
        ])
      : [
          state.reason,
          state.providerText,
          ...(state.prepared?.projection.notes.filter(
            (note) =>
              note !== "Keeps your current logical working copy." &&
              !/^\d+ existing revisions? will be rewritten\.$/.test(note),
          ) ?? []),
          ...(state.prepared?.projection.warnings ?? []),
          ...(!direct && state.phase === "preparing" ? ["Checking…"] : []),
        ];
  const all = mutationSafeLines([...new Set(messages.filter(Boolean))]).flatMap((line) =>
    wrapText(line, width),
  );
  const fixedRows = (title ? 1 : 0) + actionRows.length;
  // Cap diagnostics at eight rows so useful history remains visible above them.
  const budget = Math.min(8, frame.terminalHeight - (frame.historyHeaderRows ?? 4) - 3 - fixedRows);
  const overflow = all.length > budget;
  if (budget < 0 || (overflow && budget < 2)) return small();
  const bodyRows = overflow ? budget - 1 : all.length;
  const maxScroll = Math.max(0, all.length - bodyRows);
  const top = Math.min(Math.max(0, state.scroll), maxScroll);
  const lines = all.slice(top, top + bodyRows);
  if (overflow)
    lines.push(
      fitText(
        `PgUp/PgDn · ${top + 1}–${Math.min(all.length, top + bodyRows)}/${all.length}`,
        width,
        "…",
      ),
    );
  return {
    title,
    lines,
    actionRows,
    rows: fixedRows + lines.length,
    tooSmall: false,
    overflow,
    top,
    bodyRows,
    maxScroll,
  };
}

/** Render the creation dock with fixed actions and pointer-scrolling of complete inline facts. */
export function HistoryCreationPicker({
  state,
  frame,
  actions,
}: {
  state: HistoryOperationSnapshot;
  frame: HistoryMutationModalFrame;
  actions: CreationPickerActions;
}) {
  const layout = creationPickerLayout(state, frame, actions);
  const theme = readableThemeOn(frame.theme, frame.theme.panel);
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
        if (!layout.overflow) return;
        const direction = event.scroll?.direction;
        if (direction === "up" || direction === "down")
          actions.scroll(
            Math.min(layout.maxScroll, Math.max(0, layout.top + (direction === "up" ? -1 : 1))),
          );
      }}
    >
      {!layout.tooSmall && layout.title ? (
        <text fg={theme.text} style={{ height: 1, flexShrink: 0 }}>
          {layout.title}
        </text>
      ) : null}
      {layout.lines.map((line, i) => (
        <text key={i} fg={theme.text} style={{ height: 1, flexShrink: 0 }}>
          {line}
        </text>
      ))}
      {layout.actionRows.map((row, i) => (
        <DialogActionRow key={`action-${i}`} actions={row} theme={theme} primaryMouseOnly compact />
      ))}
    </box>
  );
}
