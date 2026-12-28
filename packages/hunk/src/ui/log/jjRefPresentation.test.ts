import { describe, expect, test } from "bun:test";
import { planHistoryPage } from "../../core/history/lanePlanner";
import type { ExtensionVcsHistoryDecoration } from "hunkdiff/extension";
import { measureTextWidth } from "../lib/text";
import {
  fitJjSummary,
  formatJjRefRun,
  jjSummaryText,
  minimumJjSummaryWidth,
} from "./jjRefPresentation";

/** Build one history row carrying the given decorations. */
function createTestRow(decorations: ExtensionVcsHistoryDecoration[]) {
  return planHistoryPage([
    {
      revisionId: "a".repeat(40),
      displayId: "kkkkkkkk",
      parentRevisionIds: [],
      subject: "Subject",
      authorName: "Ada",
      authoredAt: new Date(2026, 8, 5, 12).toISOString(),
      decorations,
    },
  ]).rows[0]!;
}

const head: ExtensionVcsHistoryDecoration = { kind: "head", label: "@" };
const local = (label: string): ExtensionVcsHistoryDecoration => ({ kind: "local-branch", label });
const remote = (label: string): ExtensionVcsHistoryDecoration => ({ kind: "remote-branch", label });
const tag = (label: string): ExtensionVcsHistoryDecoration => ({ kind: "tag", label });
const workspace: ExtensionVcsHistoryDecoration = {
  kind: "ref",
  label: "@default",
  workspaceName: "default",
};

describe("jj ref run formatting", () => {
  test("speaks jj's vocabulary: bare labels, one space apart, no tag prefix", () => {
    const row = createTestRow([head, local("feat-synced"), tag("v0.9"), workspace]);
    expect(formatJjRefRun(row)).toEqual({ head: "(@)", run: "feat-synced v0.9" });
    expect(formatJjRefRun(row).run).not.toMatch(/[(),]|tag: /u);
  });

  test("keeps the provider's order and every mark, quote and remote suffix", () => {
    const row = createTestRow([
      local("feat-conflict??"),
      local('"a@b"'),
      local("feat-ahead*"),
      remote("race@origin??"),
      tag("v0.1*"),
      tag("v0.1@origin"),
    ]);
    expect(formatJjRefRun(row)).toEqual({
      head: "",
      run: 'feat-conflict?? "a@b" feat-ahead* race@origin?? v0.1* v0.1@origin',
    });
  });

  test("sanitizes labels the way the other views do", () => {
    const row = createTestRow([local("a\tb"), local("c\u001b[2Jd"), local("")]);
    const { run } = formatJjRefRun(row);
    expect(run).not.toContain("\t");
    expect(run).not.toContain("\u001b");
    expect(run.split(" ")).toHaveLength(3);
  });

  test("a row with no bookmark, tag or head has an empty summary", () => {
    expect(formatJjRefRun(createTestRow([workspace]))).toEqual({ head: "", run: "" });
    expect(formatJjRefRun(createTestRow([]))).toEqual({ head: "", run: "" });
  });

  test("joins the head and the run with one space", () => {
    expect(jjSummaryText({ head: "(@)", run: "on-wc*" })).toBe("(@) on-wc*");
    expect(jjSummaryText({ head: "(@)", run: "" })).toBe("(@)");
    expect(jjSummaryText({ head: "", run: "main" })).toBe("main");
  });
});

describe("jj summary fitting", () => {
  const conflictOrigin = createTestRow([local("feat-conflict??"), remote("feat-conflict@origin")]);
  const conflictGit = createTestRow([local("feat-conflict??"), remote("feat-conflict@git")]);
  const onWorkingCopy = createTestRow([head, local("on-wc*")]);
  const headOnly = createTestRow([head]);

  test("cuts a run without a head at the last whole cell", () => {
    expect(fitJjSummary(formatJjRefRun(conflictOrigin), 34)).toEqual({
      head: "",
      run: "feat-conflict?? feat-conflict@ori…",
    });
    expect(fitJjSummary(formatJjRefRun(conflictGit), 32)).toEqual({
      head: "",
      run: "feat-conflict?? feat-conflict@g…",
    });
    expect(fitJjSummary(formatJjRefRun(conflictOrigin), 1)).toEqual({ head: "", run: "…" });
  });

  test("keeps the head whole while any run text shows", () => {
    expect(fitJjSummary(formatJjRefRun(onWorkingCopy), 100)).toEqual({
      head: "(@)",
      run: "on-wc*",
    });
    expect(fitJjSummary(formatJjRefRun(onWorkingCopy), 10)).toEqual({ head: "(@)", run: "on-wc*" });
    expect(fitJjSummary(formatJjRefRun(onWorkingCopy), 9)).toEqual({ head: "(@)", run: "on-w…" });
    expect(fitJjSummary(formatJjRefRun(onWorkingCopy), 5)).toEqual({ head: "(@)", run: "…" });
    expect(fitJjSummary(formatJjRefRun(onWorkingCopy), 4)).toEqual({ head: "", run: "…" });
    expect(fitJjSummary(formatJjRefRun(onWorkingCopy), 1)).toEqual({ head: "", run: "…" });
  });

  test("cuts a head-only row to one ellipsis and empties at zero cells", () => {
    expect(fitJjSummary(formatJjRefRun(headOnly), 3)).toEqual({ head: "(@)", run: "" });
    expect(fitJjSummary(formatJjRefRun(headOnly), 1)).toEqual({ head: "…", run: "" });
    for (const row of [onWorkingCopy, headOnly, conflictOrigin]) {
      expect(fitJjSummary(formatJjRefRun(row), 0)).toEqual({ head: "", run: "" });
    }
  });

  test("never paints wider than its room, and never cuts the head to `(…`", () => {
    for (let width = 0; width <= 100; width += 1) {
      for (const row of [onWorkingCopy, headOnly, conflictOrigin]) {
        const fitted = fitJjSummary(formatJjRefRun(row), width);
        expect(measureTextWidth(jjSummaryText(fitted)), `${width}`).toBeLessThanOrEqual(width);
        expect(["(@)", "…", ""], `${width}`).toContain(fitted.head);
      }
    }
    expect(fitJjSummary(formatJjRefRun(headOnly), 2)).toEqual({ head: "…", run: "" });
  });

  test("reports the smallest width that keeps the head", () => {
    expect(minimumJjSummaryWidth({ head: "(@)", run: "main" })).toBe(5);
    expect(minimumJjSummaryWidth({ head: "(@)", run: "" })).toBe(3);
    expect(minimumJjSummaryWidth({ head: "", run: "main" })).toBe(4);
    expect(minimumJjSummaryWidth({ head: "", run: "" })).toBe(0);
  });
});
