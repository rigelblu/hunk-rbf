import type { HistoryGraphRow } from "../../core/history/types";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import {
  formatHistoryDecorations,
  renderHistoryContinuation,
  renderHistoryConvergence,
  renderHistoryGraph,
  renderHistoryCutoffs,
  renderHistoryCutoffConvergence,
} from "../history/staticProjection";
import { formatHistoryTitle, planHistoryTitlePrefix, type TitleCommit } from "../history/title";
import { fitText, measureTextWidth } from "../lib/text";
import {
  fitJjSummary,
  formatJjRefRun,
  jjSummaryText,
  minimumJjSummaryWidth,
  type JjSummaryParts,
} from "./jjRefPresentation";
import { continueGraphLanes } from "./graphLanes";
import { drawsNativeThirdLine, PLAIN_LANE_LINE } from "./nativeRowSpacing";
import { planRebaseCaption } from "./rebasePresentation";
import type { LogRebasePresentation, RebaseLogRow } from "./rebasePresentation";
import type { LogPresentation } from "./presentation";
import {
  formatHistoryRelativeTime,
  formatHistoryRevisionId,
  resolveHistoryAuthorLabel,
} from "./formatting";

/**
 * Lay out the JJ view's metadata-first first line: operation label, change ID with copy icon,
 * author · time, the head/bookmark/tag summary, the bare workspace-ref group (hk-92's two groups),
 * then `conflict`. Every cell is measured here so the renderer only paints.
 */
export interface JjMetadataHeader {
  /**
   * Cells line 1 starts left of the text column, and so is wider by. The description on line 2 and
   * spilled names on line 3 start at the text column itself.
   */
  outdent: number;
  /** Operation label (`Selected`, `From`, `<< move >>`, …) with its trailing space; empty when none. */
  roleText: string;
  identityWidth: number;
  /** Width-fitted author and relative time; either may be cut to empty. */
  author: string;
  relativeTime: string;
  /**
   * Head, bookmarks and tags as `(@) main` on line 1; one click opens the review. The head stays
   * here alone when the bookmark run spills to line 3.
   */
  summary: string;
  /** The head part `summary` starts with (`(@)`, a lone `…`, or empty); the rest is the bookmark run. */
  summaryHead: string;
  /** Workspace and other generic refs as the bare group `@default, @peer` on line 1. */
  refs: string;
  /** `conflict` at the end of line 1 for a conflicted revision, else empty. */
  conflict: string;
  /** The part of the summary that did not fit on line 1, usually the bookmark run; drawn on line 3. */
  spillSummary: string;
  /** The head part `spillSummary` starts with. */
  spillSummaryHead: string;
  /** The ref group when it did not fit on line 1; drawn on line 3 after any spilled summary. */
  spillRefs: string;
}

export interface LogResponsiveRow {
  /** Add operation roles and annotations without changing the ordinary row body. */
  rebase?: RebaseLogRow;
  /** Present for every JJ-view (native graph) row, in every operation state. */
  metadataHeader?: JjMetadataHeader;
  /**
   * Operation label drawn before the subject on line 1 in timeline and Hunk graph rows, fitted so
   * it and its trailing space stay inside `leftWidth` and already accounted for in `title`'s width.
   * Empty in the JJ view, where `metadataHeader.roleText` carries it.
   */
  label: string;
  /** Cells the title, or an inline summary editor replacing it, may use on its line. */
  titleWidth: number;
  graph: string;
  continuation: string;
  convergence: string;
  graphWidth: number;
  cutoffs: string[];
  cutoffConvergence: string;
  nativeAfter: string[];
  /** The lanes beside rows that stand between the revision's own rows and `nativeAfter`. */
  lanesBelow: string;
  leftWidth: number;
  rightWidth: number;
  columnGap: number;
  textWidth: number;
  refLine: string;
  inlineRefLine: string;
  /** Count title/metadata rows plus an optional shared spill or real join row. */
  textRowCount: 2 | 3;
  /** Include local cutoff and compaction rows in the measured commit extent. */
  commitHeight: number;
  metadataWidth: number;
  metadataGap: number;
  summaryGap: number;
  secondaryWidth: number;
  title: string;
  /** The commit as its title tells it: without the conflict when line 1 says that already. */
  titleCommit: TitleCommit;
  author: string;
  relativeTime: string;
  metadata: string;
  displayId: string;
  displayIdUniqueLength?: number;
  copyIcon: string;
  secondary: string;
}

