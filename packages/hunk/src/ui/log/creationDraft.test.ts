import { expect, test } from "bun:test";
import { createRevisionDraft, toggleCreationBefore, creationRequest } from "./creationDraft";
const a = { revisionId: "A", logicalId: "a" };
const b = { revisionId: "B", logicalId: "b" };
test("New between requires explicit Before and retains its fixed starting revisions", () => {
  const captured = createRevisionDraft([a, a]);
  expect(creationRequest(captured)).toEqual({ kind: "create", mode: "on-top", parents: [a] });
  const draft = { ...captured, mode: "between" as const };
  expect(creationRequest(draft)).toBeNull();
  const chosen = toggleCreationBefore(draft, b).draft;
  expect(chosen.after).toEqual([a]);
  expect(creationRequest(chosen)).toEqual({
    kind: "create",
    mode: "between",
    after: [a],
    before: [b],
  });
  const refused = toggleCreationBefore(chosen, a);
  expect(refused.draft).toBe(chosen);
  expect(refused.reason).toBe("Choose another revision.");
  const cleared = toggleCreationBefore(chosen, b).draft;
  expect(cleared.after).toEqual([a]);
  expect(cleared.before).toEqual([]);
  expect(creationRequest(cleared)).toBeNull();
  expect(creationRequest({ ...chosen, after: [] })).toBeNull();
});
