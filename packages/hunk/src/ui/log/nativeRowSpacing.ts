/** A graph line that only continues lanes: `│` or `|` and spaces, nothing else. */
export const PLAIN_LANE_LINE = /^[ │|]*$/u;

/**
 * Decides whether a jj-style revision needs its third row for the graph alone.
 *
 * The provider always sends a third body line. One that merely continues lanes carries nothing, and
 * `jj log` leaves it out. Any other graph character (a connector, `~`) keeps the row, so the lanes
 * still meet. It reads only the provider's line, so an operation label or a clock tick can't change
 * the answer.
 */
export function drawsNativeThirdLine(thirdBodyLine: string): boolean {
  return !PLAIN_LANE_LINE.test(thirdBodyLine);
}
