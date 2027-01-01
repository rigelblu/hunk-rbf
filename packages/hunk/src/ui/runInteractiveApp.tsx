import type { RepositoryLaunchContext } from "../core/run/repositorySelection";
import { RepositorySessionHost } from "./repository/RepositorySessionHost";
import { shouldUseMouseForApp, type ControllingTerminal } from "../core/process/terminal";
import { withinQuitLimit } from "../core/process/quitLimit";
import type { AppBootstrap } from "../core/bootstrap";
import { resolveStartupUpdateNotice } from "../core/process/updateNotice";
import {
  resolveSystemAppearanceMode,
  subscribeToSystemAppearanceMode,
} from "../core/theme/systemAppearance";
import { createReviewSessionRuntime } from "../app/session/reviewRuntime";
import { createSessionReloadBounds } from "../app/session/reloadBounds";
import type { InteractiveSessionInitialization } from "../core/session/initialization";
import { createExtensionSession } from "../extensions/session";
import type { ExtensionLoadResult } from "../extensions/types";
import { HunkSessionHost, type StandaloneReviewSurfaceRoute } from "./session/HunkSessionHost";
import { runHunkSession, type RendererInput } from "./session/runHunkSession";

export interface InteractiveAppInput {
  bootstrap: AppBootstrap<ExtensionLoadResult>;
  controllingTerminal: ControllingTerminal | null;
  initialization: InteractiveSessionInitialization;
}

export interface InteractiveAppDeps {
  repositoryLaunch?: RepositoryLaunchContext;
  startupSignal?: AbortSignal;
  onReady?: () => void;
  createReviewRuntime?: typeof createReviewSessionRuntime;
  runSession?: typeof runHunkSession;
  quitLimitMs?: number;
}

// Leave fatal process faults to their default OS disposition.
export const APP_SHUTDOWN_SIGNALS: NodeJS.Signals[] =
  process.platform === "win32"
    ? ["SIGINT", "SIGTERM", "SIGBREAK"]
    : ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT", "SIGPIPE"];

/** Load and run the OpenTUI review app after startup has selected an interactive plan. */
export async function runInteractiveApp(
  { bootstrap, controllingTerminal, initialization }: InteractiveAppInput,
  deps: InteractiveAppDeps = {},
): Promise<void> {
  const createReviewRuntime = deps.createReviewRuntime ?? createReviewSessionRuntime;
  const runSession = deps.runSession ?? runHunkSession;
  // Checked structurally so a controlling-terminal input missing a renderer member fails to compile.
  const rendererStdin: RendererInput = controllingTerminal?.stdin ?? process.stdin;
  let terminalClosed = false;
  const closeTerminal = () => {
    if (terminalClosed) return;
    terminalClosed = true;
    controllingTerminal?.close();
  };
  if (!bootstrap.extensions) {
    controllingTerminal?.close();
    throw new Error("Interactive review startup did not provide extension authority.");
  }
  const extensionSession = createExtensionSession(
    bootstrap.extensions,
    createSessionReloadBounds(bootstrap, { cwd: bootstrap.reloadContext.cwd }).defaultCwd,
  );
  let repositoryShutdown: (() => Promise<void>) | undefined;
  const registerRepositoryShutdown = (shutdown: () => Promise<void>) => {
    repositoryShutdown = shutdown;
  };
  let reviewRuntime: ReturnType<typeof createReviewSessionRuntime> | undefined;
  let runnerOwnsFailureCleanup = false;
  let runtimeCleanupAttempted = false;

  try {
    reviewRuntime = createReviewRuntime(bootstrap, bootstrap.reloadContext.cwd);
    const initialRoute: StandaloneReviewSurfaceRoute = {
      kind: "review",
      instanceId: 1,
      bootstrap,
      runtime: reviewRuntime,
      extensionSession,
    };
    runnerOwnsFailureCleanup = true;
    const exitCode = await runSession({
      startupSignal: deps.startupSignal,
      onReady: deps.onReady,
      stdin: rendererStdin,
      stdout: process.stdout,
      useMouse: shouldUseMouseForApp({
        hasControllingTerminal: Boolean(controllingTerminal),
      }),
      signals: APP_SHUTDOWN_SIGNALS,
      onRendererDestroy: closeTerminal,
      onFailure: async () => {
        try {
          await withinQuitLimit(Promise.resolve(repositoryShutdown?.()), deps.quitLimitMs);
        } finally {
          try {
            reviewRuntime?.stop();
            runtimeCleanupAttempted = true;
          } finally {
            await extensionSession.shutdown();
          }
        }
      },
      beforeTeardown: async () => {
        try {
          await withinQuitLimit(Promise.resolve(repositoryShutdown?.()), deps.quitLimitMs);
        } finally {
          await extensionSession.shutdown();
          if (!runtimeCleanupAttempted) {
            reviewRuntime?.stop();
            runtimeCleanupAttempted = true;
          }
        }
      },
      render: ({ externalQuitSignal, finish, claimInterrupt }) => {
        const props = {
          initialRoute,
          initialization,
          externalQuitSignal,
          claimInterrupt,
          onQuit: finish,
          startupNoticeResolver: resolveStartupUpdateNotice,
          systemAppearanceResolver: resolveSystemAppearanceMode,
          systemAppearanceSubscriber: subscribeToSystemAppearanceMode,
        };
        return deps.repositoryLaunch ? (
          <RepositorySessionHost
            {...props}
            launch={deps.repositoryLaunch}
            onRegisterShutdown={registerRepositoryShutdown}
          />
        ) : (
          <HunkSessionHost {...props} />
        );
      },
    });
    if (exitCode !== undefined) process.exitCode = exitCode;
  } catch (error) {
    if (!runnerOwnsFailureCleanup) await extensionSession.shutdown();
    throw error;
  } finally {
    if (!runtimeCleanupAttempted) reviewRuntime?.stop();
    closeTerminal();
  }
}
