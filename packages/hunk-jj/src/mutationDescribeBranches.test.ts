/** Rejects ambiguous native lineage and preserves physical siblings through Describe comparisons. */
import { expect, test } from "bun:test";
import {
  describedRevisionId,
  readDescribeBranchCorrespondence,
  readDescribeBranchReadback,
} from "./mutationDescribeBranches";
import {
  describeContentShape,
  JjDescribeContentError,
  type JjDescribeContentScope,
} from "./mutationDescribeContent";

const A = "a".repeat(40),
  B = "b".repeat(40),
  C = "c".repeat(40),
  D = "d".repeat(40);
const SNAPSHOT = "1".repeat(128),
  DESCRIBE = "2".repeat(128),
  FOREIGN = "3".repeat(128);
/** Supplies equal-content physical versions with one shared logical identity. */
function createTestBranchScope(ids: string[]): JjDescribeContentScope {
  return {
    witnesses: ids.map((revisionId) => ({
      operationId: FOREIGN,
      revisionId,
      logicalId: "z".repeat(32),
      description: "same\n\nbody\n",
      tree: "resolved-tree",
      parents: [],
      isWorkingCopy: revisionId === B,
      hasConflict: false,
      isDivergent: true,
      isImmutable: false,
      isEmpty: false,
      isRoot: false,
    })),
  };
}
/** Encodes the explicit native evolution fields proved by the local JJ feasibility probes. */
function testEdge(id: string, operation: string, predecessors: string[]) {
  return `${JSON.stringify(id)}\t${JSON.stringify(operation)}\t${JSON.stringify(predecessors)}\n`;
}

test("physical correspondence identifies the selected rewrite beside an equal-content sibling", async () => {
  const map = await readDescribeBranchCorrespondence(
    async (args) => {
      expect(args).toContain("evolog");
      expect(args).toContain("4097");
      expect(args).toContain(DESCRIBE);
      return testEdge(C, DESCRIBE, [A]) + testEdge(B, FOREIGN, [D]);
    },
    DESCRIBE,
    createTestBranchScope([A, B]),
    createTestBranchScope([C, B]),
    [DESCRIBE],
  );
  expect([...map]).toEqual([
    [C, A],
    [B, B],
  ]);
  expect(describedRevisionId(map, A)).toBe(C);
});

test("physical correspondence follows only the admitted snapshot then Describe predecessor path", async () => {
  const map = await readDescribeBranchCorrespondence(
    async () => testEdge(C, DESCRIBE, [D]) + testEdge(D, SNAPSHOT, [A]),
    DESCRIBE,
    createTestBranchScope([A, B]),
    createTestBranchScope([C, B]),
    [SNAPSHOT, DESCRIBE],
  );
  expect(map.get(C)).toBe(A);
  expect(map.get(B)).toBe(B);
});

for (const [name, text] of [
  ["a surviving sibling as predecessor", testEdge(C, DESCRIBE, [B])],
  ["an edge outside the supplied operation boundary", testEdge(C, FOREIGN, [A])],
  ["multiple predecessors", testEdge(C, DESCRIBE, [A, B])],
  ["a predecessor cycle", testEdge(C, DESCRIBE, [C])],
  ["a missing predecessor record", testEdge(C, DESCRIBE, [D])],
  [
    "coalescence into a pre-existing member",
    testEdge(C, DESCRIBE, [A]) + testEdge(B, DESCRIBE, [A]),
  ],
] as const)
  test(`physical correspondence refuses ${name}`, async () => {
    await expect(
      readDescribeBranchCorrespondence(
        async () => text,
        DESCRIBE,
        createTestBranchScope([A, B]),
        createTestBranchScope([C, B]),
        [DESCRIBE],
      ),
    ).rejects.toBeInstanceOf(JjDescribeContentError);
  });

test("physical correspondence refuses the native evolution sentinel instead of trusting a partial result", async () => {
  const text =
    testEdge(C, DESCRIBE, [A]) +
    Array.from({ length: 4096 }, (_, i) =>
      testEdge((i + 1).toString(16).padStart(40, "0"), FOREIGN, []),
    ).join("");
  await expect(
    readDescribeBranchCorrespondence(
      async () => text,
      DESCRIBE,
      createTestBranchScope([A, B]),
      createTestBranchScope([C, B]),
      [DESCRIBE],
    ),
  ).rejects.toBeInstanceOf(JjDescribeContentError);
});

