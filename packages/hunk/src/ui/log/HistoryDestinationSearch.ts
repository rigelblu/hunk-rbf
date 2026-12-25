/** Retain one docked destination search while history keeps its source and query. */
import type { HistoryDestinationLookup } from "../../core/history/destinationLookup";
import { historyQueryFailureReason } from "./queryReplacement";
import { findHistoryDestinations, type HistoryDestinationMatch } from "./findDestination";

export interface HistoryDestinationSearchState {
  /** Distinguish reopened panels within the same destination visit and attempt. */
  readonly instance: symbol;
  readonly draft: string;
  readonly phase: "empty" | "typed" | "searching" | "matches" | "no-match" | "failed";
  readonly matches: readonly HistoryDestinationMatch[];
  readonly overflow: boolean;
  readonly selected: number;
  readonly reason: string;
}

/** Word search readiness without promising that a bounded page is complete. */
export function historyDestinationSearchStatus(state: HistoryDestinationSearchState) {
  switch (state.phase) {
    case "empty":
      return "Type part of a bookmark or tag name, or a revision ID.";
    case "typed":
      return "Enter searches.";
    case "searching":
      return "Searching…";
    case "failed":
      return "Search failed.";
    case "no-match":
      return state.overflow
        ? "More than 20 matches. Type more to narrow."
        : `No bookmark, tag or revision matches "${state.draft.trim()}".`;
    case "matches":
      return state.overflow
        ? "More than 20 matches. Type more to narrow."
        : state.matches.length === 1
          ? "1 match. Enter makes it the destination."
          : `${state.matches.length} matches. Enter makes the highlighted one the destination.`;
  }
}

/** Abort stale reads, reject late publications, and await every opened cursor on close. */
export class HistoryDestinationSearch {
  private state: HistoryDestinationSearchState = Object.freeze({
    instance: Symbol("destination-search"),
    draft: "",
    phase: "empty",
    matches: [],
    overflow: false,
    selected: 0,
    reason: "",
  });
  private generation = 0;
  private abort: AbortController | null = null;
  private closed = false;
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly lookup: HistoryDestinationLookup,
    private readonly onChange: (state: HistoryDestinationSearchState) => void,
  ) {}

  getSnapshot() {
    return this.state;
  }

  /** Change only the search draft; old matches can never remain executable after an edit. */
  edit(draft: string) {
    if (this.closed || draft === this.state.draft) return;
    this.generation += 1;
    this.abort?.abort();
    this.publish({
      draft,
      phase: draft.trim() ? "typed" : "empty",
      matches: [],
      overflow: false,
      selected: 0,
      reason: "",
    });
  }

  /** Start one bounded query for Enter; a repeated Enter cannot dispatch another pending read. */
  submit(): Promise<void> {
    if (this.closed || this.state.phase === "searching" || !this.state.draft.trim())
      return Promise.resolve();
    const generation = ++this.generation;
    this.abort?.abort();
    const abort = new AbortController();
    this.abort = abort;
    const draft = this.state.draft;
    this.publish({ phase: "searching", matches: [], overflow: false, selected: 0, reason: "" });
    const current = () => !this.closed && !abort.signal.aborted && this.generation === generation;
    const work = (async () => {
      try {
        const found = await findHistoryDestinations(this.lookup, draft, abort.signal);
        if (current())
          this.publish({
            phase: found.matches.length ? "matches" : "no-match",
            matches: Object.freeze([...found.matches]),
            overflow: found.overflow,
            selected: 0,
          });
      } catch (error) {
        if (current())
          this.publish({ phase: "failed", matches: [], reason: historyQueryFailureReason(error) });
      }
    })();
    this.pending.add(work);
    void work.then(
      () => this.pending.delete(work),
      () => this.pending.delete(work),
    );
    return work;
  }

  /** Move only within the bounded matches, never the history highlight. */
  move(delta: number) {
    if (!this.closed && this.state.phase === "matches")
      this.publish({
        selected: Math.max(0, Math.min(this.state.matches.length - 1, this.state.selected + delta)),
      });
  }

  /** Return a match only from the current completed query. Choosing does not prepare or apply. */
  chosen(index = this.state.selected) {
    return !this.closed && this.state.phase === "matches"
      ? (this.state.matches[index]?.commit ?? null)
      : null;
  }

  /** Stop publishing immediately, then wait for all ignored late cursors to close. */
  async close() {
    this.closed = true;
    this.generation += 1;
    this.abort?.abort();
    await Promise.allSettled(this.pending);
  }

  /** Publish immutable presentation data only while this search owns its dock. */
  private publish(update: Partial<HistoryDestinationSearchState>) {
    if (this.closed) return;
    this.state = Object.freeze({ ...this.state, ...update });
    this.onChange(this.state);
  }
}
