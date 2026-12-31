/** Draw the captured summary with quiet actions and actual inline refusal or recovery. */
import { readableThemeOn } from "./colorPolicy";
import { useRef } from "react";
import { MouseButton, type MouseEvent as TuiMouseEvent } from "@opentui/core";
import {
  ConfirmDialog,
  DialogActionRow,
  confirmDialogHeight,
  type ConfirmDialogAction,
} from "../components/chrome/ConfirmDialog";
import { fitText, wrapText, measureTextWidth } from "../lib/text";
import { layoutDialogActionRows } from "../lib/dialogActions";
import type { AppTheme } from "../themes";
import type { HistoryMutationModalFrame } from "./mutationFlow";
import type { HistoryOperationSnapshot } from "./historyOperationTypes";
import { mutationOutcomeLines, mutationSafeLines } from "./mutationPresentation";
import { summaryRetryAllowed } from "./summaryResult";
import {
  projectSummaryField,
  summaryPointerOffset,
  type SummaryDraft,
  type SummaryEdit,
  type HistorySummaryState,
} from "./summaryEditor";
import { hasSummaryEditorRoom } from "./summaryEditorRoom";

export type SummaryAction =
  | "save"
  | "cancel"
  | "keep"
  | "discard"
  | "clear"
  | "recover"
  | "retry-current"
  | "retry-read"
  | "retry-summary"
  | "retry-prepare"
  | "retry-refresh"
  | "hide"
  | "interrupt"
  | "close";
export interface HistorySummaryViewFlow {
  getSnapshot(): HistoryOperationSnapshot;
  summaryReady(): boolean;
  summaryAction(
    action: SummaryAction,
    visit: symbol | null,
    attempt: number,
    expected?: HistorySummaryState | null,
  ): void;
  editSummary(edit: SummaryEdit, visit?: symbol | null, attempt?: number): void;
  updateView(update: Pick<Partial<HistoryOperationSnapshot>, "focus" | "details" | "scroll">): void;
}

const EDIT_ACTIONS = [
  { id: "save", keyLabel: "Enter", label: "Save" },
  { id: "cancel", keyLabel: "Esc", label: "Cancel" },
  { id: "clear", keyLabel: "Ctrl+U", label: "Clear" },
  { id: "recover", keyLabel: "Ctrl+Y", label: "Recover" },
] as const;

