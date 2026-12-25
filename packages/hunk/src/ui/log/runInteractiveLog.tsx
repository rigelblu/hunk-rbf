import { withinQuitLimit } from "../../core/process/quitLimit";
import { HunkUserError } from "../../core/run/errors";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import {
  resolveSystemAppearanceMode,
  subscribeToSystemAppearanceMode,
} from "../../core/theme/systemAppearance";
import type { InteractiveHistoryRuntime } from "../history/types";
import { HunkSessionHost, type HistorySurfaceRoute } from "../session/HunkSessionHost";
import { runHunkSession } from "../session/runHunkSession";
import { LogController } from "./controller";

export const LOG_SHUTDOWN_SIGNALS: NodeJS.Signals[] =
  process.platform === "win32"
    ? ["SIGINT", "SIGTERM", "SIGBREAK"]
    : ["SIGINT", "SIGTERM", "SIGHUP"];

/** Translate terminal shutdown signals to conventional shell exit codes. */
export function logSignalExitCode(signal: NodeJS.Signals) {
  return signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143;
}

/** Browse history and fresh commit reviews inside one renderer and one stable React root. */
export async function runInteractiveLog(
  runtime: InteractiveHistoryRuntime,
  {
    stdin = process.stdin,
    stdout = process.stdout,
    quitLimitMs,
    runSession = runHunkSession,
  }: {
    stdin?: NodeJS.ReadStream;
    stdout?: NodeJS.WriteStream;
    quitLimitMs?: number;
    runSession?: typeof runHunkSession;
  } = {},
) {
  if (!stdin.isTTY || !stdout.isTTY || typeof stdin.setRawMode !== "function") {
    try {
      await runtime.close();
    } finally {
      await runtime.extensionSession.shutdown();
    }
    throw new HunkUserError("The `hunk log` browser requires a terminal.", [
      "Use `hunk log --static` to force scrollback output.",
    ]);
  }

  const controller = new LogController(runtime);
  const initialRoute: HistorySurfaceRoute = { kind: "history", controller, runtime };

  let runnerOwnsCleanup = false;
  let pendingWork: Promise<unknown> | undefined;
  try {
    const startupSetting = runtime.initialHistoryInput
      ? "history_revset"
      : runtime.initialHistoryView === "jj"
        ? "history_view"
        : undefined;
    try {
      const loaded = await controller.loadMore({ throwOnError: startupSetting !== undefined });
      if (!loaded && startupSetting) throw new Error(controller.getSnapshot().notice);
    } catch (error) {
      if (!startupSetting) throw error;
      throw new HunkUserError(
        `Configured ${startupSetting} could not load: ${sanitizeTerminalLine(error instanceof Error ? error.message : String(error))}`,
        [
          startupSetting === "history_revset"
            ? "Correct history_revset in your Hunk config, or remove it to use the default history."
            : "Correct history_view in your Hunk config, or remove it to use the default view.",
        ],
      );
    }
    runnerOwnsCleanup = true;
    const exitCode = await runSession({
      stdin,
      stdout,
      useMouse: true,
      signals: LOG_SHUTDOWN_SIGNALS,
      signalExitCode: logSignalExitCode,
      interruptExitCode: 130,
      beforeTeardown: async () => {
        try {
          // Work that ends here after all is no reason to say that something may still be running.
          await withinQuitLimit(
            Promise.all([controller.close(), pendingWork?.catch(() => undefined)]),
            quitLimitMs,
          );
        } finally {
          await runtime.extensionSession.shutdown();
        }
      },
      render: ({ externalQuitSignal, finish, claimInterrupt }) => (
        <HunkSessionHost
          initialRoute={initialRoute}
          initialization={runtime.initialization}
          externalQuitSignal={externalQuitSignal}
          claimInterrupt={claimInterrupt}
          onQuit={finish}
          onQuitPending={(work) => {
            pendingWork = work;
          }}
          systemAppearanceResolver={resolveSystemAppearanceMode}
          systemAppearanceSubscriber={subscribeToSystemAppearanceMode}
        />
      ),
    });
    if (exitCode !== undefined) process.exitCode = exitCode;
  } catch (error) {
    if (!runnerOwnsCleanup) {
      try {
        try {
          await withinQuitLimit(controller.close(), quitLimitMs);
        } finally {
          await runtime.extensionSession.shutdown();
        }
      } catch {
        // Both owners must retire; cleanup errors cannot replace the startup failure.
      }
    }
    throw error;
  }
}
