/** Characters of JJ's graph styles whose stroke leaves a cell downward, so its lane goes on. */
const DOWNWARD_STROKE = /[│├┤┬┼╮╭┐┌|+]/u;
/** How each style draws a lane that skips revisions the log leaves out. */
const SKIPPING_LANE = /[╷·.]/u;

/**
 * Continue the lanes of a jj-style revision's last graph line for rows that stand below it.
 *
 * Any other character ends there: `~`, a node, a join's sideways stroke. In the `ascii-large` style a
 * join leans, so `\` moves its lane one cell to the right, and `/` runs into the lane on its left.
 */
export function continueGraphLanes(line: string) {
  const vertical = /[|\\/+]/u.test(line) ? "|" : "│";
  const cells: string[] = [];
  for (const [column, character] of [...line].entries()) {
    if (DOWNWARD_STROKE.test(character)) cells[column] = vertical;
    else if (SKIPPING_LANE.test(character)) cells[column] = character;
    else if (character === "\\") cells[column + 1] = vertical;
  }
  return Array.from(cells, (cell) => cell ?? " ").join("");
}