/** Keep slot positions stable while exposing only enabled actions to focus, keys and pointers. */
export function historySummaryLayout(
  flow: HistorySummaryViewFlow,
  frame: HistoryMutationModalFrame,
) {
  const state = flow.getSnapshot(),
    summary = state.summary;
  const tooSmall = !hasSummaryEditorRoom(frame.terminalWidth, frame.terminalHeight);
  const ready = !tooSmall && flow.summaryReady();
  const width = Math.max(1, frame.terminalWidth - 2);
  const waiting = Boolean(summary?.saveRequested);
  const editable = Boolean(
    summary?.draft &&
    !summary.discard &&
    !waiting &&
    !tooSmall &&
    !["applying", "result"].includes(state.phase),
  );
  const action = (id: SummaryAction, keyLabel: string, label: string): ConfirmDialogAction => ({
    id,
    keyLabel,
    label,
    run: () => {
      // Read the window live: it can shrink after this button was drawn.
      const hasRoom = hasSummaryEditorRoom(frame.terminalWidth, frame.terminalHeight);
      if (id === "save" && (!hasRoom || !flow.summaryReady())) return;
      flow.summaryAction(id, state.visit, state.attempt, summary);
    },
  });
  let choices: ConfirmDialogAction[];
  if (summary?.discard)
    choices = [action("keep", "Enter", "Keep editing"), action("discard", "d", "Discard")];
  else if (waiting) choices = [action("keep", "Esc", "Keep editing")];
  else if (state.phase === "applying")
    choices = [action("interrupt", "Ctrl+C", "Interrupt"), action("hide", "Esc", "Hide")];
  else if (state.phase === "result")
    choices = [
      ...(state.refreshFailed
        ? [action("retry-refresh", "r", "Retry refresh")]
        : summaryRetryAllowed(state.result, state.prepared, summary?.observation ?? null)
          ? [action("retry-summary", "r", "Retry")]
          : []),
      action("close", "Esc", "Close"),
    ];
  else if (tooSmall) choices = [action("cancel", "Esc", "Cancel")];
  else if (!summary?.draft)
    choices = [
      ...(!summary?.reading ? [action("retry-read", "r", "Retry")] : []),
      action("cancel", "Esc", "Cancel"),
    ];
  else
    choices = [
      ...(ready ? [action("save", "Enter", "Save")] : []),
      action("cancel", "Esc", "Cancel"),
      action("clear", "Ctrl+U", "Clear"),
      ...(summary.draft.cleared !== null ? [action("recover", "Ctrl+Y", "Recover")] : []),
      ...(!summary.reading && summary.stale
        ? [action("retry-current", "F3", "Retry")]
        : !summary.reading && state.reason && state.phase !== "preparing"
          ? [action("retry-prepare", "F3", "Retry")]
          : []),
    ];
  const actions = choices.map((value, index) => {
    const fixed = EDIT_ACTIONS.findIndex((slot) => slot.id === value.id);
    const focusIndex = editable ? (fixed < 0 ? 5 : fixed + 1) : index + 1;
    return { ...value, focusIndex, focused: state.focus === focusIndex };
  });
  const slots = editable
    ? layoutDialogActionRows(
        EDIT_ACTIONS.map((slot) => ({ ...slot, run: () => {} })),
        width,
        0,
      ).map((row) =>
        row.map((slot) => ({
          id: slot.id!,
          width: measureTextWidth(`${slot.keyLabel} ${slot.label}`),
          action: actions.find((value) => value.id === slot.id) ?? null,
        })),
      )
    : null;
  const actionRows = layoutDialogActionRows(
    slots ? actions.filter((value) => !EDIT_ACTIONS.some((slot) => slot.id === value.id)) : actions,
    width,
    0,
  );
  const rows: string[] = [];
  if (tooSmall)
    rows.push(
      state.phase === "applying" || waiting
        ? "Saving continues. Resize to see the result."
        : "Resize to at least 60×16. Summary kept; Save unavailable.",
    );
  if (state.phase === "result")
    rows.push(
      ...mutationOutcomeLines(state.result, [state.reason, state.providerText]),
      ...(state.result?.kind === "ran" && state.result.description?.kind === "unread"
        ? [state.result.description.reason]
        : []),
    );
  else if (state.phase === "applying" || waiting) rows.push("Saving summary…");
  else if (state.reason) rows.push(state.reason, state.providerText);
  else if (state.summaryCheckingVisible) rows.push("Preparing…");
  if (summary?.draft?.notice && !summary.draft.notice.startsWith("Summary cleared."))
    rows.push(summary.draft.notice);
  const lines = mutationSafeLines(rows.filter(Boolean)).flatMap((line) => wrapText(line, width));
  const footerRows = (slots?.length ?? 0) + actionRows.length;
  const bodyBudget = Math.max(
    1,
    frame.terminalHeight - (frame.historyHeaderRows ?? 4) - footerRows - 4,
  );
  const maxBody = Math.max(1, bodyBudget - (lines.length > bodyBudget ? 1 : 0));
  const top = Math.min(Math.max(0, state.scroll), Math.max(0, lines.length - maxBody));
  const body = lines.slice(top, top + maxBody);
  if (!body.length) body.push("");
  const overflow = lines.length > maxBody;
  return {
    tooSmall,
    editable,
    width,
    lines,
    body,
    top,
    overflow,
    saveBlocked: tooSmall,
    actions,
    slots,
    actionRows,
    rows: body.length + footerRows + (overflow ? 1 : 0),
  };
}

