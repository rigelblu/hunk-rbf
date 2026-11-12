import { expect, test } from "bun:test";
import {
  commitCopyLabel,
  fitRebaseCopyNoticeSuffix,
  historyCopyNotice,
  historyCopyOutcome,
  rebaseCopyNoticeSuffix,
} from "./historyCopyNotice";
import { planHistoryPage } from "../../core/history/lanePlanner";
import { projectResponsiveLogRow } from "./responsiveLayout";

test("copy words name the shown ID in the footer and on the Rebase line", () => {
  const copied = historyCopyOutcome(true, "kxqnzwvp");
  expect(historyCopyNotice(copied)).toBe("Copied kxqnzwvp");
  expect(rebaseCopyNoticeSuffix(copied)).toBe(" · Copied kxqnzwvp");
  const unavailable = historyCopyOutcome(false, "kxqnzwvp");
  expect(historyCopyNotice(unavailable)).toBe("Clipboard is unavailable in this terminal.");
  expect(rebaseCopyNoticeSuffix(unavailable)).toBe(" · Can't copy: no clipboard");
});

test("copy words never carry terminal control characters from the shown ID", () => {
  const outcome = historyCopyOutcome(true, "kx\x1b[31mqn\x07");
  expect(outcome.kind).toBe("copied");
  expect(rebaseCopyNoticeSuffix(outcome)).toStartWith(" · Copied kx");
  expect(rebaseCopyNoticeSuffix(outcome)).not.toMatch(/[\x00-\x1f\x7f]/u);
  expect(historyCopyNotice(outcome)).not.toMatch(/[\x00-\x1f\x7f]/u);
});

test("copy words name a tabbed ID the way its row paints it", () => {
  const row = planHistoryPage([
    {
      revisionId: "a".repeat(40),
      displayId: "kx\tqn",
      parentRevisionIds: [],
      subject: "Tabbed ID",
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations: [],
    },
  ]).rows[0]!;
  const painted = projectResponsiveLogRow({
    row,
    presentation: { graph: false, unicode: true, author: true, date: true, decorations: true },
    width: 80,
  }).displayId;
  const outcome = historyCopyOutcome(true, "kx\tqn");
  expect(outcome).toEqual({ kind: "copied", shownId: painted });
  expect(rebaseCopyNoticeSuffix(outcome)).toBe(" · Copied kx qn");
  expect(historyCopyNotice(outcome)).toBe("Copied kx qn");
});

test("the Rebase suffix shows only whole after the whole base", () => {
  const base = "Rebase · 1 source · Scope: Revisions";
  const suffix = " · Copied kxqnzwvp";
  expect(fitRebaseCopyNoticeSuffix(base, suffix, base.length + suffix.length)).toBe(suffix);
  expect(fitRebaseCopyNoticeSuffix(base, suffix, base.length + suffix.length - 1)).toBe("");
  expect(fitRebaseCopyNoticeSuffix(base, "", 200)).toBe("");
});

test("a commit copy names the commit by its short ID", () => {
  const label = commitCopyLabel("98f668cfb9eca00aa5456f6e286f1a7a18a8ae4e");
  expect(label).toBe("commit 98f668cf");
  expect(historyCopyNotice(historyCopyOutcome(true, label))).toBe("Copied commit 98f668cf");
  expect(rebaseCopyNoticeSuffix(historyCopyOutcome(true, label))).toBe(" · Copied commit 98f668cf");
});
