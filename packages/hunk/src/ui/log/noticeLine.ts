/**
 * Composes the one line under history that says what the user should know.
 *
 * `LogController` keeps what was said, each thing with its kind, and derives the text from that and
 * from the rows on screen. Nothing edits the text itself, so a refresh can drop what new rows make
 * untrue and keep what nobody has read yet.
 */
export interface HistoryNotices {
  /** Problems found before the log opened, unread until something else is said. */
  readonly startup: readonly string[];
  /** The latest notice or progress. The controller's timer takes a notice away. */
  readonly said: string;
  /** Why the last page couldn't be read. It holds until rows are read again. */
  readonly pageError: string;
}

export const NO_NOTICES: HistoryNotices = { startup: [], said: "", pageError: "" };

/** Return the line's text. An empty list has nothing else to explain it, so the line does. */
export function historyNoticeText(
  { startup, said, pageError }: HistoryNotices,
  history: { rowCount: number; done: boolean; isAppliedQuery: boolean },
) {
  const news = said || pageError;
  // A revset applied in the session: its list says in place of the rows that nothing matches.
  const isEmpty = history.rowCount === 0 && history.done && !history.isAppliedQuery;
  return [news, ...startup, isEmpty && !news ? "No commits found." : ""]
    .filter(Boolean)
    .join(" • ");
}
