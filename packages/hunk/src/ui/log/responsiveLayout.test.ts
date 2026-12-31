import { describe, expect, test } from "bun:test";
import { planHistoryPage } from "../../core/history/lanePlanner";
import type { HistoryCommit } from "../../core/history/types";
import { measureTextWidth } from "../lib/text";
import type { LogPresentation } from "./presentation";
import {
  formatHistoryDay,
  formatHistoryRelativeTime,
  historyDayKey,
  resolveHistoryAuthorLabel,
} from "./formatting";
import {
  fitResponsiveDecorations,
  projectResponsiveLogRow,
  resolveLogViewportBodyHeight,
} from "./responsiveLayout";

const commitDate = new Date(2026, 8, 5, 12).toISOString();
const commit: HistoryCommit = {
  revisionId: "a".repeat(40),
  displayId: "日本語a1",
  parentRevisionIds: ["b".repeat(40), "c".repeat(40)],
  subject: "Responsive history title",
  body: "A useful description of the selected change.\n\nMore detail.",
  authorName: "Ada Lovelace",
  authorEmail: "2153+adalovelace@users.noreply.github.com",
  authoredAt: commitDate,
  decorations: [
    { kind: "head", label: "HEAD", attachedLocalBranch: "main" },
    { kind: "local-branch", label: "main" },
    { kind: "tag", label: "v1.0.0" },
  ],
};
const row = planHistoryPage([commit]).rows[0]!;
const presentation: LogPresentation = {
  graph: true,
  unicode: true,
  author: true,
  date: true,
  decorations: true,
};
const now = new Date(2026, 8, 6, 12, 5).getTime();

describe("responsive log layout", () => {
  test("fits safe generic refs inline or in one shared spill row", () => {
    const workspaceRow = {
      ...row,
      commit: {
        ...commit,
        displayId: "kkkkkkkk",
        decorations: [
          { kind: "head" as const, label: "@" },
          { kind: "ref" as const, label: "@default" },
          { kind: "ref" as const, label: "@日本語\u001b[2J\nwork" },
          { kind: "ref" as const, label: "@very-long-workspace-name" },
          { kind: "local-branch" as const, label: "main" },
        ],
      },
    };
    for (const width of [45, 70, 80, 95, 96, 110, 120]) {
      const projected = projectResponsiveLogRow({
        row: workspaceRow,
        presentation,
        width,
        now,
      });
      expect(
        projected.graphWidth + projected.leftWidth + projected.columnGap + projected.rightWidth,
      ).toBeLessThanOrEqual(width - 4);
      expect(projected.refLine + projected.inlineRefLine).not.toMatch(/[\u001b\n]/);
      expect(projected.secondary).toBe(width === 45 ? "(@…)" : "(@, main)");
      expect(projected.refLine || projected.inlineRefLine).toStartWith("@default, @日本語work");
      expect(measureTextWidth(projected.refLine || projected.inlineRefLine)).toBeLessThanOrEqual(
        projected.textWidth,
      );
      const hidden = projectResponsiveLogRow({
        row: workspaceRow,
        presentation: { ...presentation, decorations: false },
        width,
        now,
      });
      expect(hidden.refLine + hidden.inlineRefLine + hidden.secondary).toBe("");
      expect(hidden.textRowCount).toBe(2);
    }
    const generic = projectResponsiveLogRow({
      row: { ...row, commit: { ...commit, decorations: [{ kind: "ref", label: "custom-ref" }] } },
      presentation,
      width: 70,
      now,
    });
    expect(generic.inlineRefLine).toBe("custom-ref");
    expect(generic.secondary).toBe("");
  });

  test("reserves history chrome without imposing an entry height", () => {
    expect(resolveLogViewportBodyHeight(30)).toBe(27);
    expect(resolveLogViewportBodyHeight(24)).toBe(21);
    expect(resolveLogViewportBodyHeight(18)).toBe(15);
  });

  test("uses offline account handles and relative dates", () => {
    expect(resolveHistoryAuthorLabel(commit)).toBe("adalovelace");
    expect(
      resolveHistoryAuthorLabel({
        ...commit,
        authorEmail: "grace@example.com",
      }),
    ).toBe("grace");
    expect(resolveHistoryAuthorLabel({ ...commit, authorEmail: undefined })).toBe("Ada Lovelace");
    expect(formatHistoryRelativeTime(new Date(2026, 8, 6, 12).toISOString(), now)).toBe(
      "5 minutes ago",
    );
    expect(formatHistoryRelativeTime(new Date(2026, 8, 4, 12, 5).toISOString(), now)).toBe(
      "2 days ago",
    );
  });

  test("formats local-calendar day groups", () => {
    expect(formatHistoryDay(commit.authoredAt)).toMatch(/^Commits on Sep 5, 2026$/);
    expect(historyDayKey(new Date(2026, 8, 5, 12).toISOString())).toBe(
      historyDayKey(new Date(2026, 8, 5, 20).toISOString()),
    );
  });

  test("projects title, username, relative time, and right-aligned actions", () => {
    const wide = projectResponsiveLogRow({
      row,
      presentation,
      width: 120,
      now,
    });
    expect(wide.title).toBe("Responsive history title");
    expect(wide.author).toBe("adalovelace");
    expect(wide.relativeTime).toBe("1 day ago");
    expect(wide.metadata).toBe("adalovelace · 1 day ago");
    expect(wide.secondary).toContain("main");
    expect(wide.secondary).toContain("tag: v1.0.0");
    expect(wide.convergence).toBe(wide.continuation);
    expect(measureTextWidth(wide.displayId)).toBe(8);
    expect(wide.copyIcon).toBe("⧉");
    expect(wide.graphWidth + wide.leftWidth + wide.rightWidth + 2).toBeLessThanOrEqual(116);

    const longDecoration = projectResponsiveLogRow({
      row: {
        ...row,
        commit: {
          ...row.commit,
          decorations: [{ kind: "tag", label: "release-".repeat(40) }],
        },
      },
      presentation,
      width: 120,
      now,
    });
    expect(longDecoration.secondary).toEndWith("…)");
    expect(
      longDecoration.graphWidth +
        longDecoration.leftWidth +
        longDecoration.rightWidth +
        longDecoration.columnGap,
    ).toBeLessThanOrEqual(116);
  });

  test("uses a quiet timeline rail instead of topology in grouped view", () => {
    const grouped = projectResponsiveLogRow({
      row,
      presentation: { ...presentation, graph: false },
      width: 120,
      now,
    });
    expect(grouped.graph).toBe("│");
    expect(grouped.continuation).toBe("│");
    expect(grouped.convergence).toBe("│");
    expect(grouped.graphWidth).toBe(3);
  });

  test("shows compact refs below the wide breakpoint when decorations are enabled", () => {
    const medium = projectResponsiveLogRow({
      row,
      presentation,
      width: 80,
      now,
    });
    expect(medium.secondary).toBe("(main, tag: v1.0.0)");
    const unsafe = projectResponsiveLogRow({
      row: {
        ...row,
        commit: {
          ...row.commit,
          decorations: [
            {
              kind: "head",
              label: "HEAD\u001b[31m",
              attachedLocalBranch: "main\nforged",
            },
          ],
        },
      },
      presentation,
      width: 80,
      now,
    });
    expect(unsafe.secondary).not.toMatch(/[\u001b\n]/);
    expect(
      projectResponsiveLogRow({
        row,
        presentation: { ...presentation, decorations: false },
        width: 80,
        now,
      }).secondary,
    ).toBe("");
  });

  test("renders lane convergence in graph view", () => {
    const converging = projectResponsiveLogRow({
      row: {
        ...row,
        lanesBefore: ["main", "branch"],
        lanesAfter: ["main"],
        convergences: [{ from: 1, to: 0 }],
      },
      presentation,
      width: 80,
      now,
    });
    expect(converging.convergence).toContain("╯");
  });

  test("keeps the grouped rail and every column inside narrow terminal bounds", () => {
    const narrow = projectResponsiveLogRow({
      row,
      presentation: { ...presentation, graph: false },
      width: 20,
      now,
    });
    expect(narrow.graph).toBe("│");
    expect(narrow.graphWidth).toBe(3);
    expect(
      narrow.graphWidth + narrow.leftWidth + narrow.rightWidth + narrow.columnGap,
    ).toBeLessThanOrEqual(16);
    expect(measureTextWidth(narrow.displayId)).toBeLessThan(narrow.rightWidth);
  });

  test("bounds many graph lanes while reserving title and commit actions", () => {
    const manyLanes = Array.from({ length: 24 }, (_, index) => `lane-${index}`);
    const crowdedRow = {
      ...row,
      cells: manyLanes.map((_, index) => ({
        kind: index === 0 ? ("node" as const) : ("vertical" as const),
      })),
      lanesBefore: manyLanes,
      lanesAfter: manyLanes,
    };
    const projected = projectResponsiveLogRow({
      row: crowdedRow,
      presentation,
      width: 42,
      now,
    });
    expect(projected.graph).toEndWith("…");
    expect(projected.leftWidth).toBeGreaterThanOrEqual(12);
    expect(
      projected.graphWidth + projected.leftWidth + projected.rightWidth + projected.columnGap,
    ).toBeLessThanOrEqual(38);
    expect(projected.metadata).toContain("adalovelace");
    expect(projected.metadata).toStartWith("adalovelace");
  });
});

