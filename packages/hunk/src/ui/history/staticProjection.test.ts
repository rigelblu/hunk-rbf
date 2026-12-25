import { describe, expect, test } from "bun:test";
import { measureTextWidth } from "../lib/text";
import { planHistoryPage } from "../../core/history/lanePlanner";
import { resolveHistoryTitlePalette } from "./titlePalette";
import type { HistoryCommit } from "../../core/history/types";
import {
  formatHistoryDecorations,
  foreground,
  getHistoryCommitIdBounds,
  historyScopeText,
  projectHistoryCutoffs,
  projectHistoryRecord,
  projectHistoryRow,
  renderHistoryContinuation,
  renderHistoryConvergence,
  renderHistoryGraph,
  renderHistoryCutoffs,
  renderHistoryCutoffConvergence,
  resolveHistoryColor,
  resolveHistoryTheme,
} from "./staticProjection";

const commit: HistoryCommit = {
  revisionId: "a".repeat(40),
  displayId: "aaaaaaaa",
  parentRevisionIds: ["b".repeat(40), "c".repeat(40)],
  subject: "Improve 日本語 rendering\x1b]52;c;cHdu\x07\nspoof",
  body: "First paragraph.\n\nSecond paragraph.",
  authorName: "Ada\rLovelace",
  authoredAt: "2026-01-02T03:04:05Z",
  decorations: [
    { kind: "head", label: "HEAD\x1b[2J", attachedLocalBranch: "main" },
    { kind: "local-branch", label: "main" },
    { kind: "remote-branch", label: "origin/main" },
    { kind: "tag", label: "v1.0.0" },
  ],
};
const row = planHistoryPage([commit]).rows[0]!;

