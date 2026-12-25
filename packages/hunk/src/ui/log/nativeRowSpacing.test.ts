import { describe, expect, test } from "bun:test";
import { drawsNativeThirdLine } from "./nativeRowSpacing";

describe("drawsNativeThirdLine", () => {
  test("comfortable spacing always draws the third line", () => {
    for (const thirdBodyLine of ["│  ", "", "├─╯", "~"])
      for (const hasSpill of [false, true])
        expect(drawsNativeThirdLine({ compactRows: false, thirdBodyLine, hasSpill })).toBe(true);
  });

  test("compact spacing drops a plain-lane line with no spill", () => {
    for (const thirdBodyLine of ["│  ", "│ │", "| |", ""])
      expect(drawsNativeThirdLine({ compactRows: true, thirdBodyLine, hasSpill: false })).toBe(
        false,
      );
  });

  test("compact spacing keeps a connector, a cut marker or a spill", () => {
    for (const thirdBodyLine of ["├─╯", "│ ├─╮", "|/", "~"])
      expect(drawsNativeThirdLine({ compactRows: true, thirdBodyLine, hasSpill: false })).toBe(
        true,
      );
    for (const thirdBodyLine of ["│  ", "│ │", ""])
      expect(drawsNativeThirdLine({ compactRows: true, thirdBodyLine, hasSpill: true })).toBe(true);
  });
});
