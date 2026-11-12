/**
 * Choose a destination in the existing history list for a host-defined operation.
 * The mode owns only candidate/placement presentation. The host supplies eligibility,
 * actions and the request; the retained flow owns cancellation context and execution.
 */
import { createElement } from "react";
import type { KeyEvent } from "@opentui/core";
import type { ExtensionVcsHistoryCommit } from "../../extension-api/types";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import type { ConfirmDialogAction } from "../components/chrome/ConfirmDialog";
import { layoutDialogActionRows } from "../lib/dialogActions";
import { fitText, measureTextWidth } from "../lib/text";
import {
  historyShowsDestination,
  type HistoryMutationFlow,
  type HistoryMutationModal,
  type HistoryMutationModalFrame,
  type HistoryMutationModalOwner,
} from "./mutationFlow";
import {
  RevisionDestinationPanel,
  type RevisionDestinationPanelLayout,
} from "./RevisionDestinationPanel";

export type DestinationSources = readonly [
  ExtensionVcsHistoryCommit,
  ...ExtensionVcsHistoryCommit[],
];
export type RevisionDestinationAvailability =
  | { kind: "eligible" }
  | { kind: "unavailable" | "unknown"; reason: string };
export interface RevisionDestinationState {
  readonly sources: DestinationSources;
  readonly candidate: ExtensionVcsHistoryCommit | null;
  readonly placementId: string | undefined;
}
export interface RevisionDestinationPlacement {
  readonly id: string;
  readonly label: string;
  readonly key: string;
  readonly hint?: string;
}
export interface RevisionDestinationAction {
  readonly id: string;
  readonly label: string;
  readonly key: string;
  run(state: RevisionDestinationState): void;
}
export interface RevisionDestinationHost {
  readonly operationLabel: string;
  availability(
    commit: ExtensionVcsHistoryCommit,
    role: "source" | "destination",
    placementId?: string,
  ): RevisionDestinationAvailability;
  readonly placements?: readonly RevisionDestinationPlacement[];
  readonly actions?: readonly RevisionDestinationAction[];
  readonly panelNote?: string;
  onChoose(
    sources: DestinationSources,
    destination: ExtensionVcsHistoryCommit,
    placementId?: string,
  ): void;
}
export interface RevisionDestinationOpenOptions {
  readonly sources: DestinationSources;
  readonly candidate?: ExtensionVcsHistoryCommit;
  readonly initialPlacementId?: string;
}

/** Use the common legend planner for both row reservation and the actual panel. */
export function planRevisionDestinationPanel(
  operationLabel: string,
  frame: Pick<HistoryMutationModalFrame, "terminalWidth">,
  actions: ConfirmDialogAction[],
  placements: ConfirmDialogAction[],
  panelNote?: string,
): RevisionDestinationPanelLayout {
  const width = Math.max(1, frame.terminalWidth - 2);
  const title = fitText(sanitizeTerminalLine(`Choose ${operationLabel} destination`), width, "…");
  const actionRows = layoutDialogActionRows(actions, width);
  const actionWidth =
    actions.reduce(
      (count, action) => count + measureTextWidth(`${action.keyLabel} ${action.label}`) + 2,
      0,
    ) +
    Math.max(0, actions.length - 1) * 3;
  const split = actionRows.length > 1 || measureTextWidth(title) + actionWidth + 1 > width;
  const placementRows = layoutDialogActionRows(placements, width);
  return {
    title,
    titleWidth: split ? width : Math.max(1, width - actionWidth),
    split,
    actionRows,
    placementRows,
    rows:
      3 +
      (split ? actionRows.length : 0) +
      (placements.length ? placementRows.length + 1 : 0) +
      (panelNote === undefined ? 0 : 1),
  };
}