/**
 * Fit the jj-style summary and the bare ref group on one line. A non-empty group keeps at least `…`
 * from 24 columns up (below that a row has no room to promise it): the summary gives up cells
 * before the refs vanish, and the refs are cut before the summary is otherwise shortened.
 */
function fitDecorationGroups(parts: JjSummaryParts, refs: string, room: number, gap: number) {
  const separator = jjSummaryText(parts) && refs ? gap : 0;
  const fitted = fitJjSummary(parts, Math.max(0, room - separator - (refs ? 1 : 0)));
  const summary = jjSummaryText(fitted);
  const used = measureTextWidth(summary) + (summary && refs ? gap : 0);
  return {
    summary,
    summaryHead: fitted.head,
    refs: refs ? fitText(refs, Math.max(0, room - used), "…") : "",
  };
}

/**
 * Count the cells a jj-style row's first line may start left of its text column, so the title below
 * reads as indented under it, as in jjui. jj ends a graph line with its own two spaces and Hunk adds
 * two more; the first line gives Hunk's two back. A graph line cut to the terminal's width has no
 * blank cell of its own left, and keeps Hunk's two so the text never touches the graph.
 */
function planFirstLineOutdent(graphLine: string, graphWidth: number) {
  return measureTextWidth(graphLine.trimEnd()) < graphWidth - 2 ? 2 : 0;
}

/**
 * Choose which names of a jj-style row share line 1's `budget`; the rest go to line 3. The
 * working-copy mark comes first, then the workspace names, then the bookmarks, so a long bookmark
 * never takes the name of the workspace on a revision down with it. A short bookmark stays when only
 * the workspace names are too long.
 */
function placeJjNames({ head, run }: JjSummaryParts, refs: string, budget: number) {
  const fits = (...names: string[]) => measureTextWidth(names.filter(Boolean).join(" ")) <= budget;
  const headInline = fits(head) ? head : "";
  const refsInline = fits(head, refs) ? refs : "";
  const runInline = fits(head, run, refsInline) ? run : "";
  return {
    inline: { head: headInline, run: runInline },
    inlineRefs: refsInline,
    spill: { head: headInline ? "" : head, run: runInline ? "" : run },
    spillRefs: refsInline ? "" : refs,
  };
}

/** The graph part of a jj line below a revision, without words such as `(elided revisions)`. */
function graphCells(line: string) {
  const wordsAt = line.indexOf("(");
  return wordsAt < 0 ? line : line.slice(0, wordsAt).trimEnd();
}

/** The word that ends a conflicted revision's line, as in jjui. */
const JJ_CONFLICT_WORD = "conflict";

/** Drop a `…` cut's dangling separator, so `hk46 ·…` reads `hk46…`. */
function trimCutSeparator(fitted: string) {
  return fitted.replace(/(?: ·)?\s*…$/u, "…");
}

/** Split a width-fitted `author · time` string back into its two fields. */
function splitFittedMetadata(metadata: string, author: string, relativeTime: string) {
  const separatorIndex = metadata.indexOf(" · ");
  return {
    author: author ? (separatorIndex >= 0 ? metadata.slice(0, separatorIndex) : metadata) : "",
    relativeTime: relativeTime
      ? separatorIndex >= 0
        ? metadata.slice(separatorIndex + 3)
        : author
          ? ""
          : metadata
      : "",
  };
}

/** Reserve the menu, breathing room and status bar before planning visible history entries. */
export function resolveLogViewportBodyHeight(height: number) {
  return Math.max(1, height - 3);
}

