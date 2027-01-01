import { settleMutationProcessGroup } from "./process-group";
import { decodeStrictUtf8 } from "./utf8";

const DEFAULT_TERMINATION_GRACE_MS = 250;

export interface AsyncCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Run one provider command without blocking renderer input and reap it after cancellation. */
export async function runAbortableCommand(
  command: string[],
  {
    cwd,
    env,
    signal,
    terminationGraceMs = DEFAULT_TERMINATION_GRACE_MS,
    stdin,
    maxOutputBytes,
    timeoutMs,
    strictUtf8 = false,
    requireSettlement = false,
    onSpawn,
    onJoined,
  }: {
    cwd: string;
    env?: Record<string, string | undefined>;
    signal?: AbortSignal;
    terminationGraceMs?: number;
    /** Literal bytes for a provider's nonintegrating preview; omission preserves ignored stdin. */
    stdin?: Uint8Array;
    /** Bound combined stdout/stderr bytes; exceeding this rejects after reaping the child. */
    maxOutputBytes?: number;
    timeoutMs?: number;
    /** Refuse undecodable machine paths instead of replacing their bytes with U+FFFD. */
    strictUtf8?: boolean;
    /** Require process-group closure before treating this read as settled. */
    requireSettlement?: boolean;
    onSpawn?: (pid: number) => void;
    /** Reports resource joins separately from decoding or command success. */
    onJoined?: (closed: boolean) => void;
  },
): Promise<AsyncCommandResult> {
  signal?.throwIfAborted();
  for (const value of [maxOutputBytes, timeoutMs]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new Error("Command bounds must be positive integers.");
    }
  }
  const ownsProcessGroup = process.platform !== "win32";
  const proc = Bun.spawn(command, {
    cwd,
    env,
    detached: ownsProcessGroup,
    stdin: stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  onSpawn?.(proc.pid);
  const inputTask = (async () => {
    if (stdin === undefined || !proc.stdin) return;
    try {
      for (let offset = 0; offset < stdin.length; ) {
        const written = await proc.stdin.write(stdin.subarray(offset, offset + 65_536));
        if (written <= 0) throw new Error("Native input did not advance.");
        offset += written;
        await proc.stdin.flush();
      }
    } finally {
      await proc.stdin.end();
    }
  })();
  // Join below even if the child rejects input before its output is collected.
  void inputTask.catch(() => undefined);
  let resourcesClosed = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let terminating = false;
  const treeTerminationTasks: Promise<unknown>[] = [];
  const kill = (signal: "SIGTERM" | "SIGKILL") => {
    if (ownsProcessGroup) {
      try {
        process.kill(-proc.pid, signal);
        return;
      } catch {
        // Fall back when the child exited before its process group was signalled.
      }
    }
    if (process.platform === "win32") {
      // Bun cannot signal a Windows process group. taskkill owns the complete descendant
      // tree so helpers that inherited our pipes cannot keep stream collection pending.
      const task = Bun.spawn(
        ["taskkill", "/pid", String(proc.pid), "/t", ...(signal === "SIGKILL" ? ["/f"] : [])],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
      );
      treeTerminationTasks.push(task.exited.catch(() => undefined));
      return;
    }
    proc.kill(signal);
  };
  const abort = () => {
    if (terminating) return;
    terminating = true;
    try {
      kill("SIGTERM");
    } catch {
      // The process may already have exited between the abort and this handler.
    }
    killTimer = setTimeout(() => {
      try {
        kill("SIGKILL");
      } catch {
        // Reaping below remains authoritative when the process already exited.
      }
    }, terminationGraceMs);
    killTimer.unref?.();
  };
  signal?.addEventListener("abort", abort, { once: true });
  // Close the race between the pre-spawn check and listener registration.
  if (signal?.aborted) abort();

  let failure: Error | undefined;
  let outputBytes = 0;
  const timeout =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          failure ??= new Error(`Command exceeded ${timeoutMs}ms timeout.`);
          abort();
        }, timeoutMs);
  /** Drain terminated pipes without retaining output beyond the shared byte budget. */
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        outputBytes += value.byteLength;
        if (maxOutputBytes !== undefined && outputBytes > maxOutputBytes) {
          failure ??= new Error(`Command exceeded ${maxOutputBytes} output bytes.`);
          abort();
        }
        if (!failure) chunks.push(value);
      }
      return Buffer.concat(chunks);
    } catch (error) {
      abort();
      throw error;
    } finally {
      reader.releaseLock();
    }
  };
  const stdoutTask = collect(proc.stdout);
  const stderrTask = collect(proc.stderr);
  // Observe stream failures immediately while waiting for the process group to settle.
  const streams = Promise.allSettled([stdoutTask, stderrTask]);
  try {
    const exitCode = await proc.exited;
    if (requireSettlement && ownsProcessGroup) {
      await settleMutationProcessGroup(proc.pid, "Native process cleanup is unconfirmed.");
    }
    const [stdoutBytes, stderrBytes] = await Promise.all([stdoutTask, stderrTask]);
    await inputTask;
    resourcesClosed = !requireSettlement || ownsProcessGroup;
    signal?.throwIfAborted();
    if (failure) throw failure;
    const decode = (bytes: Uint8Array) =>
      strictUtf8 ? decodeStrictUtf8(bytes) : new TextDecoder().decode(bytes);
    return { stdout: decode(stdoutBytes), stderr: decode(stderrBytes), exitCode };
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    if (timeout) clearTimeout(timeout);
    // Keep escalation live until both pipes and the process are reaped, including read errors.
    await Promise.allSettled([streams, inputTask, proc.exited]);
    if (killTimer) clearTimeout(killTimer);
    // Windows tree-kill helpers may have been added by escalation while reaping.
    await Promise.all(treeTerminationTasks);
    // Cancellation still needs positive group closure; a timeout or an exited leader is insufficient.
    if (requireSettlement && ownsProcessGroup && !resourcesClosed) {
      try {
        await settleMutationProcessGroup(proc.pid, "Native process cleanup is unconfirmed.");
        resourcesClosed = true;
      } catch {
        resourcesClosed = false;
      }
    }
    onJoined?.(resourcesClosed);
  }
}
