import type { MouseEvent as TuiMouseEvent } from "@opentui/core";
import { useRef, type ReactNode } from "react";
import type { ExtensionVcsFileChangeType } from "../../extension-api/types";
import { ensureMinimumContrast } from "../lib/color";
import { fitText } from "../lib/text";
import type { AppTheme } from "../themes";
import { SELECTED_SIGN } from "./RowLabel";
import { FILE_CONFLICT_WORD, fitChangedFilePath, type ChangedFileRow } from "./changedFileRows";

/** Cells the list starts right of the title above it. */
const LIST_INDENT = 2;

/** The status letters and colors of the review's sidebar. */
const FILE_LETTERS: Record<
  ExtensionVcsFileChangeType,
  { letter: string; color: "fileNew" | "fileDeleted" | "fileRenamed" | "fileModified" }
> = {
  new: { letter: "A", color: "fileNew" },
  deleted: { letter: "D", color: "fileDeleted" },
  "rename-pure": { letter: "R", color: "fileRenamed" },
  "rename-changed": { letter: "R", color: "fileRenamed" },
  change: { letter: "M", color: "fileModified" },
};

/**
 * Draw the files of the highlighted revision below its own rows, beside the graph's lanes. The
 * caller plans which rows there are, so this only fits and colors them, and says which was clicked.
 */
export function ChangedFilesList({
  rows,
  lanes,
  graphWidth,
  textWidth,
  paddingLeft,
  theme,
  color,
  colors,
  highlight,
  onFileMouseUp,
}: {
  rows: readonly ChangedFileRow[];
  /** The graph line that stands beside every row. */
  lanes: ReactNode;
  graphWidth: number;
  textWidth: number;
  paddingLeft: number;
  theme: AppTheme;
  color: boolean;
  colors: { text: string; sign: string; muted: string; conflict: string };
  /** The highlighted row's background and what reads on it. */
  highlight: { background: string; text: string; accentText: string };
  /** `path` is null on a row that isn't a file, `isOnMark` true on the cells of the `✓`. */
  onFileMouseUp: (event: TuiMouseEvent, path: string | null, isOnMark: boolean) => void;
}) {
  const width = Math.max(0, textWidth - LIST_INDENT);
  /** Set by the mark's cells on a click's way up to its row. */
  const isOnMark = useRef(false);
  return (
    <box style={{ width: "100%", height: rows.length, flexShrink: 0, flexDirection: "column" }}>
      {rows.map((row, index) => {
        const isFile = row.kind === "file";
        const kind = isFile && row.changeType ? FILE_LETTERS[row.changeType] : null;
        const isHighlighted = isFile && row.isHighlighted;
        const background = isHighlighted ? highlight.background : undefined;
        const text = isHighlighted ? highlight.text : colors.text;
        /** Keep a color readable on the row it stands on. */
        const readable = (value: string) =>
          color && isHighlighted ? ensureMinimumContrast(value, highlight.background) : value;
        const path = isFile ? row.path : null;
        return (
          <box
            key={isFile ? row.path : `note-${index}`}
            style={{ height: 1, flexShrink: 0, paddingLeft, flexDirection: "row" }}
            onMouseUp={(event: TuiMouseEvent) => {
              onFileMouseUp(event, path, isOnMark.current);
              isOnMark.current = false;
            }}
          >
            <box style={{ width: graphWidth, height: 1, flexShrink: 0 }}>{lanes}</box>
            <box
              style={{ width: LIST_INDENT, height: 1, flexShrink: 0, backgroundColor: background }}
              onMouseUp={() => {
                isOnMark.current = isFile;
              }}
            >
              <text fg={isHighlighted ? highlight.accentText : colors.sign}>
                {isFile && row.isSelected ? `${SELECTED_SIGN} ` : "  "}
              </text>
            </box>
            <box style={{ width, height: 1, flexShrink: 0, backgroundColor: background }}>
              {isFile ? (
                <text fg={text}>
                  <span
                    fg={
                      kind && color
                        ? ensureMinimumContrast(
                            theme[kind.color],
                            isHighlighted ? highlight.background : theme.background,
                          )
                        : text
                    }
                  >
                    {kind?.letter ?? " "}
                  </span>{" "}
                  {fitChangedFilePath(
                    row,
                    width - 2 - (row.hasConflict ? FILE_CONFLICT_WORD.length + 1 : 0),
                  )}
                  {row.hasConflict ? (
                    <span fg={readable(colors.conflict)}> {FILE_CONFLICT_WORD}</span>
                  ) : null}
                </text>
              ) : (
                <text fg={colors.muted}>{fitText(row.text, width, "…")}</text>
              )}
            </box>
          </box>
        );
      })}
    </box>
  );
}
