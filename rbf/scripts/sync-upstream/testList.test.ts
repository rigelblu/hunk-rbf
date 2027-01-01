import { describe, expect, test } from "bun:test";
import { compareTests, indexTests, listTests } from "./testList";

const source = `
describe("group", () => {
  test("plain", () => { expect(1).toBe(1); });
  nativeTest("native", async () => {});
  (process.platform === "win32" ? test.skip : test)("by platform", () => {});
  test.each([1, 2])("row %d", () => {});
});
runTest(build, () => {});
`;

const names = (text: string) => listTests("a.test.ts", text).map((entry) => entry.key);

describe("listTests", () => {
  test("lists every way a file registers a test, and only those", () => {
    expect(names(source)).toEqual([
      "a.test.ts > group > plain",
      "a.test.ts > group > native",
      "a.test.ts > group > by platform",
      "a.test.ts > group > row %d",
    ]);
  });

  test("sees a skip and a changed row, and not new spacing", () => {
    const hashes = (text: string) => listTests("a.test.ts", text).map((entry) => entry.hash);
    const before = hashes(source);
    expect(hashes(source.replace('test("plain"', 'test.skip("plain"'))[0]).not.toBe(before[0]);
    expect(hashes(source.replace("[1, 2]", "[1, 3]"))[3]).not.toBe(before[3]);
    expect(hashes(source.replaceAll("  ", "      "))).toEqual(before);
  });
});

describe("compareTests", () => {
  const now = indexTests(listTests("a.test.ts", source));
  const ours = new Map([["a.test.ts > group > native", "old"]]);
  const upstream = indexTests(listTests("a.test.ts", `${source}\ntest("theirs", () => {});`));

  test("names our changed test and upstream's missing one", () => {
    const found = compareTests(now, ours, upstream, new Map());
    expect(found.map(({ side, name, hash }) => [side, name, hash === "gone"])).toEqual([
      ["ours", "native", false],
      ["upstream", "theirs", true],
    ]);
  });

  test("keeps a settled test settled until it changes again", () => {
    const settled = new Map(
      compareTests(now, ours, upstream, new Map()).map((entry) => [entry.key, entry.hash]),
    );
    expect(compareTests(now, ours, upstream, settled)).toEqual([]);
    now.set("a.test.ts > group > native", { key: "", name: "native", hash: "newer" });
    expect(compareTests(now, ours, upstream, settled).map((entry) => entry.name)).toEqual([
      "native",
    ]);
  });
});
