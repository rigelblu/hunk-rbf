/**
 * Declares the one flow every history mutation command calls.
 *
 * Inside an established retained visit, a command validates targets, optionally
 * opens its picker or mode in the modal slot, then starts a request. The flow owns
 * that: prepare, confirmation, Apply, refresh and result. A feature supplies
 * words and a modal, never a dialog of its own in `LogApp`.
 */
import type { KeyEvent } from "@opentui/core";
import type { ReactNode } from "react";
import type {
  ExtensionVcsHistoryCommit,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationRevisionRef,
} from "../../extension-api/types";
import type { AppTheme } from "../themes";

/** How many revisions a kind takes from the shared target rule. */
export type HistoryMutationArity = "one" | "one-or-more";

/** A choice on the confirmation that changes the request. The flow prepares again and shows the new preview. */
export interface HistoryMutationToggle {
  id: string;
  /** The text the user reads, for example "Skip revisions emptied by this move". */
  label: string;
  /** The few words the action row shows beside the key and the state, for example "skip emptied". */
  shortLabel: string;
  /** The key that flips it while the confirmation is open. */
  key: string;
  isOn(request: ExtensionVcsMutationRequest): boolean;
  apply(request: ExtensionVcsMutationRequest, on: boolean): ExtensionVcsMutationRequest;
}

export interface HistoryMutationStartOptions {
  /** Synchronously reopen the picker with the shown/refused request, after cleanup. Do not defer flow calls. */
  reopen?: (previous: ExtensionVcsMutationRequest) => undefined;
  toggles?: readonly HistoryMutationToggle[];
}

/** What the flow hands a modal each time it renders, so it follows a live appearance change. */
export interface HistoryMutationModalFrame {
  /** Reserve the mounted query/task rows before budgeting lower messages and focused history. */
  historyHeaderRows?: number;
  /** Measure the complete focused entry using the current row projection, including annotations. */
  historyEntryRows?: number;
  /** Reserve actual chrome before dividing the remaining rows between history and the dock. */
  historyBodyRows?: number;
  theme: AppTheme;
  terminalWidth: number;
  terminalHeight: number;
  /** The history's highlighted row. In a docked mode it is the candidate. */
  highlighted: ExtensionVcsHistoryCommit | null;
  /** Open the existing unresolved-mark recovery overlay. */
  reviewMarks?: () => void;
  /**
   * Copy `text` through the existing terminal clipboard; `shownId` is the ID the screen paints,
   * which the copy notice names.
   */
  copyRevision?: (text: string, shownId?: string) => void;
  /** The wheel scrolled history away from the highlight (a detached view is set). */
  historyDetached?: boolean;
  /**
   * Whether a row of `revisionId`'s first line is on screen in history beside a dock of
   * `dockRows` rows. A pin reserves its rows first, so its own presence never changes the answer.
   */
  revisionInView?: (revisionId: string, dockRows: number) => boolean;
}

/** What a docked mode draws on one history row while it is open. */
export interface HistoryMutationRowMark {
  /** Short tags drawn on the row, for example "source" or "destination". */
  tags: readonly string[];
  /** Draw the row muted, for a row the mode will not accept. */
  muted?: boolean;
}

/** Read live focus and liveness from the retained visit that owns one mounted slot. */
export interface HistoryMutationModalOwner {
  isCurrent(): boolean;
  /** Serialize an action after pending navigation and discard it if this slot is replaced. */
  enqueue(action: () => void): void;
  readHighlight(): {
    readonly commit: ExtensionVcsHistoryCommit | null;
    readonly generation: number;
  };
}

/** A dialog or a mode of yours, mounted in the flow's one slot. */
export interface HistoryMutationModal {
  /** Capture owner facts before publication; attaching must not mutate the flow. */
  attach?(owner: HistoryMutationModalOwner): void;
  /**
   * overlay: a dialog over the list that takes every key.
   * docked: a panel under the list. The list stays visible and live, and the flow's navigation keys keep working.
   */
  presentation: "overlay" | "docked";
  render(frame: HistoryMutationModalFrame): ReactNode;
  /** Docked only: how many terminal rows your panel takes. The flow takes them from the bottom of the list. */
  rows?(frame: HistoryMutationModalFrame): number;
  /** Docked only: the sentence that replaces the view's status line while the mode is open. */
  statusLine?(frame: HistoryMutationModalFrame): string;
  /** Docked only: the mark for one visible row, or null. Called for visible rows on every render, so keep it cheap and pure. */
  rowMark?(
    commit: ExtensionVcsHistoryCommit,
    frame: HistoryMutationModalFrame,
  ): HistoryMutationRowMark | null;
  /**
   * Every key except Ctrl+C, which the flow handles itself. Return true when you took the key.
   * `frame` is built at the moment of the key: `highlighted` is read from the controller then, not from the last render.
   */
  handleKey(key: KeyEvent, frame: HistoryMutationModalFrame): boolean;
}

export interface HistoryMutationFlow {
  /** Validates current targets/arity/immutability; reports a history notice and returns null when refused. Does not create a visit. */
  resolveTargets(arity: HistoryMutationArity): readonly ExtensionVcsHistoryCommit[] | null;
  /** Within an established visit, runs prepare, confirmation, Apply, refresh and result. */
  start(request: ExtensionVcsMutationRequest, options?: HistoryMutationStartOptions): void;
  /** Within an established visit, mounts a picker/mode. Its current closer cancels the visit; replaced closers do nothing. */
  openModal(modal: HistoryMutationModal): () => void;
  /** Moves the history's highlight to this revision when it is a loaded row. Returns false when it is not loaded. */
  highlight(commit: ExtensionVcsHistoryCommit): boolean;
}

/** Builds the references a request names its history rows by, keeping the list non-empty for the request's type. */
export function toHistoryMutationRevisionRefs(
  commits: readonly [ExtensionVcsHistoryCommit, ...ExtensionVcsHistoryCommit[]],
): [ExtensionVcsMutationRevisionRef, ...ExtensionVcsMutationRevisionRef[]] {
  const [first, ...rest] = commits;
  return [toHistoryMutationRevisionRef(first), ...rest.map(toHistoryMutationRevisionRef)];
}

/** Builds the reference a request names a history row by. */
export function toHistoryMutationRevisionRef(
  commit: ExtensionVcsHistoryCommit,
): ExtensionVcsMutationRevisionRef {
  return { revisionId: commit.revisionId, logicalId: commit.logicalId };
}

/**
 * Whether history shows a chosen destination's first line beside a dock of `dockRows`. Without a
 * mounted history to ask, a Find choice counts as out of view and any other choice as in view.
 */
export function historyShowsDestination(
  frame: HistoryMutationModalFrame,
  revisionId: string,
  dockRows: number,
  found: boolean,
) {
  return frame.revisionInView ? frame.revisionInView(revisionId, dockRows) : !found;
}
