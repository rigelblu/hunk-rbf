/** Keeps history navigation and mutation reads from overlapping native ownership. */
import type { VcsHistorySource } from "../core/vcs/types";

/** Guards source reads, graph switches and other native history entry points. */
export function createHistoryNativeAdmission(blocked: () => boolean) {
  const pending = new Set<Promise<unknown>>();
  const sources = new WeakMap<VcsHistorySource, VcsHistorySource>();
  const assertAllowed = () => {
    if (blocked()) throw new Error("History cleanup or another change is still pending.");
  };
  const run = async <T>(start: () => Promise<T>): Promise<T> => {
    assertAllowed();
    const task = Promise.resolve().then(start);
    pending.add(task);
    try {
      return await task;
    } finally {
      pending.delete(task);
    }
  };
  const guardSource = (source: VcsHistorySource): VcsHistorySource => {
    const existing = sources.get(source);
    if (existing) return existing;
    const guarded: VcsHistorySource = {
      get scope() {
        return source.scope;
      },
      get expression() {
        return source.expression;
      },
      get graphStyle() {
        return source.graphStyle;
      },
      get graphSnapshotId() {
        return source.graphSnapshotId;
      },
      read: (options) => run(() => source.read(options)),
      ...(source.openGraph
        ? {
            openGraph: (
              style: Parameters<NonNullable<VcsHistorySource["openGraph"]>>[0],
              options?: Parameters<NonNullable<VcsHistorySource["openGraph"]>>[1],
            ) => run(async () => guardSource(await source.openGraph!(style, options))),
          }
        : {}),
      ...(source.readChangedFiles
        ? {
            readChangedFiles: (
              revisionIds: readonly string[],
              options: { limitPerRevision: number; signal?: AbortSignal },
            ) => run(() => source.readChangedFiles!(revisionIds, options)),
          }
        : {}),
      close: () => source.close(),
    };
    sources.set(source, guarded);
    sources.set(guarded, guarded);
    return guarded;
  };
  return {
    run,
    guardSource,
    hasPending: () => pending.size > 0,
    join: async () => {
      await Promise.allSettled(pending);
    },
  };
}
