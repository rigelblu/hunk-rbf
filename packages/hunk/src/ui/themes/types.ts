export interface AppTheme {
  id: string;
  label: string;
  appearance: "light" | "dark";
  background: string;
  panel: string;
  panelAlt: string;
  border: string;
  accent: string;
  accentMuted: string;
  /** Bright foreground for clickable copy affordances. */
  copyAction: string;
  text: string;
  muted: string;
  addedBg: string;
  removedBg: string;
  movedAddedBg: string;
  movedRemovedBg: string;
  contextBg: string;
  addedContentBg: string;
  removedContentBg: string;
  /** Optional alpha-last added-word overlay resolved against the actual row at render time. */
  addedContentOverlay?: string;
  /** Optional alpha-last removed-word overlay resolved against the actual row at render time. */
  removedContentOverlay?: string;
  contextContentBg: string;
  addedSignColor: string;
  removedSignColor: string;
  lineNumberBg: string;
  lineNumberFg: string;
  selectedHunk: string;
  badgeAdded: string;
  badgeRemoved: string;
  badgeNeutral: string;
  fileNew: string;
  fileDeleted: string;
  fileRenamed: string;
  fileModified: string;
  fileUntracked: string;
  /** Pale band behind a footer question that waits on Enter; the question text stays readable on it. */
  questionBand: string;
  /** The question's `Undo` or `Redo`, readable on the band. */
  questionVerb: string;
  /** A change id's unique letters in the question, readable on the band. */
  questionIdUnique: string;
  /** The rest of that change id, dimmer and readable on the band. */
  questionIdRest: string;
  noteBorder: string;
  noteBackground: string;
  noteTitleBackground: string;
  noteTitleText: string;
  /** Optional Shiki/Pierre base theme name for source-accurate code highlighting. */
  syntaxTheme?: string;
  /** Exact Shiki/TextMate scope colors layered onto the base syntax theme. */
  syntaxScopeOverrides?: Record<string, string>;
  /** Drop the base syntax theme's own scope rules so only the overrides color code. */
  syntaxScopesReplaceBase?: boolean;
  syntaxColors: SyntaxColors;
}

/** Pair the colors emitted to the terminal with their resolved opaque contrast counterparts. */
export interface ThemeRenderSurfaces {
  emittedTheme: AppTheme;
  opaqueTheme: AppTheme;
}

export type SyntaxColors = {
  default: string;
  keyword: string;
  string: string;
  comment: string;
  number: string;
  function: string;
  property: string;
  type: string;
  variable?: string;
  operator?: string;
  punctuation: string;
};

export type ThemeBase = Omit<AppTheme, "syntaxColors">;
