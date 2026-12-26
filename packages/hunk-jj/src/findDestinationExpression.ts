/** Build bounded destination-search expressions without changing the history query. */
import { quoteRevsetString } from "./history";

/** Keep bookmark/tag text quoted and isolate ambiguous ID lookup from name matches. */
export function buildJjFindDestinationExpressions(text: string) {
  const value = text.trim();
  if (!value) return { refused: "Type part of a bookmark or tag name, or a revision ID." };
  if (value.length > 1024)
    return { refused: "Use 1024 characters or fewer to find a destination." };
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value))
    return { refused: "Remove control characters to find a destination." };
  const quoted = quoteRevsetString(value);
  // `/0` names one version of a divergent revision, as its row shows it.
  const isId = /^[a-zA-Z0-9]+(?:\/[0-9]+)?$/.test(value);
  return {
    names: `bookmarks(substring-i:${quoted}) | tags(substring-i:${quoted})`,
    ...(isId ? { id: `present(${value})` } : {}),
  };
}
