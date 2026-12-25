/** Lend the session terminal to JJ/editor and restore input only after the command settles. */
import type { CliRenderer } from "@opentui/core";
import type {
  ExtensionVcsMutationInvocation,
  ExtensionVcsMutationProcessOutcome,
} from "../../extension-api/types";
import { suspendTerminalSession, resumeTerminalSession } from "../../core/process/focusReporting";
import type { TerminalProbeGate } from "../theme/terminalColorWatcher";

type TerminalOwner = Pick<CliRenderer, "suspend" | "resume" | "isDestroyed">;

/** Consume editor typeahead while Hunk has no stdin listener attached. */
async function drainTerminalInput() {
  const discard = () => undefined;
  process.stdin.on("data", discard);
  process.stdin.resume();
  try {
    await new Promise((resolve) => setTimeout(resolve, 35));
  } finally {
    process.stdin.pause();
    process.stdin.off("data", discard);
  }
}

/**
 * Terminal modes a full-screen editor turns on and only turns off itself. One that crashed or was
 * killed leaves them on, and neither Hunk's screen nor the shell after it turns them all off.
 * Nothing here moves the cursor or changes screens, so the command's error stays readable.
 */
const EDITOR_MODES_OFF = [
  "\x1b[=0;1u", // Kitty keyboard flags
  "\x1b[>4;0m", // xterm modifyOtherKeys
  "\x1b[?1l\x1b>", // application cursor keys and keypad
  "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l", // mouse
  "\x1b[?1004l\x1b[?2004l", // focus reports, bracketed paste
  "\x1b[?2026l\x1b[?2031l\x1b[?2048l", // held output, theme reports, resize reports
  "\x1b[0m\x1b[0 q\x1b[?25h", // colors, cursor shape, cursor shown
].join("");

/** Turns off what a failed editor may have left on. */
function resetEditorModes() {
  if (process.stdout.isTTY) process.stdout.write(EDITOR_MODES_OFF);
}

/** Preserve inherited error output until acknowledged, unless the host is shutting down. */
async function acknowledgeTerminalFailure(exitCode: number | null, signal: AbortSignal) {
  if (signal.aborted || !process.stdin.isTTY) return;
  process.stdout.write(
    `\nCommand exited with status ${exitCode ?? "unknown"}. Press any key to return to Hunk.\n`,
  );
  process.stdin.setRawMode(true);
  await new Promise<void>((resolve) => {
    const done = () => {
      process.stdin.pause();
      process.stdin.off("data", done);
      process.stdin.off("end", done);
      signal.removeEventListener("abort", done);
      resolve();
    };
    process.stdin.once("data", done);
    process.stdin.once("end", done);
    signal.addEventListener("abort", done, { once: true });
    process.stdin.resume();
    if (signal.aborted) done();
  });
}

/** Balance the terminal lease even for launch, editor, acknowledgement or restoration failures. */
export async function runHistoryMutationInTerminal(
  invocation: ExtensionVcsMutationInvocation,
  signal: AbortSignal,
  options: {
    renderer: TerminalOwner;
    /** Holds terminal colour probes off the borrowed input. */
    probeGate?: Pick<TerminalProbeGate, "lend" | "reclaim">;
    claimInterrupt?: (claim: () => boolean, nativeSignal?: boolean) => () => void;
    onRestoreFailure: () => void;
    onUnsettled?: (settleOriginal: () => Promise<boolean>) => void;
    run: (
      invocation: ExtensionVcsMutationInvocation,
      signal: AbortSignal,
      setInterrupt?: (handler: () => void) => void,
    ) => Promise<ExtensionVcsMutationProcessOutcome>;
    acknowledge?: typeof acknowledgeTerminalFailure;
    drain?: typeof drainTerminalInput;
    resetModes?: typeof resetEditorModes;
  },
): Promise<ExtensionVcsMutationProcessOutcome> {
  let result: ExtensionVcsMutationProcessOutcome = {
    started: false,
    exitCode: null,
    signal: null,
    wasInterrupted: false,
    terminal: "handed-over",
    terminalRestored: true,
    text: "",
  };
  let withdraw: (() => void) | undefined;
  let interrupt: (() => void) | undefined;
  // Nothing has started yet, so nothing is left to settle.
  let nativeSettled = true;
  /** Restore trusted UI input only after the command releases its terminal. */
  const restore = async () => {
    await (options.drain ?? drainTerminalInput)();
    if (!result.terminalRestored)
      throw new Error("The editor command has not safely released the terminal.");
    if (options.renderer.isDestroyed) throw new Error("The terminal renderer was destroyed.");
    resumeTerminalSession(options.renderer);
  };
  try {
    await options.probeGate?.lend();
    suspendTerminalSession(options.renderer);
    // Native SIGINT belongs to the foreground JJ/editor; SIGTERM/HUP still request host shutdown.
    withdraw = options.claimInterrupt?.(() => {
      interrupt?.();
      return true;
    }, true);
    nativeSettled = false;
    result = await options.run(invocation, signal, (handler) => {
      interrupt = handler;
    });
    nativeSettled = result.terminalRestored || !result.started;
    interrupt = undefined;
    if (result.started && (result.exitCode !== 0 || result.signal)) {
      (options.resetModes ?? resetEditorModes)();
      if (!signal.aborted) {
        // The command is gone, so an interrupt at the prompt is Hunk's again.
        withdraw?.();
        withdraw = undefined;
        await (options.acknowledge ?? acknowledgeTerminalFailure)(result.exitCode, signal);
      }
    }
  } catch (error) {
    result = { ...result, text: error instanceof Error ? error.message : String(error) };
  } finally {
    try {
      await restore();
    } catch (error) {
      process.stdin.pause();
      result = {
        ...result,
        terminalRestored: false,
        text: `${result.text}\nHunk could not restore terminal input: ${String(error)}`.trim(),
      };
      options.onRestoreFailure();
      // Without a receipt `mutationCoordinator.ts` takes the command for one that may still run, and
      // closing history would wait for it.
      if (nativeSettled) options.onUnsettled?.(async () => true);
    } finally {
      withdraw?.();
      options.probeGate?.reclaim();
    }
  }
  return result;
}
