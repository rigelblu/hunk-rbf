import { MouseButton, TextAttributes, type MouseEvent as TuiMouseEvent } from "@opentui/core";

/** Render one provider revision with Hunk's adjacent click-to-copy action. */
export function RevisionIdControl({
  displayRevision,
  revisionColor,
  copyColor,
  copyIcon = "⧉",
  onRevisionClick,
  onShiftClick,
  onMarkClick,
  onCopy,
  primaryMouseOnly = false,
  strikethrough = false,
  attributes = TextAttributes.NONE,
}: {
  displayRevision: string;
  revisionColor: string;
  copyColor: string;
  copyIcon?: string;
  onRevisionClick?: () => void;
  onShiftClick?: () => void;
  onMarkClick?: () => void;
  onCopy: () => void;
  primaryMouseOnly?: boolean;
  strikethrough?: boolean;
  attributes?: number;
}) {
  const activate = (event: TuiMouseEvent, action: () => void) => {
    event.stopPropagation();
    if (primaryMouseOnly && event.button !== MouseButton.LEFT) return;
    if (event.modifiers.ctrl && onMarkClick) onMarkClick();
    else if (event.modifiers.shift && onShiftClick) onShiftClick();
    else action();
  };
  return (
    <box
      style={{ flexDirection: "row", gap: 1 }}
      onMouseUp={(event: TuiMouseEvent) => activate(event, onCopy)}
    >
      <text
        fg={revisionColor}
        attributes={
          attributes | (strikethrough ? TextAttributes.STRIKETHROUGH : TextAttributes.NONE)
        }
        onMouseUp={(event: TuiMouseEvent) => {
          activate(event, onRevisionClick ?? onCopy);
        }}
      >
        {displayRevision}
      </text>
      <text
        fg={copyColor}
        onMouseUp={(event: TuiMouseEvent) => {
          activate(event, onCopy);
        }}
      >
        {copyIcon}
      </text>
    </box>
  );
}
