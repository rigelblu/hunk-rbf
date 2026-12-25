import { expect, test } from "bun:test";
import { isTerminalReadError } from "./mutationTerminalProcess";

test.each([
  [0, "darwin", false],
  [1, "darwin", true],
  [0, "linux", false],
  [1, "linux", false],
  [2, "linux", true],
] as const)("terminal exit status %i on %s is a read error: %p", (status, platform, expected) => {
  expect(isTerminalReadError(status, platform)).toBe(expected);
});
