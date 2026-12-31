/** Paint the JJ view's metadata-first row body within the shared graph and mark gutters. */
import type { ReactNode } from "react";
import type { MouseEvent as TuiMouseEvent } from "@opentui/core";
import type { LogResponsiveRow } from "./responsiveLayout";
import { CommitMetadataText } from "../components/CommitMetadataText";
import { measureTextWidth } from "../lib/text";
import type { InteractiveLogPalette } from "./colorPolicy";
import { RowLabel } from "./RowLabel";

/**
 * Draw the two decoration groups hk-92 keeps apart: the head/bookmark/tag summary, which opens the
 * review on one click, and the bare workspace-ref group, whose separators and cut marker included
 * take no handler, so a click selects the row, a second opens it and Shift extends the range.
 * The summary's head part (`(@)`) takes `fg` and the bookmark run after it takes `bookmarkFg`,
 * inside one click target.
 */
function DecorationGroups({
  summary,
  summaryHead,
  refs,
  gap,
  fg,
  bookmarkFg,
  refsFg = fg,
  attributes,
  onSummaryMouseUp,
}: {
  summary: string;
  /** The part of `summary` painted in `fg`; the rest is the bookmark run. */
  summaryHead: string;
  refs: string;
  gap: number;
  fg: string;
  bookmarkFg: string;
  /** The ref group's color. Defaults to `fg`, the head's color. */
  refsFg?: string;
  attributes: number;
  onSummaryMouseUp: (event: TuiMouseEvent) => void;
}) {
  return (
    <box
      style={{
        width: measureTextWidth(summary) + (summary && refs ? gap : 0) + measureTextWidth(refs),
        height: 1,
        flexDirection: "row",
      }}
    >
      {summary ? (
        <box
          style={{ width: measureTextWidth(summary), height: 1, flexDirection: "row" }}
          onMouseUp={onSummaryMouseUp}
        >
          {summaryHead ? (
            <text fg={fg} attributes={attributes}>
              {summaryHead}
            </text>
          ) : null}
          {summary.length > summaryHead.length ? (
            <text fg={bookmarkFg} attributes={attributes}>
              {summary.slice(summaryHead.length)}
            </text>
          ) : null}
        </box>
      ) : null}
      {summary && refs ? <box style={{ width: gap, height: 1 }} /> : null}
      {refs ? (
        <text fg={refsFg} attributes={attributes}>
          {refs}
        </text>
      ) : null}
    </box>
  );
}

/**
 * Draw line 1 (label, change ID with copy icon, author · time, names, `conflict`), line 2 (description)
 * and optional line 3 (bookmarks or workspace names that don't fit on line 1) of one JJ-view row,
 * in ordinary history and in every operation. Line 1 starts left of the other two, so a title reads as indented under its revision.
 * Cell widths come from the responsive projection; this component only paints them.
 */
export function JjMetadataRow({
  projected: p,
  palette,
  roleColor,
  signColor,
  conflictColor,
  attributes,
  mutedRefs,
  revisionControl,
  title,
  onIdentityMouseUp,
  onBookmarkMouseUp,
}: {
  projected: LogResponsiveRow;
  palette: Pick<
    InteractiveLogPalette,
    "author" | "separator" | "relativeTime" | "decoration" | "bookmark"
  >;
  /** Color of the operation label: Squash's From/Into palette, Rebase's accent, else plain text. */
  roleColor: string;
  /** Color of the `✓` before a selected revision. */
  signColor: string;
  /** The red of `conflict`, readable on this row's background. */
  conflictColor: string;
  /** Weight and strike of the author, time, bookmarks and `conflict`. */
  attributes: number;
  /** Color of the ref group spilled to line 3: dimmed on a refused destination, as in the other views. */
  mutedRefs: string;
  revisionControl: ReactNode;
  /** Line 2 content: the description, or Describe's inline summary editor. */
  title: ReactNode;
  onIdentityMouseUp: (event: TuiMouseEvent) => void;
  /** The summary keeps the click it had before the metadata-first line: select and open. */
  onBookmarkMouseUp: (event: TuiMouseEvent) => void;
}) {
  const header = p.metadataHeader!;
  const headerWidth = p.textWidth + header.outdent;
  /** Lines 2 and 3 start at the text column, past the cells only line 1 uses. */
  const indented = {
    width: headerWidth,
    height: 1,
    paddingLeft: header.outdent,
    flexDirection: "row",
  } as const;
  return (
    <>
      <box style={{ width: headerWidth, height: 1, flexDirection: "row" }}>
        {header.roleText ? (
          <RowLabel text={header.roleText} color={roleColor} signColor={signColor} />
        ) : null}
        <box
          style={{
            width: header.identityWidth - measureTextWidth(header.roleText),
            height: 1,
            flexShrink: 0,
          }}
          onMouseUp={onIdentityMouseUp}
        >
          {revisionControl}
        </box>
        <box
          style={{
            width: Math.max(0, headerWidth - header.identityWidth),
            height: 1,
            flexDirection: "row",
          }}
        >
          {header.author || header.relativeTime || header.summary || header.refs ? (
            <text> </text>
          ) : null}
          {header.author || header.relativeTime ? (
            <CommitMetadataText
              author={header.author}
              relativeTime={header.relativeTime}
              authorColor={palette.author}
              separatorColor={palette.separator}
              relativeTimeColor={palette.relativeTime}
              attributes={attributes}
            />
          ) : null}
          {(header.author || header.relativeTime) && (header.summary || header.refs) ? (
            <text> </text>
          ) : null}
          {header.summary || header.refs ? (
            <DecorationGroups
              summary={header.summary}
              summaryHead={header.summaryHead}
              refs={header.refs}
              gap={1}
              fg={palette.decoration}
              bookmarkFg={palette.bookmark}
              attributes={attributes}
              onSummaryMouseUp={onBookmarkMouseUp}
            />
          ) : null}
          {header.conflict ? (
            <>
              <text> </text>
              <text fg={conflictColor} attributes={attributes}>
                {header.conflict}
              </text>
            </>
          ) : null}
        </box>
      </box>
      <box style={indented}>{title}</box>
      {p.textRowCount === 3 ? (
        <box style={indented}>
          {header.spillSummary || header.spillRefs ? (
            <DecorationGroups
              summary={header.spillSummary}
              summaryHead={header.spillSummaryHead}
              refs={header.spillRefs}
              gap={2}
              fg={palette.decoration}
              bookmarkFg={palette.bookmark}
              refsFg={mutedRefs}
              attributes={attributes}
              onSummaryMouseUp={onBookmarkMouseUp}
            />
          ) : (
            // The blank placeholder is not content, so an Abandon preview never strikes it.
            <text style={{ width: p.textWidth, height: 1 }}> </text>
          )}
        </box>
      ) : null}
    </>
  );
}
