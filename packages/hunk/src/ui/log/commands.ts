import type { KeyEvent } from "@opentui/core";
import {
  HISTORY_COMMAND_CATALOG,
  type HistoryCommandCatalogEntry,
  type HistoryCommandHelpSection,
  type HistoryCommandId,
} from "../../core/run/historyCommandCatalog";
import { matchesAnyKeyChord } from "../../lib/commandKeys";
import type { HelpSection } from "../lib/helpContent";
import { formatKeyChord, type CommandKeyDefaults } from "../lib/keymap";
import type { AppCommand, ResolvedCommandKeys } from "../lib/appCommands";
import type { HistoryOperationSnapshot } from "./historyOperationTypes";
import type { LogSnapshot } from "./controller";

export type { HistoryCommandId } from "../../core/run/historyCommandCatalog";

/** What each canonical history command does in the terminal history surface. */
export type HistoryCommandHandlers = Record<
  HistoryCommandId,
  (key: KeyEvent, entry: HistoryCommandCatalogEntry) => void
>;

export interface BuildHistoryCommandsOptions {
  getSnapshot: () => LogSnapshot;
  handlers: HistoryCommandHandlers;
  resolvedKeys?: ResolvedCommandKeys;
  getOperation?: () => Pick<HistoryOperationSnapshot, "visit" | "phase"> &
    Partial<Pick<HistoryOperationSnapshot, "operation" | "modal">>;
  canSwitchRepository?: boolean;
}

/** Return the history command defaults consumed by shared keymap resolution. */
export function historyCommandKeyDefaults(): readonly CommandKeyDefaults[] {
  return HISTORY_COMMAND_CATALOG.map((entry) => ({
    id: entry.id,
    aliases: entry.aliases,
    defaultKeys: entry.defaultKeys,
  }));
}

/** What a command does, and is called, while the user is inside a file list. */
const FILE_LIST_TITLES: Partial<Record<HistoryCommandId, string>> = {
  "hunk.history.toggleRevisionSelection": "Select/unselect file",
  "hunk.history.previousCommit": "Previous file",
  "hunk.history.nextCommit": "Next file",
  "hunk.history.pageUp": "Page up in files",
  "hunk.history.pageDown": "Page down in files",
  "hunk.history.halfPageUp": "Half page up in files",
  "hunk.history.halfPageDown": "Half page down in files",
  "hunk.history.jumpToFirst": "First file",
  "hunk.history.jumpToLast": "Last file",
  "hunk.history.hideFiles": "Back to the revision",
};

/** Apply context-sensitive availability consistently to keyboard and menus. */
export function isHistoryCommandEnabled(id: HistoryCommandId, snapshot: LogSnapshot) {
  const selected = snapshot.rows[snapshot.selected];
  if (snapshot.insideFiles && FILE_LIST_TITLES[id]) return true;
  if (
    id === "hunk.history.openSelection" ||
    id === "hunk.history.copyRevision" ||
    id === "hunk.history.showFiles" ||
    id === "hunk.history.startVisualSelection"
  )
    return Boolean(selected);
  if (id === "hunk.history.clearRevisionSelection")
    return snapshot.marks.length > 0 || Boolean(snapshot.pendingMarkEdits);
  if (id === "hunk.history.toggleRevisionSelection")
    return (
      Boolean(selected) &&
      snapshot.markStatus !== "refresh-failed" &&
      !snapshot.queryTransitionPending &&
      !snapshot.marks.some((mark) => mark.kind === "unresolved")
    );
  if (id === "hunk.history.editSummary" || id === "hunk.history.editDescription")
    return (
      Boolean(selected && !selected.commit.isImmutable) &&
      !snapshot.stagingGraph &&
      !snapshot.queryTransitionPending
    );
  // A graph switch waits for a running refresh by itself, so a refresh doesn't turn its key away.
  if (id === "hunk.history.toggleGraph")
    return !snapshot.stagingGraph && !snapshot.queryTransitionPending;
  if (id === "hunk.history.toggleNativeGraph")
    return (
      !snapshot.stagingGraph &&
      !snapshot.queryTransitionPending &&
      snapshot.supportsNativeGraph !== false
    );
  // A refresh turns none of these away. Abandon waits while it checks the marks, Undo and Redo use
  // no marks, and the others open once it has ended. A staging graph switch holds them all because
  // Esc belongs to that switch, and a revset query holds them while it replaces the view.
  if (
    id === "hunk.history.squash" ||
    id === "hunk.history.rebase" ||
    id === "hunk.history.splitFiles" ||
    id === "hunk.history.create" ||
    id === "hunk.history.changeWorkingCopy" ||
    id === "hunk.history.createBetween" ||
    id === "hunk.history.abandon" ||
    id === "hunk.history.undo" ||
    id === "hunk.history.redo"
  )
    return !snapshot.stagingGraph && !snapshot.queryTransitionPending;
  if (id === "hunk.history.toggleUnicode") return snapshot.graphStyle !== "native";
  if (id === "hunk.history.editRevset") return snapshot.query?.editable === true;
  if (id === "hunk.history.clearSelection")
    return (
      snapshot.selectionAnchor !== null ||
      snapshot.visualSelectionActive ||
      Boolean(snapshot.rangeWaiting)
    );
  // At the first or last row a key still brings a view the wheel scrolled away back to it.
  const isScrolledAway = Boolean(snapshot.detachedView);
  if (id === "hunk.history.previousCommit") return snapshot.selected > 0 || isScrolledAway;
  if (id === "hunk.history.extendPrevious")
    return snapshot.selected > 0 || isScrolledAway || Boolean(snapshot.navigating);
  if (
    id === "hunk.history.pageUp" ||
    id === "hunk.history.halfPageUp" ||
    id === "hunk.history.jumpToFirst"
  )
    return snapshot.selected > 0 || snapshot.entryScroll > 0 || isScrolledAway;
  if (
    id === "hunk.history.nextCommit" ||
    id === "hunk.history.extendNext" ||
    id === "hunk.history.jumpToLast"
  )
    return (
      !(snapshot.historyDone && snapshot.selected >= snapshot.rows.length - 1) || isScrolledAway
    );
  if (id === "hunk.history.pageDown" || id === "hunk.history.halfPageDown")
    // The last entry can be taller than the window, and only the controller knows its height.
    return Boolean(selected);
  if (id === "hunk.history.nextMatch" || id === "hunk.history.previousMatch")
    return Boolean(snapshot.search);
  if (id === "hunk.history.openFirstParent")
    return snapshot.selectionAnchor === null && Boolean(selected?.commit.parentRevisionIds.length);
  if (id === "hunk.history.openParent")
    return (
      snapshot.selectionAnchor === null && (selected?.commit.parentRevisionIds.length ?? 0) > 1
    );
  return true;
}