test("a shortened id's truncation mark is not one of its unique letters", () => {
  const long = { ...commit, displayId: "a".repeat(20), displayIdUniqueLength: 20 };
  const projected = projectResponsiveLogRow({
    row: { ...row, commit: long },
    presentation,
    width: 30,
    now,
  });
  expect(projected.displayId.endsWith("…")).toBe(true);
  expect(projected.displayIdUniqueLength).toBe(projected.displayId.length - 1);
});

describe("known-empty responsive titles", () => {
  test("preserves the whole marker at actual six, seven, eight, and nine-cell consumer budgets", () => {
    const emptyRow = planHistoryPage([
      {
        ...commit,
        displayId: "x",
        parentRevisionIds: [],
        decorations: [],
        isEmpty: true,
        subject: "123456789",
      },
    ]).rows[0]!;
    const actual = new Map<number, string>();
    for (let width = 5; width <= 80; width += 1) {
      const projected = projectResponsiveLogRow({
        row: emptyRow,
        presentation: { ...presentation, unicode: false, decorations: false },
        width,
        now,
      });
      actual.set(projected.leftWidth, projected.title);
    }
    expect(actual.get(6)).toBe("(empt.");
    expect(actual.get(7)).toBe("(empty)");
    expect(actual.get(8)).toBe("(empty)");
    expect(actual.get(9)).toBe("(empty) .");
  });

  test("keeps labels independent of presentation controls and leaves semantic fields unchanged", () => {
    for (const subject of [
      "(no description set)",
      "日本語 👨‍👩‍👧‍👦 " + "long ".repeat(25) + "\x1b[2J\tend",
    ]) {
      for (const isEmpty of [true, false, undefined]) {
        const input = { ...commit, subject, isEmpty };
        const inputRow = planHistoryPage([input]).rows[0]!;
        for (const width of [40, 80, 120]) {
          for (const graph of [true, false]) {
            for (const unicode of [true, false]) {
              for (const decorations of [true, false]) {
                const projected = projectResponsiveLogRow({
                  row: inputRow,
                  presentation: { ...presentation, graph, unicode, decorations },
                  width,
                  now,
                });
                expect(projected.title.startsWith("(empty) ")).toBe(isEmpty === true);
                expect(measureTextWidth(projected.title)).toBeLessThanOrEqual(projected.leftWidth);
                expect(projected.title).not.toContain("\x1b");
                expect(projected.title).not.toContain("\t");
                expect(projected.displayId).toBe(commit.displayId);
                expect(projected.textRowCount).toBe(2);
              }
            }
          }
        }
        expect(input.subject).toBe(subject);
        expect(input.body).toBe(commit.body);
        expect(input.revisionId).toBe(commit.revisionId);
      }
    }
  });
});

