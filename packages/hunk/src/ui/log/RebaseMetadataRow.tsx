/** Paint the selected JJ-style Rebase body within the shared graph and source gutter. */
import type { ReactNode } from "react";
import type { MouseEvent as TuiMouseEvent } from "@opentui/core";
import type { AppTheme } from "../themes";
import type { LogResponsiveRow } from "./responsiveLayout";
import { measureTextWidth } from "../lib/text";

/** Keep identity and its copy target in the header cells measured by the responsive projection. */
export function RebaseMetadataRow({
  projected: p,
  theme,
  revisionControl,
  title,
  onIdentityMouseUp,
}: {
  projected: LogResponsiveRow;
  theme: AppTheme;
  revisionControl: ReactNode;
  title: ReactNode;
  onIdentityMouseUp: (event: TuiMouseEvent) => void;
}) {
  const header = p.rebase!.nativeHeader!;
  return (
    <>
      <box style={{ width: p.textWidth, height: 1, flexDirection: "row" }}>
        {header.roleText ? (
          <text fg={theme.accent}>
            <b>{header.roleText}</b>
          </text>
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
        <text
          fg={theme.muted}
          style={{ width: Math.max(0, p.textWidth - header.identityWidth), height: 1 }}
        >
          {[header.metadata, header.inlineDecorations].filter(Boolean).length ? " " : ""}
          {[header.metadata, header.inlineDecorations].filter(Boolean).join(" ")}
        </text>
      </box>
      <text fg={theme.text} style={{ width: p.textWidth, height: 1 }}>
        {title}
      </text>
      {p.textRowCount === 3 ? (
        <text fg={theme.muted} style={{ width: p.textWidth, height: 1 }}>
          {header.decorations || " "}
        </text>
      ) : null}
    </>
  );
}
