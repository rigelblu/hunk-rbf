import { describe, expect, test } from "bun:test";
import { resolveTheme } from "../themes";
import { BUNDLED_SHIKI_THEME_IDS } from "../../core/theme/catalog";
import {
  ANSI_COLOR_INDEX,
  FALLBACK_TERMINAL_COLORS,
  setDetectedTerminalColors,
} from "../../core/theme/terminalColors";
import { contrastRatio, ensureMinimumContrast } from "../lib/color";
import {
  interactiveLogUsesColor,
  monochromeLogTheme,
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
      bookmark: ensureMinimumContrast(
        ensureMinimumContrast(
          FALLBACK_TERMINAL_COLORS[selected.appearance].palette[ANSI_COLOR_INDEX.magenta]!,
          selected.background,
          4.5,
        ),
        selected.selectedHunk,
        3,
      ),
      commitId: selected.fileRenamed,
      commitIdRest: selected.muted,
      copyAction: selected.copyAction,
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

  test("meets 4.5:1 on the background and 3:1 on the highlighted row in every built-in theme", () => {
    setDetectedTerminalColors(undefined);
    for (const id of BUNDLED_SHIKI_THEME_IDS) {
      const theme = resolveTheme(id, null);
      const { bookmark } = resolveInteractiveLogPalette(theme);
      expect(contrastRatio(bookmark, theme.background), id).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(bookmark, theme.selectedHunk), id).toBeGreaterThanOrEqual(3);
    }
  });

  test("reproduces Tom's measured colors in Rose Pine Moon and Dawn", () => {
    try {
      detectMagenta("#ea9a97");
      expect(resolveInteractiveLogPalette(moon).bookmark.toLowerCase()).toBe("#ea9a97");
      detectMagenta("#d7827e");
      expect(resolveInteractiveLogPalette(dawn).bookmark.toLowerCase()).toBe("#9d5f5c");
      setDetectedTerminalColors(undefined);
      expect(resolveInteractiveLogPalette(moon).bookmark.toLowerCase()).toBe("#d27ed2");
      expect(resolveInteractiveLogPalette(dawn).bookmark.toLowerCase()).toBe("#bc05bc");
    } finally {
      setDetectedTerminalColors(undefined);
    }
  });

  test("a detected magenta applies to any theme, and a missing slot falls back", () => {
    try {
      const nord = resolveTheme("nord", null);
      detectMagenta("#ff00ff");
      const detected = resolveInteractiveLogPalette(nord).bookmark;
      setDetectedTerminalColors(undefined);
      const fallback = resolveInteractiveLogPalette(nord).bookmark;
      expect(detected).not.toBe(fallback);
      expect(contrastRatio(detected, nord.background)).toBeGreaterThanOrEqual(4.5);
      detectMagenta(undefined);
      expect(resolveInteractiveLogPalette(nord).bookmark).toBe(fallback);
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
