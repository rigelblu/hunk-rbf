/** Retains the original native work behind a description read or Describe workflow. */
import { settleMutationProcessGroup } from "@hunk/vcs/process-group";
import type {
  ExtensionVcsDescriptionReadCompletion,
  ExtensionVcsDescriptionReadSettlement,
} from "hunkdiff/extension";

export interface JjDescriptionCommandWork {
  pid?: number;
  joined: boolean;
  closed: boolean;
  task?: Promise<unknown>;
}
export interface JjDescriptionWork {
  readId: string;
  cwd: string;
  requestedCwd: string;
  abort: AbortController;
  commands: JjDescriptionCommandWork[];
  done: boolean;
  releaseSignal(): void;
}

/** Proves only the original process/stream/task closures; an exited leader or timeout is insufficient. */
export function descriptionWorkSettlement(
  work: JjDescriptionWork,
): ExtensionVcsDescriptionReadSettlement {
  if (!work.done || work.commands.some((command) => !command.joined || !command.closed)) {
    return {
      kind: "unknown",
      readId: work.readId,
      reason: "Description native cleanup is not confirmed.",
    };
  }
  return {
    kind: "settled",
    readId: work.readId,
    proof: work.commands.some((command) => command.pid !== undefined)
      ? {
          kind: "closed",
          children: "closed",
          streams: "collected",
          tasks: "joined",
          callbacks: "revoked",
        }
      : { kind: "not-started" },
  };
}

/** Reports native initiation independently from interruption and resource settlement. */
export function descriptionReadCompletion(
  work: JjDescriptionWork,
): ExtensionVcsDescriptionReadCompletion {
  const commandStarted = work.commands.some((command) => command.pid !== undefined);
  return {
    readId: work.readId,
    commandStarted,
    wasInterrupted: commandStarted && work.abort.signal.aborted,
    settlement: descriptionWorkSettlement(work),
  };
}

/** Owns task records before startup and keeps unknown reads available for explicit settlement. */
export function createDescriptionWorkRegistry() {
  const works = new Map<string, JjDescriptionWork>();
  return {
    hasPending: () =>
      [...works.values()].some((work) => descriptionWorkSettlement(work).kind !== "settled"),
    create(readId: string, cwd: string, signal?: AbortSignal): JjDescriptionWork {
      if (works.has(readId)) throw new Error("Description read identity was already used.");
      const abort = new AbortController();
      const cancel = () => abort.abort();
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      const work: JjDescriptionWork = {
        readId,
        cwd,
        requestedCwd: cwd,
        abort,
        commands: [],
        done: false,
        releaseSignal: () => signal?.removeEventListener("abort", cancel),
      };
      works.set(readId, work);
      return work;
    },
    finish(work: JjDescriptionWork, retain = false) {
      work.done = true;
      work.releaseSignal();
      if (!retain && descriptionWorkSettlement(work).kind === "settled") works.delete(work.readId);
    },
    /** Keeps prepare/apply owned until originals settle; these public results carry no cleanup receipt. */
    async finishAndSettle(work: JjDescriptionWork) {
      this.finish(work, true);
      while (descriptionWorkSettlement(work).kind !== "settled") {
        await this.settle(work.readId, work.cwd);
        if (descriptionWorkSettlement(work).kind !== "settled") await Bun.sleep(250);
      }
      this.forget(work.readId);
    },
    forget(readId: string) {
      const work = works.get(readId);
      if (work && descriptionWorkSettlement(work).kind === "settled") works.delete(readId);
    },
    async settle(readId: string, cwd: string): Promise<ExtensionVcsDescriptionReadSettlement> {
      const work = works.get(readId);
      if (!work || (work.cwd !== cwd && work.requestedCwd !== cwd))
        return { kind: "unknown", readId, reason: "Description read ownership is unknown." };
      work.abort.abort();
      // Retry cleanup of original groups only; this never launches another JJ command.
      await Promise.allSettled(
        work.commands.map(async (command) => {
          if (command.pid === undefined || command.closed) return;
          await settleMutationProcessGroup(
            command.pid,
            "Description native cleanup is not confirmed.",
          );
          if (command.joined) command.closed = true;
        }),
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(
            work.commands.flatMap((command) => (command.task ? [command.task] : [])),
          ),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1_000);
          }),
        ]);
        return descriptionWorkSettlement(work);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
