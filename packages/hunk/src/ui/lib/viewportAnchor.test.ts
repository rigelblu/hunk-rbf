import { describe, expect, test } from "bun:test";
import { resolveTheme } from "../themes";
import { buildFileSectionLayouts, buildInStreamFileHeaderHeights } from "./fileSectionLayout";
import { measureDiffSectionGeometry } from "../diff/diffSectionGeometry";
import {
  alignLines,
  awaitsFileView,
  findViewportRowAnchor,
  resolveContentReloadScrollTop,
  resolveViewportRowAnchorTop,
  type ReviewStreamFrame,
} from "./viewportAnchor";
import { createTestDiffFile, lines } from "../../../../../test/helpers/diff-helpers";

describe("viewport row anchors", () => {
  const theme = resolveTheme("github-dark-default", null);

  function createChangedFile() {
    return createTestDiffFile({
      after: lines("const alpha = 2;"),
      before: lines("const alpha = 1;"),
      id: "viewport-anchor",
      path: "viewport-anchor.ts",
    });
  }

  test("honors a preferred stable key when a split change row can map to multiple unified rows", () => {
    const file = createChangedFile();
    const headerHeights = buildInStreamFileHeaderHeights([file]);
    const splitGeometry = measureDiffSectionGeometry(
      file,
      "split",
      false,
      theme,
      [],
      120,
      true,
      false,
    );
    const unifiedGeometry = measureDiffSectionGeometry(
      file,
      "unified",
      false,
      theme,
      [],
      120,
      true,
      false,
    );
    const splitChangeTop = splitGeometry.rowBounds.find((row) => row.key.includes(":change:"))?.top;
    const unifiedDeletionTop = unifiedGeometry.rowBounds.find((row) =>
      row.key.includes(":deletion:"),
    )?.top;
    const unifiedAdditionTop = unifiedGeometry.rowBounds.find((row) =>
      row.key.includes(":addition:"),
    )?.top;

    expect(splitChangeTop).toBeDefined();
    expect(unifiedDeletionTop).toBeDefined();
    expect(unifiedAdditionTop).toBeDefined();

    const deletionAnchor = findViewportRowAnchor(
      [file],
      [unifiedGeometry],
      unifiedDeletionTop!,
      headerHeights,
    );
    const additionAnchor = findViewportRowAnchor(
      [file],
      [unifiedGeometry],
      unifiedAdditionTop!,
      headerHeights,
    );

    const splitAsDeletion = findViewportRowAnchor(
      [file],
      [splitGeometry],
      splitChangeTop!,
      headerHeights,
      deletionAnchor?.stableKey,
    );
    const splitAsAddition = findViewportRowAnchor(
      [file],
      [splitGeometry],
      splitChangeTop!,
      headerHeights,
      additionAnchor?.stableKey,
    );

    expect(splitAsDeletion?.stableKey).toBe(deletionAnchor?.stableKey);
    expect(splitAsAddition?.stableKey).toBe(additionAnchor?.stableKey);
  });

  test("round-trips a unified deletion row through split view without changing the viewport anchor", () => {
    const file = createChangedFile();
    const headerHeights = buildInStreamFileHeaderHeights([file]);
    const splitGeometry = measureDiffSectionGeometry(
      file,
      "split",
      false,
      theme,
      [],
      120,
      true,
      false,
    );
    const unifiedGeometry = measureDiffSectionGeometry(
      file,
      "unified",
      false,
      theme,
      [],
      120,
      true,
      false,
    );
    const unifiedDeletionTop = unifiedGeometry.rowBounds.find((row) =>
      row.key.includes(":deletion:"),
    )?.top;

    expect(unifiedDeletionTop).toBeDefined();

    const unifiedDeletionAnchor = findViewportRowAnchor(
      [file],
      [unifiedGeometry],
      unifiedDeletionTop!,
      headerHeights,
    );

    expect(unifiedDeletionAnchor).not.toBeNull();

    const splitTop = resolveViewportRowAnchorTop(
      [file],
      [splitGeometry],
      unifiedDeletionAnchor!,
      headerHeights,
    );
    const splitAnchor = findViewportRowAnchor(
      [file],
      [splitGeometry],
      splitTop,
      headerHeights,
      unifiedDeletionAnchor?.stableKey,
    );
    const roundTripTop = resolveViewportRowAnchorTop(
      [file],
      [unifiedGeometry],
      splitAnchor!,
      headerHeights,
    );

    expect(roundTripTop).toBe(unifiedDeletionTop!);
  });
});