/** Build neutral legends so a host can reserve the same dock before opening it. */
function destinationLegends(host: RevisionDestinationHost) {
  return {
    actions: [
      { id: "choose", keyLabel: "Enter", label: "Preview", run: () => {} },
      ...(host.actions ?? []).map((action) => ({
        id: action.id,
        keyLabel: action.key,
        label: action.label,
        run: () => {},
      })),
      { id: "cancel", keyLabel: "Esc", label: "Cancel", run: () => {} },
    ],
    placements: (host.placements ?? []).map((placement) => ({
      id: placement.id,
      keyLabel: placement.key,
      label: `[${placement.label}]`,
      run: () => {},
    })),
  };
}

/** Return the measured dock rows, including narrow legends, placements and a one-line note. */
export function revisionDestinationPanelRows(
  host: RevisionDestinationHost,
  frame: Pick<HistoryMutationModalFrame, "terminalWidth">,
): number {
  const legends = destinationLegends(host);
  return planRevisionDestinationPanel(
    host.operationLabel,
    frame,
    legends.actions,
    legends.placements,
    host.panelNote,
  ).rows;
}

const activeModes = new WeakMap<HistoryMutationFlow, symbol>();
/** Compare the exact configured key, retaining shifted host shortcuts before navigation passes through. */
function destinationKeyMatches(key: KeyEvent, expected: string) {
  const actual =
    key.sequence?.length === 1
      ? key.sequence
      : key.shift && key.name.length === 1
        ? key.name.toUpperCase()
        : key.name;
  return actual === expected;
}