test("HK-93 cutoff topology reserves one nonselectable row per edge in every presentation", () => {
  const cut = planHistoryPage([
    {
      ...commit,
      graphParentRevisionIds: [],
      graphCutoffParentRevisionIds: commit.parentRevisionIds,
    },
  ]).rows[0]!;
  for (const width of [40, 80, 120]) {
    for (const graph of [false, true]) {
      const projected = projectResponsiveLogRow({
        row: cut,
        width,
        presentation: { ...presentation, graph },
        now,
      });
      expect(projected.cutoffs).toHaveLength(2);
      expect(
        projected.cutoffs.every((line) => line.includes("~") && measureTextWidth(line) <= width),
      ).toBe(true);
      if (!graph) expect(projected.cutoffs).toEqual(["~", "~"]);
    }
  }
  const crowded = { ...cut, cutoffLanes: [40, 41] };
  expect(
    projectResponsiveLogRow({
      row: crowded,
      width: 40,
      presentation,
      now,
    }).cutoffs,
  ).toEqual(["~", "~"]);

  const besideSix = planHistoryPage([
    {
      ...commit,
      revisionId: "tip",
      parentRevisionIds: ["cut", "b1", "b2", "b3", "b4", "b5", "b6"],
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
  const fitted = projectResponsiveLogRow({
    row: besideSix,
    width: 40,
    presentation,
    now,
  });
  expect(fitted.cutoffs).toEqual(["~ │ │ │ │…"]);
  expect(measureTextWidth(fitted.cutoffs[0]!)).toBeLessThanOrEqual(fitted.graphWidth - 2);

  const compacting = planHistoryPage([
    { ...commit, revisionId: "branch", parentRevisionIds: ["later"], decorations: [] },
    {
      ...commit,
      revisionId: "cut",
      parentRevisionIds: ["hidden"],
      graphCutoffParentRevisionIds: ["hidden"],
      decorations: [],
    },
  ]).rows[1]!;
  const narrow = projectResponsiveLogRow({
    row: compacting,
    width: 20,
    presentation,
    now,
  });
  expect(narrow.graphWidth).toBe(0);
  expect(narrow.cutoffConvergence).toBe("");
  expect(narrow.commitHeight).toBe(narrow.textRowCount + narrow.cutoffs.length);
});

test("workspace visibility filters explicit membership, preserving generic refs and geometry", () => {
  const mixed = {
    ...row,
    commit: {
      ...commit,
      decorations: [
        { kind: "head" as const, label: "@" },
        { kind: "ref" as const, label: "@default", workspaceName: "default" },
        { kind: "ref" as const, label: "@ordinary" },
        { kind: "local-branch" as const, label: "main" },
        { kind: "tag" as const, label: "v1" },
      ],
    },
  };
  for (const width of [45, 70, 95, 96, 120]) {
    const visible = projectResponsiveLogRow({ row: mixed, presentation, width, now });
    const hidden = projectResponsiveLogRow({
      row: mixed,
      presentation: { ...presentation, workspaceNames: false },
      width,
      now,
    });
    const withoutWorkspace = projectResponsiveLogRow({
      row: {
        ...mixed,
        commit: {
          ...mixed.commit,
          decorations: mixed.commit.decorations.filter(
            (entry) => entry.kind !== "ref" || !entry.workspaceName,
          ),
        },
      },
      presentation,
      width,
      now,
    });
    expect(hidden).toEqual(withoutWorkspace);
    expect(hidden.graph).toBe(visible.graph);
    expect(hidden.continuation).toBe(visible.continuation);
    expect(hidden.convergence).toBe(visible.convergence);
    expect(hidden.textRowCount).toBe(hidden.refLine ? 3 : 2);
    expect(hidden.refLine + hidden.secondary).not.toContain("@default");
    expect(hidden.refLine + hidden.inlineRefLine).toBe("@ordinary");
    expect(hidden.secondary).toBe(width === 45 ? "(@…)" : "(@, main, tag: v1)");
    const masterOff = projectResponsiveLogRow({
      row: mixed,
      presentation: { ...presentation, workspaceNames: true, decorations: false },
      width,
      now,
    });
    expect(masterOff.secondary).toBe("");
    expect(masterOff.refLine).toBe("");
  }
});

test("projects nativeGraph body and after lines", () => {
  const nativeRow = {
    ...row,
    commit: {
      ...row.commit,
      nativeGraph: {
        body: ["@  ", "│  ", "│  "] as [string, string, string],
        after: ["├──", "│  "],
      },
    },
  };
  const projected = projectResponsiveLogRow({
    row: nativeRow,
    presentation,
    width: 80,
    now,
  });
  expect(projected.graph).toBe("@  ");
  expect(projected.continuation).toBe("│  ");
  expect(projected.convergence).toBe("│  ");
  expect(projected.nativeAfter).toEqual(["├──", "│  "]);
  expect(projected.graphWidth).toBeGreaterThan(0);
});

describe("JJ view metadata header", () => {
  /** A native-graph row in render 02's voice: author `hk46`, no email handle to override it. */
  const nativeCommit = (decorations: HistoryCommit["decorations"], displayId = "txktmups") => ({
    ...row,
    commit: {
      ...row.commit,
      displayId,
      authorName: "hk46",
      authorEmail: undefined,
      decorations,
      nativeGraph: {
        body: ["○  ", "├─╯", "│  "] as [string, string, string],
        after: [] as string[],
      },
    },
  });
  const shortBookmarks = nativeCommit([{ kind: "local-branch", label: "source" }]);
  const longBookmarks = nativeCommit([
    { kind: "local-branch", label: "tests/primary" },
    { kind: "local-branch", label: "tests/secondary-with-a-long-name" },
  ]);
  /** Render 02's Into row: bookmarks that fit on line 1 only when the label doesn't count. */
  const intoRow = nativeCommit(
    [
      { kind: "local-branch", label: "tests/primary" },
      { kind: "remote-branch", label: "tests/primary@git" },
    ],
    "vxqnospw",
  );
  const workingCopy = nativeCommit([{ kind: "head", label: "@" }], "kkwlswwx");
  const workingCopyWithBookmark = nativeCommit(
    [
      { kind: "head", label: "@" },
      { kind: "local-branch", label: "source" },
    ],
    "kkwlswwx",
  );
  const labels = ["✓", "From", "Into", "Abandon", "[tag]"] as const;
  const rebaseMove = (input: { commit: { revisionId: string } }) => ({
    selectingSources: true,
    sourceRevisionIds: [input.commit.revisionId],
    sourceLabels: ["txktmups"],
    placement: "onto" as const,
  });
  type Projected = ReturnType<typeof projectResponsiveLogRow>;
  const project = (
    input: typeof shortBookmarks,
    width: number,
    extra: { operationLabel?: string; move?: boolean; at?: number } = {},
  ) =>
    projectResponsiveLogRow({
      row: input,
      presentation,
      width,
      now: extra.at ?? now,
      ...(extra.move
        ? { rebase: rebaseMove(input) }
        : extra.operationLabel
          ? { operationLabel: extra.operationLabel }
          : {}),
    });

  /** Join the header cells the way the renderer lays out line 1. */
  const firstLine = (p: Projected) => {
    const h = p.metadataHeader!;
    return [
      `${h.roleText}${p.displayId} ${p.copyIcon}`,
      [h.author, h.relativeTime].filter(Boolean).join(" · "),
      h.summary,
      h.refs,
    ]
      .filter(Boolean)
      .join(" ");
  };

  /** The cells line 1 may fill: the text column, and the ones it starts left of it. */
  const lineOneWidth = (p: Projected) => p.textWidth + p.metadataHeader!.outdent;

  /** Project a native row with the given third body line and operation label. */
  const spaced = (
    input: typeof shortBookmarks,
    third: string,
    width: number,
    operationLabel?: string,
  ) =>
    projectResponsiveLogRow({
      row: {
        ...input,
        commit: {
          ...input.commit,
          nativeGraph: { body: ["○  ", "│  ", third] as [string, string, string], after: [] },
        },
      },
      presentation,
      width,
      now,
      ...(operationLabel ? { operationLabel } : {}),
    });

  test("hk-110.2: line 1 starts two cells left of the title, and never touches the graph", () => {
    const withGraph = (body: [string, string, string], width: number, native = true) =>
      projectResponsiveLogRow({
        row: {
          ...shortBookmarks,
          commit: {
            ...shortBookmarks.commit,
            nativeGraph: native ? { body, after: [] } : undefined,
          },
        },
        presentation,
        width,
        now,
      });
    // jj draws `○  `, so the ID starts two blanks after the node, as in `jj log` and jjui.
    const plain = withGraph(["○  ", "│  ", "│  "], 120);
    expect(plain.graphWidth).toBe(5);
    expect(plain.metadataHeader!.outdent).toBe(2);
    expect(plain.titleWidth).toBe(plain.textWidth);
    const merge = withGraph(["○    ", "├─╮  ", "│ │  "], 120);
    expect([merge.graphWidth, merge.metadataHeader!.outdent]).toEqual([7, 2]);
    // A graph without jj's own blanks has none to give.
    expect(withGraph(["○", "│", "│"], 120).metadataHeader!.outdent).toBe(0);
    expect(withGraph(["○  ", "│  ", "│  "], 120, false).metadataHeader).toBeUndefined();
    // Cut or whole, at every width: a blank cell always stands between the graph and line 1.
    const lanes = "│ ".repeat(20);
    let cut = 0;
    for (let width = 24; width <= 120; width += 1) {
      const p = withGraph([`${lanes}○  `, `${lanes}│  `, `${lanes}│  `], width);
      if (p.graph.endsWith("…")) cut += 1;
      if (p.graph)
        expect(measureTextWidth(p.graph.trimEnd()), `${width}`).toBeLessThan(
          p.graphWidth - p.metadataHeader!.outdent,
        );
    }
    expect(cut).toBeGreaterThan(0);
  });

  test("hk-110.2: Rebase's caption never starts left of the change ID it names", () => {
    const lanes = "│ ".repeat(20);
    const outdents = (width: number, prefix: string, graph = true) => {
      const p = projectResponsiveLogRow({
        row: {
          ...shortBookmarks,
          commit: {
            ...shortBookmarks.commit,
            nativeGraph: { body: [`${lanes}○  `, `${lanes}│  `, `${lanes}│  `], after: [] },
          },
        },
        presentation: { ...presentation, graph },
        width,
        now,
        rebase: {
          ...rebaseMove(shortBookmarks),
          destinationRevisionId: shortBookmarks.commit.revisionId,
          annotationPrefix: prefix,
        },
      });
      return [p.metadataHeader?.outdent ?? 0, p.rebase!.annotationOutdent];
    };
    // A connector line above the caption leaves its own prefix blank, also where the graph is cut.
    expect(outdents(40, "├─╯ │ │ ")).toEqual([0, 0]);
    expect(outdents(120, "├─╯ │ │ ")).toEqual([2, 2]);
    expect(outdents(120, "│  ")).toEqual([2, 2]);
    expect(outdents(120, "│  ", false)).toEqual([0, 0]);
  });

  test("hk-110: a jj-style row drops a plain third line and keeps one with a connector or a spill", () => {
    const plain = spaced(shortBookmarks, "│  ", 120);
    expect(plain.textRowCount).toBe(2);
    expect(plain.commitHeight).toBe(2);
    expect(spaced(shortBookmarks, "│ │", 120).textRowCount).toBe(2);
    // A connector or the elided-parent marker keeps the row.
    expect(spaced(shortBookmarks, "├─╯", 120).textRowCount).toBe(3);
    expect(spaced(shortBookmarks, "~", 120).textRowCount).toBe(3);
    // Spilled bookmarks keep it at 80 columns; the same row at 120 columns, unspilled, does not.
    const run = nativeCommit([
      { kind: "local-branch", label: "feature/tokenizer" },
      { kind: "local-branch", label: "release/0.4" },
      { kind: "local-branch", label: "tom/try-streaming-parser-v2" },
    ]);
    const wide = spaced(run, "│  ", 120);
    expect(wide.metadataHeader!.spillSummary).toBe("");
    expect(wide.textRowCount).toBe(2);
    const narrow = spaced(run, "│  ", 80);
    expect(narrow.metadataHeader!.spillSummary).toBe(
      "feature/tokenizer release/0.4 tom/try-streaming-parser-v2",
    );
    expect(narrow.textRowCount).toBe(3);
    expect(narrow.commitHeight).toBe(3);
    // Spilled workspace names keep it too.
    const names = nativeCommit(
      [
        { kind: "ref", label: "@workspace-with-a-long-recorded-name", workspaceName: "w" },
        { kind: "ref", label: "@another-workspace-with-a-long-name", workspaceName: "x" },
      ],
      "kkwlswwx",
    );
    expect(spaced(names, "│  ", 50).textRowCount).toBe(3);
  });

  test("hk-110: an operation label never changes a row's height", () => {
    const run = nativeCommit([
      { kind: "local-branch", label: "feature/tokenizer" },
      { kind: "local-branch", label: "release/0.4" },
      { kind: "local-branch", label: "tom/try-streaming-parser-v2" },
    ]);
    for (const input of [shortBookmarks, longBookmarks, run, intoRow, workingCopyWithBookmark])
      for (const width of [40, 60, 80, 100, 120])
        for (const third of ["│  ", "├─╯"]) {
          const base = spaced(input, third, width);
          for (const operationLabel of labels)
            expect(
              spaced(input, third, width, operationLabel).textRowCount,
              `${width} ${third} ${operationLabel}`,
            ).toBe(base.textRowCount);
        }
  });

  test("hk-110: the rebase Before caption reads line 3, which is not drawn", () => {
    const fork = {
      ...shortBookmarks,
      commit: {
        ...shortBookmarks.commit,
        nativeGraph: { body: ["○  ", "├─╯", "│  "] as [string, string, string], after: [] },
      },
    };
    const projected = projectResponsiveLogRow({
      row: fork,
      presentation,
      width: 100,
      now,
      rebase: {
        sourceRevisionIds: ["other"],
        sourceLabels: ["othrrevn"],
        destinationRevisionId: fork.commit.revisionId,
        destinationLabel: "txktmups",
        placement: "before",
      },
    });
    // Line 3's lanes continue below line 2's connector.
    expect(projected.rebase?.annotationPrefix).toBe("│  ");
    expect(projected.textRowCount).toBe(2);
  });

  test("hk-101: bookmarks and tags print bare after the time, or spill whole to line 3", () => {
    const at = Date.parse(commitDate) + 21 * 60_000;
    const asAuthor = (input: typeof shortBookmarks, authorName: string, prefix: string[]) => ({
      ...input,
      commit: {
        ...input.commit,
        authorName,
        nativeGraph: { body: prefix as [string, string, string], after: [] as string[] },
      },
    });
    const synced = asAuthor(
      nativeCommit(
        [
          { kind: "local-branch", label: "feat-synced" },
          { kind: "tag", label: "v0.9" },
        ],
        "ksosrtmp",
      ),
      "designer",
      ["│ ◆  ", "├─╯", "│  "],
    );
    const syncedRow = project(synced, 80, { at });
    expect(firstLine(syncedRow)).toEndWith("designer · 21 minutes ago feat-synced v0.9");
    expect(syncedRow.metadataHeader!.summary).toBe("feat-synced v0.9");
    expect(syncedRow.metadataHeader!.spillSummary).toBe("");
    const conflicted = asAuthor(
      nativeCommit(
        [
          { kind: "local-branch", label: "feat-conflict??" },
          { kind: "remote-branch", label: "feat-conflict@origin" },
        ],
        "zrozmwuo",
      ),
      "mate",
      ["│ ○  ", "│ │", "│ │"],
    );
    const conflictedRow = project(conflicted, 80, { at });
    expect(firstLine(conflictedRow)).toEndWith("mate · 21 minutes ago");
    expect(conflictedRow.metadataHeader!.spillSummary).toBe("feat-conflict?? feat-conflict@origin");
    // At 45 columns the run still sits on line 3, and ends in `…` at the last whole cell.
    const narrow = project(conflicted, 45, { at }).metadataHeader!;
    expect(narrow.summary).toBe("");
    expect(narrow.spillSummary).toMatch(/^feat-conflict\?\? feat-conflict@ori…$/u);
  });

  test("hk-101: the working-copy mark stays apart from the run, and a quoted name keeps its quotes", () => {
    const onWc = project(
      nativeCommit(
        [
          { kind: "head", label: "@" },
          { kind: "local-branch", label: "on-wc*" },
          { kind: "local-branch", label: '"a@b"' },
          { kind: "remote-branch", label: "race@origin??" },
        ],
        "kkwlswwx",
      ),
      120,
    ).metadataHeader!;
    expect(onWc.summary).toBe('(@) on-wc* "a@b" race@origin??');
    expect(onWc.summaryHead).toBe("(@)");
    const spilled = project(
      nativeCommit(
        [
          { kind: "head", label: "@" },
          { kind: "local-branch", label: "a-long-bookmark-name-that-needs-the-third-line" },
        ],
        "kkwlswwx",
      ),
      60,
    ).metadataHeader!;
    // The mark stays on line 1; only the run that doesn't fit there moves down.
    expect([spilled.summary, spilled.summaryHead]).toEqual(["(@)", "(@)"]);
    expect(spilled.spillSummaryHead).toBe("");
    expect(spilled.spillSummary).toBe("a-long-bookmark-name-that-needs-the-third-line");
  });

  test("A3: draws the header for every native row, with the label first on line 1", () => {
    for (const width of [40, 73, 100]) {
      const ordinary = project(shortBookmarks, width);
      expect(ordinary.metadataHeader).toBeDefined();
      expect(ordinary.metadataHeader!.roleText).toBe("");
      expect(ordinary.label).toBe("");
      expect(firstLine(ordinary)).toStartWith("txktmups ⧉");
      expect(ordinary.title).toContain("Responsive history title");
      for (const operationLabel of labels) {
        const p = project(shortBookmarks, width, { operationLabel });
        expect(p.metadataHeader!.roleText).toBe(`${operationLabel} `);
        expect(firstLine(p)).toStartWith(`${operationLabel} txktmups ⧉`);
        expect(p.title).toBe(ordinary.title);
        expect(p.label).toBe("");
      }
      expect(firstLine(project(shortBookmarks, width, { move: true }))).toStartWith(
        "<< move >> txktmups ⧉",
      );
    }
  });

  test("A3: timeline and Hunk graph put the label before the subject on line 1", () => {
    for (const graph of [false, true])
      for (const width of [40, 73, 100]) {
        const view = { ...presentation, graph };
        const ordinary = projectResponsiveLogRow({ row, presentation: view, width, now });
        expect(ordinary.metadataHeader).toBeUndefined();
        expect(ordinary.label).toBe("");
        for (const operationLabel of labels) {
          const p = projectResponsiveLogRow({
            row,
            presentation: view,
            width,
            now,
            operationLabel,
          });
          const where = `${graph ? "graph" : "timeline"} ${width} ${operationLabel}`;
          expect(p.metadataHeader, where).toBeUndefined();
          expect(p.label, where).toBe(operationLabel);
          // Line 1 reads `<label> <subject>` inside the left column, ahead of the ID column.
          const line = `${p.label} ${p.title}`;
          expect(line, where).toStartWith(`${operationLabel} `);
          if (width === 100) expect(line, where).toBe(`${operationLabel} Responsive history title`);
          expect(measureTextWidth(line), where).toBeLessThanOrEqual(p.leftWidth);
          expect(measureTextWidth(p.title), where).toBeLessThanOrEqual(
            measureTextWidth(ordinary.title),
          );
          // The label costs the subject width, never a line.
          expect(p.textRowCount, where).toBe(ordinary.textRowCount);
          expect(p.commitHeight, where).toBe(ordinary.commitHeight);
        }
      }
  });

  test("a timeline or Hunk graph label wider than the left column is cut with … and never moves the ID", () => {
    for (const graph of [false, true]) {
      const view = { ...presentation, graph };
      const ordinary = projectResponsiveLogRow({ row, presentation: view, width: 40, now });
      const wide = "[a-private-destination-tag-wider-than-the-column]";
      expect(measureTextWidth(wide)).toBeGreaterThan(ordinary.leftWidth - 1);
      const cut = projectResponsiveLogRow({
        row,
        presentation: view,
        width: 40,
        now,
        operationLabel: wide,
      });
      const where = graph ? "graph" : "timeline";
      expect(cut.label, where).toEndWith("…");
      expect(wide.startsWith(cut.label.slice(0, -1)), where).toBe(true);
      expect(measureTextWidth(cut.label), where).toBe(ordinary.leftWidth - 1);
      expect(cut.titleWidth, where).toBeGreaterThanOrEqual(0);
      expect(measureTextWidth(cut.label) + 1 + cut.titleWidth, where).toBeLessThanOrEqual(
        cut.leftWidth,
      );
      // The ID column holds still: same left, gap and right widths as ordinary history.
      expect([cut.leftWidth, cut.columnGap, cut.rightWidth, cut.graphWidth], where).toEqual([
        ordinary.leftWidth,
        ordinary.columnGap,
        ordinary.rightWidth,
        ordinary.graphWidth,
      ]);
      const fits = projectResponsiveLogRow({
        row,
        presentation: view,
        width: 40,
        now,
        operationLabel: "[tag]",
      });
      expect(fits.label, where).toBe("[tag]");
    }
  });

  test("A4: when the bookmarks fit on line 1, a label cuts author and time with an ellipsis first", () => {
    // hk-92's clock-independent reserve (author + separator + 16 cells) decides the line: the
    // 31-cell bookmark run sits on line 1 once that line has 67 cells, whatever the age says.
    const at = Date.parse(commitDate) + 5_000;
    const width = 77;
    const ordinary = project(intoRow, width, { at });
    expect(lineOneWidth(ordinary)).toBe(70);
    expect(firstLine(ordinary)).toBe("vxqnospw ⧉ hk46 · just now tests/primary tests/primary@git");
    const cut = project(intoRow, width, { operationLabel: "✓ [Approval]", at });
    expect(firstLine(cut)).toBe(
      "✓ [Approval] vxqnospw ⧉ hk46 · just n… tests/primary tests/primary@git",
    );
    expect(cut.metadataHeader!.spillSummary).toBe("");
    // The run reaches line 1 at 74 columns and no later: the edge is at `width - 3`.
    const edge = project(intoRow, width - 3, { at });
    expect(firstLine(edge)).toBe("vxqnospw ⧉ hk46 · just now tests/primary tests/primary@git");
    expect(edge.metadataHeader!.spillSummary).toBe("");
    // Narrower than that the bookmarks move to line 3, and a label doesn't move them back.
    const narrow = project(intoRow, width - 4, { operationLabel: "Into", at });
    expect(firstLine(narrow)).toBe("Into vxqnospw ⧉ hk46 · just now");
    expect(narrow.metadataHeader!.spillSummary).toBe("tests/primary tests/primary@git");
  });

  test("A4: bookmarks sit on the same line with and without a label at every width", () => {
    for (const input of [shortBookmarks, longBookmarks, intoRow, workingCopyWithBookmark])
      for (let width = 24; width <= 120; width += 1) {
        const o = project(input, width).metadataHeader!;
        for (const extra of [
          ...labels.map((operationLabel) => ({ operationLabel })),
          { move: true },
        ]) {
          const where = `${input.commit.displayId} ${width} ${JSON.stringify(extra)}`;
          const p = project(input, width, extra);
          const h = p.metadataHeader!;
          expect(h.summary !== "", where).toBe(o.summary !== "");
          expect(h.refs !== "", where).toBe(o.refs !== "");
          expect(h.spillSummary !== "", where).toBe(o.spillSummary !== "");
          expect(h.spillRefs !== "", where).toBe(o.spillRefs !== "");
          expect(p.textRowCount, where).toBe(project(input, width).textRowCount);
        }
      }
  });

  test("A4: a label gives up author and time before it shortens the bookmarks", () => {
    for (const input of [shortBookmarks, longBookmarks, intoRow])
      for (let width = 24; width <= 120; width += 1) {
        const o = project(input, width).metadataHeader!;
        for (const operationLabel of [...labels, "<< move >>"]) {
          const where = `${input.commit.displayId} ${width} ${operationLabel}`;
          const p =
            operationLabel === "<< move >>"
              ? project(input, width, { move: true })
              : project(input, width, { operationLabel });
          const h = p.metadataHeader!;
          // The label and `<id> ⧉` stay, and the line never overflows.
          if (width >= 40) expect(h.roleText.startsWith(operationLabel), where).toBe(true);
          expect(measureTextWidth(firstLine(p)), where).toBeLessThanOrEqual(lineOneWidth(p));
          // Author and time only shrink; bookmarks shrink only once they have nothing left to take.
          expect(measureTextWidth(h.author + h.relativeTime), where).toBeLessThanOrEqual(
            measureTextWidth(o.author + o.relativeTime),
          );
          if (h.summary !== o.summary || h.refs !== o.refs)
            expect(h.author + h.relativeTime, where).toBe("");
          // A cut field ends in the ellipsis the render shows, never a bare period.
          expect(h.author + h.relativeTime, where).not.toMatch(/\.$/u);
        }
      }
  });

  test("A4: the working-copy marker survives every label, author·time length and width", () => {
    const authors = ["hk46", "a-very-long-author-name-for-sorting-and-more"];
    const views = [
      presentation,
      { ...presentation, author: false },
      { ...presentation, author: false, date: false },
      { ...presentation, date: false },
    ];
    for (const input of [workingCopy, workingCopyWithBookmark])
      for (const authorName of authors)
        for (const view of views)
          for (let width = 24; width <= 120; width += 1)
            for (const extra of [
              ...labels.map((operationLabel) => ({ operationLabel })),
              { operationLabel: "✓ [After]" },
              { move: true },
              {},
            ]) {
              const row = { ...input, commit: { ...input.commit, authorName } };
              const where = `${input.commit.displayId} ${authorName} ${width} ${JSON.stringify(extra)} ${JSON.stringify(view)}`;
              const h = projectResponsiveLogRow({
                row,
                presentation: view,
                width,
                now,
                ...(extra.move
                  ? { rebase: rebaseMove(row) }
                  : extra.operationLabel
                    ? { operationLabel: extra.operationLabel }
                    : {}),
              }).metadataHeader!;
              const bookmarks = h.summary || h.spillSummary;
              expect(bookmarks, where).toStartWith("(@)");
              if (input === workingCopy) expect(bookmarks, where).toBe("(@)");
            }
  });

  test("A4: a cut that lands on the separator drops it, so the author reads hk46…", () => {
    for (let width = 24; width <= 120; width += 1)
      for (const input of [shortBookmarks, intoRow, workingCopy])
        for (const operationLabel of ["", ...labels]) {
          const h = project(input, width, { operationLabel }).metadataHeader!;
          const where = `${input.commit.displayId} ${width} ${operationLabel}`;
          expect(h.author, where).not.toMatch(/[ ·]…$/u);
          expect(h.author, where).not.toMatch(/ ·$/u);
          expect(h.relativeTime, where).not.toBe("…");
        }
    // Lengthening the label walks the cut across `hk46 · 1 day ago`: it passes the separator at
    // `hk46 ·…`, `hk46 …` and `hk46 · …`, and each of those must read `hk46…`.
    const shapes = new Set<string>();
    for (let length = 0; length <= 40; length += 1) {
      const h = projectResponsiveLogRow({
        row: workingCopy,
        presentation: { ...presentation, decorations: false },
        width: 60,
        now,
        operationLabel: "x".repeat(length),
      }).metadataHeader!;
      shapes.add(JSON.stringify([h.author, h.relativeTime]));
    }
    expect([...shapes]).toContain(JSON.stringify(["hk46…", ""]));
    expect([...shapes]).toContain(JSON.stringify(["hk46", "1…"]));
  });

  /** hk-92's row: current identity and a bookmark in the summary, workspace names in their own group. */
  const workspaceRow = nativeCommit(
    [
      { kind: "head", label: "@" },
      { kind: "ref", label: "@default", workspaceName: "default" },
      { kind: "ref", label: "@peer", workspaceName: "peer" },
      { kind: "local-branch", label: "main" },
    ],
    "kkwlswwx",
  );

  test("hk-92: the summary and the bare workspace group stay apart, inline and spilled", () => {
    const wide = project(workspaceRow, 120).metadataHeader!;
    expect(wide.summary).toBe("(@) main");
    expect(wide.summaryHead).toBe("(@)");
    expect(wide.refs).toBe("@default, @peer");
    expect(firstLine(project(workspaceRow, 120))).toEndWith("(@) main @default, @peer");
    // Too narrow for all of them on line 1: the bookmark spills first, then the workspace names.
    let sawRefsSpill = false;
    let sawRunSpill = false;
    for (let width = 24; width <= 120; width += 1) {
      const h = project(workspaceRow, width).metadataHeader!;
      const summary = [h.summary, h.spillSummary].filter(Boolean).join(" ");
      expect(summary, `${width}`).toBe("(@) main");
      // Only a pane too narrow for the whole group may cut it, with the ellipsis.
      if (width >= 40) expect(h.refs + h.spillRefs, `${width}`).toBe("@default, @peer");
      else expect(h.refs + h.spillRefs, `${width}`).toStartWith("@default");
      if (h.summary && h.spillRefs) sawRefsSpill = true;
      if (h.refs && h.spillSummary === "main") sawRunSpill = true;
      // Neither group borrows the other's punctuation.
      expect(h.refs + h.spillRefs).not.toMatch(/[()]/u);
    }
    expect(sawRefsSpill).toBe(true);
    expect(sawRunSpill).toBe(true);
  });

  test("hk-184: a long bookmark moves to line 3 alone, and the workspace name stays on line 1", () => {
    const bookmark = "feature/workspace-summary-in-narrow-windows";
    const input = nativeCommit(
      [
        { kind: "head", label: "@" },
        { kind: "ref", label: "@default", workspaceName: "default" },
        { kind: "local-branch", label: bookmark },
      ],
      "mtyonlvs",
    );
    const at = Date.parse(commitDate) + 5_000;
    const narrow = projectResponsiveLogRow({
      row: input,
      presentation: { ...presentation, author: false },
      width: 70,
      now: at,
    });
    expect(firstLine(narrow)).toBe("mtyonlvs ⧉ just now (@) @default");
    expect(narrow.metadataHeader!.spillSummary).toBe(bookmark);
    expect(narrow.metadataHeader!.spillRefs).toBe("");
    // Once the name fits on line 1 it stays there: a wider window never moves it back down.
    let reached = false;
    for (let width = 24; width <= 140; width += 1) {
      const h = project(input, width).metadataHeader!;
      if (reached) expect(h.refs, `${width}`).toBe("@default");
      reached ||= h.refs === "@default";
      // Every name shows once, on one line or the other.
      expect(Boolean(h.refs) !== Boolean(h.spillRefs), `${width}`).toBe(true);
    }
    expect(reached).toBe(true);
    expect(firstLine(project(input, 140))).toEndWith(`(@) ${bookmark} @default`);
  });

  test("hk-176: words on the line below a revision never push its text right", () => {
    const withAfter = (after: string[], width: number) =>
      projectResponsiveLogRow({
        row: {
          ...shortBookmarks,
          commit: {
            ...shortBookmarks.commit,
            nativeGraph: { body: ["│ ○  ", "│ │  ", "│ │  "] as [string, string, string], after },
          },
        },
        presentation,
        width,
        now,
      });
    for (let width = 24; width <= 120; width += 1) {
      const plain = withAfter(["│ ~"], width);
      const words = withAfter(["│ ~  (elided revisions)"], width);
      expect([words.graphWidth, words.textWidth], `${width}`).toEqual([
        plain.graphWidth,
        plain.textWidth,
      ]);
      expect(firstLine(words), `${width}`).toBe(firstLine(plain));
    }
    expect(withAfter(["│ ~  (elided revisions)"], 80).nativeAfter).toEqual([
      "│ ~  (elided revisions)",
    ]);
    // Real lanes below still count, so a line that continues them is never cut.
    expect(withAfter(["├─┼─┬─╮"], 120).graphWidth).toBe(9);
  });

  test("hk-92: the relative-time text never moves the decorations to another line", () => {
    const ages = [5_000, 59 * 60_000, 3 * 7 * 86_400_000];
    for (const input of [workspaceRow, longBookmarks, intoRow, workingCopyWithBookmark])
      for (let width = 24; width <= 120; width += 1)
        for (const extra of [{}, { operationLabel: "✓" }, { move: true }]) {
          const [base, ...others] = ages.map(
            (age) =>
              project(input, width, { ...extra, at: Date.parse(commitDate) + age }).metadataHeader!,
          );
          for (const h of others) {
            const where = `${input.commit.displayId} ${width} ${JSON.stringify(extra)}`;
            expect(h.summary !== "", where).toBe(base!.summary !== "");
            expect(h.refs !== "", where).toBe(base!.refs !== "");
            expect(h.spillSummary, where).toBe(base!.spillSummary);
            expect(h.spillRefs, where).toBe(base!.spillRefs);
          }
        }
  });

  test("A4: a cut label keeps its first letter, the ellipsis and its trailing space", () => {
    for (const view of [
      presentation,
      { ...presentation, author: false, date: false },
      { ...presentation, date: false },
    ])
      for (let width = 24; width <= 40; width += 1)
        for (const input of [workingCopy, workingCopyWithBookmark]) {
          for (const operationLabel of ["✓ [After]", "✓", "Abandon", "From"]) {
            const p = projectResponsiveLogRow({
              row: input,
              presentation: view,
              width,
              now,
              operationLabel,
            });
            const h = p.metadataHeader!;
            const where = `${width} ${operationLabel} ${JSON.stringify(view)}`;
            // Whole, or cut with the ellipsis before its trailing space; never a bare `…`.
            if (h.roleText !== `${operationLabel} `) expect(h.roleText, where).toMatch(/^.+… $/u);
            expect(h.roleText, where).not.toBe("… ");
            // The sign alone has nothing to shorten.
            expect(h.roleText.length, where).toBeGreaterThanOrEqual(
              Math.min(3, operationLabel.length + 1),
            );
            expect(operationLabel.startsWith(h.roleText[0]!), where).toBe(true);
            // The label is cut before `(@` is: the marker is always there.
            expect(h.summary || h.spillSummary, where).toStartWith("(@)");
            expect(measureTextWidth(firstLine(p)), where).toBeLessThanOrEqual(lineOneWidth(p));
          }
        }
  });

  test("class guard: no decoration group ever vanishes, moves lines or is cut out of order", () => {
    const summaries: Record<string, HistoryCommit["decorations"]> = {
      none: [],
      short: [
        { kind: "head", label: "@" },
        { kind: "local-branch", label: "main" },
      ],
      long: [
        { kind: "head", label: "@" },
        { kind: "local-branch", label: "feature/parser-rewrite2" },
        { kind: "tag", label: "release-candidate-one" },
      ],
      clipped: [
        { kind: "head", label: "@" },
        { kind: "local-branch", label: "tests/primary-with-a-very-long-bookmark-name" },
        { kind: "local-branch", label: "tests/secondary-with-another-long-bookmark-name" },
        { kind: "tag", label: "release-candidate-with-a-long-tag" },
      ],
    };
    const workspaces: Record<string, HistoryCommit["decorations"]> = {
      none: [],
      one: [{ kind: "ref", label: "@default", workspaceName: "default" }],
      two: [
        { kind: "ref", label: "@default", workspaceName: "default" },
        { kind: "ref", label: "@peer", workspaceName: "peer" },
      ],
      long: [
        {
          kind: "ref",
          label: "@peer-workspace-with-a-very-long-name-for-sweeps",
          workspaceName: "peer-workspace-with-a-very-long-name-for-sweeps",
        },
      ],
    };
    const operationLabels = [undefined, "✓", "From", "Into", "✓ [After]", "<< move >>"];
    const views = [
      presentation,
      { ...presentation, author: false },
      { ...presentation, author: false, date: false },
      { ...presentation, date: false },
    ];
    let cases = 0;
    for (const [summaryName, summary] of Object.entries(summaries))
      for (const [refsName, refs] of Object.entries(workspaces))
        for (const authorName of ["hk46", "a-very-long-author-name-for-sorting-and-more"])
          for (const view of views) {
            const input = nativeCommit([...summary, ...refs], "kkwlswwx");
            const row = { ...input, commit: { ...input.commit, authorName } };
            for (let width = 24; width <= 120; width += 3)
              for (const operationLabel of operationLabels) {
                const where = `${summaryName}/${refsName}/${authorName.length}/${JSON.stringify(view)}/${width}/${operationLabel}`;
                const base = { row, presentation: view, width, now };
                const o = projectResponsiveLogRow(base).metadataHeader!;
                const p = projectResponsiveLogRow({
                  ...base,
                  ...(operationLabel === "<< move >>"
                    ? { rebase: rebaseMove(row) }
                    : operationLabel
                      ? { operationLabel }
                      : {}),
                });
                const h = p.metadataHeader!;
                cases += 1;
                // (a) A group that exists is drawn, on line 1 or line 3, at least as `…`.
                const present = (a: string, b: string) => Boolean(a || b);
                if (summaryName !== "none")
                  expect(present(h.summary, h.spillSummary), `summary ${where}`).toBe(true);
                if (refsName !== "none")
                  expect(present(h.refs, h.spillRefs), `refs ${where}`).toBe(true);
                // A summary that starts with the working copy keeps its `(@` under any label and refs.
                if (summaryName !== "none")
                  expect(h.summary || h.spillSummary, `marker ${where}`).toStartWith("(@)");
                // (b) Nothing is wider than the text area.
                expect(measureTextWidth(firstLine(p)), `line 1 ${where}`).toBeLessThanOrEqual(
                  lineOneWidth(p),
                );
                expect(
                  measureTextWidth([h.spillSummary, h.spillRefs].filter(Boolean).join("  ")),
                  `line 3 ${where}`,
                ).toBeLessThanOrEqual(p.textWidth);
                // (c) A label never moves a group to the other line, or empties one.
                expect(Boolean(h.summary), `summary line ${where}`).toBe(Boolean(o.summary));
                expect(Boolean(h.refs), `refs line ${where}`).toBe(Boolean(o.refs));
                expect(Boolean(h.spillSummary), `summary spill ${where}`).toBe(
                  Boolean(o.spillSummary),
                );
                expect(Boolean(h.spillRefs), `refs spill ${where}`).toBe(Boolean(o.spillRefs));
                // (d) Cut order: author and time, then the refs, then the summary.
                const timeLeft = h.author + h.relativeTime;
                if (h.refs !== o.refs || h.summary !== o.summary)
                  expect(timeLeft, `time goes first ${where}`).toBe("");
                if (o.summary && h.summary !== o.summary && o.refs)
                  expect(h.refs, `refs go before the summary ${where}`).toBe("…");
              }
          }
    expect(cases).toBeGreaterThan(5_000);
  });
});

describe("HK-92.2 keeps the current identity whole in a narrow row-two summary", () => {
  /** A row authored by `Hunk Test`: its `hunk-test` label sets how much the metadata reserves. */
  const summaryRow = (decorations: HistoryCommit["decorations"], authorEmail?: string) =>
    planHistoryPage([
      {
        ...commit,
        authorName: "Hunk Test",
        authorEmail: authorEmail ?? "hunk-test@example.invalid",
        decorations,
      },
    ]).rows[0]!;
  const jjCurrent = summaryRow([
    { kind: "head", label: "@" },
    { kind: "ref", label: "@default" },
    { kind: "ref", label: "@feature" },
    { kind: "local-branch", label: "main" },
  ]);
  const gitAttached = summaryRow([
    { kind: "head", label: "HEAD", attachedLocalBranch: "main" },
    { kind: "local-branch", label: "main" },
    { kind: "remote-branch", label: "origin/main" },
  ]);
  const views = [presentation, { ...presentation, graph: false }];
  const project = (input: typeof jjCurrent, width: number, view = presentation) =>
    projectResponsiveLogRow({ row: input, presentation: view, width, now });
  /** Every projected column stays inside the row, so a narrow pane never wraps. */
  const expectInside = (projected: ReturnType<typeof project>, width: number, where: string) => {
    expect(
      projected.graphWidth + projected.leftWidth + projected.columnGap + projected.rightWidth,
      where,
    ).toBeLessThanOrEqual(width - 4);
    expect(measureTextWidth(projected.secondary), where).toBeLessThanOrEqual(projected.textWidth);
  };

  test("keeps @ and the attached branch whole, marks the rest, and trims a cut separator", () => {
    for (const view of views)
      for (let width = 30; width <= 45; width += 1) {
        const where = `${width} graph=${view.graph}`;
        const jj = project(jjCurrent, width, view);
        expectInside(jj, width, where);
        expect(["(@…)", "(@, m…)", "(@, ma…)", "(@, main)"], where).toContain(jj.secondary);
        expect(jj.refLine || jj.inlineRefLine, where).toStartWith("@default");
        const git = project(gitAttached, width, view);
        expectInside(git, width, where);
        expect(git.secondary, where).toStartWith("(main");
        expect(git.secondary, where).not.toMatch(/,\s*…\)$/u);
      }
  });

  test("fits each budget to one exact summary", () => {
    const jjSummary = summaryRow([
      { kind: "head", label: "@" },
      { kind: "local-branch", label: "main" },
    ]);
    const rowTwo = { 3: "(@)", 4: "(@…)", 5: "(@…)", 6: "(@…)", 7: "(@, m…)", 9: "(@, main)" };
    for (const [width, expected] of Object.entries(rowTwo))
      expect(fitResponsiveDecorations(jjSummary, Number(width)), width).toBe(expected);
    const git = { 6: "(main)", 7: "(main…)", 8: "(main…)", 9: "(main…)", 10: "(main, o…)" };
    for (const [width, expected] of Object.entries(git))
      expect(fitResponsiveDecorations(gitAttached, Number(width)), width).toBe(expected);
  });

  test("shows a summary that is only the identity whole, and leaves a head-less row's clip", () => {
    const alone = summaryRow([
      { kind: "head", label: "HEAD", attachedLocalBranch: "main" },
      { kind: "local-branch", label: "main" },
    ]);
    const detached = summaryRow([
      { kind: "head", label: "HEAD" },
      { kind: "tag", label: "v1.0.0" },
    ]);
    const bookmarkOnly = summaryRow([
      { kind: "local-branch", label: "main" },
      { kind: "remote-branch", label: "origin/main" },
    ]);
    // Head-less rows keep the plain clip.
    const headless = ["(m…)", "(ma…)", "(mai…)"];
    for (let width = 30; width <= 45; width += 1) {
      expect(project(alone, width).secondary, `${width}`).toBe("(main)");
      expect(project(detached, width).secondary, `${width}`).toStartWith("(HEAD");
      expect(project(bookmarkOnly, width).secondary, `${width}`).toBe(
        width <= 42 ? "(…)" : headless[width - 43]!,
      );
    }
  });

  test("HK-92.2 hides the omitted-names count with the names", () => {
    const counted = summaryRow([
      { kind: "head", label: "@" },
      { kind: "ref", label: "@agent-000", workspaceName: "agent-000" },
      { kind: "ref", label: "+48 workspaces", workspaceName: "agent-001" },
      { kind: "local-branch", label: "main" },
    ]);
    const shown = project(counted, 120);
    expect(shown.inlineRefLine || shown.refLine).toBe("@agent-000, +48 workspaces");
    const hidden = project(counted, 120, { ...presentation, workspaceNames: false });
    expect(hidden.inlineRefLine + hidden.refLine).toBe("");
    expect(hidden.secondary).toBe("(@, main)");
  });

  test("gives a 15-cell author label at 45 columns (@…)", () => {
    const longAuthor = summaryRow(jjCurrent.commit.decorations, "tom.hosiawa.dev@example.com");
    expect(project(longAuthor, 45).secondary).toBe("(@…)");
  });

  test("clips a long attached branch inside its cells instead of overflowing", () => {
    const longBranch = summaryRow([
      { kind: "head", label: "HEAD", attachedLocalBranch: "feature/a-very-long-branch-name" },
      { kind: "local-branch", label: "feature/a-very-long-branch-name" },
      { kind: "remote-branch", label: "origin/feature/a-very-long-branch-name" },
    ]);
    for (const view of views)
      expectInside(project(longBranch, 30, view), 30, `graph=${view.graph}`);
  });

  test("keeps (@ in a squeezed JJ-view summary beside an operation label", () => {
    const native = {
      ...jjCurrent,
      commit: {
        ...jjCurrent.commit,
        nativeGraph: { body: ["@  ", "│  ", "│  "] as [string, string, string], after: [] },
      },
    };
    for (let width = 30; width <= 45; width += 1) {
      const header = projectResponsiveLogRow({
        row: native,
        presentation,
        width,
        now,
        operationLabel: "✓",
      }).metadataHeader!;
      expect(header.summary || header.spillSummary, `${width}`).toStartWith("(@");
    }
  });
});