describe("content reload", () => {
  const theme = resolveTheme("github-dark-default", null);
  const body = (count: number, changed: Record<number, string> = {}) =>
    Array.from({ length: count }, (_, index) => changed[index + 1] ?? `line ${index + 1}`);

  /** Measure a stream of files, each given as its lines before and after, in review order. */
  function createTestFrame(
    files: Array<[path: string, before: string[], after: string[]]>,
    layout: "split" | "unified" = "split",
  ): ReviewStreamFrame {
    const diffs = files.map(([path, before, after], index) =>
      createTestDiffFile({
        id: `review:${index}:${path}`,
        path,
        before: lines(...before),
        after: lines(...after),
        context: 3,
      }),
    );
    return {
      files: diffs,
      sectionGeometry: diffs.map((file) =>
        measureDiffSectionGeometry(file, layout, true, theme, [], 120, true, false),
      ),
      headerHeights: buildInStreamFileHeaderHeights(diffs),
    };
  }

  /** The scroll position that puts one new-side line of a file at the top. */
  function topOf(frame: ReviewStreamFrame, path: string, line: number) {
    const index = frame.files.findIndex((file) => file.path === path);
    const row = frame.sectionGeometry[index]!.rowBounds.find((bounds) =>
      bounds.stableKeys.some((key) => new RegExp(`^line:\\d+:new:${line}$`).test(key)),
    );
    if (!row) throw new Error(`${path} shows no line ${line}`);
    return bodyTopOf(frame, path) + row.top;
  }

  const bodyTopOf = (frame: ReviewStreamFrame, path: string) => {
    const index = frame.files.findIndex((file) => file.path === path);
    return buildFileSectionLayouts(
      frame.files,
      frame.sectionGeometry.map((geometry) => geometry.bodyHeight),
      frame.headerHeights,
    )[index]!.bodyTop;
  };

  const upload: [string, string[], string[]] = [
    "upload.ts",
    body(12),
    body(12, { 3: "three", 9: "nine" }),
  ];

  for (const layout of ["split", "unified"] as const) {
    test(`${layout}: keeps the top line when an earlier file grows or a new file comes before it`, () => {
      const before = createTestFrame(
        [["retry.ts", body(6), body(6, { 2: "two" })], upload],
        layout,
      );
      const grown = createTestFrame(
        [
          ["agent.ts", [], body(20)],
          ["retry.ts", body(6), [...body(6, { 2: "two" }), ...body(10)]],
          upload,
        ],
        layout,
      );
      expect(before.files[1]!.id).not.toBe(grown.files[2]!.id);
      for (const line of [3, 5, 9])
        expect(
          resolveContentReloadScrollTop(before, grown, topOf(before, "upload.ts", line)),
          `line ${line}`,
        ).toBe(topOf(grown, "upload.ts", line));
    });

    test(`${layout}: keeps the top line when lines come and go above it in its own file`, () => {
      const before = createTestFrame([upload], layout);
      const [path, old, current] = upload;
      const inserted = ["}", "}", ...current];
      const grown = createTestFrame([[path, old, inserted]], layout);
      expect(resolveContentReloadScrollTop(before, grown, topOf(before, path, 9))).toBe(
        topOf(grown, path, 11),
      );
      expect(resolveContentReloadScrollTop(grown, before, topOf(grown, path, 11))).toBe(
        topOf(before, path, 9),
      );
    });

    test(`${layout}: a removed top line gives way to the next one left, not to its twin elsewhere`, () => {
      const old = [...body(30)];
      const twin = [...body(30, { 4: "}", 28: "}" })];
      const before = createTestFrame([["a.ts", old, twin]], layout);
      const without = twin.filter((_, index) => index !== 3);
      const after = createTestFrame([["a.ts", old, without]], layout);
      expect(resolveContentReloadScrollTop(before, after, topOf(before, "a.ts", 4))).toBe(
        topOf(after, "a.ts", 4),
      );
      expect(without[3]).toBe("line 5");
    });
  }

  test("keeps the rows above the first line, and a file's header, where they were", () => {
    const before = createTestFrame([["retry.ts", body(6), body(6, { 2: "two" })], upload]);
    const after = createTestFrame([["retry.ts", body(6), [...body(6), ...body(10)]], upload]);
    const top = bodyTopOf(before, "upload.ts");
    // The hunk header stands above line 1.
    expect(topOf(before, "upload.ts", 1)).toBe(top + 1);
    for (const offset of [0, -1, -2])
      expect(resolveContentReloadScrollTop(before, after, top + offset), `${offset}`).toBe(
        bodyTopOf(after, "upload.ts") + offset,
      );
  });

  test("shows the next file when the one at the top is gone or renamed, and else the last one", () => {
    const files: Array<[string, string[], string[]]> = [
      ["a.ts", body(6), body(6, { 2: "two" })],
      ["b.ts", body(6), body(6, { 2: "two" })],
      ["c.ts", body(6), body(6, { 2: "two" })],
    ];
    const before = createTestFrame(files);
    const header = (frame: ReviewStreamFrame, path: string) =>
      bodyTopOf(frame, path) - frame.headerHeights[frame.files.findIndex((f) => f.path === path)]!;
    const top = topOf(before, "b.ts", 2);
    const withoutB = createTestFrame([files[0]!, files[2]!]);
    expect(resolveContentReloadScrollTop(before, withoutB, top)).toBe(header(withoutB, "c.ts"));
    const onlyA = createTestFrame([files[0]!]);
    expect(resolveContentReloadScrollTop(before, onlyA, top)).toBe(header(onlyA, "a.ts"));
    expect(resolveContentReloadScrollTop(before, createTestFrame([]), top)).toBe(0);
  });

  test("tells two files with one path apart", () => {
    const files: Array<[string, string[], string[]]> = [
      ["same.ts", body(6), body(6, { 2: "two" })],
      ["other.ts", body(6), body(6, { 2: "two" })],
      ["same.ts", body(6), body(6, { 5: "five" })],
    ];
    const frame = createTestFrame(files);
    for (let top = 0; top < 20; top += 1)
      expect(resolveContentReloadScrollTop(frame, frame, top), `${top}`).toBe(top);
  });

  test("keeps the distance from the file's top when no row names a line", () => {
    const [path, old, current] = upload;
    const withoutLines = (frame: ReviewStreamFrame): ReviewStreamFrame => ({
      ...frame,
      sectionGeometry: frame.sectionGeometry.map((geometry, index) =>
        frame.files[index]!.path === path
          ? {
              ...geometry,
              fileViewRows: [],
              rowBounds: geometry.rowBounds.map((row, rowIndex) => ({
                ...row,
                stableKey: `file-view:${rowIndex}`,
                stableKeys: [`file-view:${rowIndex}`],
              })),
              rowBoundsByStableKey: new Map(),
            }
          : geometry,
      ),
    });
    const before = withoutLines(
      createTestFrame([["retry.ts", body(6), body(6, { 2: "two" })], upload]),
    );
    const plain = createTestFrame([["retry.ts", body(6), [...body(6), ...body(10)]], upload]);
    const top = bodyTopOf(before, path) + 6;
    // The plain diff stands in until the view is ready again.
    for (const after of [plain, withoutLines(plain)])
      expect(resolveContentReloadScrollTop(before, after, top)).toBe(bodyTopOf(after, path) + 6);
    expect(awaitsFileView(before, plain)).toBeTrue();
    expect(awaitsFileView(before, withoutLines(plain))).toBeFalse();
    expect(awaitsFileView(plain, plain)).toBeFalse();
    expect(awaitsFileView(before, createTestFrame([["gone.ts", old, current]]))).toBeFalse();
  });
});

