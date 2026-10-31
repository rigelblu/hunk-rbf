/** Verify first-author initialization without admitting unrelated metadata changes. */
import { expect, test } from "bun:test";
import type { JjDescribeContentWitness } from "./mutationDescribeContent";
import {
  discardableRevisions,
  editorMetadataMatches,
  type EditorMetadata,
} from "./mutationDescribeEditorMetadata";

const before: EditorMetadata = {
  revisionId: "before",
  logicalId: "selected",
  author: { name: "Owner", email: "owner@example.test", timestamp: "2026-10-31T10:00:00Z" },
  committer: { name: "Owner", email: "owner@example.test", timestamp: "2026-10-31T10:00:00Z" },
  signed: false,
};
const policy = {
  name: "Owner",
  email: "owner@example.test",
  behavior: "drop" as const,
  backend: "none" as const,
};
const start = Date.parse("2026-10-31T11:00:00Z");

for (const variant of [
  "initial",
  "ordinary",
  "other-target",
  "foreign-author",
  "wrong-time",
  "outside-window",
] as const) {
  test(`native initial author metadata: ${variant}`, async () => {
    const actual = structuredClone(before);
    actual.revisionId = "after";
    actual.author.timestamp = actual.committer.timestamp = "2026-10-31T11:00:01Z";
    if (variant === "foreign-author") actual.author.email = "other@example.test";
    if (variant === "wrong-time") actual.author.timestamp = "2026-10-31T11:00:00Z";
    if (variant === "outside-window")
      actual.author.timestamp = actual.committer.timestamp = "2026-10-31T12:00:00Z";
    const discardable = new Set(
      variant === "ordinary" ? [] : [variant === "other-target" ? "other" : "before"],
    );
    expect(
      await editorMetadataMatches(
        async () => {
          throw new Error("Unsigned metadata needs no verifier");
        },
        "operation",
        [before],
        [actual],
        policy,
        start,
        start + 2000,
        new Map([["after", "before"]]),
        discardable,
      ),
    ).toBe(variant === "initial");
  });
}

test("initial author permission follows only the exact physical origin among divergent peers", async () => {
  const peer = { ...structuredClone(before), revisionId: "peer" };
  const selectedAfter = structuredClone(before);
  selectedAfter.revisionId = "after";
  selectedAfter.author.timestamp = selectedAfter.committer.timestamp = "2026-10-31T11:00:01Z";
  const peerAfter = structuredClone(peer);
  peerAfter.revisionId = "peer-after";
  peerAfter.author.timestamp = peerAfter.committer.timestamp = "2026-10-31T11:00:01Z";
  const verify = (...discardable: string[]) =>
    editorMetadataMatches(
      async () => {
        throw new Error("Unsigned metadata needs no verifier");
      },
      "operation",
      [before, peer],
      [selectedAfter, peerAfter],
      policy,
      start,
      start + 2000,
      new Map([
        ["after", "before"],
        ["peer-after", "peer"],
      ]),
      new Set(discardable),
    );
  expect(await verify("before")).toBe(false);
  expect(await verify("before", "peer")).toBe(true);
  peerAfter.author = structuredClone(peer.author);
  expect(await verify("before")).toBe(true);
});

test("only an empty revision without a description may have its author time reset", () => {
  const witness = (revisionId: string, isEmpty: boolean, description: string) =>
    ({ revisionId, isEmpty, description }) as JjDescribeContentWitness;
  const witnesses = [
    witness("empty-undescribed", true, ""),
    witness("empty-described", true, "Kept\n"),
    witness("changed-undescribed", false, ""),
    witness("changed-described", false, "Kept\n"),
  ];
  expect([...discardableRevisions({ witnesses })]).toEqual(["empty-undescribed"]);
});
