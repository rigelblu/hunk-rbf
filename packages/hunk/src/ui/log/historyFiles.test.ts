import { afterEach, expect, jest, test } from "bun:test";
import type { VcsHistorySource } from "../../core/vcs/types";
import type { ExtensionVcsHistoryChangedFiles } from "../../extension-api/types";
import { HistoryFiles } from "./historyFiles";

type Commit = { revisionId: string; logicalId?: string; isDivergent?: boolean };
const commit = (revisionId: string, logicalId?: string): Commit => ({
  revisionId,
  ...(logicalId ? { logicalId } : {}),
});

/** A source whose questions wait until the test answers them. */
function createTestSource() {
  const questions: {
    ids: readonly string[];
    signal?: AbortSignal;
    answer(files?: (id: string) => string): Promise<void>;
    fail(): Promise<void>;
  }[] = [];
  const source: VcsHistorySource = {
    read: async () => ({ commits: [], done: true }),
    close: async () => {},
    readChangedFiles: (ids, { signal }) =>
      new Promise((resolve, reject) => {
        const settled = () => new Promise<void>((done) => queueMicrotask(() => setImmediate(done)));
        questions.push({
          ids,
          signal,
          answer: (name = (id) => `${id}.ts`) => {
            resolve(
              ids.map(
                (id): ExtensionVcsHistoryChangedFiles => ({
                  revisionId: id,
                  total: 1,
                  files: [{ path: name(id), changeType: "change" }],
                }),
              ),
            );
            return settled();
          },
          fail: () => {
            reject(new Error("no"));
            return settled();
          },
        });
      }),
  };
  return { source, questions };
}

const tick = () => new Promise<void>((done) => setImmediate(done));
const shown = (files: HistoryFiles, entry: Commit) => {
  const state = files.stateFor(entry);
  return state.kind === "read" ? state.files.files[0]!.path : state.kind;
};

afterEach(() => {
  jest.useRealTimers();
});

test("asks for the highlighted revision first, then for its neighbors together", async () => {
  const { source, questions } = createTestSource();
  let changes = 0;
  const files = new HistoryFiles(() => (changes += 1));
  files.want(source, [commit("b"), commit("c"), commit("a")]);
  await tick();
  expect(questions.map((question) => question.ids)).toEqual([["b"]]);
  await questions[0]!.answer();
  expect(shown(files, commit("b"))).toBe("b.ts");
  expect(changes).toBe(1);
  expect(questions[1]!.ids).toEqual(["c", "a"]);
  await questions[1]!.answer();
  // Neighbors aren't on screen, so nothing is drawn again.
  expect(changes).toBe(1);
  files.want(source, [commit("c"), commit("b")]);
  await tick();
  expect(shown(files, commit("c"))).toBe("c.ts");
  expect(questions).toHaveLength(2);
});

test("never shows a late answer under another revision", async () => {
  const { source, questions } = createTestSource();
  const files = new HistoryFiles(() => {});
  files.want(source, [commit("a")]);
  await tick();
  files.want(source, [commit("b")]);
  await questions[0]!.answer();
  expect(shown(files, commit("b"))).toBe("reading");
  expect(shown(files, commit("a"))).toBe("a.ts");
  expect(questions[1]!.ids).toEqual(["b"]);
});

test("follows a held key with one question at a time", async () => {
  const { source, questions } = createTestSource();
  const files = new HistoryFiles(() => {});
  for (let index = 0; index < 40; index += 1) {
    files.want(source, [commit(`r${index}`), commit(`r${index + 1}`)]);
    await tick();
  }
  expect(questions).toHaveLength(1);
  await questions[0]!.answer();
  // The revisions in between are never asked for on their own.
  expect(questions[1]!.ids).toEqual(["r39"]);
});

test("keeps the last version of a change until its next one is read", async () => {
  const { source, questions } = createTestSource();
  const files = new HistoryFiles(() => {});
  files.want(source, [commit("v1", "change")]);
  await tick();
  await questions[0]!.answer();
  const refreshed = createTestSource();
  files.want(refreshed.source, [commit("v2", "change")]);
  await tick();
  expect(shown(files, commit("v2", "change"))).toBe("v1.ts");
  await refreshed.questions[0]!.answer();
  expect(shown(files, commit("v2", "change"))).toBe("v2.ts");
  // Two visible commits share a divergent change, so neither stands in for the other.
  expect(shown(files, { ...commit("v3", "change"), isDivergent: true })).toBe("reading");
});

test("says it failed, and asks again on the next move or source", async () => {
  const { source, questions } = createTestSource();
  const files = new HistoryFiles(() => {});
  files.want(source, [commit("a")]);
  await tick();
  await questions[0]!.fail();
  expect(shown(files, commit("a"))).toBe("failed");
  files.want(source, [commit("a")]);
  await tick();
  expect(questions).toHaveLength(1);
  files.want(source, [commit("b"), commit("a")]);
  await tick();
  await questions[1]!.answer();
  expect(questions[2]!.ids).toEqual(["a"]);
  await questions[2]!.fail();
  const next = createTestSource();
  files.want(next.source, [commit("a")]);
  await tick();
  expect(next.questions[0]!.ids).toEqual(["a"]);
});

test("stops for an action, and for a source that is gone", async () => {
  const first = createTestSource();
  let changes = 0;
  const files = new HistoryFiles(() => (changes += 1));
  files.want(first.source, [commit("a")]);
  await tick();
  files.rest();
  expect(first.questions[0]!.signal!.aborted).toBe(true);
  await first.questions[0]!.answer();
  expect(shown(files, commit("a"))).toBe("reading");
  files.want(first.source, [commit("a")]);
  await tick();
  const second = createTestSource();
  files.want(second.source, [commit("a")]);
  expect(first.questions[1]!.signal!.aborted).toBe(true);
  await tick();
  expect(second.questions[0]!.ids).toEqual(["a"]);
  expect(changes).toBe(0);
});

test("says it's reading only after a wait worth a word", () => {
  jest.useFakeTimers();
  const { source } = createTestSource();
  let changes = 0;
  const files = new HistoryFiles(() => (changes += 1));
  files.want(source, [commit("a")]);
  jest.advanceTimersByTime(399);
  expect(files.stateFor(commit("a"))).toEqual({ kind: "reading", slow: false });
  jest.advanceTimersByTime(1);
  expect(files.stateFor(commit("a"))).toEqual({ kind: "reading", slow: true });
  expect(changes).toBe(1);
  files.want(source, [commit("b")]);
  expect(files.stateFor(commit("b"))).toEqual({ kind: "reading", slow: false });
  files.rest();
  jest.advanceTimersByTime(1_000);
  expect(changes).toBe(1);
});

test("keeps a bounded number of answers, and always the ones around the highlight", async () => {
  const { source, questions } = createTestSource();
  const files = new HistoryFiles(() => {});
  const near = [commit("near0"), commit("near1")];
  files.want(source, [near[0]!, near[1]!]);
  await tick();
  await questions[0]!.answer();
  await questions[1]!.answer();
  const many = Array.from({ length: 400 }, (_, index) => commit(`far${index}`));
  files.want(source, [near[0]!, near[1]!, ...many.slice(0, 200)]);
  await tick();
  await questions[2]!.answer();
  files.want(source, [near[0]!, near[1]!, ...many.slice(200)]);
  await tick();
  await questions[3]!.answer();
  expect(shown(files, near[1]!)).toBe("near1.ts");
  expect(many.filter((entry) => files.stateFor(entry).kind === "read").length).toBeLessThan(300);
  expect(shown(files, many.at(-1)!)).toBe("far399.ts");
});