describe("alignLines", () => {
  const pairs = (before: string, after: string) =>
    alignLines([...before], [...after])
      .map((to, from) => (to < 0 ? "-" : `${before[from]}${to}`))
      .join(" ");

  test("follows lines past inserted, removed and changed ones", () => {
    expect(pairs("abcd", "abcd")).toBe("a0 b1 c2 d3");
    expect(pairs("abcd", "xxabcd")).toBe("a2 b3 c4 d5");
    expect(pairs("abcd", "abd")).toBe("a0 b1 - d2");
    expect(pairs("abcd", "aXcd")).toBe("a0 - c2 d3");
    expect(pairs("abcd", "")).toBe("- - - -");
    expect(pairs("", "ab")).toBe("");
  });

  test("gives a repeated line to its own neighbors", () => {
    expect(pairs("a}b}c}", "a}xx}b}c}")).toBe("a0 }1 b5 }6 c7 }8");
    // The second `}` is gone. The last one is still there, and stays the last one's.
    expect(pairs("a}b}c}", "a}bc}")).toBe("a0 }1 b2 - c3 }4");
  });

  test("doesn't follow a line to where it stands alone, against all others", () => {
    expect(pairs("abcdef", "bcdefa")).toBe("- b0 c1 d2 e3 f4");
    expect(pairs("rabcd", "abcdr")).toBe("- a0 b1 c2 d3");
  });

  test("still follows a line in a file with thousands of other changes", () => {
    const before = Array.from({ length: 20_000 }, (_, index) => `line ${index}`);
    const after = before.flatMap((text, index) =>
      index % 4 === 0 ? [`${text} changed`] : index % 9 === 0 ? [text, "new"] : [text],
    );
    const paired = alignLines(before, after);
    for (const index of [1, 4_999, 19_999]) expect(after[paired[index]!]).toBe(before[index]!);
    expect(paired[4_000]).toBe(-1);
  });
});
