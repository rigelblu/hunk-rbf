/** Verify first-author initialization without admitting unrelated metadata changes. */
import { expect, test } from "bun:test";
import { editorMetadataMatches, type EditorMetadata } from "./mutationDescribeEditorMetadata";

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
      variant === "ordinary" ? [] : [variant === "other-target" ? "other" : "selected"],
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
        discardable,
      ),
    ).toBe(variant === "initial");
  });
}
