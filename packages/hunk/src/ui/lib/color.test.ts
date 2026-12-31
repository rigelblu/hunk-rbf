import { describe, expect, test } from "bun:test";
import {
  blendHex,
  compositeHexOverlay,
  contrastRatio,
  ensureMinimumContrast,
  raiseContrastInHue,
  relativeLuminance,
  toOklch,
} from "./color";
import { THEMES } from "../themes";

describe("compositeHexOverlay", () => {
  test.each([
    ["#2e9e4859", "#dce8de", "#9fceaa"],
    ["#78081acc", "#efdddb", "#903341"],
    ["#2e9e4859", "#182d23", "#205430"],
    ["#78081acc", "#431720", "#6d0b1b"],
    ["#ff000080", "#0000ff", "#80007f"],
    ["#abcdef00", "#112233", "#112233"],
    ["#abcdefFF", "#112233", "#abcdef"],
  ])("composites %s over %s as %s", (overlay, background, expected) => {
    expect(compositeHexOverlay(overlay, background)).toBe(expected);
  });

  test("rejects invalid overlays and non-opaque backgrounds", () => {
    expect(compositeHexOverlay("#112233", "#ffffff")).toBeUndefined();
    expect(compositeHexOverlay("#11223380", "transparent")).toBeUndefined();
    expect(compositeHexOverlay("11223380", "#ffffff")).toBeUndefined();
    expect(compositeHexOverlay("#11223380", "ffffff")).toBeUndefined();
  });
});

describe("ensureMinimumContrast", () => {
  test("matches canonical WCAG luminance and contrast identities", () => {
    expect(relativeLuminance("#000000")).toBe(0);
    expect(relativeLuminance("#ffffff")).toBe(1);
    expect(contrastRatio("#000000", "#ffffff")).toBe(21);
    expect(contrastRatio("#777777", "#777777")).toBe(1);
  });

  test("preserves passing colors byte-for-byte", () => {
    expect(ensureMinimumContrast("#575279", "#dce8de")).toBe("#575279");
    expect(ensureMinimumContrast("#E0DEF4", "#385b5e")).toBe("#E0DEF4");
  });

  test.each([
    ["#ea9d34", "#dce8de", "#8a5d1f"],
    ["#ea9d34", "#bfddd0", "#7e551c"],
    ["#ea9d34", "#903341", "#f1be79"],
    ["#6e6a86", "#385b5e", "#cbc9d3"],
  ])("adjusts %s on %s by the smallest passing one-percent blend", (fg, bg, expected) => {
    const adjusted = ensureMinimumContrast(fg, bg);

    expect(adjusted).toBe(expected);
    expect(contrastRatio(adjusted, bg)).toBeGreaterThanOrEqual(4.5);

    const previousBlack = blendHex("#000000", fg, 0.4);
    const previousWhite = blendHex("#ffffff", fg, 0.4);
    if (expected === "#8a5d1f") {
      expect(contrastRatio(previousBlack, bg)).toBeLessThan(4.5);
      expect(contrastRatio(previousWhite, bg)).toBeLessThan(4.5);
    }
  });

  test("leaves non-hex terminal colors alone", () => {
    expect(ensureMinimumContrast("default", "transparent")).toBe("default");
  });
});

describe("raiseContrastInHue", () => {
  test("returns a passing color as it was spelled", () => {
    expect(raiseContrastInHue("#E0DEF4", "#385b5e")).toBe("#E0DEF4");
    expect(raiseContrastInHue("616e88", "#ffffff")).toBe("616e88");
    expect(raiseContrastInHue("default", "transparent")).toBe("default");
  });

  test("keeps the hue and the strength of every theme's colors, and stops at the ratio", () => {
    for (const theme of THEMES)
      for (const color of [
        theme.accent,
        theme.muted,
        theme.removedSignColor,
        theme.addedSignColor,
        theme.fileModified,
        theme.noteBorder,
      ])
        for (const background of [theme.background, theme.selectedHunk])
          for (const minimum of [3, 4.5]) {
            const raised = raiseContrastInHue(color, background, minimum);
            const where = `${theme.id} ${color} on ${background} at ${minimum}: ${raised}`;
            const ratio = contrastRatio(raised, background);
            expect(ratio, where).toBeGreaterThanOrEqual(minimum);
            if (contrastRatio(color, background) >= minimum) {
              expect(raised).toBe(color);
              continue;
            }
            expect(ratio, where).toBeLessThan(minimum + 0.4);
            const [before, after] = [toOklch(color), toOklch(raised)];
            // Eight bits a channel can round a color up a little.
            expect(after.chroma, where).toBeLessThanOrEqual(before.chroma + 0.002);
            if (before.chroma <= 0.02 || after.chroma <= 0.02) continue;
            const turn = Math.abs(((after.hue - before.hue + 540) % 360) - 180);
            expect(turn, where).toBeLessThanOrEqual(3);
          }
  });

  test("keeps more of a color than blending toward black does", () => {
    const strength = (hex: string) => toOklch(hex).chroma;
    const green = "#9fceaa";
    expect(strength(raiseContrastInHue(green, "#faf4ed"))).toBeGreaterThan(strength(green) * 0.95);
    expect(strength(ensureMinimumContrast(green, "#faf4ed"))).toBeLessThan(strength(green) * 0.65);
  });

  test("ends on black and white, on a middle gray and on a ratio nothing reaches", () => {
    expect(raiseContrastInHue("#000000", "#000000")).toBe("#767676");
    for (const [color, background] of [
      ["#808080", "#7f7f7f"],
      ["#ffffff", "#ffffff"],
      ["#ff0000", "#777777"],
    ] as const)
      expect(
        contrastRatio(raiseContrastInHue(color, background), background),
      ).toBeGreaterThanOrEqual(4.5);
    expect(["#000000", "#ffffff"]).toContain(raiseContrastInHue("#5bc0eb", "#777777", 30));
  });

  test("stays on its side of the background, and keeps its hue in the dark", () => {
    const light = raiseContrastInHue("#00ff00", "#767676");
    expect(relativeLuminance(light)).toBeGreaterThan(relativeLuminance("#767676"));
    expect(contrastRatio(light, "#767676")).toBeGreaterThanOrEqual(4.5);
    // Only white itself reads here, so the search has to reach it.
    for (const color of ["#ddffdd", "#00ffff", "#d3b21d", "#cccccc"])
      expect(relativeLuminance(raiseContrastInHue(color, "#767676")), color).toBeGreaterThan(0.95);
    // Even white is too close to this gray, so orange crosses over, and stays orange in the dark.
    const dark = raiseContrastInHue("#ff8800", "#8a8a8a");
    expect(relativeLuminance(dark)).toBeLessThan(relativeLuminance("#8a8a8a"));
    expect(contrastRatio(dark, "#8a8a8a")).toBeGreaterThanOrEqual(4.5);
    expect(Math.abs(toOklch(dark).hue - toOklch("#ff8800").hue)).toBeLessThan(10);
  });

  test("reads a color written without its #", () => {
    const raised = raiseContrastInHue("616e88", "#2e3440");
    expect(raised).toBe(raiseContrastInHue("#616e88", "#2e3440"));
    expect(contrastRatio(raised, "#2e3440")).toBeGreaterThanOrEqual(4.5);
  });
});
