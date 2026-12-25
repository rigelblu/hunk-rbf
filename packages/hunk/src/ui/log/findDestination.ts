/** Read bounded destination matches without accepting a replacement history source. */
import type { HistoryDestinationLookup } from "../../core/history/destinationLookup";
import type { ExtensionVcsHistoryCommit, ExtensionVcsHistoryPage } from "../../extension-api/types";
import { historyQueryFailureReason } from "./queryReplacement";

export const HISTORY_DESTINATION_MATCH_LIMIT = 20;
export interface HistoryDestinationMatch {
  commit: ExtensionVcsHistoryCommit;
  byId: boolean;
}
export interface HistoryDestinationMatches {
  matches: readonly HistoryDestinationMatch[];
  overflow: boolean;
}

/** Close every opened cursor before returning either its page or its read failure. */
async function readDestinationExpression(
  lookup: HistoryDestinationLookup,
  expression: string,
  limit: number,
  signal: AbortSignal,
): Promise<{ page: ExtensionVcsHistoryPage } | { failed: string }> {
  signal.throwIfAborted();
  let source;
  try {
    source = await lookup.query.open({ kind: "expression", expression, maxCount: limit }, signal);
  } catch (error) {
    signal.throwIfAborted();
    return { failed: historyQueryFailureReason(error) };
  }
  let result: { page: ExtensionVcsHistoryPage } | { failed: string };
  try {
    signal.throwIfAborted();
    result = { page: await source.read({ limit, signal }) };
  } catch (error) {
    result = { failed: historyQueryFailureReason(error) };
  } finally {
    // Cleanup failures stay visible even for optional ID lookup; do not hide an unclosed cursor.
    await source.close();
  }
  signal.throwIfAborted();
  return result;
}

/** Preserve valid names when the separate ID prefix is ambiguous; reserve room for an exact ID. */
export async function findHistoryDestinations(
  lookup: HistoryDestinationLookup,
  text: string,
  signal: AbortSignal,
): Promise<HistoryDestinationMatches> {
  const expressions = lookup.expressions(text);
  if ("refused" in expressions) throw new Error(expressions.refused);
  const names = await readDestinationExpression(
    lookup,
    expressions.names,
    HISTORY_DESTINATION_MATCH_LIMIT + 1,
    signal,
  );
  if ("failed" in names) throw new Error(names.failed);
  const seen = new Set<string>();
  const matches: HistoryDestinationMatch[] = [];
  for (const commit of names.page.commits) {
    if (seen.has(commit.revisionId)) continue;
    seen.add(commit.revisionId);
    matches.push({ commit, byId: false });
  }
  let exact: HistoryDestinationMatch | undefined;
  if (expressions.id) {
    const id = await readDestinationExpression(lookup, expressions.id, 2, signal);
    if ("page" in id && id.page.done && id.page.commits.length === 1) {
      const commit = id.page.commits[0]!;
      if (!seen.has(commit.revisionId)) exact = { commit, byId: true };
    }
  }
  const overflow =
    !names.page.done || matches.length + (exact ? 1 : 0) > HISTORY_DESTINATION_MATCH_LIMIT;
  const bounded = matches.slice(0, HISTORY_DESTINATION_MATCH_LIMIT - (exact ? 1 : 0));
  if (exact) bounded.push(exact);
  return { matches: bounded, overflow };
}
