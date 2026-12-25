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

test("a narrow window keeps the version number, the gap before the ID, and the node", () => {
  for (const isEmpty of [false, true]) {
    const versions = ["kkkkkkkk/0", "kkkkkkkk/1", "kkkkkkkk/10"].map((displayId) => ({
      ...commit,
      displayId,
      displayIdUniqueLength: 8,
      isEmpty,
      subject: "Fix something that has a long summary",
    }));
    for (let width = 30; width <= 80; width++) {
      const rows = versions.map((input) =>
        projectResponsiveLogRow({
          row: planHistoryPage([input]).rows[0]!,
          presentation,
          width,
        }),
      );
      expect(new Set(rows.map((row) => row.displayId)).size).toBe(versions.length);
      for (const [index, row] of rows.entries()) {
        expect(row.displayId).toEndWith(versions[index]!.displayId.slice(8));
        const isClipped = row.displayId !== versions[index]!.displayId;
        expect(row.displayIdUniqueLength).toBe(isClipped ? row.displayId.indexOf("…") : 8);
        // Below this the title has fewer than 12 cells, and the gap yields for every revision.
        if (width - 4 > row.rightWidth + 4 + 12) expect(row.columnGap).toBe(2);
        expect(row.graphWidth + row.leftWidth + row.columnGap + row.rightWidth).toBeLessThanOrEqual(
          width - 4,
        );
      }
      const plain = planHistoryPage([versions[0]!]).rows[0]!;
      const options = { width, ascii: true, color: false };
      expect(projectHistoryRow(plain, options)).toStartWith("*  kkkkkkkk/0");
      expect(projectHistoryRecord(plain, options)[0]).toStartWith("*");
    }
  }
});

test("a divergent pair keeps both nodes in a narrow static history", () => {
  const parent = { ...commit, revisionId: "p".repeat(40), displayId: "pppppppp" };
  const pair = ["0", "1"].map((version) => ({
    ...commit,
    revisionId: version.repeat(40),
    displayId: `kkkkkkkk/${version}`,
    parentRevisionIds: [parent.revisionId],
  }));
  const rows = planHistoryPage([...pair, { ...parent, isDivergent: false }]).rows.slice(0, 2);
  // The second lane is drawn beside the first one's, so its node isn't in the first cell.
  for (const row of rows)
    for (const ascii of [true, false])
      for (let width = 25; width <= 60; width++) {
        const options = { width, ascii, color: false };
        const node = ascii ? "*" : "●";
        const compact = projectHistoryRow(row, options);
        const id = getHistoryCommitIdBounds(row, ascii, width);
        expect(compact.slice(0, id.start)).toContain(node);
        expect(compact.slice(id.start)).toStartWith(row.commit.displayId);
        const medium = projectHistoryRecord(row, options);
        expect(medium[0]!.split("commit")[0]).toContain(node);
        for (const line of [compact, ...medium])
          expect(measureTextWidth(line)).toBeLessThanOrEqual(width);
      }
});

test("an ordinary id that ends in a number is clipped as before", () => {
  const input = { ...commit, displayId: "feature/1234", isDivergent: false, isEmpty: false };
  const row = planHistoryPage([input]).rows[0]!;
  expect(projectResponsiveLogRow({ row, presentation, width: 30 }).displayId).toBe("feature/…");
});
