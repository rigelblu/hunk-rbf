import { describe, expect, test } from "bun:test";
import { planHistoryPage } from "../../core/history/lanePlanner";
import type { HistoryCommit } from "../../core/history/types";
import { measureTextWidth, wrapText } from "../lib/text";
import { projectResponsiveLogRow } from "./responsiveLayout";
import { planRebaseCaption } from "./rebasePresentation";
import { commitEntryHeight, planLogViewportGeometry } from "./geometry";

const commit: HistoryCommit = {
  revisionId: "source-full",
  displayId: "krrktkyu",
  parentRevisionIds: ["base-full"],
  subject: "Source parser",
  authorName: "Parity",
  authorEmail: "parity@example.com",
  authoredAt: "2026-10-29T00:30:00Z",
  decorations: [],
  nativeGraph: { body: ["│ ○  ", "│ │  ", "│ │  "], after: [] },
};
const source = planHistoryPage([commit]).rows[0]!;
const target = {
  ...source,
  commit: {
    ...commit,
    revisionId: "target-full",
    displayId: "vzvpuxkp",
    subject: "Target tests",
    nativeGraph: { body: ["○  ", "│  ", "│  "] as [string, string, string], after: [] },
  },
};
const child = {
  ...source,
  commit: { ...commit, revisionId: "child-full", displayId: "zvvkutkn", subject: "Child parser" },
};
const presentation = { graph: true, unicode: true, author: true, date: true, decorations: true };
const rebase = {
  selectingSources: false,
  sourceRevisionIds: ["source-full"],
  sourceLabels: ["krrktkyu"],
  destinationRevisionId: "target-full",
  destinationLabel: "vzvpuxkp",
  placement: "onto" as const,
  annotationPrefix: "│  ",
};

describe("Rebase graph-local projection", () => {
  test("projects captured sources independently from incidental rewrites", () => {
    const a = projectResponsiveLogRow({ row: source, presentation, width: 80, rebase });
    const b = projectResponsiveLogRow({ row: child, presentation, width: 80, rebase });
    expect(a.rebase?.role).toBe("<< move >>");
    expect(b.rebase?.role).toBe("");
    expect(a.displayId).toBe("krrktkyu");
  });
  test("measures complete wrapped target captions above Onto/After and below Before", () => {
    for (const width of [42, 80, 120])
      for (const placement of ["onto", "after", "before"] as const) {
        const context = { ...rebase, placement };
        const p = projectResponsiveLogRow({ row: target, presentation, width, rebase: context });
        expect(p.rebase).toBeDefined();
        const before = p.rebase!.annotationBefore,
          after = p.rebase!.annotationAfter;
        const lines = [...before, ...after].map((line) => line.map((run) => run.text).join(""));
        expect(lines.join(" ")).toContain(
          `<< ${placement} >> rebase revisions krrktkyu ${placement} vzvpuxkp`,
        );
        expect(placement === "before" ? after.length : before.length).toBeGreaterThan(0);
        expect(placement === "before" ? before : after).toHaveLength(0);
        for (const line of lines) expect(measureTextWidth(line)).toBeLessThanOrEqual(p.textWidth);
        expect(commitEntryHeight(target, false, { width, presentation, rebase: context })).toBe(
          p.commitHeight,
        );
        expect(p.commitHeight).toBe(p.textRowCount + before.length + after.length);
      }
  });
  test("draws an ordinary native row in two lines, and keeps real connectors and cutoffs", () => {
    const ordinary = projectResponsiveLogRow({ row: source, presentation, width: 80, rebase });
    expect(ordinary.textRowCount).toBe(2);
    const joined = {
      ...source,
      commit: {
        ...commit,
        nativeGraph: {
          body: ["│ ○  ", "│ │  ", "├─╯  "] as [string, string, string],
          after: ["│  ", "~"],
        },
      },
    };
    const p = projectResponsiveLogRow({ row: joined, presentation, width: 80, rebase });
    expect(p.textRowCount).toBe(3);
    expect(p.convergence).toContain("╯");
    expect(p.nativeAfter).toEqual(["│  ", "~"]);
    expect(p.commitHeight).toBe(5);
  });
  test("preserves preferences, wide cells, day geometry and immutable inputs", () => {
    const input = {
      ...source,
      commit: {
        ...commit,
        displayId: "日本語a1",
        decorations: [{ kind: "ref" as const, label: "hidden-workspace", workspaceName: "hidden" }],
      },
    };
    for (const width of [42, 80, 120])
      for (const graph of [false, true]) {
        const prefs = { ...presentation, graph, author: false, date: false, workspaceNames: false };
        const p = projectResponsiveLogRow({ row: input, presentation: prefs, width, rebase });
        expect(p.metadata).toBe("");
        expect(p.refLine).toBe("");
        const g = planLogViewportGeometry({
          rows: [target, input, child],
          selected: 1,
          requestedTop: 0,
          bodyHeight: 18,
          groupByDay: !graph,
          width,
          presentation: prefs,
          rebase,
        });
        expect(g.entries.some((e) => e.index === 1)).toBe(true);
        expect(g.usedHeight).toBeLessThanOrEqual(18);
      }
    expect(input.commit.revisionId).toBe("source-full");
    expect(input.commit.decorations).toHaveLength(1);
  });
});

