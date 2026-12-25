/** Retains exact-description read ownership until provider proof and host joins agree. */
import { HistoryMutationCleanupPendingError } from "./mutationCleanupPending";
import { isValidUtf16 } from "@hunk/vcs/utf8";
import type {
  ExtensionVcsDescriptionReader,
  ExtensionVcsDescriptionReadResult,
  ExtensionVcsDescriptionReadSettlement,
  ExtensionVcsMutationRevisionRef,
} from "../extension-api/types";

/** The history-facing exact reader; only the host creates native read identities. */
export interface HistoryDescriptionReader {
  read(
    source: ExtensionVcsMutationRevisionRef,
    signal?: AbortSignal,
  ): Promise<ExtensionVcsDescriptionReadResult>;
  settle(readId: string, signal?: AbortSignal): Promise<ExtensionVcsDescriptionReadSettlement>;
  dispose(observationId: string): Promise<void>;
}

interface RetainedRead {
  abort: AbortController;
  done: boolean;
  called: boolean;
  closed: boolean;
  settlement?: ExtensionVcsDescriptionReadSettlement;
  task?: Promise<ExtensionVcsDescriptionReadResult>;
  settling?: Promise<ExtensionVcsDescriptionReadSettlement>;
}

/** Keeps a failed/timeout read recoverable without inventing whether native startup occurred. */
export class HistoryDescriptionReadError extends Error {
  constructor(readonly readId: string) {
    super("The description could not be read safely; cleanup may still be pending.");
  }
}

/** Requires all literal proof fields instead of treating any settled-shaped object as closure. */
function hasSettlementProof(value: ExtensionVcsDescriptionReadSettlement, readId: string): boolean {
  if (value.readId !== readId || value.kind !== "settled") return false;
  if (value.proof.kind === "not-started") return true;
  return (
    value.proof.kind === "closed" &&
    value.proof.children === "closed" &&
    value.proof.streams === "collected" &&
    value.proof.tasks === "joined" &&
    value.proof.callbacks === "revoked"
  );
}

/**
 * Lets a description read wait for this Hunk's own ordinary history reads (such as the
 * auto-refresh signature check) instead of refusing while one is in flight.
 */
export interface HistoryDescriptionNativeReads {
  pending(): boolean;
  /** Resolves with why the read cannot start, or undefined once no ordinary read is pending. */
  settle(signal?: AbortSignal): Promise<"cancelled" | string | undefined>;
}

