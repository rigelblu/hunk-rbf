import { expect, test } from "bun:test";
import { continueGraphLanes } from "./graphLanes";

test.each([
  ["repeats plain lanes", "│ │", "│ │"],
  ["ends a lane at `~`", "│ ~", "│"],
  ["ends every lane at the last `~`", "~", ""],
  ["keeps a lane that skips revisions", "╷ │", "╷ │"],
  ["keeps it in the square style", "· │", "· │"],
  ["keeps it in the ascii style", ". |", ". |"],
  ["ends the lane a join takes in", "├─╯", "│"],
  ["goes on below a lane that starts", "├─╮", "│ │"],
  ["goes on below a square lane that starts", "├─┐", "│ │"],
  ["goes past a crossing", "├─┼─╯", "│ │"],
  ["follows a leaning lane to the right", "| \\", "|  |"],
  ["ends a leaning lane at its left", "|  |/ |", "|  |  |"],
  ["skips the revision itself", "│ ○", "│"],
])("%s", (_name, line, below) => {
  expect(continueGraphLanes(line)).toBe(below);
});
