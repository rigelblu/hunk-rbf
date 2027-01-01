import { describe, expect, test } from "bun:test";
import {
  TEST_DARK_HISTORY_THEME,
  TEST_LIGHT_HISTORY_THEME,
} from "../../../../../test/helpers/history-theme";
import { resolveTheme, withTransparentSurfaces } from "../themes";
import { BUNDLED_SHIKI_THEME_IDS } from "../../core/theme/catalog";
import {
  ANSI_COLOR_INDEX,
  FALLBACK_TERMINAL_COLORS,
  setDetectedTerminalColors,
} from "../../core/theme/terminalColors";
import { contrastRatio, toOklch } from "../lib/color";
import { THEMES } from "../themes";
import { resolveHistoryTitlePalette } from "../history/titlePalette";
import { planHistoryRowColors, type HistoryRowBand } from "./rowPalette";
import {
  interactiveLogUsesColor,
  monochromeLogTheme,
  readableThemeOn,
  resolveChangeIdColors,
  resolveHistoryErrorColor,
  resolveInteractiveLogPalette,
  resolveOperationRolePalette,
} from "./colorPolicy";

describe("interactive log color policy", () => {
  test("honors explicit color precedence and terminal conventions", () => {
    expect(interactiveLogUsesColor("always", { NO_COLOR: "", TERM: "dumb" })).toBe(true);
    expect(interactiveLogUsesColor("never", {})).toBe(false);
    expect(interactiveLogUsesColor("auto", { NO_COLOR: "" })).toBe(false);
    expect(interactiveLogUsesColor("auto", { TERM: "dumb" })).toBe(false);
    expect(interactiveLogUsesColor("auto", { TERM: "xterm-256color" })).toBe(true);
  });

  test("maps history roles onto the active semantic theme", () => {
    const selected = resolveTheme("github-dark-default", null);
    const palette = resolveInteractiveLogPalette(selected);
    expect(palette).toEqual({
      timeline: selected.noteBorder,
      dayHeading: selected.fileRenamed,
      author: selected.addedSignColor,
      separator: selected.lineNumberFg,
      relativeTime: selected.muted,
      decoration: selected.addedSignColor,
      bookmark: FALLBACK_TERMINAL_COLORS[selected.appearance].palette[ANSI_COLOR_INDEX.magenta]!,
      commitId: palette.bookmark,
      commitIdRest: selected.text,
      copyAction: selected.copyAction,
      nativeGraph: selected.text,
      graphLanes: [
        selected.accent,
        selected.addedSignColor,
        selected.removedSignColor,
        selected.fileRenamed,
        selected.noteBorder,
      ],
    });
    expect(selected.copyAction).toBe(selected.lineNumberFg);
    expect(palette.decoration).not.toBe(palette.commitId);
    expect(new Set(Object.values(palette).flat()).size).toBeGreaterThanOrEqual(5);
  });

  test("does not expose selected theme colors when color is disabled", () => {
    const selected = resolveTheme("github-dark-default", null);
    const neutral = monochromeLogTheme(selected, "dark");
    const palette = resolveInteractiveLogPalette(neutral);
    expect(neutral.id).toBe("terminal-monochrome");
    expect(neutral.background).toBe("#000000");
    expect(neutral.selectedHunk).toBe("#404040");
    expect(new Set(Object.values(palette).flat())).toEqual(new Set(["#ffffff"]));
    expect(new Set(Object.values(neutral.syntaxColors))).toEqual(new Set(["#ffffff"]));
    expect(neutral.syntaxScopeOverrides).toBeUndefined();
  });

  test("keeps the question band plain and readable when theme and terminal modes differ", () => {
    for (const [themeId, terminalMode] of [
      ["github-light-default", "dark"],
      ["github-dark-default", "light"],
    ] as const) {
      const neutral = monochromeLogTheme(resolveTheme(themeId, null), terminalMode);
      expect(neutral.questionBand).toBe(neutral.panel);
      expect(contrastRatio(neutral.text, neutral.questionBand)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

test("Squash and Rebase role words retain readable text without fills on every built-in normal/focused row", () => {
  for (const id of BUNDLED_SHIKI_THEME_IDS) {
    const theme = resolveTheme(id, null);
    for (const row of [theme.background, theme.selectedHunk]) {
      for (const role of ["from", "into", "move"] as const) {
        const palette = resolveOperationRolePalette(theme, role, row);
        expect(contrastRatio(palette.fg, row)).toBeGreaterThanOrEqual(4.5);
        expect(palette.bg).toBeUndefined();
        expect(resolveOperationRolePalette(theme, role, row, false)).toEqual({ fg: theme.text });
      }
    }
  }
});

test("Squash uses reported terminal role colors and repairs an accent that matches the row", () => {
  const colors = Array<string | undefined>(16);
  colors[3] = "#f0cf80";
  colors[6] = "#88c0d0";
  setDetectedTerminalColors({ background: "#2e3440", foreground: "#d8dee9", palette: colors });
  try {
    const theme = resolveTheme("terminal", "dark");
    expect(resolveOperationRolePalette(theme, "from", theme.background).fg).toBe(colors[3]);
    expect(resolveOperationRolePalette(theme, "into", theme.background).fg).toBe(colors[6]);
    const colliding = { ...theme, id: "custom", accent: theme.selectedHunk };
    const palette = resolveOperationRolePalette(colliding, "from", theme.selectedHunk);
    expect(contrastRatio(palette.fg, theme.selectedHunk)).toBeGreaterThanOrEqual(4.5);
    expect(palette.bg).toBeUndefined();
  } finally {
    setDetectedTerminalColors(undefined);
  }
});

test("named and custom themes keep Squash colors independent of terminal detection", () => {
  const named = resolveTheme("nord", "dark");
  const custom = { ...named, id: "custom", accent: "#eab676" };
  try {
    for (const theme of [named, custom]) {
      setDetectedTerminalColors(undefined);
      const before = ["from", "into"].map((role) =>
        resolveOperationRolePalette(theme, role as "from" | "into", theme.background),
      );
      for (const cyan of ["#88c0d0", "#ff00ff"]) {
        const palette = Array<string | undefined>(16);
        palette[3] = "#f0cf80";
        palette[6] = cyan;
        setDetectedTerminalColors({ background: "#2e3440", foreground: "#d8dee9", palette });
        expect(
          ["from", "into"].map((role) =>
            resolveOperationRolePalette(theme, role as "from" | "into", theme.background),
          ),
        ).toEqual(before);
      }
    }
  } finally {
    setDetectedTerminalColors(undefined);
  }
});

test("terminal Squash badges follow newly reported role colors", () => {
  try {
    const palettes = [];
    for (const cyan of ["#88c0d0", "#ff00ff"]) {
      const palette = Array<string | undefined>(16);
      palette[6] = cyan;
      setDetectedTerminalColors({ background: "#2e3440", foreground: "#d8dee9", palette });
      const theme = resolveTheme("terminal", "dark");
      const badge = resolveOperationRolePalette(theme, "into", theme.background);
      expect(contrastRatio(badge.fg, theme.background)).toBeGreaterThanOrEqual(4.5);
      palettes.push(badge);
    }
    expect(palettes[0]).not.toEqual(palettes[1]);
  } finally {
    setDetectedTerminalColors(undefined);
  }
});

describe("bookmark color", () => {
  /** A detected terminal palette whose only reported slot is magenta (ANSI 5), or none at all. */
  const detectMagenta = (magenta?: string) => {
    const palette = Array<string | undefined>(16);
    palette[ANSI_COLOR_INDEX.magenta] = magenta;
    setDetectedTerminalColors({ background: "#2e3440", foreground: "#d8dee9", palette });
  };
  /** Tom's two custom themes, reduced to the colors the floor reads. */
  const moon = {
    ...resolveTheme("nord", "dark"),
    id: "rose-pine-moon-zed",
    appearance: "dark" as const,
    background: "#232136",
    selectedHunk: "#4f4b66",
  };
  const dawn = {
    ...resolveTheme("github-light-default", "light"),
    id: "rose-pine-dawn-zed",
    appearance: "light" as const,
    background: "#faf4ed",
    selectedHunk: "#dad4d3",
  };

  /** The bookmark color as a row of this kind draws it. */
  const drawnOn = (theme: ReturnType<typeof resolveTheme>, band: HistoryRowBand) =>
    planHistoryRowColors({
      theme,
      palette: resolveInteractiveLogPalette(theme),
      graphColors: [],
      band,
      color: true,
    }).palette.bookmark.toLowerCase();

  test("reads on every kind of row in every built-in theme", () => {
    setDetectedTerminalColors(undefined);
    for (const theme of THEMES)
      for (const [band, background] of [
        ["none", theme.background],
        ["highlighted", theme.selectedHunk],
      ] as const)
        expect(contrastRatio(drawnOn(theme, band), background), theme.id).toBeGreaterThanOrEqual(
          4.5,
        );
  });

  test("is Hunk's own magenta in a named theme, before and after the terminal answers", () => {
    const readAll = () =>
      THEMES.map((theme) => [theme.id, drawnOn(theme, "none"), drawnOn(theme, "highlighted")]);
    try {
      setDetectedTerminalColors(undefined);
      const before = readAll();
      for (const magenta of ["#ea9a97", "#d7827e", undefined]) {
        detectMagenta(magenta);
        expect(readAll()).toEqual(before);
        expect([drawnOn(moon, "none"), drawnOn(moon, "highlighted")]).toEqual([
          "#d457d3",
          "#ff9dfc",
        ]);
        expect([drawnOn(dawn, "none"), drawnOn(dawn, "highlighted")]).toEqual([
          "#bc05bc",
          "#a509a5",
        ]);
      }
    } finally {
      setDetectedTerminalColors(undefined);
    }
  });

  test("is the terminal's own magenta in the terminal theme, and a missing slot falls back", () => {
    const readTerminal = () =>
      resolveInteractiveLogPalette(resolveTheme("terminal", "dark")).bookmark;
    try {
      setDetectedTerminalColors(undefined);
      const fallback = readTerminal();
      detectMagenta("#ea9a97");
      expect(readTerminal()).toBe("#ea9a97");
      detectMagenta(undefined);
      expect(readTerminal()).toBe(fallback);
      // A terminal's magenta that is too faint is raised on each kind of row, too.
      detectMagenta("#5a2a5a");
      const theme = resolveTheme("terminal", "dark");
      expect(drawnOn(theme, "none")).not.toBe("#5a2a5a");
      expect(contrastRatio(drawnOn(theme, "none"), theme.background)).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(drawnOn(theme, "highlighted"), theme.selectedHunk),
      ).toBeGreaterThanOrEqual(4.5);
    } finally {
      setDetectedTerminalColors(undefined);
    }
  });

  test("the monochrome theme uses its text color, and the role differs from the decoration", () => {
    const neutral = monochromeLogTheme(resolveTheme("nord", null), "dark");
    expect(resolveInteractiveLogPalette(neutral).bookmark).toBe(neutral.text);
    const nord = resolveInteractiveLogPalette(resolveTheme("nord", null));
    expect(nord.bookmark.toLowerCase()).not.toBe(nord.decoration.toLowerCase());
  });
});

/** How far apart two colors look: their distance in OKLab. */
function readTestDistance(left: string, right: string) {
  const [a, b] = [toOklch(left), toOklch(right)];
  const turn = ((a.hue - b.hue) * Math.PI) / 180;
  // The law of cosines gives the distance between two hues at their strengths.
  const across = a.chroma ** 2 + b.chroma ** 2 - 2 * a.chroma * b.chroma * Math.cos(turn);
  return Math.hypot(a.lightness - b.lightness, Math.sqrt(Math.max(0, across)));
}

const TEST_BANDS: readonly HistoryRowBand[] = ["none", "highlighted", "marked", "range"];

describe("what stands side by side in a row", () => {
  /** Name every neighbouring pair that looks closer than `floor(band)`. */
  const tooClose = (themes: typeof THEMES, floor: (band: HistoryRowBand) => number) =>
    themes.flatMap((theme) =>
      TEST_BANDS.flatMap((band) => {
        const palette = resolveInteractiveLogPalette(theme);
        const row = planHistoryRowColors({
          theme,
          palette,
          graphColors: [palette.nativeGraph],
          band,
          color: true,
        });
        const id = resolveChangeIdColors(palette, row.background);
        const { conflict } = resolveHistoryTitlePalette(theme, row.background);
        return (
          [
            ["unique and rest", id.unique, id.rest],
            ["unique and conflict", id.unique, conflict],
            ["time and sign", row.palette.relativeTime, row.accentText],
          ] as const
        )
          .filter(([, left, right]) => readTestDistance(left, right) < floor(band))
          .map(([pair, left, right]) => `${theme.id} ${band} ${pair}: ${left} ${right}`);
      }),
    );

  test("looks apart in every built-in theme", () => {
    expect(THEMES.length).toBeGreaterThan(60);
    expect(tooClose(THEMES, () => 0.04)).toEqual([]);
  });

  test("looks apart in Rosé Pine Dawn and Moon", () => {
    for (const theme of [
      { ...TEST_LIGHT_HISTORY_THEME, removedSignColor: "#903341" },
      { ...TEST_DARK_HISTORY_THEME, removedSignColor: "#ea6e92" },
    ]) {
      const resolved = resolveTheme(theme.id, null, [theme]);
      expect(tooClose([resolved], (band) => (band === "highlighted" ? 0.03 : 0.04))).toEqual([]);
    }
  });
});

test("a refusal's `Error:` reads on the surface it stands on, and keeps a red that does", () => {
  // Rebase draws it on the list's background, the other docks on the panel.
  const theme = {
    ...resolveTheme("nord", null),
    background: "#303030",
    panel: "#101010",
    removedSignColor: "#e05050",
  };
  for (const surface of [theme.background, theme.panel])
    expect(contrastRatio(resolveHistoryErrorColor(theme, surface), surface)).toBeGreaterThanOrEqual(
      4.5,
    );
  const dracula = resolveTheme("dracula", null);
  expect(resolveHistoryErrorColor(dracula, dracula.background)).toBe(dracula.removedSignColor);
});

test("a color around the list changes only for the surface that needs it", () => {
  const dark = resolveTheme("github-dark-default", null);
  expect(readableThemeOn(dark, dark.background).accent).toBe(dark.accent);
  const mixed = { ...dark, background: "#ffffff", panelAlt: "#101010", accent: "#777777" };
  for (const surface of [mixed.background, mixed.panelAlt])
    expect(contrastRatio(readableThemeOn(mixed, surface).accent, surface)).toBeGreaterThanOrEqual(
      4.5,
    );
});

test("monochrome status/history retain the shared transparent surface derivation", () => {
  const neutral = monochromeLogTheme(withTransparentSurfaces(resolveTheme("nord", null)), "dark");
  expect(neutral.background).toBe("transparent");
  expect(neutral.panel).toBe("transparent");
  expect(neutral.text).toBe("#ffffff");
});