test("editor masking leaves sibling descriptions and outside physical parent identities literal", () => {
  const expected = createTestBranchScope([C, B]);
  const actual = structuredClone(expected);
  const map = new Map([
    [C, A],
    [B, B],
  ]);
  actual.witnesses[0]!.description = "editor-authored replacement\n";
  expect(describeContentShape(actual, map, A)).toBe(describeContentShape(expected, map, A));
  actual.witnesses[1]!.description = "unselected sibling changed\n";
  expect(describeContentShape(actual, map, A)).not.toBe(describeContentShape(expected, map, A));
  actual.witnesses[1]!.description = expected.witnesses[1]!.description;
  expected.witnesses[0]!.parents = [
    { revisionId: D, logicalId: "parent", tree: "same parent tree" },
  ];
  actual.witnesses[0]!.parents = [
    { revisionId: "e".repeat(40), logicalId: "parent", tree: "same parent tree" },
  ];
  expect(describeContentShape(actual, map, A)).not.toBe(describeContentShape(expected, map, A));
});

test("a parent pinned to a hidden original cannot satisfy a mapped successor parent", () => {
  const expected = createTestBranchScope([C, B]);
  const actual = structuredClone(expected);
  const map = new Map([
    [C, A],
    [B, B],
  ]);
  expected.witnesses[1]!.parents = [{ revisionId: C, logicalId: "same-parent", tree: "same tree" }];
  actual.witnesses[1]!.parents = [{ revisionId: A, logicalId: "same-parent", tree: "same tree" }];
  expect(describeContentShape(actual, map, A)).not.toBe(describeContentShape(expected, map, A));
});

test("raw observation distinguishes own Describe from a foreign fork without admitting the effects", async () => {
  const read = async () => testEdge(C, DESCRIBE, [A]) + testEdge(D, FOREIGN, [A]);
  const before = createTestBranchScope([A, B]),
    after = createTestBranchScope([C, D, B]);
  expect(
    await readDescribeBranchReadback(read, DESCRIBE, before, after, [FOREIGN, DESCRIBE], {
      originalRevisionId: A,
      commandOperationId: DESCRIBE,
    }),
  ).toEqual({ correspondence: null, revisionId: C });
  await expect(
    readDescribeBranchCorrespondence(read, DESCRIBE, before, after, [FOREIGN, DESCRIBE]),
  ).rejects.toBeInstanceOf(JjDescribeContentError);
});

test("raw observation distinguishes the Describe output from its own snapshot-only fork", async () => {
  const read = async () => testEdge(C, DESCRIBE, [A]) + testEdge(D, SNAPSHOT, [A]);
  expect(
    await readDescribeBranchReadback(
      read,
      DESCRIBE,
      createTestBranchScope([A, B]),
      createTestBranchScope([C, D, B]),
      [SNAPSHOT, DESCRIBE],
      { originalRevisionId: A, commandOperationId: DESCRIBE },
    ),
  ).toEqual({ correspondence: null, revisionId: C });
});

for (const [name, text, operations, command] of [
  [
    "two eligible own successors",
    testEdge(C, DESCRIBE, [A]) + testEdge(D, DESCRIBE, [A]),
    [DESCRIBE],
    DESCRIBE,
  ],
  [
    "a competing successor missing its edge",
    testEdge(C, DESCRIBE, [A]),
    [FOREIGN, DESCRIBE],
    DESCRIBE,
  ],
  [
    "a competing edge outside the boundary",
    testEdge(C, DESCRIBE, [A]) + testEdge(D, FOREIGN, [A]),
    [DESCRIBE],
    DESCRIBE,
  ],
  [
    "only foreign successors despite equal text",
    testEdge(C, FOREIGN, [A]) + testEdge(D, FOREIGN, [A]),
    [FOREIGN, DESCRIBE],
    DESCRIBE,
  ],
  [
    "no unique own Describe operation",
    testEdge(C, DESCRIBE, [A]) + testEdge(D, FOREIGN, [A]),
    [FOREIGN, DESCRIBE],
    undefined,
  ],
] as const)
  test(`raw observation refuses ${name}`, async () => {
    await expect(
      readDescribeBranchReadback(
        async () => text,
        DESCRIBE,
        createTestBranchScope([A, B]),
        createTestBranchScope([C, D, B]),
        operations,
        { originalRevisionId: A, commandOperationId: command },
      ),
    ).rejects.toBeInstanceOf(JjDescribeContentError);
  });

test("raw observation refuses coalesced original coverage rather than selecting the remaining sibling", async () => {
  await expect(
    readDescribeBranchReadback(
      async () => testEdge(B, DESCRIBE, [A]),
      DESCRIBE,
      createTestBranchScope([A, B]),
      createTestBranchScope([B]),
      [DESCRIBE],
      { originalRevisionId: A, commandOperationId: DESCRIBE },
    ),
  ).rejects.toBeInstanceOf(JjDescribeContentError);
});
