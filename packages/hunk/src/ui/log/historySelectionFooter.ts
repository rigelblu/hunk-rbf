/** Plan ordinary-history selection copy and clickable actions with effective key bindings. */
import type { LogSnapshot } from "./controller";
import type { HistoryCommandId } from "./commands";
import { formatKeyChord } from "../lib/keymap";
import type { ConfirmDialogAction } from "../components/chrome/ConfirmDialog";
import { measureTextWidth } from "../lib/text";

/** What the footer needs to know that the history snapshot doesn't say. */
export interface HistoryFooterFacts {
  provider: string;
  editableQuery: boolean;
  canReviewRange: boolean;
  /** The provider can change history. Git's can't. */
  hasOperations: boolean;
  canSwitchRepository: boolean;
  /** The refresh after an action failed, so every operation refuses until history is refreshed. */
  isOutOfDate: boolean;
  canEditSummary: boolean;
}

/**
 * Keep keys from the start until the next one and Menu no longer fit on one row. The toggle counts
 * as wide as `reservedToggle`, so moving the highlight never adds or removes a key.
 */
function fitFooterActions(
  actions: ConfirmDialogAction[],
  menu: ConfirmDialogAction,
  width: number,
  reservedToggle: string | null,
) {
  const separatorWidth = measureTextWidth(" · ");
  let used = measureTextWidth(`${menu.keyLabel} ${menu.label}`);
  const shown: ConfirmDialogAction[] = [];
  for (const action of actions) {
    const label =
      action.id === "hunk.history.toggleRevisionSelection" && reservedToggle
        ? reservedToggle
        : action.label;
    used += measureTextWidth(`${action.keyLabel} ${label}`) + separatorWidth;
    if (used > width) break;
    shown.push(action);
  }
  return [...shown, menu];
}

/**
 * Plan the status and the one row of keys under ordinary history. A key is there only when the
 * selection, the review range and the kind of history allow it. With nothing selected, a highlight
 * that can't change takes no key away, so the row stays still while the highlight moves. A key that
 * doesn't fit still works.
 */
export function planHistorySelectionFooter(
  snapshot: LogSnapshot,
  width: number,
  keys: ReadonlyMap<string, readonly string[]>,
  run: (id: HistoryCommandId) => unknown,
  openMenu: () => void,
  reviewUnresolved: () => void,
  reviewRangeCount: number | null,
  facts: HistoryFooterFacts,
) {
  const { marks } = snapshot;
  const highlightedId = snapshot.rows[snapshot.selected]?.commit.revisionId;
  const isHighlightSelected = marks.some(
    (mark) => mark.kind === "resolved" && mark.revisionId === highlightedId,
  );
  const unresolved = marks.filter((mark) => mark.kind === "unresolved").length;
  const hasSelection = marks.length > 0;
  const hasRange = reviewRangeCount !== null;
  const isEmpty = snapshot.rows.length === 0 && snapshot.historyDone;
  // A refresh that only checks the selection takes no key away: the keys wait for it.
  const isSelectionBroken = unresolved > 0 || Boolean(snapshot.markRefreshFailed);
  const canRecover = facts.hasOperations && !facts.isOutOfDate;
  const canOperate = canRecover && !isSelectionBroken && !isEmpty;
  const selectedIds = new Set(
    marks.flatMap((mark) => (mark.kind === "resolved" ? [mark.revisionId] : [])),
  );
  const hasImmutableSelected =
    hasSelection &&
    snapshot.rows.some(({ commit }) => commit.isImmutable && selectedIds.has(commit.revisionId));
  // Without a selection these act on the highlight, and refuse a review range.
  const hasSource = hasSelection || !hasRange;
  const actions: ConfirmDialogAction[] = [];
  const add = (id: HistoryCommandId, label: string, isThere = true) => {
    const key = keys.get(id)?.[0];
    if (key && isThere)
      actions.push({
        id,
        keyLabel: formatKeyChord(key),
        label,
        run: () => {
          run(id);
        },
      });
  };
  if (snapshot.insideFiles) {
    const { focusPath, selected: files } = snapshot.fileSelection!;
    const isSelected = focusPath !== null && files.has(focusPath);
    add("hunk.history.toggleRevisionSelection", `${isSelected ? "Unselect" : "Select"} file`);
    add("hunk.history.splitFiles", "Split", canRecover);
    add("hunk.history.hideFiles", "Back");
  } else {
    add(
      "hunk.history.toggleRevisionSelection",
      isHighlightSelected ? "Unselect" : "Select",
      !isSelectionBroken && !isEmpty,
    );
    add("hunk.history.clearRevisionSelection", "Clear", hasSelection);
    if (unresolved)
      actions.push({
        id: "unresolved",
        keyLabel: "r",
        label: "Review unresolved",
        run: reviewUnresolved,
      });
    // Edit summary always edits the highlight, so it would mislead beside a selection.
    add(
      "hunk.history.editSummary",
      "Edit summary",
      canOperate && !hasSelection && !hasRange && facts.canEditSummary,
    );
    add("hunk.history.create", "New", canOperate && hasSource);
    add("hunk.history.squash", "Squash", canOperate && hasSource && !hasImmutableSelected);
    add(
      "hunk.history.rebase",
      "Rebase",
      canOperate && !(hasSelection && hasRange) && !hasImmutableSelected,
    );
    add(
      "hunk.history.abandon",
      "Abandon",
      canOperate && hasSource && !hasImmutableSelected && marks.length < 2,
    );
    add("hunk.history.undo", "Undo", canRecover);
    add("hunk.history.openSelection", "Open", !isEmpty);
    add(
      "hunk.app.switchRepository",
      "Switch repository",
      facts.canSwitchRepository && !facts.isOutOfDate,
    );
  }
  const selectionStatus = snapshot.pendingMarkEdits
    ? `${snapshot.marks.length} selected · checking`
    : !snapshot.marks.length
      ? "No explicit selection"
      : `${snapshot.marks.length} selected${snapshot.markStatus === "checking" ? " · checking" : snapshot.markStatus === "refresh-failed" ? " · refresh failed" : unresolved ? ` · ${unresolved} unresolved` : ""}`;
  const rangeStatus = reviewRangeCount === null ? "" : `Review range: ${reviewRangeCount}`;
  const fixedStatus = [selectionStatus, rangeStatus].filter(Boolean).join(" · ");
  const hasMarks = Boolean(hasSelection || snapshot.pendingMarkEdits);
  const queryKey = facts.editableQuery ? keys.get("hunk.history.editRevset")?.[0] : undefined;
  const rangeKey = keys.get("hunk.history.startVisualSelection")?.[0];
  const contextHint =
    width >= 80
      ? [
          ...(queryKey ? [`${formatKeyChord(queryKey)} edit revset`] : []),
          ...(rangeKey && facts.canReviewRange ? [`${formatKeyChord(rangeKey)} Review range`] : []),
        ]
          .map((hint) => ` · ${hint}`)
          .join("")
      : "";
  const status =
    (width >= 60
      ? `${facts.provider} · ${snapshot.rows.length}${snapshot.historyDone ? " commits" : "+ commits"} · `
      : "") +
    fixedStatus +
    contextHint;
  return {
    status,
    /** Only what the user selected; empty when that is nothing. Minimal shows this alone. */
    selection: [hasMarks ? selectionStatus : "", rangeStatus].filter(Boolean).join(" · "),
    actions: fitFooterActions(
      actions,
      { id: "menu", keyLabel: "F10", label: "Menu", run: openMenu },
      width - 2,
      snapshot.insideFiles ? "Unselect file" : hasSelection ? "Unselect" : null,
    ),
  };
}