/**
 * Tell whether an action still holds history, its message included: then no key or click reaches
 * the file list, and its selection waits.
 */
export function holdsHistoryFiles({
  phase,
  modal,
}: Pick<HistoryOperationSnapshot, "phase"> & Partial<Pick<HistoryOperationSnapshot, "modal">>) {
  return phase !== "idle" && !(phase === "result" && !modal);
}

/**
 * Tell whether an action has the rows of the file list. A Split by files leaves the list and its
 * marks on screen, because they say what it's about, until the message of a split that was made.
 */
export function hidesHistoryFiles(
  operation: Pick<HistoryOperationSnapshot, "phase"> &
    Partial<Pick<HistoryOperationSnapshot, "modal" | "splitFiles" | "result">>,
) {
  if (!holdsHistoryFiles(operation)) return false;
  return (
    !operation.splitFiles || (operation.phase === "result" && wasSplitRecorded(operation.result))
  );
}

/** Tell whether JJ recorded a split, whatever else is wrong with the result. */
export function wasSplitRecorded(result: HistoryOperationSnapshot["result"] | undefined) {
  return (
    result?.kind === "ran" &&
    result.change.kind === "read" &&
    result.change.value.operations.some((operation) => operation.isOwn && !operation.isSnapshot)
  );
}

/** Gate semantic command identities, so remapped keys cannot bypass an operation's phase. */
export function historyOperationCommandAllowed(
  id: HistoryCommandId,
  operation?: Pick<HistoryOperationSnapshot, "visit" | "phase"> &
    Partial<Pick<HistoryOperationSnapshot, "operation" | "modal">>,
) {
  if (operation?.operation === "split" && operation.phase !== "idle") return id === "hunk.app.quit";
  // The list is out of the way while an action is open, and back with its result.
  if (id === "hunk.history.showFiles" || id === "hunk.history.hideFiles")
    return !operation || !holdsHistoryFiles(operation);
  if (!operation?.visit || operation.operation === "describe") return true;
  if (
    [
      "hunk.history.create",
      "hunk.history.changeWorkingCopy",
      "hunk.history.createBetween",
      "hunk.history.clearSelection",
      "hunk.history.toggleRevisionSelection",
      "hunk.history.clearRevisionSelection",
      "hunk.history.editRevset",
      "hunk.history.editSummary",
      "hunk.history.editDescription",
      "hunk.history.toggleGraph",
      "hunk.history.toggleNativeGraph",
      "hunk.history.toggleMinimal",
      "hunk.history.openSelection",
      "hunk.history.openFirstParent",
      "hunk.history.openParent",
    ].includes(id)
  )
    return false;
  if (
    [
      "hunk.history.refresh",
      "hunk.history.startVisualSelection",
      "hunk.history.extendPrevious",
      "hunk.history.extendNext",
    ].includes(id)
  )
    return false;
  return true;
}

