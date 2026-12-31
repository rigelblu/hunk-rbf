import {
  ANSI_COLOR_INDEX,
  FALLBACK_TERMINAL_COLORS,
  getDetectedTerminalColors,
  TERMINAL_THEME_ID,
} from "../../core/theme/terminalColors";
import { raiseContrastInHue, toOklch } from "../lib/color";
import type { AppTheme } from "../themes";
import type { HistoryTitleRole } from "./title";

/**
 * Tell whether a theme's color for modified files can stand for a warning. Most themes draw
 * modified files in blue, and an empty revision in blue would say something else.
 */
function isYellow(color: string) {
  const { chroma, hue } = toOklch(color);
  return chroma >= 0.04 && hue >= 55 && hue <= 115;
}

/** Resolve history metadata roles against the actual normal or selected history background. */
export function resolveHistoryTitlePalette(
  theme: AppTheme,
  background = theme.background,
  color = true,
): Record<HistoryTitleRole, string> {
  if (!color) {
    const { text } = theme;
    return { empty: text, divergent: text, conflict: text, undescribed: text, text };
  }
  const fallback = FALLBACK_TERMINAL_COLORS[theme.appearance];
  const isTerminal = theme.id === TERMINAL_THEME_ID;
  const detected = isTerminal ? getDetectedTerminalColors() : undefined;
  const yellow = isTerminal
    ? (detected?.palette[ANSI_COLOR_INDEX.yellow] ?? fallback.palette[ANSI_COLOR_INDEX.yellow])
    : isYellow(theme.fileModified)
      ? theme.fileModified
      : fallback.palette[ANSI_COLOR_INDEX.yellow];
  const red = isTerminal
    ? (detected?.palette[ANSI_COLOR_INDEX.red] ?? fallback.palette[ANSI_COLOR_INDEX.red])
    : theme.removedSignColor;
  return {
    empty: raiseContrastInHue(yellow, background),
    divergent: raiseContrastInHue(red, background),
    conflict: raiseContrastInHue(red, background),
    undescribed: raiseContrastInHue(yellow, background),
    text: theme.text,
  };
}
