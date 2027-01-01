/**
 * Runs the history view's mutations against one provider, one at a time.
 *
 * The history view prepares a change, and an explicit Squash or Apply gesture
 * runs it. This module sits between the two: it gives the provider the
 * repository to work in, runs the provider's command when Apply is confirmed,
 * and refuses a second mutation while one is still running in this process.
 * This Hunk's own ordinary history reads (startup, load-more, the auto-refresh
 * signature check) are short work it waits for, never a reason to refuse.
 * It also bounds how long a preparation may read the repository.
 *
 * The provider owns what the command is and what its result means. The history
 * view owns its presentation. The session supplies terminal handoff for interactive commands;
 * headless callers without that executor receive a truthful not-started result.
 */
import { HistoryMutationCleanupPendingError } from "./mutationCleanupPending";
import { isValidUtf16 } from "@hunk/vcs/utf8";
import { captureNativeEnvironment } from "@hunk/vcs/native-environment";
import type { HistoryMutationHandoffContext } from "../core/session/mutationHandoff";
import type {
  HistoryMutationApplyResult,
  HistoryMutationBusyResult,
} from "../core/session/mutationRefusal";
import type {
  ExtensionVcsMutationCapability,
  ExtensionVcsMutationInvocation,
  ExtensionVcsMutationPreparation,
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationProcessOutcome,
  ExtensionVcsMutationRequest,
} from "../extension-api/types";
import { settleMutationProcessGroup } from "./mutationProcessGroup";
import {
  createHistoryDescriptionReads,
  type HistoryDescriptionReader,
} from "./mutationDescriptionReads";
import {
  captureDescribeIntent,
  bindDescribePreparation,
  validateDescribeInvocation,
  describeInputFailure,
} from "./mutationInputBinding";

/** How long a preparation may read the repository before it is refused. */
export const HISTORY_MUTATION_PREPARE_TIMEOUT_MS = 30_000;
/** Bound captured execution and final checks; human editing runs until the user exits or the host aborts. */
export const HISTORY_MUTATION_APPLY_TIMEOUT_MS = 300_000;
const TERMINATION_GRACE_MS = 250;

export const HISTORY_MUTATION_BUSY_REASON = "Another history change is still running in this Hunk.";
/** How long an action waits for this Hunk's own history reads before it refuses. */
export const HISTORY_MUTATION_READ_WAIT_MS = 5_000;
export const HISTORY_MUTATION_READ_PENDING_REASON =
  "Hunk is still reading history. Try again in a moment.";
export const HISTORY_MUTATION_TIMEOUT_REASON =
  "Reading the repository took longer than 30 seconds.";

export interface HistoryMutationCoordinatorOptions {
  capability: ExtensionVcsMutationCapability;
  /** The repository the provider's commands run in. */
  cwd: string;
  prepareTimeoutMs?: number;
  applyTimeoutMs?: number;
  /** Ordinary history reads already admitted by this session. */
  nativeReadPending?: () => boolean;
  /**
   * Resolves once the ordinary reads admitted so far have settled. Without it, a pending read
   * refuses the action instead of being waited for.
   */
  nativeReadsSettled?: () => Promise<void>;
  /** Bounds that wait; a read still pending after it refuses the action. */
  readWaitMs?: number;
  /** Runs a captured command. Tests replace it; the default starts a real process. */
  runCaptured?: (
    invocation: ExtensionVcsMutationInvocation,
    signal: AbortSignal,
  ) => Promise<ExtensionVcsMutationProcessOutcome>;
}

/**
 * What the history view calls. `ui/history/types.ts` mirrors this shape as
 * `HistoryMutationRuntime`, because this tier may not import the UI's types.
 */
export interface HistoryMutationCoordinator {
  descriptions?: HistoryDescriptionReader;
  /** Blocks history refresh/native reads while the original read still owns work. */
  hasUnsettledReads(): boolean;
  availability(signal?: AbortSignal): ReturnType<ExtensionVcsMutationCapability["availability"]>;
  prepare(
    request: ExtensionVcsMutationRequest,
    signal?: AbortSignal,
  ): Promise<ExtensionVcsMutationPreparation>;
  apply(
    handleId: string,
    signal: AbortSignal,
    runHandedOver?: (
      invocation: ExtensionVcsMutationInvocation,
      signal: AbortSignal,
      context: HistoryMutationHandoffContext,
    ) => Promise<ExtensionVcsMutationProcessOutcome>,
  ): Promise<HistoryMutationApplyResult>;
  dispose(handleId: string): Promise<void>;
  /** Retains cleanup ownership when shutdown cannot yet be confirmed. */
  close(): Promise<void>;
  /** Retries only retained cleanup, without reading history or dispatching a command. */
  settlePending(): Promise<void>;
}

