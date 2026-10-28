import { expect, test } from "bun:test";
import {
  createSummaryDraft,
  editSummaryDraft,
  projectSummaryField,
  splitSummaryDescription,
  summaryDescription,
  summaryPointerOffset,
} from "./summaryEditor";

for (const raw of [
  "",
  "summary",
  "Summary\n",
  "Summary\n\n\n",
  "\n\nBody\n",
  "\n \n\n",
  "  Summary  \n\n  Body  \n",
  "Summary\r\n\nBody\rmore\n",
  "Résumé 🪵 👨‍👩‍👧\n\nBody …\n",
  "Summary '$value' `literal` \\\t\u001b\n\nBody\u0000\n",
  "\nbody",
  "summary\r\n\r\nbody\u0000\n",
  "summary\rbody\nrest",
  "raw\u2028summary\nbody",
]) {
  test(`summary retains the exact original physical suffix ${JSON.stringify(raw)}`, () => {
    const split = splitSummaryDescription(raw);
    expect(split.summary + split.suffix).toBe(raw);
    const draft = createSummaryDraft(raw);
    const changed = editSummaryDraft(editSummaryDraft(draft, { kind: "select-all" }), {
      kind: "insert",
      text: "corrected",
    });
    expect(summaryDescription(changed)).toBe("corrected" + split.suffix);
  });
}
test("multiline paste is atomic and retains selection, caret and recovery", () => {
  let draft = editSummaryDraft(createSummaryDraft("before\r\nbody"), { kind: "clear" });
  draft = editSummaryDraft(draft, { kind: "recover" });
  for (const text of ["a\nb", "a\rb", "a\r\nb", "a\u2028b", "a\u2029b"]) {
    const next = editSummaryDraft(draft, { kind: "insert", text });
    expect({ ...next, notice: "" }).toEqual({ ...draft, notice: "" });
    expect(next.notice).toContain("first line");
  }
});
test("repeated empty Clear retains recovery and loaded separator/control text restores literally", () => {
  const raw = "x\u2028\u0000y\n\nbody";
  const start = createSummaryDraft(raw);
  const clear = editSummaryDraft(start, { kind: "clear" });
  expect(editSummaryDraft(clear, { kind: "clear" }).cleared).toBe(start.text);
  const recover = editSummaryDraft(clear, { kind: "recover" });
  expect(summaryDescription(recover)).toBe(raw);
  expect(editSummaryDraft(recover, { kind: "undo" }).text).toBe("");
  expect(editSummaryDraft(editSummaryDraft(recover, { kind: "undo" }), { kind: "redo" }).text).toBe(
    start.text,
  );
});
test("grapheme selection and deletion preserve emoji and combining clusters", () => {
  let draft = createSummaryDraft("a👨‍👩‍👧‍👦é\nbody");
  draft = editSummaryDraft(draft, { kind: "backspace" });
  expect(draft.text).toBe("a👨‍👩‍👧‍👦");
  draft = editSummaryDraft(draft, { kind: "move", to: "left", extend: true });
  draft = editSummaryDraft(draft, { kind: "insert", text: "界" });
  expect(summaryDescription(draft)).toBe("a界\nbody");
});
test("safe display and pointer use raw boundaries without emitting terminal controls", () => {
  const draft = editSummaryDraft(createSummaryDraft("a\u0000界é\u2028z"), {
    kind: "move",
    to: "home",
  });
  const view = projectSummaryField(draft, 30);
  expect(view.cells.map((c) => c.text).join("")).toBe("a␀界é\\u2028z ");
  expect(summaryPointerOffset(draft, 30, 3)).toBe(3);
  const long = createSummaryDraft("a".repeat(100) + "😀");
  const scrolled = projectSummaryField(long, 10);
  expect(scrolled.firstRawOffset).toBeGreaterThan(80);
  expect(scrolled.cells.some((cell) => cell.caret)).toBe(true);
  expect(scrolled.cells.every((cell) => cell.column + cell.width <= 10)).toBe(true);
});

test("standalone zero-width text and narrow raw-control cells remain visible and addressable", () => {
  for (const raw of ["\u200d", "\u0301", "\u2028", "界"]) {
    const draft = editSummaryDraft(createSummaryDraft(raw), { kind: "move", to: "home" });
    const view = projectSummaryField(draft, 1);
    expect(view.cells).toHaveLength(1);
    expect(view.cells[0]!.caret).toBe(true);
    expect(view.cells[0]!.text).not.toBe("");
    expect(summaryPointerOffset(draft, 1, 1)).toBe(raw.length);
    expect(draft.text).toBe(raw);
  }
});
