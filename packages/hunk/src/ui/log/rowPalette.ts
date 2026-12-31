/**
 * Resolves the colors one kind of history line draws with: its background, and each theme color
 * history puts on it, raised only as far as it needs to read there. A color that already reads is
 * returned as the theme spells it.
 */
import { blendHex, raiseContrastInHue } from "../lib/color";
import type { AppTheme } from "../themes";
import type { InteractiveLogPalette } from "./colorPolicy";

/** The background a history line sits on. `none` is an ordinary row, or a line between rows. */
export type HistoryRowBand = "none" | "highlighted" | "marked" | "range";

/** The history roles raised here. `resolveChangeIdColors` owns the change id colors. */
type RowPalette = Omit<
  InteractiveLogPalette,
  "commitId" | "commitIdRest" | "nativeGraph" | "graphLanes"
>;

type ColorFloor = "text" | "graphic" | "dimmed";

// `dimmed` is text held to the graphic ratio, so a refused destination's names still look refused.
const FLOOR_RATIOS: Record<ColorFloor, number> = { text: 4.5, graphic: 3, dimmed: 3 };

const ROLE_FLOORS: Record<
  keyof RowPalette | "graph" | "graphText" | "accent" | "accentText" | "muted" | "text",
  ColorFloor
> = {
  dayHeading: "text",
  author: "text",
  relativeTime: "text",
  decoration: "text",
  bookmark: "text",
  graphText: "text",
  text: "text",
  accentText: "text",
  timeline: "graphic",
  graph: "graphic",
  separator: "graphic",
  copyAction: "graphic",
  accent: "graphic",
  muted: "dimmed",
};

/** Returns the background a band paints. */
function resolveBandBackground(theme: AppTheme, band: HistoryRowBand) {
  switch (band) {
    case "highlighted":
      return theme.selectedHunk;
    case "marked":
      return blendHex(theme.selectedHunk, theme.background, 0.4);
    case "range":
      return blendHex(theme.selectedHunk, theme.background, 0.2);
    case "none":
      return theme.background;
  }
}

/** Returns a band's background and the colors this module owns, resolved against it. */
export function planHistoryRowColors({
  theme,
  palette,
  graphColors,
  band,
  color,
}: {
  theme: AppTheme;
  palette: RowPalette;
  graphColors: readonly string[];
  band: HistoryRowBand;
  /** False for monochrome output, which keeps every color as given. */
  color: boolean;
}) {
  const background = resolveBandBackground(theme, band);
  const raise = (role: keyof typeof ROLE_FLOORS, value: string) =>
    color ? raiseContrastInHue(value, background, FLOOR_RATIOS[ROLE_FLOORS[role]]) : value;

  return {
    background,
    palette: {
      timeline: raise("timeline", palette.timeline),
      dayHeading: raise("dayHeading", palette.dayHeading),
      author: raise("author", palette.author),
      separator: raise("separator", palette.separator),
      relativeTime: raise("relativeTime", palette.relativeTime),
      decoration: raise("decoration", palette.decoration),
      bookmark: raise("bookmark", palette.bookmark),
      copyAction: raise("copyAction", palette.copyAction),
    } satisfies RowPalette,
    graphColors: graphColors.map((lane) => raise("graph", lane)),
    /** Colors words on a graph line, such as JJ's `(elided revisions)`. */
    graphText: raise("graphText", palette.timeline),
    accent: raise("accent", theme.accent),
    /** Colors the `✓` of a selected row, and accent words between rows, as the ids in a Rebase caption. */
    accentText: raise("accentText", theme.accent),
    muted: raise("muted", theme.muted),
    text: raise("text", theme.text),
  };
}
