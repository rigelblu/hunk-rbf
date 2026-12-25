import type { ThemeMode } from "@opentui/core";
import {
  ANSI_COLOR_INDEX,
  FALLBACK_TERMINAL_COLORS,
  getDetectedTerminalColors,
  TERMINAL_THEME_ID,
} from "../../core/theme/terminalColors";
import { ensureMinimumContrast } from "../lib/color";
import type { HistoryColorMode } from "../../core/run/commandInputs";
import type { AppTheme } from "../themes";
import { resolveHistoryColor } from "../history/staticProjection";

export interface InteractiveLogPalette {
  timeline: string;
  dayHeading: string;
  author: string;
  separator: string;
  relativeTime: string;
  decoration: string;
  /** Bookmark and tag names in the jj-style graph: the terminal's magenta, raised to a contrast floor. */
  bookmark: string;
  commitId: string;
  /** The letters of a change id after its unique part. */
  commitIdRest: string;
  copyAction: string;
  graphLanes: readonly string[];
}

/**
 * Resolve the bookmark color: the terminal's own magenta (ANSI 5), from the detected palette when
 * startup probed one, else the fallback for the theme's appearance. It is raised to 4.5:1 on the
 * history background, then to 3:1 on the highlighted row, so it stays legible in every theme. The
 * monochrome theme uses its text color.
 */
function resolveBookmarkColor(theme: AppTheme): string {
  if (theme.id === "terminal-monochrome") return theme.text;
  const magenta =
    getDetectedTerminalColors()?.palette[ANSI_COLOR_INDEX.magenta] ??
    FALLBACK_TERMINAL_COLORS[theme.appearance].palette[ANSI_COLOR_INDEX.magenta];
  return ensureMinimumContrast(
    ensureMinimumContrast(magenta, theme.background, 4.5),
    theme.selectedHunk,
    3,
  );
}

/** Map history roles onto the active Hunk theme's semantic palette. */
export function resolveInteractiveLogPalette(theme: AppTheme): InteractiveLogPalette {
  return {
    timeline: theme.noteBorder,
    dayHeading: theme.fileRenamed,
    author: theme.addedSignColor,
    separator: theme.lineNumberFg,
    relativeTime: theme.muted,
    decoration: theme.addedSignColor,
    bookmark: resolveBookmarkColor(theme),
    commitId: theme.fileRenamed,
    commitIdRest: theme.muted,
    copyAction: theme.copyAction,
    graphLanes: [
      theme.accent,
      theme.addedSignColor,
      theme.removedSignColor,
      theme.fileRenamed,
      theme.noteBorder,
    ],
  };
}

/** Return both change id colors, each raised until it reads at 4.5:1 on `background`. */
export function resolveChangeIdColors(
  palette: Pick<InteractiveLogPalette, "commitId" | "commitIdRest">,
  background: string,
) {
  return {
    unique: ensureMinimumContrast(palette.commitId, background, 4.5),
    rest: ensureMinimumContrast(palette.commitIdRest, background, 4.5),
  };
}

/**
 * Keep full operation role words — Squash `From`/`Into`, Rebase `<< move >>` — readable against
 * their actual row without badge fills. `<< move >>` uses the theme accent raised to 4.5:1 against
 * its own row, and the Rebase caption IDs raise it the same way against the background between
 * rows, so on a light theme whose accent falls short (github-light, ayu-light, everforest-light)
 * both read darker.
 */
export function resolveOperationRolePalette(
  theme: AppTheme,
  role: "from" | "into" | "move",
  rowBackground: string,
  color = true,
): { fg: string; bg?: string } {
  if (!color) return { fg: theme.text };
  if (role === "move") return { fg: ensureMinimumContrast(theme.accent, rowBackground, 4.5) };
  const detected = theme.id === TERMINAL_THEME_ID ? getDetectedTerminalColors() : undefined;
  const fallback = FALLBACK_TERMINAL_COLORS[theme.appearance];
  const accent =
    role === "from"
      ? theme.id === TERMINAL_THEME_ID
        ? (detected?.palette[ANSI_COLOR_INDEX.yellow] ?? fallback.palette[ANSI_COLOR_INDEX.yellow])
        : theme.accent
      : (detected?.palette[ANSI_COLOR_INDEX.cyan] ?? fallback.palette[ANSI_COLOR_INDEX.cyan]);
  return { fg: ensureMinimumContrast(accent, rowBackground, 4.5) };
}

/** Resolve a readable error label without adding color to monochrome history. */
export function resolveHistoryErrorColor(theme: AppTheme): string {
  if (theme.id === "terminal-monochrome") return theme.text;
  const detected = theme.id === TERMINAL_THEME_ID ? getDetectedTerminalColors() : undefined;
  const fallback = FALLBACK_TERMINAL_COLORS[theme.appearance];
  const red = detected?.palette[ANSI_COLOR_INDEX.red] ?? fallback.palette[ANSI_COLOR_INDEX.red];
  return ensureMinimumContrast(red, theme.panel, 4.5);
}

/** Resolve whether interactive history may apply the selected Hunk palette. */
export function interactiveLogUsesColor(
  mode: HistoryColorMode,
  env: NodeJS.ProcessEnv,
  stdoutIsTTY = true,
) {
  return resolveHistoryColor({ mode, env, stdoutIsTTY });
}

/** Replace theme-specific chrome colors with a stable monochrome terminal palette. */
export function monochromeLogTheme(theme: AppTheme, terminalMode: ThemeMode): AppTheme {
  const light = terminalMode === "light";
  const background = light ? "#ffffff" : "#000000";
  const foreground = light ? "#000000" : "#ffffff";
  const selection = light ? "#d0d0d0" : "#404040";
  return {
    ...theme,
    id: "terminal-monochrome",
    label: "Terminal monochrome",
    appearance: light ? "light" : "dark",
    background,
    panel: background,
    panelAlt: background,
    border: foreground,
    accent: foreground,
    accentMuted: selection,
    copyAction: foreground,
    text: foreground,
    muted: foreground,
    addedBg: background,
    removedBg: background,
    movedAddedBg: background,
    movedRemovedBg: background,
    contextBg: background,
    addedContentBg: background,
    removedContentBg: background,
    // The spread keeps a custom theme's alpha word overlays, which would repaint words in color.
    addedContentOverlay: undefined,
    removedContentOverlay: undefined,
    contextContentBg: background,
    addedSignColor: foreground,
    removedSignColor: foreground,
    lineNumberBg: background,
    lineNumberFg: foreground,
    selectedHunk: selection,
    badgeAdded: foreground,
    badgeRemoved: foreground,
    badgeNeutral: foreground,
    fileNew: foreground,
    fileDeleted: foreground,
    fileRenamed: foreground,
    fileModified: foreground,
    fileUntracked: foreground,
    noteBorder: foreground,
    noteBackground: background,
    noteTitleBackground: selection,
    noteTitleText: foreground,
    // Without color the words and the key line carry the question, on the plain background.
    questionBand: background,
    questionVerb: foreground,
    questionIdUnique: foreground,
    questionIdRest: foreground,
    syntaxColors: Object.fromEntries(
      Object.keys(theme.syntaxColors).map((key) => [key, foreground]),
    ) as AppTheme["syntaxColors"],
    syntaxScopeOverrides: undefined,
  };
}
