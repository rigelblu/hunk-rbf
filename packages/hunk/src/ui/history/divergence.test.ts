import { describe, expect, test } from "bun:test";
import { planHistoryPage } from "../../core/history/lanePlanner";
import { formatHistoryTitle, splitHistoryTitle } from "./title";
import { resolveHistoryTitlePalette } from "./titlePalette";
import {
  projectHistoryRecord,
  projectHistoryRow,
  getHistoryCommitIdBounds,
} from "./staticProjection";
import { projectResponsiveLogRow } from "../log/responsiveLayout";
import { measureTextWidth } from "../lib/text";
import { contrastRatio } from "../lib/color";
import { resolveTheme } from "../themes";

const commit = {
  revisionId: "a".repeat(40),
  logicalId: "k".repeat(32),
  displayId: "kkkkkkkk/11",
  parentRevisionIds: [],
  subject: "日本語 summary ".repeat(12),
  authorName: "Ada",
  authoredAt: "2026-01-01T00:00:00Z",
  decorations: [{ kind: "local-branch" as const, label: "main" }],
  isDivergent: true,
  isEmpty: true,
};
const presentation = { graph: true, unicode: true, author: true, date: true, decorations: true };

describe("HK-43.2 divergent history presentation", () => {
  test("keeps generated markers outside semantic text and fits combined prefixes", () => {
    for (const isEmpty of [false, true]) {
      const input = { ...commit, isEmpty };
      const prefix = isEmpty ? "(empty) (divergent)" : "(divergent)";
      expect(formatHistoryTitle(input)).toBe(`${prefix} ${commit.subject}`);
      for (let width = 0; width < 80; width++) {
        const title = formatHistoryTitle(input, width, "…");
        const spans = splitHistoryTitle(input, title);
        expect(spans.map((span) => span.text).join("")).toBe(title);
        expect(measureTextWidth(title)).toBeLessThanOrEqual(width);
        if (width >= prefix.length) expect(title).toStartWith(prefix);
      }
    }
    expect(formatHistoryTitle({ ...commit, isDivergent: false, isEmpty: false })).toBe(
      commit.subject,
    );
    expect(formatHistoryTitle({ ...commit, isDivergent: undefined, isEmpty: false })).toBe(
      commit.subject,
    );
    expect(
      splitHistoryTitle(
        { ...commit, subject: "Literal (divergent)", isDivergent: false, isEmpty: false },
        "Literal (divergent)",
      ),
    ).toEqual([{ role: "text", text: "Literal (divergent)" }]);
    expect(commit.subject).toBe("日本語 summary ".repeat(12));
  });
  test("preserves combined markers in deep/native graph rows including selection room", () => {
    const row = {
      ...planHistoryPage([commit]).rows[0]!,
      commit: {
        ...commit,
        nativeGraph: {
          body: ["│ ".repeat(60), "│ ".repeat(60), ""] as [string, string, string],
          after: [],
        },
      },
    };
    for (const width of [60, 80, 120])
      for (const graph of [false, true]) {
        const projected = projectResponsiveLogRow({
          row,
          presentation: { ...presentation, graph },
          width,
        });
        expect(projected.title).toStartWith("(empty) (divergent)");
        expect(projected.displayId).toBe(commit.displayId);
        const selected = projectResponsiveLogRow({
          row,
          presentation: { ...presentation, graph },
          width,
          operationLabel: "Selected",
        });
        expect(selected.displayId).toBe(commit.displayId);
        // The markers survive the label in every view.
        expect(selected.title).toStartWith("(empty) (divergent)");
        if (selected.metadataHeader) {
          // JJ view: `Selected` sits on line 1 beside the ID, so the description line is untouched.
          expect(selected.metadataHeader.roleText).toBe("Selected ");
          expect(selected.label).toBe("");
          expect(selected.title).toBe(projected.title);
        } else {
          // Other views: `Selected` precedes the subject and the markers still fit beside it.
          expect(selected.label).toBe("Selected");
          expect(selected.leftWidth - "Selected ".length).toBeGreaterThanOrEqual(
            "(empty) (divergent)".length,
          );
        }
        // Native graph rows draw a full-width metadata line instead of title and ID columns.
        expect(
          projected.metadataHeader
            ? projected.graphWidth + projected.textWidth
            : projected.graphWidth +
                projected.leftWidth +
                projected.columnGap +
                projected.rightWidth,
        ).toBeLessThanOrEqual(width - 4);
      }
  });
  test("shares compact and medium prefix fitting with refs and Unicode", () => {
    const row = planHistoryPage([commit]).rows[0]!;
    for (const width of [60, 80, 120])
      for (const color of [false, true]) {
        const compact = projectHistoryRow(row, { width, color, ascii: true });
        const medium = projectHistoryRecord(row, { width, color, ascii: true });
        const plain = (value: string) => value.replace(/\x1b\[[0-9;]*m/g, "");
        expect(plain(compact)).toContain("(empty) (divergent)");
        expect(plain(compact)).toContain(commit.displayId);
        expect(medium.some((line) => plain(line).includes("(empty) (divergent)"))).toBe(true);
        expect(medium.every((line) => measureTextWidth(plain(line)) <= width)).toBe(true);
        expect(measureTextWidth(plain(compact))).toBeLessThanOrEqual(width);
      }
  });
  test("keeps red divergence readable without changing yellow or monochrome labels", () => {
    for (const id of ["github-dark-default", "github-light-default"]) {
      const theme = resolveTheme(id, null);
      for (const background of [theme.background, theme.selectedHunk]) {
        const palette = resolveHistoryTitlePalette(theme, background);
        expect(palette.divergent).toMatch(/^#[0-9a-f]{6}$/i);
        expect(Number.parseInt(palette.divergent.slice(1, 3), 16)).toBeGreaterThan(
          Number.parseInt(palette.divergent.slice(3, 5), 16),
        );
        expect(Number.parseInt(palette.divergent.slice(1, 3), 16)).toBeGreaterThan(
          Number.parseInt(palette.divergent.slice(5, 7), 16),
        );
        expect(contrastRatio(palette.divergent, background)).toBeGreaterThanOrEqual(4.5);
        expect(palette.empty).toBe(palette.undescribed);
        expect(
          new Set(Object.values(resolveHistoryTitlePalette(theme, background, false))),
        ).toEqual(new Set([theme.text]));
      }
    }
  });
});

test("HK-43.2 static deep graphs yield to complete markers and qualified IDs", () => {
  const tips = Array.from({ length: 20 }, (_, index) => ({
    ...commit,
    revisionId: (index + 1).toString(16).padStart(40, "0"),
    parentRevisionIds: [(index + 100).toString(16).padStart(40, "0")],
    isDivergent: index === 19,
  }));
  const row = planHistoryPage(tips).rows.at(-1)!;
  for (const width of [60, 80, 120])
    for (const ascii of [true, false]) {
      const compact = projectHistoryRow(row, { width, ascii, color: false });
      const medium = projectHistoryRecord(row, { width, ascii, color: false });
      expect(compact).toContain(commit.displayId);
      const bounds = getHistoryCommitIdBounds(row, ascii, width);
      expect(measureTextWidth(compact.slice(0, compact.indexOf(commit.displayId)))).toBe(
        bounds.start,
      );
      expect(bounds.end - bounds.start).toBe(measureTextWidth(commit.displayId));
      expect(compact).toContain("(empty) (divergent)");
      expect(medium[4]).toContain("(empty) (divergent)");
      expect([compact, ...medium].every((line) => measureTextWidth(line) <= width)).toBe(true);
    }
});
