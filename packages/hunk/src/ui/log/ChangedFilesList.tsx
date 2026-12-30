import type { MouseEvent as TuiMouseEvent } from "@opentui/core";
import type { ReactNode } from "react";
import type { ExtensionVcsFileChangeType } from "../../extension-api/types";
import { ensureMinimumContrast } from "../lib/color";
import { fitText } from "../lib/text";
import type { AppTheme } from "../themes";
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
 * caller plans which rows there are, so this only fits and colors them.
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
  onMouseUp,
}: {
  rows: readonly ChangedFileRow[];
  /** The graph line that stands beside every row. */
  lanes: ReactNode;
  graphWidth: number;
  textWidth: number;
  paddingLeft: number;
  theme: AppTheme;
  color: boolean;
  colors: { text: string; muted: string; conflict: string };
  onMouseUp: (event: TuiMouseEvent) => void;
}) {
  const width = Math.max(0, textWidth - LIST_INDENT);
  return (
    <box
      style={{ width: "100%", height: rows.length, flexShrink: 0, flexDirection: "column" }}
      onMouseUp={onMouseUp}
    >
      {rows.map((row, index) => {
        const kind = row.kind === "file" && row.changeType ? FILE_LETTERS[row.changeType] : null;
        return (
          <box key={index} style={{ height: 1, flexShrink: 0, paddingLeft, flexDirection: "row" }}>
            <box style={{ width: graphWidth + LIST_INDENT, height: 1, flexShrink: 0 }}>{lanes}</box>
            {row.kind === "note" ? (
              <text fg={colors.muted}>{fitText(row.text, width, "…")}</text>
            ) : (
              <text fg={colors.text}>
                <span
                  fg={
                    kind && color
                      ? ensureMinimumContrast(theme[kind.color], theme.background)
                      : colors.text
                  }
                >
                  {kind?.letter ?? " "}
                </span>{" "}
                {fitChangedFilePath(
                  row,
                  width - 2 - (row.hasConflict ? FILE_CONFLICT_WORD.length + 1 : 0),
                )}
                {row.hasConflict ? <span fg={colors.conflict}> {FILE_CONFLICT_WORD}</span> : null}
              </text>
            )}
          </box>
        );
      })}
    </box>
  );
}
