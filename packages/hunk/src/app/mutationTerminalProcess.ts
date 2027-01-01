/** Run JJ and its editor in an owned terminal group before returning the actual process result. */
import type {
  ExtensionVcsMutationInvocation,
  ExtensionVcsMutationProcessOutcome,
} from "../extension-api/types";
import { settleMutationProcessGroup, signalMutationProcessGroup } from "./mutationProcessGroup";

const TERMINATION_GRACE_MS = 250;

/**
 * Reports whether Bun's terminal exit status means reading the editor's terminal failed.
 * Bun reports 1 for any read failure. Linux fails the read with EIO once the last process holding
 * the terminal closes it, after every byte has arrived, so there 1 is the normal close; Bun passes
 * no errno that could tell a real read failure apart from it. Bun sends only 0 or 1, so on Linux
 * nothing it reports today counts as a read error; any other status would.
 */
export function isTerminalReadError(status: number, platform: NodeJS.Platform): boolean {
  if (platform === "linux") return status !== 0 && status !== 1;
  return status !== 0;
}

/** Proxy the session's terminal to an owned PTY and settle cancellation before provider readback. */
export async function runHandedOverMutationProcess(
  invocation: ExtensionVcsMutationInvocation,
  signal: AbortSignal,
  setInterrupt?: (handler: () => void) => void,
  options: {
    env?: Readonly<Record<string, string>>;
    onUnsettled?: (settleOriginal: () => Promise<boolean>) => void;
  } = {},
): Promise<ExtensionVcsMutationProcessOutcome> {
  let outcome: ExtensionVcsMutationProcessOutcome = {
    started: false,
    exitCode: null,
    signal: null,
    wasInterrupted: signal.aborted,
    terminal: "handed-over",
    terminalRestored: true,
    text: "",
  };
  if (signal.aborted) return outcome;
  // ConPTY alone cannot own or verify a Windows process tree. Refuse before starting a write.
  if (process.platform === "win32")
    return {
      ...outcome,
      text: "Interactive history commands need Windows process-job support before Hunk can run them.",
    };
  let proc: Bun.Subprocess | undefined;
  let terminal: Bun.Terminal | undefined;
  const wasRaw = Boolean(process.stdin.isRaw);
  let terminalEnded!: () => void;
  let ended = false;
  const terminalEOF = new Promise<void>((resolve) => {
    terminalEnded = resolve;
  });
  let interrupted = false;
  let stopping = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let cleanupFailure: unknown;
  const recordSignalFailure = (error: unknown) => {
    if (!cleanupFailure || (cleanupFailure as NodeJS.ErrnoException).code === "EPERM")
      cleanupFailure = error;
  };
  /** Bun throws when the terminal closed first; in a stream listener that would end Hunk itself. */
  const whileOpen = (use: () => void) => {
    if (ended) return;
    try {
      use();
    } catch {
      // The editor closed its terminal between the check and the call. Its exit is on the way.
    }
  };
  const resize = () =>
    whileOpen(() => terminal?.resize(process.stdout.columns || 80, process.stdout.rows || 24));
  const input = (bytes: Buffer) => whileOpen(() => terminal?.write(bytes));
  let groupSettled = false;
  const stop = () => {
    if (!proc || stopping || groupSettled) return;
    stopping = true;
    interrupted = true;
    try {
      signalMutationProcessGroup(proc.pid, "SIGTERM");
    } catch (error) {
      recordSignalFailure(error);
    }
    killTimer = setTimeout(() => {
      try {
        signalMutationProcessGroup(proc!.pid, "SIGKILL");
      } catch (error) {
        recordSignalFailure(error);
      }
    }, TERMINATION_GRACE_MS);
  };
  /** Stops what is left of the command's group, once: a reaped id can belong to someone else. */
  const settleGroup = async () => {
    if (!proc || groupSettled) return;
    await settleMutationProcessGroup(
      proc.pid,
      "The editor process group did not stop; Hunk cannot safely reclaim terminal input.",
    );
    const exitCode = await proc.exited;
    groupSettled = true;
    outcome = {
      ...outcome,
      exitCode: proc.signalCode ? null : exitCode,
      signal: proc.signalCode?.toString() ?? null,
      wasInterrupted: interrupted,
    };
  };
  /** Closes Hunk's side only after the other side's, so none of the command's output is lost. */
  const closeEndedTerminal = async () => {
    if (!ended) await Promise.race([terminalEOF, Bun.sleep(250)]);
    if (!ended) throw new Error("The editor terminal has not finished closing.");
    terminal?.close();
  };
  try {
    // Bun's PTY spawn creates a foreground process group with PID=PGID and a controlling /dev/tty.
    proc = Bun.spawn([invocation.executable, ...invocation.args], {
      cwd: invocation.cwd,
      ...(options.env ? { env: options.env } : {}),
      detached: true,
      terminal: {
        cols: process.stdout.columns || 80,
        rows: process.stdout.rows || 24,
        data: (_terminal, bytes) => {
          process.stdout.write(bytes);
        },
        exit: (_terminal, status) => {
          ended = true;
          if (isTerminalReadError(status, process.platform))
            recordSignalFailure(new Error("The editor terminal closed with a read error."));
          terminalEnded();
        },
      },
    });
    terminal = proc.terminal;
    outcome = {
      ...outcome,
      started: true,
      text: "Command output was shown in the terminal and was not captured.",
    };
    setInterrupt?.(() => {
      if (groupSettled) return;
      interrupted = true;
      // A refused signal leaves the group's state unknown; settlement reprobes it, never this listener.
      try {
        signalMutationProcessGroup(proc!.pid, "SIGINT");
      } catch (error) {
        recordSignalFailure(error);
      }
    });
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.on("data", input);
    process.stdout.on("resize", resize);
    signal.addEventListener("abort", stop, { once: true });
    process.stdin.resume();
    if (signal.aborted) stop();
    const exitCode = await proc.exited;
    outcome = {
      ...outcome,
      exitCode: proc.signalCode ? null : exitCode,
      signal: proc.signalCode?.toString() ?? null,
      wasInterrupted: interrupted,
    };
  } catch (error) {
    outcome = { ...outcome, text: `${outcome.text}\n${String(error)}`.trim() };
  } finally {
    process.stdin.pause();
    process.stdin.off("data", input);
    process.stdout.off("resize", resize);
    signal.removeEventListener("abort", stop);
    if (killTimer) clearTimeout(killTimer);
    try {
      // Normal JJ exit must also retire an editor/helper that retained the PTY.
      if (proc) {
        await settleGroup();
        // Final ESRCH proof supersedes an earlier uncertain permission probe, not other errors.
        if ((cleanupFailure as NodeJS.ErrnoException | undefined)?.code === "EPERM")
          cleanupFailure = undefined;
        await closeEndedTerminal();
      }
    } catch (error) {
      outcome = {
        ...outcome,
        terminalRestored: false,
        text: `${outcome.text}\n${String(error)}`.trim(),
      };
    }
    if (cleanupFailure)
      outcome = {
        ...outcome,
        terminalRestored: false,
        text: `${outcome.text}\n${String(cleanupFailure)}`.trim(),
      };
    try {
      if (process.stdin.isTTY) process.stdin.setRawMode(wasRaw);
    } catch (error) {
      outcome = {
        ...outcome,
        terminalRestored: false,
        text: `${outcome.text}\nCould not restore terminal mode: ${String(error)}`.trim(),
      };
    }
    if (!outcome.terminalRestored && proc)
      // Hunk quits after this outcome. So once the group is gone, a program that left it can't keep
      // the terminal: closing Hunk's side ends its output, as Hunk's own exit would.
      options.onUnsettled?.(async () => {
        try {
          await settleGroup();
          terminal?.close();
          return true;
        } catch {
          return false;
        }
      });
  }
  return outcome;
}
