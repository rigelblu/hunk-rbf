import { describe, expect, test } from "bun:test";
import { drawsNativeThirdLine } from "./nativeRowSpacing";

describe("drawsNativeThirdLine", () => {
  test("leaves out a line that only continues lanes", () => {
    for (const thirdBodyLine of ["│  ", "│ │", "| |", ""])
      expect(drawsNativeThirdLine(thirdBodyLine)).toBe(false);
  });

  test("keeps a connector or a cut marker", () => {
    for (const thirdBodyLine of ["├─╯", "│ ├─╮", "|/", "~"])
      expect(drawsNativeThirdLine(thirdBodyLine)).toBe(true);
  });
});
