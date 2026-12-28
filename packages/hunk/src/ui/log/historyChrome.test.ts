import { describe, expect, test } from "bun:test";
import { planHistoryChrome } from "./historyChrome";
import type { HistoryQueryView } from "./historyQueryView";

const NO_QUERY: HistoryQueryView = { top: [], bottom: [], replacesScopeLine: false };
const QUERY: HistoryQueryView = {
  top: [
    { kind: "revset", text: "Revset: @" },
    { kind: "mode", text: "Custom revset · Limit: none" },
    { kind: "blank" },
  ],
  bottom: ["Custom revset: range review unavailable."],
  replacesScopeLine: true,
};

describe("planHistoryChrome", () => {
  test("counts exactly the rows it draws, in every mix", () => {
    for (const menuBar of [true, false])
      for (const minimal of [true, false])
        for (const query of [NO_QUERY, QUERY])
          for (const contextRows of [0, 1, 2]) {
            const plan = planHistoryChrome({ menuBar, minimal, query, contextRows });
            const drawn =
              (plan.hasMenuRow ? 1 : 0) +
              plan.top.length +
              contextRows +
              (plan.hasSpacer ? 1 : 0) +
              query.bottom.length;
            // The body height always reserves a menu row and a spacer.
            expect(plan.headerRows + 2, JSON.stringify([menuBar, minimal, contextRows])).toBe(
              drawn,
            );
          }
  });

  test("minimal draws one row above the list, with or without a context line", () => {
    for (const menuBar of [true, false])
      for (const contextRows of [0, 1]) {
        const plan = planHistoryChrome({ menuBar, minimal: true, query: NO_QUERY, contextRows });
        expect(plan.hasMenuRow).toBe(false);
        expect((plan.hasSpacer ? 1 : 0) + contextRows).toBe(1);
      }
  });

  test("the full view reuses the query's blank row for a context line", () => {
    const rows = (contextRows: number) =>
      planHistoryChrome({ menuBar: true, minimal: false, query: QUERY, contextRows }).headerRows;
    expect(rows(1)).toBe(rows(0));
  });
});
