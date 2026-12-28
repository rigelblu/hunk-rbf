/** Describe display preferences shared by entry fitting and viewport planning. */
export interface LogPresentation {
  graph: boolean;
  unicode: boolean;
  author: boolean;
  date: boolean;
  decorations: boolean;
  /** Optional in older caller snapshots; absence uses the enabled default. */
  workspaceNames?: boolean;
  /** Hide the menu, header and standing lines around the list. It never changes a revision's rows. */
  minimal?: boolean;
}
