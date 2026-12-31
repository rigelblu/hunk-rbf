/** Draw a native destination field and bounded matches inside the existing operation dock. */
import { readableThemeOn } from "./colorPolicy";
import { MouseButton, type MouseEvent as TuiMouseEvent } from "@opentui/core";
import type { HistoryOperationViewFlow } from "./historyOperationTypes";
import type { HistoryMutationModalFrame } from "./mutationFlow";
import { DialogActionRow, type ConfirmDialogAction } from "../components/chrome/ConfirmDialog";
import { fitText, measureTextWidth, wrapText } from "../lib/text";
import { layoutDialogActionRows } from "../lib/dialogActions";
import { historyDestinationSearchStatus } from "./HistoryDestinationSearch";
import { sanitizeTerminalLine } from "../../lib/terminalText";

/** Keep search and Back reachable while matches use only the dock's remaining rows. */
export function HistoryDestinationSearchPanel({
  flow,
  frame,
  rows,
}: {
  flow: HistoryOperationViewFlow;
  frame: HistoryMutationModalFrame;
  rows: number;
}) {
  const s = flow.getSnapshot();
  const state = s.find!;
  const theme = readableThemeOn(frame.theme, frame.theme.panel);
  const width = Math.max(1, frame.terminalWidth - 2);
  const currentSearch = () => flow.getSnapshot().find?.instance === state.instance;
  const back = () => {
    if (currentSearch()) flow.closeDestinationSearch(s.visit!, s.attempt);
  };
  /** Refuse controls painted for an earlier query while retaining highlight movement. */
  const chooseRenderedDestination = (index?: number) => {
    if (!currentSearch() || flow.getSnapshot().find?.matches !== state.matches) return;
    flow.chooseDestinationSearch(s.visit!, s.attempt, index);
  };
  const actions: ConfirmDialogAction[] = [
    ...(state.phase !== "empty" && state.phase !== "searching"
      ? [
          {
            id: "search",
            keyLabel: "Enter",
            label: state.phase === "matches" ? "Choose" : "Search",
            run: () =>
              state.phase === "matches"
                ? chooseRenderedDestination()
                : currentSearch() && flow.submitDestinationSearch(s.visit!, s.attempt),
          },
        ]
      : []),
    { id: "back", keyLabel: "Esc", label: "Back", run: back },
  ];
  const title = "Find rebase destination";
  const actionWidth =
    actions.reduce(
      (size, action) => size + measureTextWidth(`${action.keyLabel} ${action.label}`),
      0,
    ) +
    (actions.length - 1) * 3;
  const inline = measureTextWidth(title) + actionWidth + 1 <= width;
  const actionRows = layoutDialogActionRows(actions, width, 0);
  const bodyRows = Math.max(1, rows - 2 - (inline ? 0 : actionRows.length));
  const top = Math.max(0, Math.min(state.selected, state.matches.length - bodyRows));
  const label = width >= 31 ? "Bookmark, tag or revision ID: " : "Find: ";
  const fieldWidth = Math.max(1, width - measureTextWidth(label));
  const message =
    state.phase === "failed"
      ? `Search failed: ${state.reason}`
      : flow.hasBuiltInRebasePresentation?.()
        ? historyDestinationSearchStatus(state)
        : "";
  const lines = wrapText(message, width);
  return (
    <box
      style={{
        width: frame.terminalWidth,
        height: rows,
        paddingLeft: 1,
        paddingRight: 1,
        flexDirection: "column",
        backgroundColor: theme.panel,
      }}
      onMouseScroll={(event) => event.stopPropagation()}
    >
      <box style={{ height: 1, flexShrink: 0, flexDirection: "row" }}>
        <text fg={theme.text} style={{ width: inline ? width - actionWidth : width }}>
          {fitText(title, inline ? width - actionWidth : width, "…")}
        </text>
        {inline ? (
          <box style={{ width: actionWidth, height: 1 }}>
            <DialogActionRow actions={actions} theme={theme} primaryMouseOnly compact />
          </box>
        ) : null}
      </box>
      {inline
        ? null
        : actionRows.map((row, index) => (
            <DialogActionRow key={index} actions={row} theme={theme} primaryMouseOnly compact />
          ))}
      <box style={{ height: 1, flexShrink: 0, flexDirection: "row" }}>
        <text fg={theme.muted}>{label}</text>
        <input
          width={fieldWidth}
          value={state.draft}
          maxLength={1024}
          scrollMargin={0}
          focused
          onInput={(draft) => {
            if (currentSearch()) flow.editDestinationSearch(s.visit!, s.attempt, draft);
          }}
        />
      </box>
      {Array.from({ length: bodyRows }, (_, offset) => {
        const index = top + offset;
        const match = state.matches[index];
        const labels = match?.commit.decorations?.map((decoration) => decoration.label).join(", ");
        const text = match
          ? `${index === state.selected ? ">" : " "} ${match.commit.displayId} ${[match.byId ? "by id" : "", labels].filter(Boolean).join(" · ")} · ${match.commit.subject}`
          : (lines[offset] ?? "");
        return (
          <box
            key={offset}
            style={{ height: 1, flexShrink: 0 }}
            onMouseUp={(event: TuiMouseEvent) => {
              event.stopPropagation();
              if (match && event.button === MouseButton.LEFT) chooseRenderedDestination(index);
            }}
          >
            <text fg={index === state.selected && match ? theme.accent : theme.muted}>
              {fitText(sanitizeTerminalLine(text), width, "…")}
            </text>
          </box>
        );
      })}
    </box>
  );
}