/**
 * Runs one command with Hunk keeping the terminal, and stops it when Hunk is asked to.
 *
 * The command gets its own process group, so stopping it also stops what it started: a signing
 * helper or a hook that kept the output pipes open would otherwise keep this call waiting.
 */
export async function runCapturedMutationCommand(
  invocation: ExtensionVcsMutationInvocation,
  signal: AbortSignal,
  options: {
    env?: Record<string, string | undefined>;
    onUnsettled?: (cleanup: () => Promise<boolean>) => void;
  } = {},
): Promise<ExtensionVcsMutationProcessOutcome> {
  const outcome = (
    overrides: Partial<ExtensionVcsMutationProcessOutcome>,
  ): ExtensionVcsMutationProcessOutcome => ({
    started: true,
    exitCode: null,
    signal: null,
    wasInterrupted: false,
    terminal: "captured",
    terminalRestored: true,
    text: "",
    ...overrides,
  });

  const input = invocation.stdin;
  if (input !== undefined && invocation.terminal !== "captured")
    return describeInputFailure("wrong-terminal", "handed-over");
  if (input !== undefined && (input.encoding !== "utf-8" || !isValidUtf16(input.text)))
    return describeInputFailure("invalid-encoding", invocation.terminal);
  const bytes = input === undefined ? undefined : new TextEncoder().encode(input.text);
  const inputOutcome =
    bytes === undefined
      ? undefined
      : {
          encoding: "utf-8" as const,
          expectedBytes: bytes.length,
          writtenBytes: 0,
          write: "not-attempted" as "not-attempted" | "complete" | "partial" | "error",
          close: "not-opened" as "not-opened" | "closed" | "error" | "unknown",
          wasInterrupted: false,
          errorCode: undefined as "write-failed" | "close-failed" | "cancelled" | undefined,
        };
  if (signal.aborted)
    return outcome({
      started: false,
      wasInterrupted: true,
      ...(inputOutcome ? { stdin: inputOutcome } : {}),
      text: "The command was cancelled before starting.",
    });

  const ownsProcessGroup = process.platform !== "win32";
  let proc: ReturnType<typeof Bun.spawn<"ignore" | "pipe", "pipe", "pipe">>;
  try {
    proc = Bun.spawn([invocation.executable, ...invocation.args], {
      cwd: invocation.cwd,
      env: options.env,
      detached: ownsProcessGroup,
      stdin: bytes === undefined ? "ignore" : "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    return outcome({
      started: false,
      text: inputOutcome
        ? "The description command could not start."
        : error instanceof Error
          ? error.message
          : String(error),
      ...(inputOutcome ? { stdin: inputOutcome } : {}),
    });
  }

  // Pipe acceptance is recorded separately from what the child eventually stores.
  const writing = (async () => {
    if (!inputOutcome || !bytes || !proc.stdin) return;
    inputOutcome.close = "unknown";
    try {
      for (let offset = 0; offset < bytes.length; ) {
        if (signal.aborted) {
          inputOutcome.wasInterrupted = true;
          inputOutcome.errorCode = "cancelled";
          break;
        }
        const written = await proc.stdin.write(bytes.subarray(offset, offset + 65_536));
        if (!(written > 0 && written <= bytes.length - offset))
          throw new Error("Input write failed.");
        inputOutcome.writtenBytes += written;
        offset += written;
        await proc.stdin.flush();
      }
      inputOutcome.write = inputOutcome.writtenBytes === bytes.length ? "complete" : "partial";
    } catch {
      inputOutcome.write = inputOutcome.writtenBytes > 0 ? "partial" : "error";
      inputOutcome.errorCode = "write-failed";
    } finally {
      try {
        await proc.stdin.end();
        inputOutcome.close = "closed";
      } catch {
        inputOutcome.close = "error";
        inputOutcome.errorCode ??= "close-failed";
      }
    }
  })();

  const kill = (killSignal: "SIGTERM" | "SIGKILL") => {
    try {
      if (ownsProcessGroup) {
        process.kill(-proc.pid, killSignal);
      } else {
        // Bun cannot signal a Windows process group; taskkill ends the whole tree.
        Bun.spawn(
          ["taskkill", "/pid", String(proc.pid), "/t", ...(killSignal === "SIGKILL" ? ["/f"] : [])],
          { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
        );
      }
    } catch {
      // The command exited between the request and the signal.
    }
  };
  let wasInterrupted = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const interrupt = () => {
    if (wasInterrupted) return;
    wasInterrupted = true;
    kill("SIGTERM");
    killTimer = setTimeout(() => kill("SIGKILL"), TERMINATION_GRACE_MS);
    killTimer.unref?.();
  };
  signal.addEventListener("abort", interrupt, { once: true });
  if (signal.aborted) interrupt();
  try {
    // Keep each stream's received bytes even if a detached helper retains the other pipe.
    const capture = (stream: ReadableStream<Uint8Array>) => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let text = "";
      let finished = false;
      const done = (async () => {
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            if (!inputOutcome) text += decoder.decode(chunk.value, { stream: true });
          }
        } finally {
          if (!inputOutcome) text += decoder.decode();
          finished = true;
          reader.releaseLock();
        }
      })();
      return {
        done,
        text: () => text,
        stop: async () => {
          if (!finished) await reader.cancel();
          await done;
        },
      };
    };
    const stdout = capture(proc.stdout);
    const stderr = capture(proc.stderr);
    let streamFailure = false;
    const exitCode = await proc.exited.catch(() => {
      streamFailure = true;
      return null;
    });
    let cleanupFailure: unknown;
    if (ownsProcessGroup) {
      try {
        await settleMutationProcessGroup(
          proc.pid,
          "The command process group did not stop; Hunk cannot safely finish this action.",
        );
      } catch (error) {
        cleanupFailure = error;
      }
    }
    await writing;
    // Once the command has exited, its text is whatever arrives within a short grace. A process it
    // left behind in another session can hold the pipes open, and must not keep Hunk busy.
    let outputTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([stdout.done, stderr.done]),
        new Promise<void>((resolve) => {
          outputTimer = setTimeout(resolve, TERMINATION_GRACE_MS);
        }),
      ]);
    } finally {
      clearTimeout(outputTimer);
      const joined = await Promise.allSettled([stdout.stop(), stderr.stop()]);
      streamFailure ||= joined.some((result) => result.status === "rejected");
    }
    const originalPid = proc.pid;
    if (cleanupFailure)
      options.onUnsettled?.(async () => {
        if (!ownsProcessGroup) return false;
        try {
          await settleMutationProcessGroup(
            originalPid,
            "The command process group is still closing.",
          );
          return true;
        } catch {
          return false;
        }
      });
    return outcome({
      exitCode: proc.signalCode ? null : exitCode,
      signal: proc.signalCode?.toString() ?? null,
      wasInterrupted,
      terminalRestored: !cleanupFailure,
      ...(inputOutcome
        ? {
            stdin: {
              ...inputOutcome,
              wasInterrupted: inputOutcome.wasInterrupted || wasInterrupted,
            },
          }
        : {}),
      text: inputOutcome
        ? cleanupFailure || streamFailure
          ? "The description command cleanup is unconfirmed."
          : exitCode === 0
            ? ""
            : "The description command reported an error."
        : [stderr.text().trim(), stdout.text().trim(), cleanupFailure ? String(cleanupFailure) : ""]
            .filter(Boolean)
            .join("\n"),
    });
  } finally {
    signal.removeEventListener("abort", interrupt);
    if (killTimer) clearTimeout(killTimer);
  }
}

