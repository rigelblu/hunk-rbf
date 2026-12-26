import { describe, expect, test } from "bun:test";
import { planHistoryPage } from "../../core/history/lanePlanner";
import { contrastRatio } from "../lib/color";
import { measureTextWidth } from "../lib/text";
import { projectResponsiveLogRow } from "../log/responsiveLayout";
import { THEMES } from "../themes";
import { projectHistoryRecord, projectHistoryRow } from "./staticProjection";
import { formatHistoryTitle, splitHistoryTitle } from "./title";
import { resolveHistoryTitlePalette } from "./titlePalette";

const commit = {
  revisionId: "a".repeat(40),
  logicalId: "k".repeat(32),
  displayId: "kkkkkkkk",
  parentRevisionIds: [] as string[],
  subject: "sort by date",
  authorName: "Ada",
  authoredAt: "2026-12-26T00:00:00Z",
  decorations: [],
  hasConflict: true,
};

describe("a conflicted revision in history", () => {
  test("says so before the title, after its other states", () => {
    for (const [states, wide, narrow] of [
      [{}, "(conflict) sort by date", "(conflict) sort by date"],
      [{ isEmpty: true }, "(empty) (conflict) sort by date", "(empty) (conflict) sort…"],
      [{ isDivergent: true }, "(divergent) (conflict) sort by date", "(divergent) (conflict) …"],
      [
        { isEmpty: true, isDivergent: true },
        "(empty) (divergent) (conflict) sort by date",
        "(empty) (divergent) (co…",
      ],
      [{ hasConflict: false }, "sort by date", "sort by date"],
      [{ hasConflict: undefined }, "sort by date", "sort by date"],
      [
        { subject: "(no description set)" },
        "(conflict) (no description set)",
        "(conflict) (no descript…",
      ],
    ] as const) {
      const row = { ...commit, ...states };
      expect(formatHistoryTitle(row, 80, "…")).toBe(wide);
      expect(formatHistoryTitle(row, 24, "…")).toBe(narrow);
      for (let width = 0; width < 48; width++) {
        const title = formatHistoryTitle(row, width, "…");
        expect(measureTextWidth(title)).toBeLessThanOrEqual(width);
        expect(
          splitHistoryTitle(row, title)
            .map((span) => span.text)
            .join(""),
        ).toBe(title);
      }
    }
    // Without a cell for the word, the line still ends as one that was cut.
    const crowded = { ...commit, isEmpty: true, isDivergent: true };
    expect([18, 19, 20, 21, 22].map((width) => formatHistoryTitle(crowded, width, "…"))).toEqual([
      "(empty) (divergen…",
      "(empty) (divergent…",
      "(empty) (divergent)…",
      "(empty) (divergent) …",
      "(empty) (divergent) (…",
    ]);
    // The word is a mark on the row, never read out of a description.
    expect(
      splitHistoryTitle({ ...commit, hasConflict: false, subject: "(conflict)" }, "(conflict)"),
    ).toEqual([{ role: "text", text: "(conflict)" }]);
  });

  /** One conflicted jj-style row, with its names and an operation label where given. */
  const jjRow = (width: number, names: string[] = [], operationLabel = "", graph = "×  ") => {
    const decorations = names.map((label) =>
      label === "@"
        ? { kind: "head" as const, label }
        : label.startsWith("@")
          ? { kind: "ref" as const, label, workspaceName: label.slice(1) }
          : { kind: "local-branch" as const, label },
    );
    return projectResponsiveLogRow({
      row: {
        ...planHistoryPage([commit]).rows[0]!,
        commit: {
          ...commit,
          decorations,
          nativeGraph: { body: [graph, "│  ", "│  "] as [string, string, string], after: [] },
        },
      },
      presentation: { graph: true, unicode: true, author: true, date: true, decorations: true },
      width,
      operationLabel,
    });
  };

  test("ends the change id's line in jj style, and stands before the title elsewhere", () => {
    const row = planHistoryPage([commit]).rows[0]!;
    for (const width of [40, 80, 120]) {
      const jj = jjRow(width);
      expect([width, jj.metadataHeader!.conflict, jj.title]).toEqual([
        width,
        "conflict",
        "sort by date",
      ]);
      for (const graph of [false, true])
        expect(
          projectResponsiveLogRow({
            row,
            presentation: { graph, unicode: true, author: true, date: true, decorations: true },
            width,
          }).title,
        ).toStartWith("(conflict)");
    }
    // A window too narrow for the word beside the change id has it before the title.
    expect(jjRow(24)).toMatchObject({
      title: expect.stringMatching(/^\(conflict\)/),
      metadataHeader: { conflict: "" },
    });
  });

  test("keeps the word whole beside long names and operation labels", () => {
    const long = "a-very-long-bookmark-name-that-fills-the-line-on-its-own";
    for (const names of [[], ["@"], ["@", "@default", "main"], ["@", "@default", long], [long]])
      for (const label of ["", "Abandon", "<< move >>"])
        for (const graph of ["×  ", "│ │ │ │ │ │ │ │ ×  "])
          for (let width = 12; width <= 120; width++) {
            const plain = jjRow(width, names, "", graph);
            const projected = jjRow(width, names, label, graph);
            const header = projected.metadataHeader!;
            const metadata = [header.author, header.relativeTime].filter(Boolean).join(" · ");
            const line = [metadata, header.summary, header.refs, header.conflict].filter(Boolean);
            const used = header.identityWidth + measureTextWidth(` ${line.join(" ")}`);
            const at = [width, label, names.length, graph];
            if (line.length)
              expect([...at, used <= projected.textWidth + header.outdent]).toEqual([...at, true]);
            // Once in each row: on line 1 or before the title, and an operation never moves it.
            const isInTitle = projected.titleCommit.hasConflict === true;
            expect([...at, header.conflict]).toEqual([...at, isInTitle ? "" : "conflict"]);
            expect([...at, header.conflict]).toEqual([...at, plain.metadataHeader!.conflict]);
            // Every name is still there, on line 1 or below it.
            if (width >= 60 && names.includes(long))
              expect(`${header.summary}${header.spillSummary}`).toContain("a-very-long");
          }
    // Long names go to the third line before the word gives up a cell.
    const { metadataHeader } = jjRow(60, ["@", "@default", long]);
    expect(metadataHeader).toMatchObject({ conflict: "conflict", summary: "(@)" });
    expect(metadataHeader!.spillSummary).toContain("a-very-long");
  });

  test("takes the spare cells beside the time before it moves a name down", () => {
    for (const width of [48, 50, 52, 56]) {
      const { metadataHeader, textRowCount } = projectResponsiveLogRow({
        row: {
          ...planHistoryPage([commit]).rows[0]!,
          commit: {
            ...commit,
            decorations: [{ kind: "head", label: "@" }],
            nativeGraph: { body: ["@  ", "│  ", "│  "], after: [] },
          },
        },
        presentation: { graph: true, unicode: true, author: false, date: true, decorations: true },
        width,
        now: Date.parse("2027-01-06T00:00:00Z"),
      });
      expect([width, metadataHeader!.summary, metadataHeader!.conflict, textRowCount]).toEqual([
        width,
        "(@)",
        "conflict",
        2,
      ]);
      expect(metadataHeader!.relativeTime).toBe("11 days ago");
    }
  });

  test("a conflicted jj-style row keeps the graph width of its neighbors", () => {
    const wide = "│ │ │ │ │ │ │ │ │ │ │ │ ×  ";
    for (const width of [40, 60, 80]) {
      const conflicted = jjRow(width, [], "", wide);
      const row = planHistoryPage([{ ...commit, hasConflict: false }]).rows[0]!;
      const clean = projectResponsiveLogRow({
        row: {
          ...row,
          commit: { ...row.commit, nativeGraph: { body: [wide, "│  ", "│  "], after: [] } },
        },
        presentation: { graph: true, unicode: true, author: true, date: true, decorations: true },
        width,
      });
      expect([width, conflicted.graph]).toEqual([width, clean.graph]);
    }
  });

  test("keeps the whole word in the static log beside a wide graph", () => {
    const tips = Array.from({ length: 20 }, (_, index) => ({
      ...commit,
      revisionId: (index + 1).toString(16).padStart(40, "0"),
      parentRevisionIds: [(index + 100).toString(16).padStart(40, "0")],
      hasConflict: index === 19,
    }));
    const row = planHistoryPage(tips).rows.at(-1)!;
    for (const width of [40, 80])
      for (const lines of [
        [projectHistoryRow(row, { width, ascii: false, color: false })],
        projectHistoryRecord(row, { width, ascii: false, color: false }),
      ]) {
        expect(lines.some((line) => line.includes("(conflict)"))).toBe(true);
        expect(lines.every((line) => measureTextWidth(line) <= width)).toBe(true);
      }
  });

  test("reads in the red of (divergent) on both row backgrounds of every theme", () => {
    for (const theme of THEMES)
      for (const background of [theme.background, theme.selectedHunk]) {
        const palette = resolveHistoryTitlePalette(theme, background);
        expect([theme.id, palette.conflict]).toEqual([theme.id, palette.divergent]);
        expect(contrastRatio(palette.conflict, background), theme.id).toBeGreaterThanOrEqual(4.5);
        expect(resolveHistoryTitlePalette(theme, background, false).conflict).toBe(theme.text);
      }
  });
});