/** Format the head/bookmark/tag summary and name the current identity a fit must keep whole. */
function planDecorationSummary(row: HistoryGraphRow) {
  let full = formatHistoryDecorations(row).trim();
  const head = row.commit.decorations.find((entry) => entry.kind === "head");
  if (!head) return { full };
  const safe = (label: string) => sanitizeTerminalLine(label).replaceAll("\t", " ");
  if (head.attachedLocalBranch) {
    full = full.replace(
      `${safe(head.label)} -> ${safe(head.attachedLocalBranch)}`,
      safe(head.attachedLocalBranch),
    );
  }
  const identity = `(${safe(head.attachedLocalBranch || head.label)}`;
  return full.startsWith(identity) ? { full, identity } : { full };
}

/** Width a summary needs to keep its current identity: `(@)` alone, `(@…)` when it holds more. */
function minimumIdentityWidth(full: string, identity: string) {
  return measureTextWidth(full === `${identity})` ? full : `${identity}…)`);
}

/**
 * Fit the summary in `width` cells, never wider. A head row keeps its identity whole (`(@…)`,
 * `(main…)`); below that width it shows the bare identity when that fits, else clips like a
 * head-less row. A separator the cut leaves dangling goes too (`(@,…)` → `(@…)`).
 */
export function fitResponsiveDecorations(row: HistoryGraphRow, width: number) {
  const { full, identity } = planDecorationSummary(row);
  if (measureTextWidth(full) <= width) return full;
  if (identity && width >= minimumIdentityWidth(full, identity)) {
    const cut = fitText(full.slice(0, -1), width - 1, "…");
    return `${cut.replace(/,\s*…$/u, "…")})`;
  }
  if (identity && measureTextWidth(`${identity})`) <= width) return `${identity})`;
  if (width >= 3) return `${fitText(full.slice(0, -1), width - 1, "…")})`;
  return fitText(full, width, "…");
}

