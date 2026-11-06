/** Describe built-in Rebase row presentation without changing captured mutation inputs. */
export interface LogRebasePresentation {
  selectingSources: boolean;
  sourceRevisionIds: readonly string[];
  sourceLabels: readonly string[];
  destinationRevisionId?: string;
  destinationLabel?: string;
  placement: "onto" | "after" | "before";
  /** Extend only a provider-painted pure continuation before the destination. */
  annotationPrefix?: string;
}

/** Add source membership and graph-local explanation to ordinary history rows. */
export interface RebaseLogRow {
  role: string;
  annotationBefore: readonly string[];
  annotationAfter: readonly string[];
  annotationPrefix: string;
}

/** Compare the small captured display inputs, ignoring freshly allocated wrapper objects. */
export function rebasePresentationKey(value: LogRebasePresentation | null | undefined) {
  return value ? JSON.stringify(value) : "";
}
