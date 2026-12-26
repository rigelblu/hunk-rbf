import {
  ANSI_COLOR_INDEX,
  FALLBACK_TERMINAL_COLORS,
  getDetectedTerminalColors,
  TERMINAL_THEME_ID,
} from "../../core/theme/terminalColors";
import { ensureMinimumContrast } from "../lib/color";
import type { AppTheme } from "../themes";
import type { HistoryTitleRole } from "./title";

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
  const detected = theme.id === TERMINAL_THEME_ID ? getDetectedTerminalColors() : undefined;
  const yellow =
    detected?.palette[ANSI_COLOR_INDEX.yellow] ?? fallback.palette[ANSI_COLOR_INDEX.yellow];
  const red = detected?.palette[ANSI_COLOR_INDEX.red] ?? fallback.palette[ANSI_COLOR_INDEX.red];
  return {
    empty: ensureMinimumContrast(yellow, background),
    divergent: ensureMinimumContrast(red, background),
    conflict: ensureMinimumContrast(red, background),
    undescribed: ensureMinimumContrast(yellow, background),
    text: theme.text,
  };
}
