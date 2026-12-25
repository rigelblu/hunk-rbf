import type { MouseEvent as TuiMouseEvent } from "@opentui/core";
import { useRef, useState } from "react";
import type { AppTheme } from "../../themes";
import { measureTextWidth, padText, wrapText } from "../../lib/text";
import type { MenuEntry, MenuId, MenuSpec } from "./menu";

/** Render one actionable menu line with an optional keyboard hint. */
function renderMenuLine(
  entry: Extract<MenuEntry, { kind: "item" }>,
  width: number,
  theme: AppTheme,
  selected: boolean,
) {
  const text =
    entry.checked === undefined
      ? `  ${entry.label}`
      : `${entry.checked ? "[x]" : "[ ]"} ${entry.label}`;
  const hint = entry.hint ? entry.hint : "";
  // Terminal cells, not code units: a shifted-character chord can be any glyph.
  const hintWidth = measureTextWidth(hint);
  const leftWidth = Math.max(0, width - hintWidth - (hintWidth > 0 ? 1 : 0));

  return (
    <box
      style={{ width: "100%", height: 1, flexDirection: "row", justifyContent: "space-between" }}
    >
      <box style={{ width: leftWidth, height: 1 }}>
        <text fg={entry.disabled ? theme.muted : theme.text}>{padText(text, leftWidth)}</text>
      </box>
      {hint ? (
        <box style={{ width: hintWidth, height: 1 }}>
          <text fg={selected ? theme.text : theme.muted}>{hint}</text>
        </box>
      ) : null}
    </box>
  );
}

/** Center an explicitly revealed command while respecting wrapped entry heights and popup bounds. */
function menuWindowStart(
  rows: readonly { index: number }[],
  itemIndex: number,
  visibleRowCount: number,
) {
  const focusedTop = Math.max(
    0,
    rows.findIndex((row) => row.index === itemIndex),
  );
  const focusedHeight = rows.filter((row) => row.index === itemIndex).length;
  return Math.max(
    0,
    Math.min(
      Math.max(0, rows.length - visibleRowCount),
      focusedTop - Math.max(0, Math.floor((visibleRowCount - focusedHeight) / 2)),
    ),
  );
}