/** Replace only the captured row's summary while preserving graph, author and revision controls. */
export function HistorySummaryField({
  draft,
  width,
  theme,
  flow,
  visit,
  attempt,
  enabled,
  onFocus,
}: {
  draft: SummaryDraft;
  width: number;
  theme: AppTheme;
  flow: HistorySummaryViewFlow;
  visit: symbol | null;
  attempt: number;
  enabled: () => boolean;
  onFocus(): void;
}) {
  const view = projectSummaryField(draft, width);
  const enabledNow = enabled();
  const field = useRef<{ screenX: number } | null>(null);
  const move = (event: TuiMouseEvent, extend: boolean) => {
    event.stopPropagation();
    if (!enabled() || event.button !== MouseButton.LEFT) return;
    onFocus();
    const column = event.x - (field.current?.screenX ?? event.x);
    flow.editSummary(
      { kind: "move", to: summaryPointerOffset(draft, width, column), extend },
      visit,
      attempt,
    );
  };
  return (
    <box
      ref={(node: unknown) => {
        field.current = node as { screenX: number } | null;
      }}
      style={{ width, height: 1, flexDirection: "row", backgroundColor: theme.panel }}
      onMouseDown={(event) => move(event, event.modifiers.shift)}
      onMouseDrag={(event) => move(event, true)}
      onMouseUp={(event) => event.stopPropagation()}
    >
      {view.cells.map((cell) => (
        <text
          key={cell.start}
          style={{ width: cell.width, height: 1 }}
          fg={cell.caret && enabledNow ? theme.background : theme.text}
          bg={
            cell.caret && enabledNow
              ? theme.accent
              : cell.selected
                ? theme.accentMuted
                : theme.panel
          }
        >
          {cell.text}
        </text>
      ))}
    </box>
  );
}

/** Keep dirty-draft protection in the retained slot and actual outcomes inline. */
export function HistorySummaryView({
  flow,
  frame,
}: {
  flow: HistorySummaryViewFlow;
  frame: HistoryMutationModalFrame;
}) {
  const state = flow.getSnapshot(),
    layout = historySummaryLayout(flow, frame);
  if (state.summary?.discard)
    return (
      <ConfirmDialog
        title="Discard summary?"
        theme={frame.theme}
        terminalWidth={frame.terminalWidth}
        terminalHeight={frame.terminalHeight}
        width={Math.min(frame.terminalWidth, 64)}
        height={confirmDialogHeight(1)}
        primaryMouseOnly
        actions={layout.actions}
        onClose={() => flow.summaryAction("keep", state.visit, state.attempt, state.summary)}
      >
        <text fg={frame.theme.text} style={{ height: 1 }}>
          Discard the unsaved summary?
        </text>
      </ConfirmDialog>
    );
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
        flow.updateView({
          scroll: Math.max(0, state.scroll + (event.scroll?.direction === "up" ? -3 : 3)),
        });
      }}
    >
      {layout.body.map((line, i) => (
        <text key={i} fg={theme.text} style={{ height: 1 }}>
          {fitText(line || " ", layout.width)}
        </text>
      ))}
      {layout.overflow ? (
        <text fg={theme.muted} style={{ height: 1 }}>
          PgUp/PgDn scroll
        </text>
      ) : null}
      {layout.slots?.map((row, i) => (
        <box key={i} style={{ height: 1, flexDirection: "row" }}>
          {row.map((slot, j) => (
            <box key={slot.id} style={{ height: 1, flexDirection: "row" }}>
              {j ? <text fg={theme.badgeNeutral}> </text> : null}
              <box style={{ width: slot.width, height: 1 }}>
                {slot.action ? (
                  <DialogActionRow actions={[slot.action]} theme={theme} primaryMouseOnly compact />
                ) : null}
              </box>
            </box>
          ))}
        </box>
      ))}
      {layout.actionRows.map((actions, i) => (
        <DialogActionRow key={i} actions={actions} theme={theme} primaryMouseOnly compact />
      ))}
    </box>
  );
}