for (const width of [80, 120])
  for (const mode of ["timeline", "default", "native"] as const)
    test(`Rebase honors selected ${mode} row geometry at ${width} columns in destination`, () => {
      const prefs = { ...presentation, graph: mode !== "timeline" };
      const native = mode === "native";
      for (const row of [source, target, child]) {
        // A bookmark makes the header comparison cover line-1 bookmarks too.
        const withBookmark = {
          ...row,
          commit: {
            ...row.commit,
            decorations: [{ kind: "local-branch" as const, label: "feature/parser" }],
          },
        };
        const input = native
          ? withBookmark
          : { ...withBookmark, commit: { ...withBookmark.commit, nativeGraph: undefined } };
        const ordinary = projectResponsiveLogRow({ row: input, presentation: prefs, width });
        const active = projectResponsiveLogRow({
          row: input,
          presentation: prefs,
          width,
          rebase,
        });
        const { rebase: decoration, commitHeight, ...body } = active;
        const { commitHeight: ordinaryHeight, ...ordinaryBody } = ordinary;
        if (native) {
          // The JJ view draws the same metadata header with or without Rebase; only the label differs.
          const { metadataHeader: activeHeader, ...activeShared } = body;
          const { metadataHeader: ordinaryHeader, ...ordinaryShared } = ordinaryBody;
          expect(activeShared).toEqual(ordinaryShared);
          expect(activeHeader).toBeDefined();
          expect(ordinaryHeader).toBeDefined();
          expect(active.leftWidth).toBe(active.textWidth);
          expect(measureTextWidth(active.title)).toBeLessThanOrEqual(active.leftWidth);
          expect(activeHeader!.identityWidth).toBeLessThanOrEqual(active.textWidth);
          // Only the moved source gains a label; every other row's header is the ordinary one.
          expect(ordinaryHeader!.roleText).toBe("");
          if (row === source) {
            expect(activeHeader!.roleText).toBe("<< move >> ");
            expect(activeHeader!.summary !== "").toBe(ordinaryHeader!.summary !== "");
            expect(activeHeader!.spillSummary).toBe(ordinaryHeader!.spillSummary);
            if (activeHeader!.summary !== ordinaryHeader!.summary)
              expect(activeHeader!.author + activeHeader!.relativeTime).toBe("");
            expect(ordinaryHeader!.summary).not.toBe("");
          } else {
            expect(activeHeader).toEqual(ordinaryHeader);
          }
        } else {
          // Only the moved source gains `<< move >>` before its subject, which gives up those
          // cells; the columns, ID and every other row stay ordinary.
          const { label, titleWidth, title, ...shared } = body;
          const {
            label: ordinaryLabel,
            titleWidth: ordinaryTitleWidth,
            title: ordinaryTitle,
            ...ordinaryShared
          } = ordinaryBody;
          expect(shared).toEqual(ordinaryShared);
          expect(ordinaryLabel).toBe("");
          if (row === source) {
            expect(label).toBe("<< move >>");
            expect(titleWidth).toBe(ordinaryTitleWidth - "<< move >> ".length);
            expect(measureTextWidth(title)).toBeLessThanOrEqual(titleWidth);
          } else {
            expect([label, titleWidth, title]).toEqual([
              ordinaryLabel,
              ordinaryTitleWidth,
              ordinaryTitle,
            ]);
          }
          expect(active.metadataHeader).toBeUndefined();
        }
        expect(commitHeight).toBe(
          ordinaryHeight + decoration!.annotationBefore.length + decoration!.annotationAfter.length,
        );
        if (row !== target) expect(commitHeight).toBe(ordinaryHeight);
      }
    });

