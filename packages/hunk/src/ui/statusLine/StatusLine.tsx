/**
 * Draws the one-row status line: persistent items, the inline prompt when one is open, and the
 * keyboard-mode badge.
 *
 * Both `App` and `LogApp` mount this over their own store. The component owns the focused
 * OpenTUI `<input>` and the badge's click-to-exit; it decides nothing about what is on the row.
 * Placement comes from `layoutStatusLine`, so what is dropped or truncated on a narrow terminal is
 * deterministic and tested without a renderer.
 */
import type { InputRenderable, MouseEvent as TuiMouseEvent } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { useEffect, useRef } from "react";
import { isEscapeKey } from "../lib/keyboard";
import { symbolicTextAttributes, symbolicToneColor } from "../lib/symbolicSpans";
import type { AppTheme } from "../themes";
import { STATUS_LINE_PADDING, layoutStatusLine, type PlacedStatusItem } from "./layout";
import type { StatusLineSnapshot, StatusPromptRequest } from "./types";
import { useSessionActivity } from "../session/useSessionActivity";

/** Report whether the row has anything to show, so the host can drop it entirely when idle. */
export function statusLineHasContent(snapshot: StatusLineSnapshot, badge: string | null) {
  return (
    snapshot.prompt !== null ||
    Boolean(badge) ||
    snapshot.items.some((item) => item.spans.some((span) => span.text.length > 0))
  );
}

/** Dispatch item clicks to the terminal host without extending the public status protocol. */
function PlacedItems({
  items,
  theme,
  onItemClick,
}: {
  items: readonly PlacedStatusItem[];
  theme: AppTheme;
  onItemClick?: (id: string) => void;
}) {
  return items.map((item, index) => (
    <box
      key={item.id}
      style={{ height: 1, flexDirection: "row", flexShrink: 0 }}
      onMouseUp={
        onItemClick
          ? (event: TuiMouseEvent) => {
              event.stopPropagation();
              onItemClick(item.id);
            }
          : undefined
      }
    >
      {index > 0 ? <text fg={theme.muted}>{"  "}</text> : null}
      {item.spans.map((span, spanIndex) => (
        <text
          key={spanIndex}
          fg={symbolicToneColor(span.tone, theme)}
          attributes={symbolicTextAttributes(span.attributes)}
        >
          {span.text}
        </text>
      ))}
    </box>
  ));
}

/**
 * Edits the open prompt and keeps the keyboard while that prompt is on the row.
 *
 * The key router sends every key to an open prompt, so losing focus leaves both typing and Escape
 * with nowhere to go. Clicking a pane's scroll box or closing a dialog drops focus that way; this
 * input takes it back. It yields to another text editor and to a dialog that opened over it; a
 * prompt opened while a dialog was already up keeps the keyboard, as the newest surface.
 */
function PromptInput({
  covered,
  prompt,
  width,
  onCancel,
  onInput,
  onSubmit,
}: {
  covered: boolean;
  prompt: StatusPromptRequest;
  width: number;
  onCancel: (id: number) => void;
  onInput: (id: number, value: string) => void;
  onSubmit: (id: number) => void;
}) {
  const { activity } = useSessionActivity();
  const renderer = useRenderer();
  const inputRef = useRef<InputRenderable | null>(null);
  const openedOverDialogRef = useRef(covered);
  if (!covered) openedOverDialogRef.current = false;
  const yieldsFocus = covered && !openedOverDialogRef.current;
  // The covering dialog takes focus while committing, before an effect could report the change.
  const yieldsFocusRef = useRef(yieldsFocus);
  yieldsFocusRef.current = yieldsFocus;

  useEffect(() => {
    let live = true;
    const reclaimFocus = () => {
      // Focus settles after the event that moved it, and a submitted prompt unmounts by then.
      queueMicrotask(() => {
        const input = inputRef.current;
        if (!activity.active || !live || !input || input.isDestroyed) return;
        if (yieldsFocusRef.current || renderer.currentFocusedEditor) return;
        input.focus();
      });
    };
    renderer.on("focused_renderable", reclaimFocus);

    return () => {
      live = false;
      renderer.off("focused_renderable", reclaimFocus);
    };
  }, [activity, renderer]);

  return (
    <input
      ref={inputRef}
      width={width}
      value={prompt.value}
      placeholder={prompt.placeholder}
      focused={activity.active && !yieldsFocus}
      onInput={(value) => {
        if (activity.active) onInput(prompt.id, value);
      }}
      onSubmit={() => {
        if (activity.active) onSubmit(prompt.id);
      }}
      onKeyDown={(key) => {
        if (!activity.active || !isEscapeKey(key)) return;
        key.preventDefault();
        key.stopPropagation();
        // Two-step Escape: clear a non-empty buffer first, then leave the prompt.
        if (prompt.value.length > 0) {
          onInput(prompt.id, "");
          return;
        }
        onCancel(prompt.id);
      }}
    />
  );
}

