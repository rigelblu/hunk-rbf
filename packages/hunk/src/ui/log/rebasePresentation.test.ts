import { describe, expect, test } from "bun:test";
import { planHistoryPage } from "../../core/history/lanePlanner";
import type { HistoryCommit } from "../../core/history/types";
import { measureTextWidth } from "../lib/text";
import { projectResponsiveLogRow } from "./responsiveLayout";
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
        const text = [...before, ...after].join(" ");
        expect(text).toContain(
          `<< ${placement} >> rebase revisions krrktkyu ${placement} vzvpuxkp`,
        );
        expect(placement === "before" ? after.length : before.length).toBeGreaterThan(0);
        expect(placement === "before" ? before : after).toHaveLength(0);
        for (const line of [...before, ...after])
          expect(measureTextWidth(line)).toBeLessThanOrEqual(p.textWidth);
        expect(commitEntryHeight(target, false, { width, presentation, rebase: context })).toBe(
          p.commitHeight,
        );
        expect(p.commitHeight).toBe(p.textRowCount + before.length + after.length);
      }
  });
  test("retains ordinary native continuation rows, real connectors and cutoffs", () => {
    const compact = projectResponsiveLogRow({ row: source, presentation, width: 80, rebase });
    expect(compact.textRowCount).toBe(3);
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
    for (const selectingSources of [true, false])
      test(`Rebase honors selected ${mode} row geometry at ${width} columns in ${selectingSources ? "sources" : "destination"}`, () => {
        const prefs = { ...presentation, graph: mode !== "timeline" };
        const native = mode === "native";
        for (const row of [source, target, child]) {
          const input = native
            ? row
            : { ...row, commit: { ...row.commit, nativeGraph: undefined } };
          const ordinary = projectResponsiveLogRow({ row: input, presentation: prefs, width });
          const active = projectResponsiveLogRow({
            row: input,
            presentation: prefs,
            width,
            rebase: { ...rebase, selectingSources },
          });
          const { rebase: decoration, commitHeight, ...body } = active;
          const { commitHeight: ordinaryHeight, ...ordinaryBody } = ordinary;
          if (native) {
            const { leftWidth: activeWidth, title: activeTitle, ...activeShared } = body;
            const {
              leftWidth: ordinaryWidth,
              title: ordinaryTitle,
              ...ordinaryShared
            } = ordinaryBody;
            expect(activeShared).toEqual(ordinaryShared);
            expect(activeWidth).toBe(active.textWidth);
            expect(activeWidth).toBeGreaterThanOrEqual(ordinaryWidth);
            expect(measureTextWidth(activeTitle)).toBeLessThanOrEqual(activeWidth);
            expect(measureTextWidth(ordinaryTitle)).toBeLessThanOrEqual(ordinaryWidth);
            expect(decoration!.nativeHeader).toBeDefined();
            expect(decoration!.nativeHeader!.identityWidth).toBeLessThanOrEqual(active.textWidth);
            expect(decoration!.nativeHeader!.copyStart).toBeLessThan(active.textWidth);
          } else {
            expect(body).toEqual(ordinaryBody);
            expect(decoration!.nativeHeader).toBeUndefined();
          }
          expect(commitHeight).toBe(
            ordinaryHeight +
              decoration!.annotationBefore.length +
              decoration!.annotationAfter.length,
          );
          if (selectingSources || row !== target) expect(commitHeight).toBe(ordinaryHeight);
        }
      });
