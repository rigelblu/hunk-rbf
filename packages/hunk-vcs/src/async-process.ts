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
    strictUtf8?: boolean;
    /** Require process-group closure before treating this read as settled. */
    requireSettlement?: boolean;
    onSpawn?: (pid: number) => void;
    /** Reports resource joins separately from decoding or command success. */
    onJoined?: (closed: boolean) => void;
  },
): Promise<AsyncCommandResult> {
  signal?.throwIfAborted();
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
  // Collect streams immediately so a child cannot block on a full output pipe.
  const stdoutTask = new Response(proc.stdout).arrayBuffer();
  const stderrTask = new Response(proc.stderr).arrayBuffer();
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

  try {
    const exitCode = await proc.exited;
    if (requireSettlement && ownsProcessGroup) {
      await settleMutationProcessGroup(proc.pid, "Native process cleanup is unconfirmed.");
    }
    const [stdoutBytes, stderrBytes] = await Promise.all([stdoutTask, stderrTask]);
    await inputTask;
    resourcesClosed = !requireSettlement || ownsProcessGroup;
    signal?.throwIfAborted();
    const decode = (bytes: ArrayBuffer) =>
      strictUtf8 ? decodeStrictUtf8(new Uint8Array(bytes)) : new TextDecoder().decode(bytes);
    return { stdout: decode(stdoutBytes), stderr: decode(stderrBytes), exitCode };
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    if (killTimer) clearTimeout(killTimer);
    // `proc.exited` also reaps a child terminated during stream collection. Windows
    // tree-kill helpers are awaited as well so cancellation leaves no owned processes.
    await Promise.allSettled([
      proc.exited,
      stdoutTask,
      stderrTask,
      inputTask,
      ...treeTerminationTasks,
    ]);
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