export function StatusLine({
  badge,
  promptCovered = false,
  snapshot,
  terminalWidth,
  theme,
  backgroundColor = theme.panelAlt,
  onCloseMenu,
  onExitMode,
  onItemClick,
  onPromptCancel,
  onPromptInput,
  onPromptSubmit,
}: {
  /** Keyboard-mode badge text, or `null` when no mode is active. */
  badge: string | null;
  /** Whether a dialog that scrolls with the keyboard is drawn over the open prompt. */
  promptCovered?: boolean;
  snapshot: StatusLineSnapshot;
  terminalWidth: number;
  theme: AppTheme;
  /** The fill behind the line, when it differs from the one the theme's colors are made for. */
  backgroundColor?: string;
  onCloseMenu?: () => void;
  onExitMode?: () => void;
  onItemClick?: (id: string) => void;
  onPromptCancel: (id: number) => void;
  onPromptInput: (id: number, value: string) => void;
  onPromptSubmit: (id: number) => void;
}) {
  const prompt = snapshot.prompt;
  // Cheap enough to run per render: a handful of items and one row of cells.
  const layout = layoutStatusLine({
    items: snapshot.items,
    prompt: prompt ? { prefix: prompt.prefix, attribution: prompt.attribution } : null,
    badge,
    width: terminalWidth,
  });

  return (
    <box
      style={{
        height: 1,
        backgroundColor,
        paddingLeft: STATUS_LINE_PADDING,
        paddingRight: STATUS_LINE_PADDING,
        alignItems: "center",
        flexDirection: "row",
      }}
      onMouseUp={onCloseMenu}
    >
      <box
        style={{
          height: 1,
          flexGrow: 1,
          overflow: "hidden",
          alignItems: "center",
          flexDirection: "row",
        }}
      >
        {prompt && layout.prompt ? (
          <>
            {layout.prompt.attribution ? (
              <text fg={theme.badgeNeutral}>{`${layout.prompt.attribution} `}</text>
            ) : null}
            {layout.prompt.prefix ? (
              <text fg={theme.badgeNeutral}>{`${layout.prompt.prefix} `}</text>
            ) : null}
            <PromptInput
              key={prompt.id}
              covered={promptCovered}
              prompt={prompt}
              width={layout.prompt.inputWidth}
              onCancel={onPromptCancel}
              onInput={onPromptInput}
              onSubmit={onPromptSubmit}
            />
          </>
        ) : (
          <PlacedItems items={layout.left} theme={theme} onItemClick={onItemClick} />
        )}
      </box>
      {layout.right.length > 0 ? (
        <box style={{ height: 1, flexDirection: "row", flexShrink: 0, marginLeft: 2 }}>
          <PlacedItems items={layout.right} theme={theme} onItemClick={onItemClick} />
        </box>
      ) : null}
      {layout.badge ? (
        <box
          style={{
            height: 1,
            width: layout.badge.width,
            overflow: "hidden",
            backgroundColor: theme.badgeNeutral,
            marginLeft: 1,
            flexShrink: 0,
          }}
          onMouseUp={(event: TuiMouseEvent) => {
            event.stopPropagation();
            onExitMode?.();
          }}
        >
          <text fg={theme.panelAlt}>{` ${layout.badge.text} `}</text>
        </box>
      ) : null}
    </box>
  );
}
