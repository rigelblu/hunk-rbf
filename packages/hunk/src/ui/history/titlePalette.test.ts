import { afterEach, describe, expect, test } from "bun:test";
import { BUNDLED_SHIKI_THEME_IDS } from "../../core/theme/catalog";
import { setDetectedTerminalColors } from "../../core/theme/terminalColors";
import { contrastRatio, raiseContrastInHue, toOklch } from "../lib/color";
import { monochromeLogTheme } from "../log/colorPolicy";
import { resolveTheme } from "../themes";
import { formatHistoryTitle, splitHistoryTitle } from "./title";
import { resolveHistoryTitlePalette } from "./titlePalette";

afterEach(() => setDetectedTerminalColors(undefined));

describe("history label colors", () => {
  test("keeps all fitted text intact and marks only the generated prefix and exact placeholder", () => {
    for (const subject of [
      "(no description set)",
      "Title (empty) (no description set)",
      "日本語 title",
    ]) {
      for (const isEmpty of [true, false, undefined]) {
        for (let width = 0; width < 55; width += 1) {
          const commit = { subject, isEmpty };
          const title = formatHistoryTitle(commit, width, "…");
          const spans = splitHistoryTitle(commit, title);
          expect(spans.map((span) => span.text).join("")).toBe(title);
          expect(spans.some((span) => span.role === "empty")).toBe(isEmpty === true);
          if (subject !== "(no description set)") {
            expect(spans.some((span) => span.role === "undescribed")).toBe(false);
          }
        }
      }
    }
    expect(
      splitHistoryTitle(
        { subject: "(no description set)", isEmpty: true },
        "(empty) (no description set)",
      ),
    ).toEqual([
      { text: "(empty)", role: "empty" },
      { text: " ", role: "text" },
      { text: "(no description set)", role: "undescribed" },
    ]);
  });

  test("keeps divergent red and empty labels yellow on all built-in normal and selected backgrounds", () => {
    for (const id of BUNDLED_SHIKI_THEME_IDS) {
      const theme = resolveTheme(id, null);
      for (const background of [theme.background, theme.selectedHunk]) {
        const palette = resolveHistoryTitlePalette(theme, background);
        expect(contrastRatio(palette.empty, background)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(palette.undescribed, background)).toBeGreaterThanOrEqual(4.5);
        expect(palette.empty).toBe(palette.undescribed);
        expect(contrastRatio(palette.divergent, background)).toBeGreaterThanOrEqual(4.5);
        const red = Number.parseInt(palette.divergent.slice(1, 3), 16);
        const green = Number.parseInt(palette.divergent.slice(3, 5), 16);
        const blue = Number.parseInt(palette.divergent.slice(5, 7), 16);
        expect(red).toBeGreaterThan(green);
        expect(red).toBeGreaterThan(blue);
        expect(palette.text).toBe(theme.text);
      }
    }
  });

  test("takes red from the theme, and yellow where the theme has one", () => {
    const own: string[] = [];
    for (const id of BUNDLED_SHIKI_THEME_IDS) {
      const theme = resolveTheme(id, null);
      const { conflict, divergent, empty } = resolveHistoryTitlePalette(theme);
      expect([conflict, divergent]).toEqual(
        Array(2).fill(raiseContrastInHue(theme.removedSignColor, theme.background)),
      );
      // Whatever a theme draws modified files in, an empty revision reads as a warning.
      const { chroma, hue } = toOklch(empty);
      expect([id, chroma >= 0.04 && hue > 50 && hue < 120]).toEqual([id, true]);
      if (empty === raiseContrastInHue(theme.fileModified, theme.background)) own.push(id);
    }
    expect(own).toContain("nord");
    expect(own).not.toContain("dracula");
    const mine = resolveTheme("mine", null, [
      {
        id: "mine",
        base: "rose-pine-dawn",
        background: "#faf4ed",
        fileModified: "#D3B21D",
        removedSignColor: "#903341",
      },
    ]);
    expect(resolveHistoryTitlePalette(mine)).toMatchObject({
      conflict: "#903341",
      empty: "#846f08",
    });
  });

  test("uses detected terminal red and yellow slots and suppresses them in monochrome", () => {
    const palette = Array<string | undefined>(16);
    palette[1] = "#ff6655";
    palette[2] = "#55dd77";
    palette[3] = "#ffdd55";
    setDetectedTerminalColors({ background: "#000000", foreground: "#ffffff", palette });
    const theme = resolveTheme("terminal", "dark");
    expect(resolveHistoryTitlePalette(theme)).toMatchObject({
      empty: "#ffdd55",
      divergent: "#ff6655",
      undescribed: "#ffdd55",
      text: theme.text,
    });
    for (const mode of ["dark", "light"] as const) {
      const mono = monochromeLogTheme(theme, mode);
      expect(
        new Set(Object.values(resolveHistoryTitlePalette(mono, mono.background, false))),
      ).toEqual(new Set([mono.text]));
    }
  });

  test("does not mistake a named custom theme for the color-disabled state", () => {
    const theme = resolveTheme("terminal-monochrome", "dark", [
      {
        id: "terminal-monochrome",
        label: "My named theme",
        base: "github-dark-default",
        text: "#ffffff",
        background: "#000000",
      },
    ]);
    const palette = resolveHistoryTitlePalette(theme);
    expect(palette.empty).not.toBe(theme.text);
    expect(palette.undescribed).not.toBe(theme.text);
    expect(palette.empty).toBe(palette.undescribed);
    expect(
      new Set(Object.values(resolveHistoryTitlePalette(theme, theme.background, false))),
    ).toEqual(new Set([theme.text]));
  });
});
