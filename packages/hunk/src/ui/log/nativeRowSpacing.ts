/** A graph line that only continues lanes: `│` or `|` and spaces, nothing else. */
export const PLAIN_LANE_LINE = /^[ │|]*$/u;

/** Inputs to the jj-style third-line decision for one revision. */
export interface NativeThirdLineInput {
  /** Whether Graph view (jj style) drops a third row that carries nothing. */
  compactRows: boolean;
  /** The provider's third body line: lane continuations, a connector, or `~`. */
  thirdBodyLine: string;
  /** Whether bookmarks or workspace names spilled from line 1 onto line 3. */
  hasSpill: boolean;
}

/**
 * Decides whether a jj-style revision draws its third row.
 *
 * Comfortable spacing always draws it. Compact spacing drops it only when it carries nothing: no
 * spilled names, and a graph line that merely continues lanes, which is what `jj log` leaves out.
 * Any other graph character (a connector, `~`) or a spill keeps the row, so compact never hides
 * content and the lanes still meet. It reads only the spacing, the provider's line and whether
 * names spilled, so an operation label or a clock tick can't change the answer.
 */
export function drawsNativeThirdLine({
  compactRows,
  thirdBodyLine,
  hasSpill,
}: NativeThirdLineInput): boolean {
  if (!compactRows || hasSpill) return true;
  return !PLAIN_LANE_LINE.test(thirdBodyLine);
}