/** Creates bounded attention for a read while retaining its unbounded underlying settlement obligation. */
export function createHistoryDescriptionReads(
  provider: ExtensionVcsDescriptionReader,
  cwd: string,
  timeoutMs: number,
  busy: () => boolean,
  nativeReads?: HistoryDescriptionNativeReads,
) {
  let closed = false;
  const retained = new Map<string, RetainedRead>();
  const observations = new Map<string, string>();
  const unknown = (readId: string): ExtensionVcsDescriptionReadSettlement => ({
    kind: "unknown",
    readId,
    reason: "Description read cleanup is not confirmed.",
  });
  const hasPending = () =>
    [...retained.values()].some(
      (work) => !work.done || !work.closed || work.settling !== undefined,
    );
  const reader: HistoryDescriptionReader = {
    async read(source, signal) {
      const selected = Object.freeze({
        revisionId: source.revisionId,
        ...(source.logicalId === undefined ? {} : { logicalId: source.logicalId }),
      });
      const readId = crypto.randomUUID();
      const notStarted = {
        readId,
        commandStarted: false,
        wasInterrupted: false,
        settlement: { kind: "settled", readId, proof: { kind: "not-started" } },
      } as const;
      const refuse = (
        reason = "Another history read or change is still settling.",
      ): ExtensionVcsDescriptionReadResult => ({
        kind: "failed",
        code: "busy",
        reason,
        completion: notStarted,
      });
      if (closed || busy() || hasPending()) return refuse();
      if (nativeReads?.pending()) {
        // Ordinary reads are short; the read registers below, in the same turn the wait ends,
        // so no new ordinary read can slip in between.
        const settled = await nativeReads.settle(signal);
        if (settled === "cancelled") return { kind: "cancelled", completion: notStarted };
        if (settled !== undefined) return refuse(settled);
        if (closed || busy() || hasPending()) return refuse();
      }
      const work: RetainedRead = {
        abort: new AbortController(),
        done: false,
        called: false,
        closed: false,
      };
      retained.set(readId, work);
      const cancel = () => work.abort.abort();
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const task = (async (): Promise<ExtensionVcsDescriptionReadResult> => {
        try {
          if (work.abort.signal.aborted) {
            work.closed = true;
            work.settlement = { kind: "settled", readId, proof: { kind: "not-started" } };
            return {
              kind: "cancelled",
              completion: {
                readId,
                commandStarted: false,
                wasInterrupted: false,
                settlement: { kind: "settled", readId, proof: { kind: "not-started" } },
              },
            };
          }
          work.called = true;
          const result = structuredClone(
            await provider.read(selected, { cwd, readId, signal: work.abort.signal }),
          );
          const completion = result.completion;
          const proof =
            completion.readId === readId &&
            hasSettlementProof(completion.settlement, readId) &&
            !(
              completion.commandStarted &&
              completion.settlement.kind === "settled" &&
              completion.settlement.proof.kind === "not-started"
            );
          work.closed = proof;
          if (proof) work.settlement = completion.settlement;
          if (result.kind === "read") {
            if (
              closed ||
              timedOut ||
              !proof ||
              !isValidUtf16(result.observation.revision.description) ||
              result.observation.revision.revisionId !== selected.revisionId ||
              (selected.logicalId !== undefined &&
                result.observation.revision.logicalId !== selected.logicalId)
            ) {
              await provider.dispose(result.observation.observationId);
              throw new HistoryDescriptionReadError(readId);
            }
            observations.set(result.observation.observationId, readId);
          }
          if (completion.readId !== readId) throw new HistoryDescriptionReadError(readId);
          if (result.kind === "failed")
            result.reason = "The exact description could not be read safely.";
          if (result.kind === "stale")
            result.reason = "The selected description changed after history was loaded.";
          if (result.kind === "unsupported")
            result.reason = "This complete native description profile is not verified.";
          return result;
        } catch {
          throw new HistoryDescriptionReadError(readId);
        } finally {
          work.done = true;
          signal?.removeEventListener("abort", cancel);
          if (work.closed && !work.settling && ![...observations.values()].includes(readId))
            retained.delete(readId);
        }
      })();
      work.task = task;
      try {
        return await Promise.race([
          task,
          new Promise<ExtensionVcsDescriptionReadResult>((_resolve, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              work.abort.abort();
              reject(new HistoryDescriptionReadError(readId));
            }, timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    async settle(readId, signal) {
      const work = retained.get(readId);
      if (!work) return unknown(readId);
      if (work.done && work.closed && work.settlement && !work.settling) return work.settlement;
      work.abort.abort();
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (!work.settling) {
        const settling = Promise.resolve().then(() => provider.settle(readId, { cwd, signal }));
        work.settling = settling;
        void settling
          .finally(() => {
            if (work.settling === settling) work.settling = undefined;
          })
          .catch(() => undefined);
      }
      try {
        const result = await Promise.race([
          work.settling,
          new Promise<ExtensionVcsDescriptionReadSettlement>((resolve) => {
            timer = setTimeout(() => resolve(unknown(readId)), timeoutMs);
          }),
        ]);
        if (work.done && hasSettlementProof(result, readId)) {
          work.closed = true;
          work.settlement = result;
          return result;
        }
        return unknown(readId);
      } catch {
        return unknown(readId);
      } finally {
        clearTimeout(timer);
      }
    },
    async dispose(observationId) {
      await provider.dispose(observationId);
      const readId = observations.get(observationId);
      observations.delete(observationId);
      if (readId) {
        const work = retained.get(readId);
        if (work?.done && work.closed && !work.settling) retained.delete(readId);
      }
    },
  };
  /** Aborts originals and reuses their settlement; a failed close retains ownership for retry. */
  const close = async () => {
    closed = true;
    for (const work of retained.values()) work.abort.abort();
    await Promise.all([...retained.keys()].map((id) => reader.settle(id)));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(
          [...retained.values()].flatMap((work) =>
            [work.task, work.settling].filter((task) => task !== undefined),
          ),
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (hasPending()) throw new HistoryMutationCleanupPendingError();
    for (const id of observations.keys()) await reader.dispose(id);
  };
  const settlePending = async () => {
    for (const [id, work] of retained) {
      if (work.abort.signal.aborted && (!work.done || !work.closed || work.settling))
        await reader.settle(id);
    }
  };
  return { reader, hasPending, close, settlePending };
}
