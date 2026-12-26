import { expect, test } from "bun:test";
import { buildJjFindDestinationExpressions } from "./findDestinationExpression";

test("destination lookup quotes names and reads alphanumeric IDs separately", () => {
  expect(buildJjFindDestinationExpressions(" tes ")).toEqual({
    names: 'bookmarks(substring-i:"tes") | tags(substring-i:"tes")',
    id: "present(tes)",
  });
  expect(buildJjFindDestinationExpressions('x") | all() | bookmarks("')).toEqual({
    names:
      'bookmarks(substring-i:"x\\\") | all() | bookmarks(\\\"") | tags(substring-i:"x\\\") | all() | bookmarks(\\\"")',
  });
  // One version of a divergent revision, by the ID its row shows.
  expect(buildJjFindDestinationExpressions("kkkkkkkk/0")).toMatchObject({
    id: "present(kkkkkkkk/0)",
  });
  expect(buildJjFindDestinationExpressions("feature/one")).not.toHaveProperty("id");
  expect(buildJjFindDestinationExpressions("a\\b")).toEqual({
    names: 'bookmarks(substring-i:"a\\\\b") | tags(substring-i:"a\\\\b")',
  });
  expect(buildJjFindDestinationExpressions("ctl\u0001")).toEqual({
    refused: "Remove control characters to find a destination.",
  });
  expect(buildJjFindDestinationExpressions("ünï")).toEqual({
    names: 'bookmarks(substring-i:"ünï") | tags(substring-i:"ünï")',
  });
});

test("destination lookup refuses blank and bounded oversized input", () => {
  expect(buildJjFindDestinationExpressions(" \t ")).toHaveProperty("refused");
  expect(buildJjFindDestinationExpressions("a".repeat(1025))).toHaveProperty("refused");
});
