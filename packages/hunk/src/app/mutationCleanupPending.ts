/** Keeps native ownership distinct from ordinary disposal errors during history shutdown. */
export class HistoryMutationCleanupPendingError extends Error {
  constructor() {
    super("History cleanup is not confirmed; the session still owns that work.");
    this.name = "HistoryMutationCleanupPendingError";
  }
}
