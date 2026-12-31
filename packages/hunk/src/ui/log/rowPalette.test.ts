import { describe, expect, test } from "bun:test";
import {
  TEST_DARK_HISTORY_THEME,
  TEST_LIGHT_HISTORY_THEME,
} from "../../../../../test/helpers/history-theme";
import { contrastRatio, raiseContrastInHue } from "../lib/color";
import { availableThemes, resolveTheme } from "../themes";
import { resolveInteractiveLogPalette } from "./colorPolicy";
import { planHistoryRowColors, type HistoryRowBand } from "./rowPalette";

const BANDS: readonly HistoryRowBand[] = ["none", "highlighted", "marked", "range"];
const THEMES = availableThemes([TEST_LIGHT_HISTORY_THEME, TEST_DARK_HISTORY_THEME]);

/** Plan one band of one theme, and pair every color returned with its raw value and floor. */
function planTestRow(theme: (typeof THEMES)[number], band: HistoryRowBand, color = true) {
  const palette = resolveInteractiveLogPalette(theme);
  const row = planHistoryRowColors({
    theme,
    palette,
    graphColors: palette.graphLanes,
    band,
    color,
  });
  const roles: Array<[string, string, string, number]> = [
    ["timeline", palette.timeline, row.palette.timeline, 3],
    ["separator", palette.separator, row.palette.separator, 3],
    ["copyAction", palette.copyAction, row.palette.copyAction, 3],
    ["accent", theme.accent, row.accent, 3],
    ["accentText", theme.accent, row.accentText, 4.5],
    ["muted", theme.muted, row.muted, 3],
    ["dayHeading", palette.dayHeading, row.palette.dayHeading, 4.5],
    ["author", palette.author, row.palette.author, 4.5],
    ["relativeTime", palette.relativeTime, row.palette.relativeTime, 4.5],
    ["decoration", palette.decoration, row.palette.decoration, 4.5],
    ["bookmark", palette.bookmark, row.palette.bookmark, 4.5],
    ["graphText", palette.timeline, row.graphText, 4.5],
    ["text", theme.text, row.text, 4.5],
    ...palette.graphLanes.map((lane, at): [string, string, string, number] => [
      `lane ${at}`,
      lane,
      row.graphColors[at]!,
      3,
    ]),
  ];
  return { row, palette, roles };
}

const isHex = (value: string) => /^#[0-9a-f]{6}$/i.test(value);

describe("planHistoryRowColors", () => {
  test("every color reaches its floor on every background of every theme", () => {
    const failures: string[] = [];
    for (const theme of THEMES)
      for (const band of BANDS) {
        const { row, palette, roles } = planTestRow(theme, band);
        for (const [role, , drawn, floor] of roles)
          if (isHex(drawn) && isHex(row.background) && contrastRatio(drawn, row.background) < floor)
            failures.push(`${theme.id} ${band} ${role} ${drawn} on ${row.background}`);
        // Lanes the theme sets apart stay apart.
        const lanes = (values: readonly string[]) =>
          new Set(values.map((value) => value.toLowerCase())).size;
        if (lanes(row.graphColors) !== lanes(palette.graphLanes))
          failures.push(`${theme.id} ${band} lanes ${row.graphColors.join(" ")}`);
      }
    expect(failures).toEqual([]);
  });

  test("a color that already reads is the theme's own, and a raised one stops at its floor", () => {
    const failures: string[] = [];
    for (const theme of THEMES)
      for (const band of BANDS) {
        const { row, roles } = planTestRow(theme, band);
        for (const [role, raw, drawn, floor] of roles)
          if (drawn !== raiseContrastInHue(raw, row.background, floor))
            failures.push(`${theme.id} ${band} ${role} ${raw} became ${drawn}`);
      }
    expect(failures).toEqual([]);
    const nord = planTestRow(resolveTheme("nord", null), "none");
    for (const [role, raw, drawn] of nord.roles)
      // The bookmark color comes from the terminal, not from the theme.
      if (role !== "bookmark") expect(drawn).toBe(raw);
  });

  test("color off returns every color as given, on each kind of row", () => {
    for (const theme of THEMES)
      for (const band of BANDS) {
        const { row, roles } = planTestRow(theme, band, false);
        for (const [, raw, drawn] of roles) expect(drawn).toBe(raw);
        expect(row.background).toBe(planTestRow(theme, band).row.background);
      }
  });
});
