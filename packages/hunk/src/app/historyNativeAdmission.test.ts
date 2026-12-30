import { expect, test } from "bun:test";
import type { VcsHistorySource } from "../core/vcs/types";
import { createHistoryNativeAdmission } from "./historyNativeAdmission";

/** A source with every optional method, or none. */
function createTestSource(answer: Promise<never[]> | null): VcsHistorySource {
  return {
    read: async () => ({ commits: [], done: true }),
    close: async () => {},
    ...(answer ? { readChangedFiles: () => answer } : {}),
  };
}

test("a file list counts as a read an action waits for, and none starts during one", async () => {
  let blocked = false;
  let finish!: (files: never[]) => void;
  const admission = createHistoryNativeAdmission(() => blocked);
  const source = admission.guardSource(createTestSource(new Promise((done) => (finish = done))));
  const reading = source.readChangedFiles!(["a"], { limitPerRevision: 1 });
  expect(admission.hasPending()).toBe(true);
  finish([]);
  expect(await reading).toEqual([]);
  await admission.join();
  expect(admission.hasPending()).toBe(false);
  blocked = true;
  await expect(source.readChangedFiles!(["a"], { limitPerRevision: 1 })).rejects.toThrow(
    "still pending",
  );
});

test("a provider without file lists stays without them", () => {
  const admission = createHistoryNativeAdmission(() => false);
  expect("readChangedFiles" in admission.guardSource(createTestSource(null))).toBe(false);
});