/** Project one commit into left/right responsive columns using terminal display-cell widths. */
export function projectResponsiveLogRow({
  row,
  presentation,
  width,
  now,
  rebase,
  operationLabel = "",
  hasFilesBelow = false,
}: {
  row: HistoryGraphRow;
  presentation: LogPresentation;
  width: number;
  now?: number;
  rebase?: LogRebasePresentation | null;
  /**
   * Non-Rebase operation label (`Selected`, `From`, `Into`, `Abandon`, `[tag]`). Every view puts it
   * at the start of line 1: the JJ view in the metadata header, the others before the subject. It
   * never changes a row's height or which line bookmarks sit on, so measurement passes may omit it.
   */
  operationLabel?: string;
  /**
   * The open file list stands under this revision. The files belong to it, so a `~` that ends its
   * lane moves below them. The rows stay as many, so measurement passes may omit it.
   */
  hasFilesBelow?: boolean;
}): LogResponsiveRow {
  // Filter semantic workspace metadata before fitting; ordinary refs retain their meaning.
  if (presentation.workspaceNames === false) {
    row = {
      ...row,
      commit: {
        ...row.commit,
        decorations: row.commit.decorations.filter(
          (entry) => entry.kind !== "ref" || entry.workspaceName === undefined,
        ),
      },
    };
  }
  // Keep two cells clear of the terminal edge: ambiguous-width copy glyphs must never wrap a row.
  const contentWidth = Math.max(1, width - 4);
  const rawGraph = presentation.graph
    ? row.commit.nativeGraph
      ? row.commit.nativeGraph.body[0]
      : renderHistoryGraph(row, !presentation.unicode)
    : presentation.unicode
      ? "│"
      : "|";
  const rawContinuation = presentation.graph
    ? row.commit.nativeGraph
      ? row.commit.nativeGraph.body[1]
      : renderHistoryContinuation(row, !presentation.unicode)
    : rawGraph;
  const renderedConvergence = presentation.graph
    ? row.commit.nativeGraph
      ? row.commit.nativeGraph.body[2]
      : renderHistoryConvergence(row, !presentation.unicode)
    : "";
  const hasConvergence = presentation.graph && row.convergences.length > 0;
  const rawConvergence = row.commit.nativeGraph
    ? presentation.graph
      ? row.commit.nativeGraph.body[2]
      : ""
    : hasConvergence
      ? renderedConvergence
      : rawContinuation;
  const rawNativeAfter =
    presentation.graph && row.commit.nativeGraph ? row.commit.nativeGraph.after : [];
  const safeId = formatHistoryRevisionId(row.commit.displayId);
  const maxIdWidth = Math.max(
    1,
    Math.min(measureTextWidth(safeId), Math.max(8, Math.floor(contentWidth * 0.35))),
  );
  // Clip the letters, not the version number: it alone tells a divergent revision's versions apart.
  const versionSuffix = row.commit.isDivergent ? (/\/\d+$/.exec(safeId)?.[0] ?? "") : "";
  const keepsVersion = maxIdWidth > versionSuffix.length + 1;
  const displayId = keepsVersion
    ? fitText(
        safeId.slice(0, safeId.length - versionSuffix.length),
        maxIdWidth - versionSuffix.length,
        "…",
      ) + versionSuffix
    : fitText(safeId, maxIdWidth, "…");
  const copyIcon = presentation.unicode ? "⧉" : "c";
  const idActionWidth = measureTextWidth(displayId) + 1 + measureTextWidth(copyIcon);
  const rightWidth = idActionWidth;
  const minimumGraphWidth = presentation.graph
    ? Math.min(4, Math.max(0, contentWidth - rightWidth - 10))
    : Math.min(3, Math.max(0, contentWidth - rightWidth - 1));
  const nativeGraph = presentation.graph && Boolean(row.commit.nativeGraph);
  /** The same commit with its conflict told elsewhere than before the title. */
  const withoutConflict: HistoryGraphRow["commit"] = { ...row.commit, hasConflict: undefined };
  // Keep the existing title/membership budget beside metadata before clipping optional graph lanes.
  const desiredTitleWidth = planHistoryTitlePrefix(
    nativeGraph ? withoutConflict : row.commit,
  ).minimumTitleWidth;
  const minimumLeftWidth = Math.min(
    desiredTitleWidth,
    Math.max(1, contentWidth - rightWidth - minimumGraphWidth),
  );
  // State markers widen the title's budget. They must not cost the space before the ID.
  const desiredGap =
    contentWidth > rightWidth + Math.min(12, minimumLeftWidth) + minimumGraphWidth ? 2 : 0;
  const maximumGraphWidth = Math.max(
    minimumGraphWidth,
    contentWidth - rightWidth - minimumLeftWidth - desiredGap,
  );
  const graphContentWidth = Math.max(0, maximumGraphWidth - 2);
  const graph = graphContentWidth > 0 ? fitText(rawGraph, graphContentWidth, "…") : "";
  const continuation =
    graphContentWidth > 0 ? fitText(rawContinuation, graphContentWidth, "…") : "";
  const convergence = graphContentWidth > 0 ? fitText(rawConvergence, graphContentWidth, "…") : "";
  const nativeAfter = rawNativeAfter.map((line) =>
    graphContentWidth > 0 ? fitText(line, graphContentWidth, "…") : "",
  );
  const graphWidth = graph
    ? Math.min(
        maximumGraphWidth,
        Math.max(
          measureTextWidth(graph),
          measureTextWidth(continuation),
          measureTextWidth(convergence),
          // Words on a line below the revision sit beside no text, so they never push it right.
          ...rawNativeAfter.map((line) => measureTextWidth(graphCells(line))),
        ) + 2,
      )
    : 0;
  const columnGap = contentWidth > graphWidth + rightWidth ? desiredGap : 0;
  const leftWidth = Math.max(1, contentWidth - graphWidth - rightWidth - columnGap);
  const textWidth = leftWidth + columnGap + rightWidth;
  const genericRefs = formatHistoryDecorations({
    ...row,
    commit: {
      ...row.commit,
      decorations: row.commit.decorations.filter((entry) => entry.kind === "ref"),
    },
  }).trim();
  const author = presentation.author
    ? sanitizeTerminalLine(resolveHistoryAuthorLabel(row.commit)).replaceAll("\t", " ")
    : "";
  const relativeTime = presentation.date
    ? formatHistoryRelativeTime(row.commit.authoredAt, now)
    : "";
  const summaryRow = {
    ...row,
    commit: {
      ...row.commit,
      decorations: row.commit.decorations.filter((entry) => entry.kind !== "ref"),
    },
  };
  const summaryPlan = planDecorationSummary(summaryRow);
  const minimumSummaryWidth =
    !presentation.decorations || !summaryRow.commit.decorations.length
      ? 0
      : summaryPlan.identity
        ? minimumIdentityWidth(summaryPlan.full, summaryPlan.identity)
        : 3;
  // Reserve a clock-independent budget: even the formatter's valid-Date year extremes fit16 cells.
  const neededMetadataWidth =
    measureTextWidth(author) + (author && presentation.date ? 3 : 0) + (presentation.date ? 16 : 0);
  const desiredMetadataWidth =
    presentation.author || presentation.date ? Math.max(24, neededMetadataWidth) : 0;
  const metadataReserve = Math.min(
    desiredMetadataWidth,
    Math.max(0, textWidth - minimumSummaryWidth - (minimumSummaryWidth ? 2 : 0)),
  );
  const secondary = presentation.decorations
    ? fitResponsiveDecorations(
        summaryRow,
        Math.max(0, textWidth - metadataReserve - (metadataReserve ? 2 : 0)),
      )
    : "";
  const secondaryWidth = measureTextWidth(secondary);
  const refs = presentation.decorations ? genericRefs.slice(1, -1) : "";
  const inlineRefLine =
    refs &&
    metadataReserve +
      (metadataReserve ? 2 : 0) +
      measureTextWidth(refs) +
      (secondary ? 2 + secondaryWidth : 0) <=
      textWidth
      ? refs
      : "";
  const refLine = refs && !inlineRefLine ? fitText(refs, textWidth, "…") : "";
  const summaryGap = inlineRefLine && secondary ? 2 : 0;
  const rowTwoRightWidth = measureTextWidth(inlineRefLine) + summaryGap + secondaryWidth;
  const metadataGap = rowTwoRightWidth ? Math.min(2, Math.max(0, textWidth - rowTwoRightWidth)) : 0;
  const metadataWidth = Math.max(0, textWidth - rowTwoRightWidth - metadataGap);
  const metadata = fitText([author, relativeTime].filter(Boolean).join(" · "), metadataWidth);
  // Default rows are two rows, three with a ref line or a convergence. A jj-style row takes its
  // count from `drawsNativeThirdLine` once its names are placed and any spill is known.
  let textRowCount: 2 | 3 = refLine || hasConvergence ? 3 : 2;
  const cutoffCount = row.commit.nativeGraph ? 0 : (row.cutoffLanes?.length ?? 0);
  const compactionCount =
    presentation.graph &&
    graphWidth > 0 &&
    !row.commit.nativeGraph &&
    row.cutoffConvergences?.length
      ? 1
      : 0;
  const { author: fittedAuthor, relativeTime: fittedRelativeTime } = splitFittedMetadata(
    metadata,
    author,
    relativeTime,
  );
  const destination = rebase && row.commit.revisionId === rebase.destinationRevisionId;
  const annotation = destination ? planRebaseCaption(rebase, textWidth) : [];
  const prefix =
    rebase?.placement === "before"
      ? (rawNativeAfter.at(-1) ?? rawConvergence ?? rawContinuation)
      : (rebase?.annotationPrefix ?? (presentation.graph ? "" : rawContinuation));
  const annotationPrefix = PLAIN_LANE_LINE.test(prefix)
    ? fitText(prefix, graphContentWidth, "…")
    : "";
  const outdent = nativeGraph ? planFirstLineOutdent(graph, graphWidth) : 0;
  // Decided from the shortest operation label (`F… `), whether one shows or not, so starting an
  // operation never moves the word. Where it doesn't fit it stands before the title.
  const conflictWidth = JJ_CONFLICT_WORD.length + 1;
  const endsInConflict =
    nativeGraph &&
    row.commit.hasConflict === true &&
    textWidth + outdent - idActionWidth >= conflictWidth + 3;
  const titleCommit: TitleCommit = endsInConflict ? withoutConflict : row.commit;
  const rebaseRow: RebaseLogRow | undefined = rebase
    ? {
        role: rebase.sourceRevisionIds.includes(row.commit.revisionId) ? "<< move >>" : "",
        annotationBefore: rebase.placement === "before" ? [] : annotation,
        annotationAfter: rebase.placement === "before" ? annotation : [],
        annotationPrefix,
        annotationOutdent: Math.min(outdent, planFirstLineOutdent(annotationPrefix, graphWidth)),
      }
    : undefined;
  // One label rule for every view: the Rebase role (`<< move >>` on the source) wins, else the
  // caller's operation label. The caller never passes built-in rowMark tags for Rebase.
  const label = rebaseRow?.role || operationLabel;
  // Timeline and Hunk graph rows keep the label and its trailing space inside the left column.
  const lineLabel = nativeGraph || !label ? "" : fitText(label, Math.max(0, leftWidth - 1), "…");
  // The description (JJ view, line 2) or subject (other views, beside the label) and an inline
  // summary editor in its place both fit this width.
  const titleWidth = nativeGraph
    ? textWidth
    : lineLabel
      ? Math.max(0, leftWidth - measureTextWidth(lineLabel) - 1)
      : leftWidth;
  let metadataHeader: JjMetadataHeader | undefined;
  /** JJ's line that says which lanes go on below the revision's own rows. */
  let lastOwnLine = nativeGraph ? row.commit.nativeGraph!.body[2] : "";
  if (nativeGraph) {
    const lineWidth = textWidth + outdent;
    const summaryParts = presentation.decorations
      ? formatJjRefRun(summaryRow)
      : { head: "", run: "" };
    const authorTime = [author, relativeTime].filter(Boolean).join(" · ");
    // Place the decorations from the width without the label and from hk-92's clock-independent
    // metadata reserve: starting an operation or a clock tick never moves a field to another line.
    // While a label shows, author and time give way first, then the refs, then the summary.
    // `conflict` keeps its room before all of them.
    const conflictRoom = endsInConflict ? conflictWidth : 0;
    const unlabeledRoom = Math.max(0, lineWidth - idActionWidth - 1 - conflictRoom);
    // The word takes the reserve's spare cells first, so it seldom moves a name to another line.
    const reserve = Math.min(
      Math.max(neededMetadataWidth, desiredMetadataWidth - conflictRoom),
      unlabeledRoom,
    );
    const budget = Math.max(0, unlabeledRoom - reserve - (reserve ? 1 : 0));
    const names = placeJjNames(summaryParts, refs, budget);
    const inlineSummary = jjSummaryText(names.inline);
    // The label gives up its own tail before the summary's leading marker disappears: `(@)`, or
    // `(@) …` once the run is shortened. It keeps its first letter, `…` and the trailing space.
    const available = Math.max(0, lineWidth - idActionWidth - conflictRoom);
    const groupsMinimum =
      Math.min(measureTextWidth(inlineSummary), minimumJjSummaryWidth(names.inline)) +
      (names.inlineRefs ? 1 + (inlineSummary ? 1 : 0) : 0);
    const markerRoom = groupsMinimum ? groupsMinimum + 1 : 0;
    const labelWidth = label ? measureTextWidth(label) + 1 : 0;
    const labelRoom = Math.min(
      labelWidth,
      available,
      Math.max(Math.min(labelWidth, 3), available - markerRoom),
    );
    const roleText = !label
      ? ""
      : labelRoom >= labelWidth
        ? `${label} `
        : labelRoom >= 3
          ? `${fitText(label, labelRoom - 1, "…")} `
          : fitText(label, labelRoom, "…");
    const identityWidth = measureTextWidth(roleText) + idActionWidth;
    const metadataRoom = Math.max(0, lineWidth - identityWidth - 1 - conflictRoom);
    const inline = fitDecorationGroups(names.inline, names.inlineRefs, metadataRoom, 1);
    const afterGroups = Math.max(
      0,
      metadataRoom -
        measureTextWidth(inline.summary) -
        measureTextWidth(inline.refs) -
        (inline.summary && inline.refs ? 1 : 0) -
        (inline.summary || inline.refs ? 1 : 0),
    );
    const headerMetadata = trimCutSeparator(fitText(authorTime, afterGroups, "…"));
    const spill = fitDecorationGroups(names.spill, names.spillRefs, textWidth, 2);
    metadataHeader = {
      outdent,
      roleText,
      identityWidth,
      ...splitFittedMetadata(headerMetadata, author, relativeTime),
      summary: inline.summary,
      summaryHead: inline.summaryHead,
      refs: inline.refs,
      conflict: endsInConflict ? JJ_CONFLICT_WORD : "",
      spillSummary: spill.summary,
      spillSummaryHead: spill.summaryHead,
      spillRefs: spill.refs,
    };
    // The third row is drawn only for spilled names or a connector, as `jj log` does.
    const hasSpill = Boolean(spill.summary || spill.refs);
    textRowCount = hasSpill || drawsNativeThirdLine(row.commit.nativeGraph!.body[2]) ? 3 : 2;
    if (hasFilesBelow && !hasSpill && row.commit.nativeGraph!.body[2].includes("~")) {
      textRowCount = 2;
      nativeAfter.unshift(convergence);
      lastOwnLine = row.commit.nativeGraph!.body[1];
    }
  }
  const lanesBelow =
    nativeGraph && graphContentWidth > 0
      ? fitText(continueGraphLanes(graphCells(lastOwnLine)), graphContentWidth, "…")
      : continuation;
  return {
    graph,
    cutoffConvergence: compactionCount
      ? fitText(
          renderHistoryCutoffConvergence(row, !presentation.unicode),
          Math.max(1, graphWidth - 2),
          "…",
        )
      : "",
    continuation,
    convergence,
    graphWidth,
    cutoffs:
      !row.commit.nativeGraph && (row.cutoffLanes ?? []).length
        ? presentation.graph
          ? renderHistoryCutoffs(row, !presentation.unicode).map((line) => {
              const fitted = graphContentWidth > 0 ? fitText(line, graphContentWidth, "…") : "";
              return fitted.includes("~") ? fitted : "~";
            })
          : (row.cutoffLanes ?? []).map(() => "~")
        : [],
    leftWidth: metadataHeader ? textWidth : leftWidth,
    rightWidth,
    columnGap,
    textWidth,
    refLine,
    inlineRefLine,
    textRowCount,
    commitHeight:
      textRowCount + cutoffCount + compactionCount + nativeAfter.length + annotation.length,
    metadataWidth,
    metadataGap,
    summaryGap,
    secondaryWidth,
    label: lineLabel,
    titleWidth,
    title: formatHistoryTitle(titleCommit, titleWidth),
    titleCommit,
    author: fittedAuthor,
    relativeTime: fittedRelativeTime,
    metadata,
    displayId,
    // A shortened id's truncation mark is never one of the unique letters.
    displayIdUniqueLength:
      row.commit.displayIdUniqueLength && displayId !== safeId
        ? Math.min(row.commit.displayIdUniqueLength, Math.max(0, displayId.lastIndexOf("…")))
        : row.commit.displayIdUniqueLength,
    copyIcon,
    secondary,
    nativeAfter,
    lanesBelow,
    ...(rebaseRow ? { rebase: rebaseRow } : {}),
    ...(metadataHeader ? { metadataHeader } : {}),
  };
}
