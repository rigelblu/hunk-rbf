/** Draw a host's destination controls without owning history navigation or operation facts. */
import { DialogActionRow, type ConfirmDialogAction } from "../components/chrome/ConfirmDialog";
import { fitText } from "../lib/text";
import type { AppTheme } from "../themes";

/** Describe one measured panel shared by its rendering and the history viewport reservation. */
export interface RevisionDestinationPanelLayout {
  title: string;
  titleWidth: number;
  split: boolean;
  actionRows: ConfirmDialogAction[][];
  placementRows: ConfirmDialogAction[][];
  rows: number;
}

/** Render compact host copy and common clickable legends inside the measured dock. */
export function RevisionDestinationPanel({
  layout,
  width,
  source,
  destination,
  hint,
  note,
  theme,
}: {
  layout: RevisionDestinationPanelLayout;
  width: number;
  source: string;
  destination: string;
  hint?: string;
  note?: string;
  theme: AppTheme;
}) {
  const contentWidth = Math.max(1, width - 2);
  return (
    <box
      style={{
        width,
        height: layout.rows,
        paddingLeft: 1,
        paddingRight: 1,
        flexDirection: "column",
        backgroundColor: theme.panel,
      }}
    >
      <box style={{ height: 1, flexDirection: "row" }}>
        <text fg={theme.text} style={{ width: layout.titleWidth }}>
          {layout.title}
        </text>
        {layout.split ? null : (
          <DialogActionRow actions={layout.actionRows[0] ?? []} theme={theme} primaryMouseOnly />
        )}
      </box>
      {layout.split
        ? layout.actionRows.map((actions, index) => (
            <DialogActionRow
              key={`action-${index}`}
              actions={actions}
              theme={theme}
              primaryMouseOnly
            />
          ))
        : null}
      <text fg={theme.muted} style={{ height: 1 }}>
        {fitText(source, contentWidth, "…")}
      </text>
      <text fg={theme.muted} style={{ height: 1 }}>
        {fitText(destination, contentWidth, "…")}
      </text>
      {layout.placementRows.map((actions, index) => (
        <DialogActionRow
          key={`placement-${index}`}
          actions={actions}
          theme={theme}
          primaryMouseOnly
        />
      ))}
      {hint === undefined ? null : (
        <text fg={theme.muted} style={{ height: 1 }}>
          {fitText(hint, contentWidth, "…")}
        </text>
      )}
      {note === undefined ? null : (
        <text fg={theme.muted} style={{ height: 1 }}>
          {fitText(note, contentWidth, "…")}
        </text>
      )}
    </box>
  );
}
