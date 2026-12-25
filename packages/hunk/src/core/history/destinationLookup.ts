/** Declare the private expression builder and borrowed query cursor used by destination search. */
import type { HistoryQueryReplacement } from "./queryReplacement";

/** Keep provider syntax in app composition while the history view owns search interaction. */
export interface HistoryDestinationLookup {
  expressions(text: string): { names: string; id?: string } | { refused: string };
  query: HistoryQueryReplacement;
}