/** Open one candidate mode; reopening never creates another cancellation-highlight authority. */
export function openRevisionDestinationMode(
  flow: HistoryMutationFlow,
  host: RevisionDestinationHost,
  options: RevisionDestinationOpenOptions,
): () => void {
  if (!options.sources.length) throw new Error("A destination mode requires at least one source.");
  const placements = host.placements ?? [];
  if (
    options.initialPlacementId !== undefined &&
    !placements.some((placement) => placement.id === options.initialPlacementId)
  )
    throw new Error("The initial destination placement is not available.");
  const token = Symbol("destination");
  activeModes.set(flow, token);
  const sources = Object.freeze([...options.sources]) as DestinationSources;
  let placementId = options.initialPlacementId ?? placements[0]?.id;
  let found = options.candidate && !flow.highlight(options.candidate) ? options.candidate : null;
  let owner: HistoryMutationModalOwner | null = null;
  let initialHighlight: number | undefined;
  let ended = false;
  const current = () => !ended && activeModes.get(flow) === token && owner?.isCurrent() === true;
  /** Follow loaded history focus, retaining a found unloaded commit only until focus moves. */
  const state = (): RevisionDestinationState => {
    const highlight = owner?.readHighlight();
    if (found && highlight?.generation !== initialHighlight) found = null;
    return Object.freeze({ sources, candidate: found ?? highlight?.commit ?? null, placementId });
  };
  /** Refuse a source locally and ask host eligibility only for the current destination. */
  const refusal = (value: RevisionDestinationState) => {
    if (!value.candidate) return "No revision is highlighted.";
    if (sources.some((source) => source.revisionId === value.candidate!.revisionId))
      return "This is the source. Pick another revision as the destination.";
    const answer = host.availability(value.candidate, "destination", value.placementId);
    return answer.kind === "eligible" ? null : answer.reason;
  };
  let closeSlot = () => {};
  /** Close only this mode; the retained flow restores its original invocation context. */
  const close = () => {
    if (!current()) return;
    ended = true;
    activeModes.delete(flow);
    closeSlot();
  };
  /** Forward an eligible complete choice once; the host replaces the slot with its next step. */
  const choose = () => {
    if (!current()) return;
    const value = state();
    if (refusal(value) || !value.candidate) return;
    ended = true;
    activeModes.delete(flow);
    host.onChoose(value.sources, value.candidate, value.placementId);
  };
  /** Republish presentation-only placement changes and recheck the candidate on the next frame. */
  const setPlacement = (id: string) => {
    if (current()) {
      placementId = id;
      // The retained flow replaces its wrapped slot on every publication.
      closeSlot = flow.openModal(modal);
    }
  };
  const modal: HistoryMutationModal = {
    attach(nextOwner) {
      owner = nextOwner;
      // Placement republication keeps the same found-candidate lifetime.
      initialHighlight ??= owner.readHighlight().generation;
    },
    presentation: "docked",
    rows: (frame) => revisionDestinationPanelRows(host, frame),
    statusLine: () => refusal(state()) ?? "Choose the destination, then preview.",
    rowMark(commit) {
      const value = state();
      if (sources.some((source) => source.revisionId === commit.revisionId))
        return { tags: ["source"] };
      if (!found && commit.revisionId === value.candidate?.revisionId)
        return { tags: ["destination"], muted: Boolean(refusal(value)) };
      return null;
    },
    render(frame) {
      const value = state();
      const reason = refusal(value);
      const legends = destinationLegends(host);
      const actions = legends.actions.map((action) => ({
        ...action,
        run:
          action.id === "choose"
            ? () => {
                if (current()) owner!.enqueue(choose);
              }
            : action.id === "cancel"
              ? close
              : () => {
                  if (current()) host.actions?.find((item) => item.id === action.id)?.run(state());
                },
      }));
      const placementActions = placements.map((placement) => ({
        id: placement.id,
        keyLabel: placement.key,
        label: placement.id === placementId ? `[${placement.label}]` : placement.label,
        run: () => setPlacement(placement.id),
      }));
      const reserved = planRevisionDestinationPanel(
        host.operationLabel,
        frame,
        legends.actions,
        legends.placements,
        host.panelNote,
      );
      const layout = {
        ...reserved,
        actionRows: reserved.actionRows.map((row) =>
          row
            .filter((action) => !reason || action.id !== "choose")
            .map((action) => ({
              ...action,
              run: actions.find((actual) => actual.id === action.id)!.run,
            })),
        ),
        placementRows: reserved.placementRows.map((row) =>
          row.map((action) => {
            const actual = placementActions.find((actual) => actual.id === action.id)!;
            return {
              ...action,
              label: fitText(actual.label, measureTextWidth(action.label), "…"),
              run: actual.run,
            };
          }),
        ),
      };
      const describe = (commit: ExtensionVcsHistoryCommit) =>
        sanitizeTerminalLine(`${commit.displayId} ${commit.revisionId} ${commit.subject}`);
      return createElement(RevisionDestinationPanel, {
        layout,
        width: frame.terminalWidth,
        source: `Source: ${sources.map(describe).join(", ")}`,
        destination: `Destination: ${value.candidate ? (found || !historyShowsDestination(frame, value.candidate.revisionId, layout.rows, false) ? sanitizeTerminalLine(`${value.candidate.displayId} ${value.candidate.revisionId} · not in view ${value.candidate.subject}`) : describe(value.candidate)) : "not chosen"}`,
        hint: placements.length
          ? sanitizeTerminalLine(
              placements.find((placement) => placement.id === placementId)?.hint ?? "",
            )
          : undefined,
        note: host.panelNote === undefined ? undefined : sanitizeTerminalLine(host.panelNote),
        theme: frame.theme,
      });
    },
    handleKey(key) {
      if (!current()) return false;
      if (
        key.eventType === "release" ||
        key.ctrl ||
        key.meta ||
        key.option ||
        key.super ||
        key.hyper
      )
        return false;
      const action = host.actions?.find((action) => destinationKeyMatches(key, action.key));
      const placement = placements.find((placement) => destinationKeyMatches(key, placement.key));
      const owned = Boolean(
        action || placement || ["escape", "enter", "return"].includes(key.name),
      );
      if (key.eventType === "repeat" || key.repeated) return owned;
      if (action) {
        action.run(state());
        return true;
      }
      if (placement) {
        setPlacement(placement.id);
        refusal(state());
        return true;
      }
      if (key.name === "escape") {
        close();
        return true;
      }
      if (key.name === "enter" || key.name === "return") {
        choose();
        return true;
      }
      return false;
    },
  };
  closeSlot = flow.openModal(modal);
  return close;
}