describe("static history projection", () => {
  test("HK-92 keeps complete piped names and marks bounded compact omissions", () => {
    const workspaceRow = {
      ...row,
      commit: {
        ...commit,
        subject: "An intentionally long current subject",
        decorations: [
          { kind: "head" as const, label: "@" },
          { kind: "ref" as const, label: "@default" },
          { kind: "ref" as const, label: "@日本語\u001b[2J\nwork" },
          { kind: "ref" as const, label: "@very-long-workspace-name" },
        ],
      },
    };
    for (const width of [35, 45, 80]) {
      const text = projectHistoryRow(workspaceRow, { ascii: false, color: false, width });
      expect(measureTextWidth(text)).toBeLessThanOrEqual(width);
      expect(text).toContain("(@");
      expect(text).toContain("…)");
      expect(text).not.toMatch(/[\u001b\n]/);
    }
    const complete = projectHistoryRow(workspaceRow, { ascii: false, color: false });
    expect(complete).toContain("(@, @default, @日本語work, @very-long-workspace-name)");
    expect(projectHistoryRecord(workspaceRow, { ascii: false, color: false }).join("\n")).toContain(
      "(@, @default, @日本語work, @very-long-workspace-name)",
    );
  });

  test("HK-92 keeps the empty marker whole and title colors off clipped workspace names", () => {
    const theme = resolveHistoryTheme("github-dark-default");
    const emptyRow = planHistoryPage([
      {
        ...commit,
        parentRevisionIds: [],
        subject: "(no description set)",
        isEmpty: true,
        decorations: [
          { kind: "head", label: "@" },
          { kind: "ref", label: "@default" },
          { kind: "ref", label: "@feature" },
        ],
      },
    ]).rows[0]!;
    const prefix = `${renderHistoryGraph(emptyRow, true)}  ${commit.displayId}  `;
    for (const budget of [8, 10, 11, 20, 30, 40]) {
      const options = { ascii: true, theme, width: measureTextWidth(prefix) + budget };
      const plain = projectHistoryRow(emptyRow, { ...options, color: false });
      const colored = projectHistoryRow(emptyRow, { ...options, color: true });
      expect(colored.replace(/\x1b\[[0-9;]*m/g, "")).toBe(plain);
      expect(measureTextWidth(plain)).toBeLessThanOrEqual(options.width);
      expect(plain.slice(prefix.length)).toStartWith("(empty)");
      if (budget < 20) continue;
      const names = plain.slice(plain.lastIndexOf(" (@"));
      expect(names).toEndWith("…)");
      expect(colored).toEndWith(`\x1b[0m${names}`);
    }
  });

  test("drops a ref list that cannot show part of a name and gives its cells to the subject", () => {
    const theme = resolveHistoryTheme("github-dark-default");
    const decorations = [
      { kind: "head" as const, label: "@" },
      { kind: "ref" as const, label: "@default" },
      { kind: "ref" as const, label: "@feature" },
    ];
    const titleAt = (input: HistoryCommit, budget: number, color = false) => {
      const inputRow = planHistoryPage([{ ...input, parentRevisionIds: [] }]).rows[0]!;
      const prefix = `${renderHistoryGraph(inputRow, true)}  ${commit.displayId}  `;
      const width = measureTextWidth(prefix) + budget;
      const text = projectHistoryRow(inputRow, { ascii: true, color, theme, width });
      expect(measureTextWidth(text.replace(/\x1b\[[0-9;]*m/g, ""))).toBeLessThanOrEqual(width);
      return color ? text : text.slice(prefix.length);
    };

    const described = { ...commit, subject: "Described", decorations };
    for (const [budget, expected] of [
      [2, "D…"],
      [3, "De…"],
      [7, "Descri…"],
      [8, "De… (@…)"],
    ] as const) {
      expect(titleAt(described, budget)).toBe(expected);
    }

    const empty = { ...described, isEmpty: true };
    for (const [budget, expected] of [
      [10, "(empty) D…"],
      [11, "(empty) De…"],
      [12, "(empty) (@…)"],
    ] as const) {
      expect(titleAt(empty, budget)).toBe(expected);
    }

    // A dropped list leaves the row a revision without refs gets, and yellow stays off refs.
    const yellow = foreground(resolveHistoryTitlePalette(theme).empty);
    for (const subject of ["Described", "(no description set)"]) {
      for (const isEmpty of [true, false]) {
        const input = { ...commit, subject, isEmpty, decorations };
        for (let budget = 1; budget <= 47; budget += 1) {
          const text = titleAt(input, budget);
          expect(text).not.toContain("(…)");
          if (!text.includes("(@"))
            expect(text).toBe(titleAt({ ...input, decorations: [] }, budget));
          for (const piece of titleAt(input, budget, true).split(yellow).slice(1)) {
            expect(piece.slice(0, piece.indexOf("\x1b[0m"))).not.toContain("@");
          }
        }
      }
    }
  });

  test("keeps the colored bytes of a clipped known-empty row that has no refs", () => {
    const theme = resolveHistoryTheme("github-dark-default");
    const emptyRow = planHistoryPage([
      { ...commit, parentRevisionIds: [], isEmpty: true, decorations: [] },
    ]).rows[0]!;
    const emptyTitle = `${foreground(resolveHistoryTitlePalette(theme).empty)}\x1b[0m`;

    // The row is clipped inside its id, so the title's empty-marker span has no text left.
    expect(projectHistoryRow(emptyRow, { ascii: true, color: true, theme, width: 5 })).toEndWith(
      emptyTitle,
    );
  });

  test("renders portable graph palettes", () => {
    expect(renderHistoryGraph(row, false)).toBe("●─┬");
    expect(renderHistoryGraph(row, true)).toBe("*-+");

    const octopus = planHistoryPage([{ ...commit, parentRevisionIds: ["b", "c", "d"] }]).rows[0]!;
    expect(renderHistoryGraph(octopus, false)).toBe("●─┬─┬");
    expect(renderHistoryGraph(octopus, true)).toBe("*-+-+");
  });

  test("sanitizes metadata and fits narrow output by display cells", () => {
    const text = projectHistoryRow(row, { ascii: false, color: false, width: 40 });
    expect(text).not.toContain("\x1b");
    expect(text).not.toContain("\n");
    expect(text).toContain("aaaaaaaa");
  });

  test("reports the compact commit-id hit target in display cells", () => {
    const bounds = getHistoryCommitIdBounds(row);
    const text = projectHistoryRow(row, { ascii: false, color: false });
    expect(text.slice(bounds.start, bounds.end)).toBe("aaaaaaaa");
    expect(bounds.end - bounds.start).toBe(8);
  });

  test("honors actual sub-20-column terminal widths", () => {
    for (const width of [1, 8, 19]) {
      const lines = projectHistoryRecord(row, { ascii: false, color: false, width });
      expect(lines.every((line) => measureTextWidth(line) <= width)).toBe(true);
    }
  });

  test("keeps complete logical rows when width is omitted", () => {
    const text = projectHistoryRow(row, { ascii: true, color: false });
    expect(text).toContain("Improve 日本語 rendering");
    expect(text).toContain("AdaLovelace");
    expect(text).toContain("2026-01-02");
  });

  test("renders Git-like medium records with full metadata, bodies, and typed decorations", () => {
    const lines = projectHistoryRecord(row, { ascii: false, color: false });
    expect(lines.join("\n")).toContain(`commit ${"a".repeat(40)}`);
    expect(lines.join("\n")).toContain("Author: AdaLovelace");
    expect(lines.join("\n")).toContain("Date:   2026-01-02 03:04:05Z");
    expect(lines.join("\n")).toContain("First paragraph.");
    const continuation = renderHistoryContinuation(row, false);
    expect(lines[3]).toBe(continuation);
    expect(lines[4]).toBe(`${continuation}      Improve 日本語 renderingspoof`);
    expect(lines[5]).toBe(continuation);
    expect(lines[6]).toBe(`${continuation}      First paragraph.`);
    expect(lines.at(-1)).toBe(continuation);
    expect(formatHistoryDecorations(row)).toBe(" (HEAD -> main, origin/main, tag: v1.0.0)");
  });

  test("renders the golden no-fast-forward merge convergence", () => {
    const planned = planHistoryPage([
      { ...commit, revisionId: "merge", parentRevisionIds: ["main", "side"] },
      { ...commit, revisionId: "side", parentRevisionIds: ["main"], decorations: [] },
      { ...commit, revisionId: "main", parentRevisionIds: [], decorations: [] },
    ]);
    expect(renderHistoryConvergence(planned.rows[1]!, false)).toBe("│╯");
    expect(renderHistoryConvergence(planned.rows[1]!, true)).toBe("|/");
  });

  test("resolves colors through the shared Hunk theme catalog", () => {
    expect(resolveHistoryTheme("catppuccin-mocha").id).toBe("catppuccin-mocha");
  });

  test("honors explicit color over terminal conventions", () => {
    expect(
      resolveHistoryColor({ mode: "always", stdoutIsTTY: false, env: { NO_COLOR: "1" } }),
    ).toBe(true);
    expect(resolveHistoryColor({ mode: "auto", stdoutIsTTY: true, env: { NO_COLOR: "1" } })).toBe(
      false,
    );
    expect(resolveHistoryColor({ mode: "auto", stdoutIsTTY: true, env: { NO_COLOR: "" } })).toBe(
      false,
    );
    expect(resolveHistoryColor({ mode: "auto", stdoutIsTTY: true, env: { TERM: "dumb" } })).toBe(
      false,
    );
  });
});

describe("known-empty static history titles", () => {
  test("colors only surviving labels and preserves compact/medium text at every width", () => {
    const theme = resolveHistoryTheme("github-dark-default");
    const palette = resolveHistoryTitlePalette(theme);
    for (const subject of [
      "(no description set)",
      "A described revision",
      "Title (no description set)",
    ]) {
      const input = planHistoryPage([
        { ...commit, subject, isEmpty: true, decorations: [], parentRevisionIds: [] },
      ]).rows[0]!;
      for (const width of [1, 8, 14, 20, 40, 80, undefined]) {
        const options = { ascii: true, color: false, width, theme };
        const plain = projectHistoryRow(input, options);
        const colored = projectHistoryRow(input, { ...options, color: true });
        expect(colored.replace(/\x1b\[[0-9;]*m/g, "")).toBe(plain);
        const records = projectHistoryRecord(input, options);
        const coloredRecords = projectHistoryRecord(input, { ...options, color: true });
        expect(coloredRecords.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""))).toEqual(records);
      }
      const full = projectHistoryRow(input, { ascii: true, color: true, theme });
      expect(full).toContain(`${foreground(palette.empty)}(empty)\x1b[0m`);
      if (subject === "(no description set)") {
        expect(full).toContain(`${foreground(palette.undescribed)}(no description set)\x1b[0m`);
      } else {
        expect(full).not.toContain(`${foreground(palette.undescribed)}(no description set)`);
      }
    }
  });
  test("preserves whole-line clipping for false and unknown facts", () => {
    for (const isEmpty of [false, undefined]) {
      const ordinary = planHistoryPage([
        { ...commit, parentRevisionIds: [], decorations: [], subject: "Title", isEmpty },
      ]).rows[0]!;
      expect(projectHistoryRecord(ordinary, { ascii: true, color: false, width: 7 })[4]).toBe(
        "      …",
      );
      const merge = planHistoryPage([{ ...commit, decorations: [], subject: "Title", isEmpty }])
        .rows[0]!;
      expect(projectHistoryRecord(merge, { ascii: true, color: false, width: 9 })[4]).toBe(
        "| |     …",
      );
      const combining = planHistoryPage([
        { ...commit, parentRevisionIds: [], decorations: [], subject: "\u0301Title", isEmpty },
      ]).rows[0]!;
      expect(projectHistoryRecord(combining, { ascii: true, color: false, width: 9 })[4]).toBe(
        "       \u0301T…",
      );
    }
  });

  test("keeps the complete marker at seven and eight title cells in both formats", () => {
    for (const parentRevisionIds of [[], ["b", "c"]]) {
      const emptyRow = planHistoryPage([
        { ...commit, parentRevisionIds, isEmpty: true, subject: "123456789" },
      ]).rows[0]!;
      const compactPrefix = `${renderHistoryGraph(emptyRow, true)}  ${commit.displayId}  `;
      const continuation = renderHistoryContinuation(emptyRow, true);
      const mediumPrefix = `${continuation ? `${continuation}  ` : "   "}    `;
      for (const [budget, expected] of [
        [6, "(empt…"],
        [7, "(empty)"],
        [8, "(empty)"],
        [9, "(empty) …"],
      ] as const) {
        const compact = projectHistoryRow(emptyRow, {
          ascii: true,
          color: false,
          width: measureTextWidth(compactPrefix) + budget,
        });
        expect(compact.slice(compactPrefix.length)).toBe(expected);
        const medium = projectHistoryRecord(emptyRow, {
          ascii: true,
          color: false,
          width: measureTextWidth(mediumPrefix) + budget,
        });
        expect(medium[4]).toBe(mediumPrefix + expected);
        expect(
          medium.every((line) => measureTextWidth(line) <= measureTextWidth(mediumPrefix) + budget),
        ).toBe(true);
      }
    }
  });

  test("labels only known true across widths, palettes, refs, and described or undescribed revisions", () => {
    for (const subject of [
      "(no description set)",
      "日本語 👨‍👩‍👧‍👦 " + "long ".repeat(25) + "\x1b[2J\tend",
    ]) {
      for (const isEmpty of [true, false, undefined]) {
        for (const decorations of [commit.decorations, []]) {
          const input = { ...commit, subject, isEmpty, decorations };
          const inputRow = planHistoryPage([input]).rows[0]!;
          for (const ascii of [true, false]) {
            for (const width of [40, 80, 120, undefined]) {
              const options = { ascii, width, color: false };
              const compact = projectHistoryRow(inputRow, options);
              const medium = projectHistoryRecord(inputRow, options);
              expect(compact.includes("(empty)")).toBe(isEmpty === true);
              expect(medium[4]!.includes("(empty)")).toBe(isEmpty === true);
              if (width !== undefined) {
                expect(measureTextWidth(compact)).toBeLessThanOrEqual(width);
                expect(medium.every((line) => measureTextWidth(line) <= width)).toBe(true);
              }
              expect(compact).not.toContain("\x1b");
              expect(compact).not.toContain("\t");
              const colored = projectHistoryRecord(inputRow, { ...options, color: true });
              expect(colored[4]!.includes("(empty)")).toBe(isEmpty === true);
            }
          }
          expect(input.subject).toBe(subject);
          expect(input.body).toBe(commit.body);
          expect(getHistoryCommitIdBounds(inputRow)).toEqual(getHistoryCommitIdBounds(row));
        }
      }
    }
  });
});

test("HK-139 a merge leads to its own parents, whatever unrelated head comes between", () => {
  /** Draw each revision's row, and the joining line below it where there is one. */
  const drawTest = (history: Array<[string, string[]]>, ascii: boolean) =>
    planHistoryPage(
      history.map(([revisionId, parentRevisionIds]) => ({
        ...commit,
        revisionId,
        parentRevisionIds,
        decorations: [],
      })),
    ).rows.flatMap((row) => {
      const join = renderHistoryConvergence(row, ascii);
      return [
        `${renderHistoryGraph(row, ascii)} ${row.commit.revisionId}`,
        ...(join ? [join] : []),
      ];
    });
  const parents: Array<[string, string[]]> = [
    ["right", ["base"]],
    ["left", ["base"]],
    ["base", []],
  ];
  const merge: [string, string[]] = ["merge", ["left", "right"]];
  const unrelated: [string, string[]] = ["unrelated", ["base"]];

  expect(drawTest([merge, unrelated, ...parents], false)).toEqual([
    "●─┬ merge",
    "│ │ ● unrelated",
    "│ ● │ right",
    "│ │╯",
    "● │ left",
    "│╯",
    "● base",
  ]);
  // `right` joins `base` across the lane that goes on to `left`.
  expect(drawTest([unrelated, merge, ...parents], false)).toEqual([
    "● unrelated",
    "│ ●─┬ merge",
    "│ │ ● right",
    "│╯┼╯",
    "│ ● left",
    "│╯",
    "● base",
  ]);
  expect(drawTest([unrelated, merge, ...parents], true)[3]).toBe("|/+/");
  // A merge further left opens its second line past the head's, and leaves that one in place.
  expect(drawTest([["child", ["merge"]], unrelated, merge, ...parents], false)).toEqual([
    "● child",
    "│ ● unrelated",
    "●─┼─┬ merge",
    "│ │ ● right",
    "│ │╯",
    "● │ left",
    "│╯",
    "● base",
  ]);
});

test("HK-139 + HK-93.2 a merge with a hidden parent keeps parent order beside an unrelated head", () => {
  const drawWithCutoffsTest = (
    history: Array<{ id: string; parents: string[]; cutoffs?: string[] }>,
  ) =>
    planHistoryPage(
      history.map(({ id, parents, cutoffs }) => ({
        ...commit,
        revisionId: id,
        parentRevisionIds: parents,
        ...(cutoffs ? { graphCutoffParentRevisionIds: cutoffs } : {}),
        decorations: [],
      })),
    ).rows.flatMap((row) => {
      const join = renderHistoryConvergence(row, false);
      const cutJoin = renderHistoryCutoffConvergence(row, false);
      return [
        `${renderHistoryGraph(row, false)} ${row.commit.revisionId}`,
        ...(join ? [join] : []),
        ...renderHistoryCutoffs(row, false),
        ...(cutJoin ? [cutJoin] : []),
      ];
    });

  // First parent hidden stays in the merge's lane; second parent opens past the unrelated lane.
  expect(
    drawWithCutoffsTest([
      { id: "child", parents: ["merge"] },
      { id: "unrelated", parents: ["other"] },
      { id: "merge", parents: ["hidden", "visible"], cutoffs: ["hidden"] },
      { id: "other", parents: ["old"], cutoffs: ["old"] },
      { id: "visible", parents: ["old"], cutoffs: ["old"] },
    ]),
  ).toEqual([
    "● child",
    "│ ● unrelated",
    "●─┼─┬ merge",
    "~ │ │",
    "│╯│╯",
    "● │ other",
    "~ │",
    "│╯",
    "● visible",
    "~",
  ]);

  // Second parent hidden opens past the unrelated lane and terminates without moving open lanes.
  expect(
    drawWithCutoffsTest([
      { id: "child", parents: ["merge"] },
      { id: "unrelated", parents: ["other"] },
      { id: "merge", parents: ["visible", "hidden"], cutoffs: ["hidden"] },
      { id: "other", parents: ["old"], cutoffs: ["old"] },
      { id: "visible", parents: ["old"], cutoffs: ["old"] },
    ]),
  ).toEqual([
    "● child",
    "│ ● unrelated",
    "●─┼─┬ merge",
    "│ │ ~",
    "│ ● other",
    "│ ~",
    "● visible",
    "~",
  ]);
});

test("HK-93 connects a sole cutoff beside a surviving ordinary lane", () => {
  const rows = planHistoryPage([
    { ...commit, revisionId: "branch", parentRevisionIds: ["cut", "later"], decorations: [] },
    {
      ...commit,
      revisionId: "cut",
      parentRevisionIds: ["hidden"],
      graphCutoffParentRevisionIds: ["hidden"],
      decorations: [],
    },
    { ...commit, revisionId: "later", parentRevisionIds: [], decorations: [] },
  ]).rows;
  expect(renderHistoryGraph(rows[1]!, true)).toBe("* |");
  expect(renderHistoryContinuation(rows[1]!, true)).toBe("| |");
  expect(renderHistoryCutoffs(rows[1]!, true)).toEqual(["~ |"]);
  expect(renderHistoryConvergence(rows[1]!, true)).toBe("");
  expect(renderHistoryCutoffConvergence(rows[1]!, true)).toBe("|/");
  expect(renderHistoryGraph(rows[2]!, true)).toBe("*");
});

test("HK-93 preserves the node when a cutoff shares a merge lane beside an already active parent", () => {
  const planned = planHistoryPage([
    { ...commit, revisionId: "tip", parentRevisionIds: ["main", "merge"], decorations: [] },
    {
      ...commit,
      revisionId: "merge",
      parentRevisionIds: ["main", "hidden"],
      graphCutoffParentRevisionIds: ["hidden"],
      decorations: [],
    },
    { ...commit, revisionId: "main", parentRevisionIds: [], decorations: [] },
  ]);
  expect(renderHistoryGraph(planned.rows[1]!, true)).toBe("| *");
  expect(renderHistoryGraph(planned.rows[1]!, false)).toBe("│ ●");
  expect(renderHistoryConvergence(planned.rows[1]!, true)).toBe("|/|");
  expect(renderHistoryConvergence(planned.rows[1]!, false)).toBe("│╯│");
  expect(renderHistoryCutoffs(planned.rows[1]!, true)).toEqual(["| ~"]);
  expect(planned.checkpoint.lanes).toEqual([]);

  const cutoffFirst = planHistoryPage([
    { ...commit, revisionId: "tip", parentRevisionIds: ["main", "merge"], decorations: [] },
    {
      ...commit,
      revisionId: "merge",
      parentRevisionIds: ["hidden", "main"],
      graphCutoffParentRevisionIds: ["hidden"],
      decorations: [],
    },
    { ...commit, revisionId: "main", parentRevisionIds: [], decorations: [] },
  ]);
  // The convergence line draws the edge to the active parent, so the node line leaves it out.
  expect(renderHistoryGraph(cutoffFirst.rows[1]!, true)).toBe("| *");
  expect(renderHistoryGraph(cutoffFirst.rows[1]!, false)).toBe("│ ●");
  expect(renderHistoryConvergence(cutoffFirst.rows[1]!, true)).toBe("|/|");
  expect(renderHistoryConvergence(cutoffFirst.rows[1]!, false)).toBe("│╯│");
  expect(renderHistoryCutoffs(cutoffFirst.rows[1]!, true)).toEqual(["| ~"]);
});

test("historyScopeText handles bounded and fallback scopes for default and native styles", () => {
  expect(historyScopeText(undefined, false)).toBe("");
  expect(historyScopeText({ kind: "unbounded" } as any, false)).toBe("");
  expect(historyScopeText({ kind: "bounded", boundaryRevisionId: "b1" }, false, "default")).toBe(
    "",
  );
  expect(historyScopeText({ kind: "bounded", boundaryRevisionId: "b1" }, true, "default")).toBe(
    "~ older history hidden",
  );
  expect(historyScopeText({ kind: "bounded", boundaryRevisionId: "b1" }, false, "native")).toBe(
    "Older mainline history hidden.",
  );
  expect(historyScopeText({ kind: "bounded", boundaryRevisionId: "b1" }, true, "native")).toBe(
    "Older mainline history hidden.",
  );
  expect(historyScopeText({ kind: "fallback", reason: "ambiguous" }, false, "native")).toBe(
    "Mainline ambiguous; showing visible history.",
  );
  expect(historyScopeText({ kind: "fallback", reason: "unavailable" }, false, "default")).toBe(
    "Mainline unavailable; showing visible history.",
  );
});

test("HK-93 projectHistoryCutoffs preserves visible surviving lanes when ~ fits and collapses only when ~ is beyond width", () => {
  const leftCut = planHistoryPage([
    {
      ...commit,
      revisionId: "tip",
      parentRevisionIds: ["cut", "b1", "b2", "b3", "b4"],
      decorations: [],
    },
    {
      ...commit,
      revisionId: "cut",
      parentRevisionIds: ["hidden"],
      graphCutoffParentRevisionIds: ["hidden"],
      decorations: [],
    },
  ]).rows[1]!;
  expect(projectHistoryCutoffs(leftCut, { ascii: false, color: false, width: 6 })[0]).toBe(
    "~ │ │…",
  );
  const divergentLeftCut = { ...leftCut, commit: { ...leftCut.commit, isDivergent: true } };
  expect(
    projectHistoryCutoffs(divergentLeftCut, { ascii: false, color: false, width: 42 })[0],
  ).toBe("~ │ │…");

  const farCut = planHistoryPage([
    {
      ...commit,
      revisionId: "tip",
      parentRevisionIds: ["b1", "b2", "b3", "b4", "cut"],
      decorations: [],
    },
    {
      ...commit,
      revisionId: "cut",
      parentRevisionIds: ["hidden"],
      graphCutoffParentRevisionIds: ["hidden"],
      decorations: [],
    },
  ]).rows[1]!;
  expect(projectHistoryCutoffs(farCut, { ascii: false, color: false, width: 6 })).toEqual(["~"]);
  const divergentFarCut = { ...farCut, commit: { ...farCut.commit, isDivergent: true } };
  expect(projectHistoryCutoffs(divergentFarCut, { ascii: false, color: false, width: 42 })).toEqual(
    ["~"],
  );
  const narrowDivergentCut = { ...leftCut, commit: { ...leftCut.commit, isDivergent: true } };
  expect(
    projectHistoryCutoffs(narrowDivergentCut, { ascii: false, color: false, width: 10 }, "medium"),
  ).toEqual(["~"]);
});

test("HK-93 medium projectHistoryRecord emits cutoffs before a post-cutoff compacted separator line", () => {
  const theme = resolveHistoryTheme("github-dark-default");
  const rows = planHistoryPage([
    {
      ...commit,
      revisionId: "branch",
      parentRevisionIds: ["cut", "later"],
      body: undefined,
      decorations: [],
    },
    {
      ...commit,
      revisionId: "cut",
      parentRevisionIds: ["hidden"],
      graphCutoffParentRevisionIds: ["hidden"],
      subject: "Cutoff commit",
      body: undefined,
      decorations: [],
    },
    { ...commit, revisionId: "later", parentRevisionIds: [], body: undefined, decorations: [] },
  ]).rows;

  const plain = projectHistoryRecord(rows[1]!, { ascii: false, color: false });
  expect(plain.slice(4)).toEqual(["│ │      Cutoff commit", "~ │", "│╯", "│"]);

  const colored = projectHistoryRecord(rows[1]!, { ascii: false, color: true, theme });
  expect(colored.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""))).toEqual(plain);
  expect(colored.at(-1)).toBe(`${foreground(theme.accent)}│\x1b[0m`);

  const soleCut = planHistoryPage([
    {
      ...commit,
      revisionId: "solo",
      parentRevisionIds: ["hidden"],
      graphCutoffParentRevisionIds: ["hidden"],
      subject: "Solo cutoff",
      body: undefined,
      decorations: [],
    },
  ]).rows[0]!;
  expect(projectHistoryRecord(soleCut, { ascii: false, color: false }).slice(4)).toEqual([
    "│      Solo cutoff",
    "~",
    "",
  ]);
  expect(projectHistoryRecord(soleCut, { ascii: false, color: true, theme }).at(-1)).toBe("");
});
