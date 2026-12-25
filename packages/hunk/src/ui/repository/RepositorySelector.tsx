/**
 * Present startup and live repository inventories with one filtered keyboard/mouse selection policy.
 *
 * The controller owns discovery admission, canonical identity and disposal. The view keeps native
 * input facts current between React frames so rapid typing and Enter choose the typed filter.
 */
import { MouseButton, type MouseEvent } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type {
  RepositoryResult,
  RepositorySelectionController,
  RepositorySelectionPlan,
} from "../../core/run/repositorySelection";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import { DialogActionRow } from "../components/chrome/ConfirmDialog";
import { layoutDialogActionRows, type ConfirmDialogAction } from "../lib/dialogActions";
import { fitText, measureTextWidth, sliceTextByWidth, wrapText } from "../lib/text";
import { resolveTheme, type AppTheme } from "../themes";

/** Keep the folder leaf visible when a canonical path exceeds the terminal row. */
export function repositoryPathLabel(label: string, path: string, width: number) {
  const prefix = `${label}: `;
  const safePath = sanitizeTerminalLine(path);
  const budget = Math.max(0, width - measureTextWidth(prefix));
  const cells = measureTextWidth(safePath);
  if (cells <= budget) return fitText(prefix + safePath, width);
  const tailBudget = Math.max(0, budget - 1);
  return fitText(
    prefix + "…" + sliceTextByWidth(safePath, Math.max(0, cells - tailBudget), tailBudget).text,
    width,
  );
}

/** Derive the same visible choice for painted rows and input arriving between renders. */
function repositorySelection(
  results: readonly RepositoryResult[],
  query: string,
  selectedKey: string | undefined,
  currentRoot?: string,
) {
  const needle = query.toLocaleLowerCase();
  const filtered = results.filter((result) =>
    `${result.label} ${result.provider}`.toLocaleLowerCase().includes(needle),
  );
  const selected =
    filtered.find((result) => result.canonicalPath === selectedKey) ??
    (currentRoot ? filtered.find((result) => result.canonicalPath !== currentRoot) : undefined) ??
    filtered[0];
  return { filtered, selected, index: selected ? filtered.indexOf(selected) : -1 };
}