/** Creates the mutation runtime the history view calls. */
export function createHistoryMutationCoordinator({
  capability,
  cwd,
  prepareTimeoutMs = HISTORY_MUTATION_PREPARE_TIMEOUT_MS,
  applyTimeoutMs = HISTORY_MUTATION_APPLY_TIMEOUT_MS,
  runCaptured,
  nativeReadPending = () => false,
  nativeReadsSettled,
  readWaitMs = HISTORY_MUTATION_READ_WAIT_MS,
}: HistoryMutationCoordinatorOptions): HistoryMutationCoordinator {
  /** True from the start of an Apply until its result is in. */
  let isApplying = false;
  let closed = false;
  const active = new Set<{ abort: AbortController; done: Promise<void> }>();
  /** Registers the underlying provider task, beyond any attention timeout. */
  const startWork = (abort: AbortController) => {
    let finish!: () => void;
    const work = {
      abort,
      done: new Promise<void>((resolve) => {
        finish = resolve;
      }),
    };
    active.add(work);
    return () => {
      active.delete(work);
      finish();
    };
  };
  let describePreparations = 0;
  let executionUnsettled = false;
  let terminalQuarantined = false;
  const nativeCleanup = new Set<() => Promise<boolean>>();
  const executeCaptured =
    runCaptured ??
    ((invocation: ExtensionVcsMutationInvocation, signal: AbortSignal) =>
      runCapturedMutationCommand(invocation, signal, {
        onUnsettled: (cleanup) => {
          nativeCleanup.add(cleanup);
        },
      }));
  const settlePending = async () => {
    await reads?.settlePending();
    for (const cleanup of nativeCleanup) if (await cleanup()) nativeCleanup.delete(cleanup);
  };
  const bindings = new Map<string, ExtensionVcsMutationPrepared>();
  const seenDescribeHandles = new Set<string>();
  const reads = capability.descriptions
    ? createHistoryDescriptionReads(
        capability.descriptions,
        cwd,
        prepareTimeoutMs,
        () =>
          closed ||
          isApplying ||
          describePreparations > 0 ||
          executionUnsettled ||
          terminalQuarantined ||
          nativeCleanup.size > 0,
        {
          pending: nativeReadPending,
          async settle(signal) {
            const settled = await settleNativeReads(signal);
            return settled === "pending" ? HISTORY_MUTATION_READ_PENDING_REASON : settled;
          },
        },
      )
    : undefined;
  const hasUnsettledReads = () =>
    closed ||
    isApplying ||
    describePreparations > 0 ||
    executionUnsettled ||
    terminalQuarantined ||
    nativeCleanup.size > 0 ||
    reads?.hasPending() === true;
  /**
   * Waits, within `readWaitMs`, until no ordinary read is pending. Reads admitted meanwhile are
   * waited for too, unless the caller has already claimed the session (Apply), which stops new
   * admissions. Returns why the action cannot start, or undefined when it can.
   */
  const settleNativeReads = async (
    signal?: AbortSignal,
  ): Promise<"cancelled" | "pending" | undefined> => {
    if (!nativeReadPending()) return undefined;
    if (!nativeReadsSettled) return "pending";
    const deadline = Date.now() + readWaitMs;
    while (nativeReadPending()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return "pending";
      if (signal?.aborted) return "cancelled";
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      await Promise.race([
        nativeReadsSettled(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
          onAbort = resolve;
          signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
    return signal?.aborted ? "cancelled" : undefined;
  };
  type ActionRefusal =
    | "cancelled"
    | typeof HISTORY_MUTATION_BUSY_REASON
    | typeof HISTORY_MUTATION_READ_PENDING_REASON;
  /**
   * Names the refusal an unclaimed action meets, waiting for ordinary reads first. Stays
   * synchronous when no read is pending, so an idle session starts the provider call at once.
   */
  const admitAction = (
    signal?: AbortSignal,
  ): ActionRefusal | undefined | Promise<ActionRefusal | undefined> => {
    if (hasUnsettledReads()) return HISTORY_MUTATION_BUSY_REASON;
    return nativeReadPending() ? waitThenAdmit(signal) : undefined;
  };
  /** Waits for ordinary reads, then rechecks that no mutation claimed the session meanwhile. */
  const waitThenAdmit = async (signal?: AbortSignal): Promise<ActionRefusal | undefined> => {
    const settled = await settleNativeReads(signal);
    if (settled === "cancelled") return "cancelled";
    if (settled === "pending") return HISTORY_MUTATION_READ_PENDING_REASON;
    return hasUnsettledReads() ? HISTORY_MUTATION_BUSY_REASON : undefined;
  };
  /** Reports an Apply refused before its command started; the history view shows that nothing ran. */
  const busyResult = (text: string): HistoryMutationBusyResult => ({
    kind: "not-run",
    reason: "busy",
    text,
  });

  return {
    ...(reads ? { descriptions: reads.reader } : {}),
    hasUnsettledReads,
    settlePending,
    async availability(signal) {
      const admitted = admitAction(signal);
      const refusal = admitted instanceof Promise ? await admitted : admitted;
      if (refusal === "cancelled") signal?.throwIfAborted();
      if (refusal && refusal !== "cancelled")
        return { kind: "unsupported" as const, reason: refusal };
      return capability.availability({ cwd, signal });
    },

    async prepare(
      request: ExtensionVcsMutationRequest,
      signal?: AbortSignal,
    ): Promise<ExtensionVcsMutationPreparation> {
      const admitted = admitAction(signal);
      const refusal = admitted instanceof Promise ? await admitted : admitted;
      if (refusal === "cancelled") return { kind: "cancelled" };
      if (refusal) return { kind: "refused", reason: refusal };
      const describes = request.kind === "describe" || request.kind === "describe-editor";
      const intent = describes ? captureDescribeIntent(request) : undefined;
      if (describes && (!intent || !reads))
        return {
          kind: "refused",
          code: "description-input-invalid",
          reason: "Exact description editing is unavailable for this request.",
        };

      // One signal for both ways a preparation ends early: the user cancels, or the read runs too long.
      const abort = new AbortController();
      const cancel = () => abort.abort();
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      if (intent) describePreparations++;
      let attentionEnded = false;
      const finish = startWork(abort);
      const preparing = (async () => {
        try {
          const result = await capability.prepare(intent ?? request, { cwd, signal: abort.signal });
          let duplicateDescribeHandle = false;
          if (intent && result.kind === "ready" && typeof result.prepared.handleId === "string") {
            duplicateDescribeHandle = seenDescribeHandles.has(result.prepared.handleId);
            seenDescribeHandles.add(result.prepared.handleId);
            if (duplicateDescribeHandle) bindings.delete(result.prepared.handleId);
          }
          if (attentionEnded || closed) {
            if (result.kind === "ready") await capability.dispose(result.prepared.handleId);
            return { kind: "cancelled" as const };
          }
          if (!intent) return result;
          if (duplicateDescribeHandle && result.kind === "ready") {
            await capability.dispose(result.prepared.handleId);
            return {
              kind: "refused" as const,
              code: "description-input-invalid" as const,
              reason: "The description preparation reused an earlier handle.",
            };
          }
          const registered = bindDescribePreparation(result, intent);
          if (registered.prepared) bindings.set(registered.prepared.handleId, registered.prepared);
          else if (result.kind === "ready") await capability.dispose(result.prepared.handleId);
          return registered.preparation;
        } catch (error) {
          if (intent)
            return {
              kind: "refused" as const,
              code: "description-input-invalid" as const,
              reason: "The description preparation could not be verified.",
            };
          throw error;
        } finally {
          if (intent) describePreparations--;
          finish();
        }
      })();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<"timed-out">((resolve) => {
        timer = setTimeout(() => {
          attentionEnded = true;
          resolve("timed-out");
        }, prepareTimeoutMs);
      });
      try {
        const preparation = await Promise.race([preparing, timedOut]);
        if (preparation !== "timed-out") {
          if (
            process.platform === "win32" &&
            preparation.kind === "ready" &&
            preparation.prepared.isInteractive
          ) {
            await capability.dispose(preparation.prepared.handleId);
            return {
              kind: "refused",
              reason:
                "Interactive history commands need Windows process-job support before Hunk can run them.",
            };
          }
          return preparation;
        }
        // The bound holds even when the provider ignores the signal. `cancelled` is only for a cancel
        // the user asked for, so a read that ran too long is a refusal.
        abort.abort();
        return { kind: "refused", reason: HISTORY_MUTATION_TIMEOUT_REASON };
      } catch (error) {
        if (signal?.aborted) return { kind: "cancelled" };
        throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      }
    },

    async apply(handleId, signal, runHandedOver): Promise<HistoryMutationApplyResult> {
      if (typeof handleId !== "string" || handleId.trim().length === 0)
        return { kind: "not-run", reason: "stale-handle" };
      if (seenDescribeHandles.has(handleId) && !bindings.has(handleId))
        return { kind: "not-run", reason: "stale-handle" };
      if (hasUnsettledReads()) return busyResult(HISTORY_MUTATION_BUSY_REASON);
      // Claim the session first so no new ordinary read is admitted, then let the reads already
      // in flight (such as an auto-refresh signature check) finish before the command starts.
      isApplying = true;
      const settled = nativeReadPending() ? await settleNativeReads(signal) : undefined;
      if (settled || closed) {
        isApplying = false;
        return settled === "pending"
          ? busyResult(HISTORY_MUTATION_READ_PENDING_REASON)
          : { kind: "not-run", reason: "cancelled" };
      }
      let hasRun = false;
      let active = true;
      const binding = bindings.get(handleId);
      bindings.delete(handleId);
      const executions: Promise<ExtensionVcsMutationProcessOutcome>[] = [];
      // The provider's reads stop at this bound, and so does the command. The user's cancel is `signal`.
      const deadline = new AbortController();
      const lifecycle = new AbortController();
      const finish = startWork(lifecycle);
      const executionSignal = AbortSignal.any([signal, lifecycle.signal]);
      const timer = setTimeout(() => deadline.abort(), applyTimeoutMs);
      try {
        const result = await capability.apply(
          handleId,
          {
            signal: executionSignal,
            async run(invocation) {
              const nativeEnv = captureNativeEnvironment(process.env);
              if (!active) throw new Error("This history execution is no longer active.");
              // One confirmation authorizes one command.
              if (hasRun) throw new Error("A history change may run its command only once.");
              hasRun = true;
              const invalid = validateDescribeInvocation(invocation, binding, cwd);
              if (invalid) return describeInputFailure(invalid, invocation.terminal);
              if (invocation.terminal === "handed-over") {
                if (runHandedOver && !deadline.signal.aborted && !executionSignal.aborted) {
                  // A human editor has no idle deadline; final checks and readback remain bounded.
                  clearTimeout(timer);
                  let retainedCleanup = false;
                  const context: HistoryMutationHandoffContext = Object.freeze({
                    requestKind: binding?.request.kind,
                    nativeEnv,
                    onUnsettled: (settleOriginal: () => Promise<boolean>) => {
                      retainedCleanup = true;
                      nativeCleanup.add(settleOriginal);
                    },
                  });
                  const task = runHandedOver(invocation, executionSignal, context).then(
                    (outcome) => {
                      if (!outcome.terminalRestored) {
                        terminalQuarantined = true;
                        if (!retainedCleanup && outcome.started) executionUnsettled = true;
                      }
                      return outcome;
                    },
                  );
                  executions.push(task);
                  return task;
                }
                return {
                  started: false,
                  exitCode: null,
                  signal: null,
                  wasInterrupted: false,
                  terminal: "handed-over",
                  terminalRestored: true,
                  text: "Hunk cannot hand the terminal to this command yet.",
                };
              }
              const task = executeCaptured(
                invocation,
                AbortSignal.any([executionSignal, deadline.signal]),
              );
              executions.push(task);
              const captured = await task;
              if (
                binding &&
                captured.started &&
                !captured.terminalRestored &&
                nativeCleanup.size === 0
              )
                executionUnsettled = true;
              return captured;
            },
          },
          { cwd, signal: AbortSignal.any([deadline.signal, lifecycle.signal]) },
        );
        if (
          (binding?.request.kind === "describe" || binding?.request.kind === "describe-editor") &&
          result.kind === "not-run" &&
          result.reason === "changed"
        ) {
          if (
            result.refreshed.kind === "ready" &&
            typeof result.refreshed.prepared.handleId === "string"
          ) {
            const id = result.refreshed.prepared.handleId;
            const duplicate = seenDescribeHandles.has(id);
            seenDescribeHandles.add(id);
            if (duplicate) {
              bindings.delete(id);
              await capability.dispose(id);
              return {
                ...result,
                refreshed: {
                  kind: "refused",
                  code: "description-input-invalid",
                  reason: "The description preparation reused an earlier handle.",
                },
              };
            }
          }
          const registered = bindDescribePreparation(result.refreshed, binding.request);
          if (registered.prepared) bindings.set(registered.prepared.handleId, registered.prepared);
          else if (result.refreshed.kind === "ready")
            await capability.dispose(result.refreshed.prepared.handleId);
          return { ...result, refreshed: registered.preparation };
        }
        return result;
      } finally {
        active = false;
        await Promise.allSettled(executions);
        clearTimeout(timer);
        isApplying = false;
        finish();
      }
    },

    async close() {
      closed = true;
      for (const work of active) work.abort.abort();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...active].map((work) => work.done)),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, prepareTimeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      await reads?.close();
      await settlePending();
      if (active.size || executionUnsettled || nativeCleanup.size > 0)
        throw new HistoryMutationCleanupPendingError();
      for (const id of bindings.keys()) {
        await capability.dispose(id);
        bindings.delete(id);
      }
    },

    async dispose(handleId) {
      bindings.delete(handleId);
      await capability.dispose(handleId);
    },
  };
}
