import type { HistoryQueryView } from "./historyQueryView";

/** The rows history draws around its list, and what they cost it. */
export interface HistoryChrome {
  /** The menu keeps a row of its own. When it doesn't, an open menu draws over the first row. */
  hasMenuRow: boolean;
  /** Query rows under the menu. */
  top: HistoryQueryView["top"];
  /** A blank row separates what's above from the list. */
  hasSpacer: boolean;
  /**
   * Rows taken from the list beyond the menu row, the spacer and the status row that
   * `resolveLogViewportBodyHeight` always reserves. Negative when one of the first two is not drawn.
   */
  headerRows: number;
}

/**
 * Plans the rows around the list from what the user hid, the query's rows and the context lines
 * (the open operation, or the selection). The screen paints this plan and every body height is
 * counted from it, so a click always lands on the row it shows.
 *
 * Minimal keeps one row above the list. A context line takes that row, so opening an operation or
 * marking a revision never moves the list. The full view reuses the query's trailing blank row for
 * the same reason.
 */
export function planHistoryChrome({
  menuBar,
  minimal,
  query,
  contextRows,
}: {
  menuBar: boolean;
  minimal: boolean;
  query: HistoryQueryView;
  contextRows: number;
}): HistoryChrome {
  const hasMenuRow = menuBar && !minimal;
  const hasSpacer = !(minimal && contextRows > 0);
  const top = query.top.filter(
    (row, index) => !(contextRows && row.kind === "blank" && index === query.top.length - 1),
  );
  return {
    hasMenuRow,
    top,
    hasSpacer,
    headerRows:
      top.length + query.bottom.length + contextRows - (hasMenuRow ? 0 : 1) - (hasSpacer ? 0 : 1),
  };
}