/** Bind canonical history command identity to live terminal handlers. */
export function buildHistoryCommands({
  getSnapshot,
  handlers,
  resolvedKeys,
  getOperation,
  canSwitchRepository = false,
}: BuildHistoryCommandsOptions): AppCommand[] {
  return HISTORY_COMMAND_CATALOG.map((entry) => {
    const keys = resolvedKeys?.get(entry.id) ?? entry.defaultKeys;
    return {
      id: entry.id,
      aliases: entry.aliases,
      title:
        entry.id === "hunk.history.openSelection"
          ? getSnapshot().selectionAnchor !== null || getSnapshot().visualSelectionActive
            ? "Open review range"
            : getSnapshot().marks.length > 0
              ? "Open highlighted revision"
              : entry.title
          : getSnapshot().insideFiles && FILE_LIST_TITLES[entry.id as HistoryCommandId]
            ? FILE_LIST_TITLES[entry.id as HistoryCommandId]!
            : entry.id === "hunk.history.toggleRevisionSelection"
              ? getSnapshot().marks.some(
                  (mark) =>
                    mark.kind === "resolved" &&
                    mark.revisionId ===
                      getSnapshot().rows[getSnapshot().selected]?.commit.revisionId,
                )
                ? "Unselect revision"
                : "Select revision"
              : entry.id === "hunk.history.toggleUnicode" && getSnapshot().graphStyle === "native"
                ? "Unicode lines (JJ config)"
                : entry.title,
      keys,
      keyLabels: keys.map(formatKeyChord),
      defaultKeys: entry.defaultKeys,
      isEnabled: () =>
        (entry.id !== "hunk.app.switchRepository" || canSwitchRepository) &&
        isHistoryCommandEnabled(entry.id as HistoryCommandId, getSnapshot()) &&
        historyOperationCommandAllowed(entry.id as HistoryCommandId, getOperation?.()),
      publicToExtensions: entry.publicToExtensions,
      verticalDirection: entry.verticalDirection,
      closesMenu: entry.closesMenu,
      match: matchesAnyKeyChord(keys),
      run: (key) => handlers[entry.id as HistoryCommandId](key, entry),
    };
  });
}

/** Find the canonical history definition used by menus and tests. */
export function historyCommand(id: HistoryCommandId) {
  return HISTORY_COMMAND_CATALOG.find((entry) => entry.id === id)!;
}

/** Build history help from effective session bindings rather than shipped defaults. */
export function buildHistoryHelpSections(
  commands: readonly AppCommand[],
  operation?: Pick<HistoryOperationSnapshot, "phase" | "operation"> &
    Partial<Pick<HistoryOperationSnapshot, "creationEntry" | "canMoveDescendants">>,
): readonly HelpSection[] {
  const order: readonly HistoryCommandHelpSection[] = ["Navigation", "Commit", "Application"];
  const byId = new Map(commands.map((command) => [command.id, command]));
  const destination = operation?.phase === "destination";
  const creation =
    operation?.operation === "create" &&
    operation.creationEntry === "insert" &&
    ["creation", "preparing", "confirmation"].includes(operation.phase);
  const context = operation
    ? { visit: Symbol("help"), phase: operation.phase, operation: operation.operation }
    : undefined;
  const sections: HelpSection[] = order.map((title) => ({
    title,
    rows: HISTORY_COMMAND_CATALOG.filter((entry) => entry.helpSection === title)
      .map((entry) => ({ entry, command: byId.get(entry.id) }))
      .filter(
        ({ entry, command }) =>
          command !== undefined &&
          (entry.id !== "hunk.app.switchRepository" || command.isEnabled?.() !== false) &&
          command.keyLabels.length > 0 &&
          ((!destination &&
            !creation &&
            (operation?.operation !== "split" || operation.phase === "idle")) ||
            historyOperationCommandAllowed(entry.id as HistoryCommandId, context)),
      )
      .map(({ command }) => ({
        keys: command!.keyLabels.filter((label) => !creation || label !== "Space").join(" / "),
        description: command!.title.toLocaleLowerCase(),
      }))
      .filter((row) => row.keys.length > 0),
  }));
  if (operation?.operation === "split" && operation.phase !== "idle")
    sections.unshift({
      title: "Split",
      rows: [
        ...(operation.phase === "confirmation"
          ? [{ keys: "Enter", description: "split the ready captured revision" }]
          : []),
        {
          keys: "Esc",
          description: operation.phase === "result" ? "close this result" : "cancel this action",
        },
        { keys: "PgUp / PgDn", description: "scroll messages when they overflow" },
      ],
    });
  else if (creation)
    sections.unshift({
      title: "New between",
      rows: [
        { keys: "Space", description: "select/unselect Before" },
        { keys: "Enter", description: "create when ready" },
        { keys: "Esc", description: "cancel this action" },
      ],
    });
  else if (destination)
    sections.unshift({
      title: "Destination",
      rows: [
        {
          keys: "Enter",
          description:
            operation?.operation === "squash"
              ? "squash into the ready highlighted destination"
              : "rebase when the preview is ready",
        },
        { keys: "PgUp / PgDn", description: "scroll messages when they overflow" },
        { keys: "Esc", description: "cancel this action" },
        ...(operation?.operation === "rebase"
          ? [
              { keys: "o / A / B", description: "choose onto, after or before" },
              ...(operation.canMoveDescendants
                ? [{ keys: "s", description: "move with or without descendants" }]
                : []),
              { keys: "F", description: "find a destination" },
            ]
          : []),
      ],
    });
  return sections;
}