/** Render the dropdown for the currently active top-level menu. */
export function MenuDropdown({
  activeMenuId,
  activeMenuEntries,
  activeMenuItemIndex,
  focusRequest,
  activeMenuSpec,
  activeMenuWidth,
  top = 1,
  terminalHeight = Number.MAX_SAFE_INTEGER,
  terminalWidth,
  theme,
  onHoverItem,
  onSelectItem,
}: {
  activeMenuId: MenuId;
  activeMenuEntries: MenuEntry[];
  activeMenuItemIndex: number;
  /** Replace on keyboard navigation or menu opening; pointer hover must leave it unchanged. */
  focusRequest?: { itemIndex: number };
  activeMenuSpec: MenuSpec;
  activeMenuWidth: number;
  top?: number;
  terminalHeight?: number;
  terminalWidth: number;
  theme: AppTheme;
  /** Set pointer selection; -1 clears it when no enabled entry is visible. */
  onHoverItem: (index: number) => void;
  onSelectItem: (entry: Extract<MenuEntry, { kind: "item" }>) => void;
}) {
  const wheelPoint = useRef<{ menu: MenuId; x: number; y: number } | null>(null);
  const clampedWidth = Math.max(1, Math.min(activeMenuWidth, terminalWidth - 2));
  const clampedLeft = Math.max(0, Math.min(activeMenuSpec.left, terminalWidth - clampedWidth));
  const visibleRowCount = Math.max(1, terminalHeight - top - 2);
  const bodyWidth = Math.max(1, clampedWidth - 4);
  const rows = activeMenuEntries.flatMap<{
    entry: MenuEntry;
    index: number;
    line: string;
    wrapped: boolean;
  }>((entry, index) => {
    if (entry.kind === "separator") return [{ entry, index, line: "", wrapped: false }];
    const label =
      entry.checked === undefined ? entry.label : `${entry.checked ? "[x]" : "[ ]"} ${entry.label}`;
    const complete = `${label}${entry.hint ? `  ${entry.hint}` : ""}`;
    const wrapped = measureTextWidth(`  ${complete}`) > bodyWidth;
    return (wrapped ? wrapText(complete, bodyWidth) : [complete]).map((line) => ({
      entry,
      index,
      line,
      wrapped,
    }));
  });
  const [initialFocusRequest] = useState(() => ({ itemIndex: activeMenuItemIndex }));
  const requestedFocus = focusRequest ?? initialFocusRequest;
  const maxWindowStart = Math.max(0, rows.length - visibleRowCount);
  const [windowState, setWindowState] = useState(() => ({
    menuId: activeMenuId,
    request: requestedFocus,
    width: clampedWidth,
    rowCount: rows.length,
    visibleRowCount,
    windowStart: menuWindowStart(rows, requestedFocus.itemIndex, visibleRowCount),
  }));
  const requestChanged = windowState.request !== requestedFocus;
  const changed =
    windowState.menuId !== activeMenuId ||
    requestChanged ||
    windowState.width !== clampedWidth ||
    windowState.rowCount !== rows.length ||
    windowState.visibleRowCount !== visibleRowCount;
  const synchronizedWindow = changed
    ? {
        menuId: activeMenuId,
        request: requestedFocus,
        width: clampedWidth,
        rowCount: rows.length,
        visibleRowCount,
        windowStart:
          !requestChanged && activeMenuItemIndex < 0
            ? Math.min(maxWindowStart, windowState.windowStart)
            : menuWindowStart(
                rows,
                requestChanged ? requestedFocus.itemIndex : activeMenuItemIndex,
                visibleRowCount,
              ),
      }
    : windowState;
  // Commit navigation/geometry changes before paint; ordinary hover leaves row identities fixed.
  if (synchronizedWindow !== windowState) setWindowState(synchronizedWindow);
  const windowStart = synchronizedWindow.windowStart;
  const liveWindowStart = useRef(windowStart);
  liveWindowStart.current = windowStart;
  // Wheel events can arrive faster than React commits, so each one reads the last one's selection.
  const liveItemIndex = useRef(activeMenuItemIndex);
  liveItemIndex.current = activeMenuItemIndex;
  const visibleRows = rows.slice(windowStart, windowStart + visibleRowCount);

  /** Scroll this popup and keep Enter tied to an enabled command still visible in it. */
  const scrollMenu = (event: TuiMouseEvent) => {
    event.stopPropagation();
    const direction = event.scroll?.direction;
    if (direction !== "up" && direction !== "down") return;
    wheelPoint.current = { menu: activeMenuId, x: event.x, y: event.y };
    const nextStart = Math.max(
      0,
      Math.min(maxWindowStart, liveWindowStart.current + (direction === "up" ? -1 : 1)),
    );
    liveWindowStart.current = nextStart;
    setWindowState({ ...synchronizedWindow, windowStart: nextStart });
    const enabled = rows
      .slice(nextStart, nextStart + visibleRowCount)
      .filter((row) => row.entry.kind === "item" && !row.entry.disabled);
    if (!enabled.some((row) => row.index === liveItemIndex.current)) {
      const next = direction === "down" ? enabled[0] : enabled.at(-1);
      liveItemIndex.current = next?.index ?? -1;
      onHoverItem(liveItemIndex.current);
    }
  };

  return (
    <box
      onMouseScroll={scrollMenu}
      style={{
        position: "absolute",
        top,
        left: clampedLeft,
        width: clampedWidth,
        height: visibleRows.length + 2,
        zIndex: 40,
        border: true,
        borderColor: theme.border,
        backgroundColor: theme.panel,
        flexDirection: "column",
      }}
    >
      {visibleRows.map(({ entry, index, line, wrapped }, offset) => {
        return entry.kind === "separator" ? (
          <box
            key={`${activeMenuId}:separator:${index}:${offset}`}
            style={{ height: 1, paddingLeft: 1, paddingRight: 1 }}
          >
            <text fg={theme.border}>
              {padText("-".repeat(Math.max(0, clampedWidth - 4)), Math.max(0, clampedWidth - 2))}
            </text>
          </box>
        ) : (
          <box
            // Command ids are unique where labels need not be: two extensions
            // may both title a command "Refresh".
            key={`${activeMenuId}:${entry.commandId ?? `item-${index}`}:${offset}`}
            style={{
              height: 1,
              paddingLeft: 1,
              paddingRight: 1,
              flexDirection: "row",
              backgroundColor:
                activeMenuItemIndex === index && !entry.disabled ? theme.accentMuted : theme.panel,
            }}
            onMouseOver={(event) => {
              const point = wheelPoint.current;
              // A moving row can enter a stationary pointer after a wheel repaint; keep wheel focus.
              if (point?.menu === activeMenuId && point.x === event.x && point.y === event.y)
                return;
              wheelPoint.current = null;
              if (entry.disabled) return;
              liveItemIndex.current = index;
              onHoverItem(index);
            }}
            onMouseUp={() => {
              if (!entry.disabled) onSelectItem(entry);
            }}
          >
            {wrapped ? (
              <text fg={entry.disabled ? theme.muted : theme.text}>{line}</text>
            ) : (
              renderMenuLine(
                entry,
                bodyWidth,
                theme,
                activeMenuItemIndex === index && !entry.disabled,
              )
            )}
          </box>
        );
      })}
    </box>
  );
}