describe("Rebase caption runs", () => {
  const idRuns = (lines: ReturnType<typeof planRebaseCaption>) => {
    // Rejoin an ID a narrow width split across lines; words always sit between two IDs.
    const ids: string[] = [];
    let open = false;
    for (const line of lines)
      line.forEach((run, index) => {
        if (run.role !== "id") {
          open = false;
          return;
        }
        if (open && index === 0) ids[ids.length - 1] += run.text;
        else ids.push(run.text);
        open = index === line.length - 1;
      });
    return ids;
  };
  test("color only the IDs, on exactly wrapText's lines at every width", () => {
    for (const width of [1, 8, 20, 33, 42, 80, 120])
      for (const placement of ["onto", "after", "before"] as const) {
        const context = { sourceLabels: ["krrktkyu"], destinationLabel: "vzvpuxkp", placement };
        const lines = planRebaseCaption(context, width);
        const text = `<< ${placement} >> rebase revisions krrktkyu ${placement} vzvpuxkp`;
        expect(lines.map((line) => line.map((run) => run.text).join(""))).toEqual(
          wrapText(text, width),
        );
        expect(idRuns(lines), `${placement} at ${width}`).toEqual(["krrktkyu", "vzvpuxkp"]);
        for (const line of lines) {
          for (const run of line) if (run.role === "id") expect(run.text).toMatch(/^[a-z]+$/u);
          if (width >= 8)
            expect(measureTextWidth(line.map((run) => run.text).join(""))).toBeLessThanOrEqual(
              width,
            );
        }
        const words = lines.flatMap((line) => line.filter((run) => run.role === "text"));
        expect(words.map((run) => run.text).join(" ")).not.toMatch(/krrktkyu|vzvpuxkp/u);
      }
  });
  test("name up to three sources, and count more", () => {
    const plan = (sourceLabels: string[], withDescendants = false) =>
      planRebaseCaption(
        { sourceLabels, withDescendants, destinationLabel: "xxxx", placement: "after" },
        120,
      )
        .map((line) => line.map((run) => run.text).join(""))
        .join("");
    expect(plan(["aaaa", "bbbb", "cccc"])).toBe(
      "<< after >> rebase revisions aaaa bbbb cccc after xxxx",
    );
    expect(plan(["aaaa", "bbbb", "cccc", "dddd"])).toBe(
      "<< after >> rebase 4 revisions after xxxx",
    );
    expect(plan(["aaaa"], true)).toBe(
      "<< after >> rebase revisions aaaa with descendants after xxxx",
    );
    expect(plan(["aaaa", "bbbb", "cccc", "dddd"], true)).toBe(
      "<< after >> rebase 4 revisions with descendants after xxxx",
    );
  });
  test("mark both IDs when the source is the destination, and IDs that spell caption words", () => {
    const same = planRebaseCaption(
      { sourceLabels: ["krrktkyu"], destinationLabel: "krrktkyu", placement: "onto" },
      80,
    );
    expect(same).toEqual([
      [
        { text: "<< onto >> rebase revisions ", role: "text" },
        { text: "krrktkyu", role: "id" },
        { text: " onto ", role: "text" },
        { text: "krrktkyu", role: "id" },
      ],
    ]);
    const spelled = planRebaseCaption(
      { sourceLabels: ["onto"], destinationLabel: "rebase", placement: "onto" },
      80,
    );
    expect(spelled[0]!.filter((run) => run.role === "id").map((run) => run.text)).toEqual([
      "onto",
      "rebase",
    ]);
    expect(spelled[0]![0]).toEqual({ text: "<< onto >> rebase revisions ", role: "text" });
  });
  test("mark only the source without a destination, and IDs on whitespace-collapsed text", () => {
    expect(
      planRebaseCaption({ sourceLabels: ["krrktkyu"], placement: "after" }, 80)[0]!.filter(
        (run) => run.role === "id",
      ),
    ).toEqual([{ text: "krrktkyu", role: "id" }]);
    const spaced = planRebaseCaption(
      { sourceLabels: ["  ab   cd "], destinationLabel: "e\tf", placement: "onto" },
      80,
    );
    expect(spaced.map((line) => line.map((run) => run.text).join(""))).toEqual(
      wrapText("<< onto >> rebase revisions   ab   cd  onto e\tf", 80),
    );
    expect(spaced[0]!.filter((run) => run.role === "id").map((run) => run.text)).toEqual([
      "ab cd",
      "e f",
    ]);
  });
  test("start timeline and Hunk graph source rows with << move >> and keep the ID column", () => {
    for (const graph of [false, true])
      for (const width of [40, 73, 120]) {
        const ordinaryPresentation = { ...presentation, graph };
        const row = { ...source, commit: { ...commit, nativeGraph: undefined } };
        const plain = projectResponsiveLogRow({ row, presentation: ordinaryPresentation, width });
        const moved = projectResponsiveLogRow({
          row,
          presentation: ordinaryPresentation,
          width,
          rebase,
          operationLabel: "Selected",
        });
        expect(moved.label).toBe("<< move >>");
        expect(moved.leftWidth).toBe(plain.leftWidth);
        expect(moved.rightWidth).toBe(plain.rightWidth);
        expect(moved.commitHeight).toBe(plain.commitHeight);
        expect(moved.titleWidth).toBe(Math.max(0, plain.leftWidth - "<< move >> ".length));
        expect(measureTextWidth(moved.label) + 1 + moved.titleWidth).toBeLessThanOrEqual(
          moved.leftWidth,
        );
        const bystander = projectResponsiveLogRow({
          row: { ...child, commit: { ...child.commit, nativeGraph: undefined } },
          presentation: ordinaryPresentation,
          width,
          rebase,
          operationLabel: "Selected",
        });
        expect(bystander.label).toBe("Selected");
      }
  });
  test("fit the timeline label and its trailing space inside a narrow left column", () => {
    const row = { ...source, commit: { ...commit, nativeGraph: undefined } };
    const timeline = { ...presentation, graph: false };
    for (let width = 8; width <= 40; width++) {
      const moved = projectResponsiveLogRow({ row, presentation: timeline, width, rebase });
      const used = moved.label ? measureTextWidth(moved.label) + 1 : 0;
      expect(used, `width ${width}`).toBeLessThanOrEqual(moved.leftWidth);
      expect(used + moved.titleWidth).toBeLessThanOrEqual(moved.leftWidth);
      if (moved.leftWidth >= 11) expect(moved.label).toBe("<< move >>");
    }
  });
});
