/** Paint the same metadata-first body and annotation rows measured by history geometry. */
import { TextAttributes, type MouseEvent as TuiMouseEvent } from "@opentui/core";
import type { ReactNode } from "react";
import type { AppTheme } from "../themes";
import type { LogResponsiveRow } from "./responsiveLayout";
import { measureTextWidth } from "../lib/text";

/** Keep native graph fragments, role words and exact identity controls in their measured cells. */
export function RebaseHistoryRow({
  projected: p,
  margin,
  sourceMark,
  revisionControl,
  title,
  background,
  theme,
  onMouseUp,
  renderGraph,
}: {
  projected: LogResponsiveRow;
  margin: number;
  sourceMark?: ReactNode;
  revisionControl: ReactNode;
  title: ReactNode;
  background: string;
  theme: AppTheme;
  onMouseUp: (event: TuiMouseEvent) => void;
  renderGraph: (text: string) => ReactNode;
}) {
  const r = p.rebase!;
  const annotations = (lines: readonly string[], position: string) =>
    lines.map((line, index) => (
      <box
        key={`${position}-${index}`}
        style={{ height: 1, flexShrink: 0, paddingLeft: margin, flexDirection: "row" }}
      >
        <box style={{ width: p.graphWidth, height: 1, flexShrink: 0 }}>
          {renderGraph(r.annotationPrefix)}
        </box>
        <text
          fg={theme.accent}
          attributes={TextAttributes.BOLD}
          style={{ width: p.textWidth, height: 1 }}
        >
          {line}
        </text>
      </box>
    ));
  return (
    <box style={{ height: p.commitHeight, width: "100%", flexDirection: "column", flexShrink: 0 }}>
      {annotations(r.annotationBefore, "before")}
      <box
        style={{
          height: p.textRowCount,
          width: "100%",
          flexDirection: "row",
          backgroundColor: background,
        }}
        onMouseUp={onMouseUp}
      >
        <box style={{ width: 2, height: p.textRowCount, flexShrink: 0 }} />
        {sourceMark}
        <box
          style={{
            width: p.graphWidth,
            height: p.textRowCount,
            flexShrink: 0,
            flexDirection: "column",
          }}
        >
          {renderGraph(p.graph)}
          {renderGraph(p.continuation)}
          {p.textRowCount === 3 ? renderGraph(p.convergence) : null}
        </box>
        <box style={{ width: p.textWidth, height: p.textRowCount, flexDirection: "column" }}>
          <box style={{ height: 1, width: p.textWidth, flexDirection: "row" }}>
            {r.roleText ? (
              <text fg={theme.accent} attributes={TextAttributes.BOLD}>
                {r.roleText}
              </text>
            ) : null}
            <box
              style={{
                width: r.identityWidth - measureTextWidth(r.roleText),
                height: 1,
                flexShrink: 0,
              }}
            >
              {revisionControl}
            </box>
            <text
              fg={theme.muted}
              style={{ height: 1, width: Math.max(0, p.textWidth - r.identityWidth) }}
            >
              {[r.metadata, r.inlineDecorations].filter(Boolean).length ? " " : ""}
              {[r.metadata, r.inlineDecorations].filter(Boolean).join(" ")}
            </text>
          </box>
          <text fg={theme.text} style={{ height: 1, width: p.textWidth }}>
            {title}
          </text>
          {p.textRowCount === 3 ? (
            <text fg={theme.muted} style={{ height: 1, width: p.textWidth }}>
              {r.decorations || " "}
            </text>
          ) : null}
        </box>
      </box>
      <box style={{ flexDirection: "column", paddingLeft: margin }}>
        {p.nativeAfter.map((line, i) => (
          <box key={`native-${i}`} style={{ height: 1 }}>
            {renderGraph(line)}
          </box>
        ))}
        {p.cutoffs.map((line, i) => (
          <box key={`cut-${i}`} style={{ height: 1 }}>
            {renderGraph(line)}
          </box>
        ))}
        {p.cutoffConvergence ? renderGraph(p.cutoffConvergence) : null}
      </box>
      {annotations(r.annotationAfter, "after")}
    </box>
  );
}