/** Render the search, explicit partial status and selected resolved target on one terminal grid. */
export function RepositorySelector({
  controller,
  plan,
  switching,
  theme: suppliedTheme,
  initialSelectionState,
  onSelectionStateChange,
}: {
  controller: RepositorySelectionController;
  plan: RepositorySelectionPlan;
  switching?: {
    currentRoot: string;
    currentName: string;
    currentProvider?: string;
    onChangeFolder(): void;
  };
  theme?: AppTheme;
  initialSelectionState?: { query: string; selectedKey?: string };
  onSelectionStateChange?: (state: { query: string; selectedKey?: string }) => void;
}) {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const { width, height } = useTerminalDimensions();
  const theme = suppliedTheme ?? resolveTheme(undefined, null);
  const [query, setQuery] = useState(initialSelectionState?.query ?? "");
  const [selectedKey, setSelectedKey] = useState<string | undefined>(
    initialSelectionState?.selectedKey,
  );
  const queryRef = useRef(query);
  const selectedKeyRef = useRef(selectedKey);
  /** Update immediate native-input facts before React paints the next chooser frame. */
  const selectKey = (key: string) => {
    selectedKeyRef.current = key;
    setSelectedKey(key);
  };
  useLayoutEffect(() => {
    onSelectionStateChange?.({ query, selectedKey });
  }, [onSelectionStateChange, query, selectedKey]);
  const lastClick = useRef<{ key: string; time: number } | undefined>(undefined);
  const frozen = ["settling", "cancelling", "cancelled", "opening"].includes(snapshot.phase);
  const canOpen = ["scanning", "complete", "partial"].includes(snapshot.phase);
  const { filtered, selected, index } = repositorySelection(
    snapshot.results,
    query,
    selectedKey,
    switching?.currentRoot,
  );
  /** Resolve Enter against the latest input and inventory, including events in the same frame. */
  const openSelection = () => {
    const current = controller.getSnapshot();
    if (!["scanning", "complete", "partial"].includes(current.phase)) return;
    const { selected } = repositorySelection(
      current.results,
      queryRef.current,
      selectedKeyRef.current,
      switching?.currentRoot,
    );
    if (selected) void controller.open(selected);
  };
  const actions: ConfirmDialogAction[] = [];
  if (!frozen) {
    if (canOpen && selected)
      actions.push({
        keyLabel: "Enter",
        label: "Open",
        run: openSelection,
      });
    if (snapshot.phase !== "scanning")
      actions.push({ keyLabel: "Ctrl+R", label: "Retry", run: () => controller.start() });
    if (switching)
      actions.push({ keyLabel: "F2", label: "Change folder", run: switching.onChangeFolder });
    actions.push({
      keyLabel: "Esc",
      label: switching ? `Back to ${switching.currentName}` : "Cancel",
      run: () => {
        void controller.cancel();
      },
    });
  } else if (snapshot.phase === "settling")
    actions.push({
      keyLabel: "Esc",
      label: "Cancel",
      run: () => {
        void controller.cancel();
      },
    });
  const rows = layoutDialogActionRows(actions, width, 0);
  const navigationHint = canOpen && filtered.length > 0 ? "Up/Down Select" : undefined;
  const actionCells = (actions: ConfirmDialogAction[]) =>
    actions.reduce(
      (total, action) => total + measureTextWidth(`${action.keyLabel} ${action.label}`),
      Math.max(0, actions.length - 1) * 3,
    );
  const inlineNavigation = Boolean(
    navigationHint &&
    rows.length &&
    actionCells(rows.at(-1)!) + 3 + measureTextWidth(navigationHint) <= width,
  );
  const footerHeight = rows.length + (navigationHint && !inlineNavigation ? 1 : 0);
  const cells = Math.max(1, width - 4);
  const pathCells = switching ? Math.max(1, Math.floor((cells - 2) / 2)) : Math.max(1, cells - 13);
  const fit = (text: string) => fitText(sanitizeTerminalLine(text), cells);
  const move = (delta: number) => {
    if (frozen) return;
    const { filtered, index } = repositorySelection(
      controller.getSnapshot().results,
      queryRef.current,
      selectedKeyRef.current,
      switching?.currentRoot,
    );
    if (!filtered.length) return;
    selectKey(filtered[Math.max(0, Math.min(filtered.length - 1, index + delta))]!.canonicalPath);
  };
  useKeyboard((key) => {
    const consume = () => {
      key.preventDefault();
      key.stopPropagation();
    };
    if (key.name === "escape" && !["opening", "cancelled", "cancelling"].includes(snapshot.phase)) {
      consume();
      void controller.cancel();
      return;
    }
    if (frozen) {
      consume();
      return;
    }
    if (key.name === "up" || key.name === "down") {
      consume();
      move(key.name === "up" ? -1 : 1);
    } else if (key.name === "return") {
      consume();
      openSelection();
    } else if (key.name === "f2" && switching) {
      consume();
      switching.onChangeFolder();
    } else if (key.ctrl && key.name === "r") {
      consume();
      if (snapshot.phase !== "scanning") controller.start();
    }
  });
  const providerName = (provider: string) => (provider === "jj" ? "JJ" : "Git");
  const status =
    snapshot.phase === "scanning"
      ? "Scanning repositories..."
      : snapshot.phase === "opening"
        ? `Opening ${snapshot.selected?.label ?? "repository"}...`
        : snapshot.phase === "cancelling"
          ? "Cancelling search..."
          : snapshot.phase === "settling"
            ? "Finishing search..."
            : snapshot.phase === "failed"
              ? plan.recovery
                ? "Repository changed or is no longer available. Retry the search."
                : `Could not search ${plan.cwd}:`
              : snapshot.phase === "partial"
                ? "Choose a result or open Hunk directly in a repository."
                : !snapshot.results.length
                  ? "No repositories found."
                  : !filtered.length
                    ? "No matching repositories."
                    : `${snapshot.results.length} ${snapshot.results.length === 1 ? "repository" : "repositories"} found`;
  const reason =
    snapshot.phase === "failed"
      ? (snapshot.reason ?? "unknown error")
      : snapshot.reason
        ? `Search incomplete: ${snapshot.reason}.`
        : snapshot.phase === "complete" && !snapshot.results.length
          ? "Open Hunk inside a repository or retry this search."
          : snapshot.phase === "complete" && !filtered.length
            ? "Clear the filter to see all results."
            : "";
  const statusLines = wrapText(sanitizeTerminalLine(status), cells).slice(
    0,
    Math.max(1, Math.min(3, height - 10)),
  );
  const reasonLines = (
    switching && !reason ? [] : wrapText(sanitizeTerminalLine(reason || " "), cells)
  ).slice(0, Math.max(1, Math.min(3, height - 10 - statusLines.length)));
  const statusText = statusLines.map((line, index) => (
    <text key={`status-${index}`} fg={theme.text}>
      {line}
    </text>
  ));
  const reasonText = reasonLines.map((line, index) => (
    <text key={`reason-${index}`} fg={theme.muted}>
      {line}
    </text>
  ));
  const bodyRows = Math.max(1, height - footerHeight - 9 - statusLines.length - reasonLines.length);
  const offset = Math.max(0, index - bodyRows + 1);
  /** Pad a path by terminal cells so CJK/combining labels cannot shift the provider column. */
  const pathLabel = (label: string) => {
    const text = fitText(sanitizeTerminalLine(label), pathCells);
    return text + " ".repeat(Math.max(0, pathCells - measureTextWidth(text)));
  };
  return (
    <box
      style={{
        width: "100%",
        height: "100%",
        flexDirection: "column",
        backgroundColor: theme.background,
      }}
    >
      <box
        border
        borderStyle="single"
        borderColor={theme.border}
        style={{
          width: "100%",
          flexGrow: 1,
          flexDirection: "column",
          paddingLeft: 1,
          paddingRight: 1,
        }}
      >
        <text fg={theme.text}>{fit(switching ? "Switch repository…" : "Choose repository")}</text>
        <text fg={theme.muted}>
          {fit(
            switching
              ? `Current: ${switching.currentName}${switching.currentProvider ? " · " + switching.currentProvider : ""}`
              : `Command: hunk ${plan.command}`,
          )}
        </text>
        <text fg={theme.muted}>
          {switching ? repositoryPathLabel("Search in", plan.cwd, cells) : fit(`From: ${plan.cwd}`)}
        </text>
        <text> </text>
        <box style={{ height: 1, flexDirection: "row" }}>
          <text fg={theme.muted}>Filter: </text>
          <input
            width={Math.max(1, cells - 8)}
            focused={!frozen}
            value={query}
            onInput={(text) => {
              if (!frozen) {
                queryRef.current = text;
                setQuery(text);
              }
            }}
            style={{
              textColor: theme.text,
              backgroundColor: theme.background,
              focusedTextColor: theme.text,
              focusedBackgroundColor: theme.background,
            }}
          />
        </box>
        <text fg={theme.muted}>{fit(`  ${"Path".padEnd(pathCells)} Detected`)}</text>
        <box
          style={{
            ...(switching
              ? { height: Math.min(bodyRows, Math.max(1, filtered.length)) }
              : { flexGrow: 1 }),
            flexDirection: "column",
          }}
          onMouseScroll={(event: MouseEvent) => {
            event.stopPropagation();
            if (event.scroll?.direction === "up") move(-3);
            else if (event.scroll?.direction === "down") move(3);
          }}
        >
          {filtered.slice(offset, offset + bodyRows).map((result) => (
            <text
              key={result.canonicalPath}
              fg={theme.text}
              bg={result === selected ? theme.accentMuted : undefined}
              onMouseUp={(event: MouseEvent) => {
                event.stopPropagation();
                if (frozen || event.button !== MouseButton.LEFT) return;
                selectKey(result.canonicalPath);
                const now = Date.now();
                if (
                  canOpen &&
                  lastClick.current?.key === result.canonicalPath &&
                  now - lastClick.current.time < 400
                )
                  void controller.open(result);
                lastClick.current = { key: result.canonicalPath, time: now };
              }}
            >
              {fit(
                `${result === selected ? ">" : " "} ${pathLabel(result.label)} ${providerName(result.provider)}${switching?.currentRoot === result.canonicalPath ? "  Already open" : ""}`,
              )}
            </text>
          ))}
        </box>
        {switching ? <text> </text> : null}
        <text fg={theme.muted}>
          {switching
            ? repositoryPathLabel(
                "Target",
                snapshot.selected?.canonicalPath ?? selected?.canonicalPath ?? "",
                cells,
              )
            : fit(`Target: ${snapshot.selected?.canonicalPath ?? selected?.canonicalPath ?? ""}`)}
        </text>
        {/* "Could not search <folder>:" introduces its reason. Other states end on their status. */}
        {snapshot.phase === "failed"
          ? [...statusText, ...reasonText]
          : [...reasonText, ...statusText]}
      </box>
      {rows.map((actions, index) => (
        <box key={index} style={{ height: 1, flexDirection: "row" }}>
          <box style={{ width: actionCells(actions), height: 1 }}>
            <DialogActionRow actions={actions} theme={theme} compact primaryMouseOnly />
          </box>
          {inlineNavigation && index === rows.length - 1 ? (
            <text fg={theme.muted}> · {navigationHint}</text>
          ) : null}
        </box>
      ))}
      {navigationHint && !inlineNavigation ? (
        <text fg={theme.muted}>{fitText(navigationHint, width)}</text>
      ) : null}
    </box>
  );
}
