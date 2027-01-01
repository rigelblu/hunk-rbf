import type { RepositoryLaunchContext } from "../core/run/repositorySelection";
import { RepositorySessionHost } from "./repository/RepositorySessionHost";
import { shouldUseMouseForApp, type ControllingTerminal } from "../core/process/terminal";
import { withinQuitLimit } from "../core/process/quitLimit";
import type { AppBootstrap } from "../core/bootstrap";
import { REVIEW_SHUTDOWN_SIGNALS } from "../core/process/shutdownSignals";
import { resolveStartupUpdateNotice } from "../core/process/updateNotice";
import {
  resolveSystemAppearanceMode,
  subscribeToSystemAppearanceMode,
} from "../core/theme/systemAppearance";
import { randomUUID } from "node:crypto";
import {
  createProgramResumeSession,
  resumeInput,
  type ProgramResumeEndCause,
  type ProgramResumeSession,
} from "../app/session/programResumeSession";
import { isResumeOwnerAlive } from "../app/session/resumeState";
import { createReviewSessionRuntime } from "../app/session/reviewRuntime";
import type { ResumedSessionLaunch } from "../app/startup";
import { createSessionReloadBounds } from "../app/session/reloadBounds";
import type { InteractiveSessionInitialization } from "../core/session/initialization";
import { createExtensionSession } from "../extensions/session";
import type { ExtensionLoadResult } from "../extensions/types";
import { HunkSessionHost, type StandaloneReviewSurfaceRoute } from "./session/HunkSessionHost";
import {
  runHunkSession,
  type ExternalQuitCause,
  type RendererInput,
} from "./session/runHunkSession";

export interface InteractiveAppInput {
  bootstrap: AppBootstrap<ExtensionLoadResult>;
  controllingTerminal: ControllingTerminal | null;
  initialization: InteractiveSessionInitialization;
  /** The terminal's Program Resume token, taken from the environment at process start. */
  programResumeToken?: string;
  /** The saved session this launch reopens, when it was started by `hunk resume`. */
  resumed?: ResumedSessionLaunch;
}

export interface InteractiveAppDeps {
  repositoryLaunch?: RepositoryLaunchContext;
  startupSignal?: AbortSignal;
  onReady?: () => void;
  createReviewRuntime?: typeof createReviewSessionRuntime;
  runSession?: typeof runHunkSession;
  quitLimitMs?: number;
  createResumeSession?: typeof createProgramResumeSession;
  isResumeOwnerAlive?: typeof isResumeOwnerAlive;
}

/** Signals a terminal sends when it ends the programs running in it. */
const TERMINAL_ENDED_SIGNALS: ReadonlySet<NodeJS.Signals> = new Set([
  "SIGHUP",
  "SIGTERM",
  "SIGPIPE",
]);

/** Return whether an external quit came from the terminal going away, not from the user. */
export function isTerminalEndedQuit(cause: ExternalQuitCause) {
  return (
    cause.kind === "disconnect" ||
    (cause.kind === "signal" && TERMINAL_ENDED_SIGNALS.has(cause.signal))
  );
}

/** Write one terminal report to stdout, ignoring a terminal that is already gone. */
function writeTerminalReport(sequence: string) {
  try {
    process.stdout.write(sequence);
  } catch {
    // A report is a hint; a closed terminal has nothing left to tell.
  }
}

/** Load and run the OpenTUI review app after startup has selected an interactive plan. */
export async function runInteractiveApp(
  {
    bootstrap,
    controllingTerminal,
    initialization,
    programResumeToken,
    resumed,
  }: InteractiveAppInput,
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

  // A session is tracked for resume when the terminal gave a token, or when this launch is itself
  // a resume and has saved state to restore. A resumed session keeps its id unless the process
  // that saved it is still running, which then still owns that id.
  const keepsResumedId =
    resumed !== undefined && !(deps.isResumeOwnerAlive ?? isResumeOwnerAlive)(resumed.owner);
  let resumeSession: ProgramResumeSession | undefined =
    programResumeToken || resumed
      ? (deps.createResumeSession ?? createProgramResumeSession)({
          token: programResumeToken,
          sessionId: keepsResumedId ? resumed.sessionId : randomUUID(),
          cwd: bootstrap.reloadContext.cwd,
          input: resumeInput(bootstrap),
          restoredReview: resumed?.review,
          write: writeTerminalReport,
        })
      : undefined;
  // Unknown until the session ends: a crash or a hangup keeps the record, only a quit clears it.
  let endCause: ProgramResumeEndCause = "terminal";
  let terminalWriter = writeTerminalReport;

  /** Prepare a new binding without reporting it until the repository switch commits. */
  const prepareResume = (route: StandaloneReviewSurfaceRoute) => {
    const next = (deps.createResumeSession ?? createProgramResumeSession)({
      token: programResumeToken,
      sessionId: route.runtime.hostClient.getRegistration().sessionId,
      cwd: route.bootstrap.reloadContext.cwd,
      input: resumeInput(route.bootstrap),
      write: terminalWriter,
    });
    return {
      binding: next,
      commit() {
        resumeSession?.end("user");
        resumeSession = next;
        next.start();
      },
    };
  };

  try {
    reviewRuntime = createReviewRuntime(bootstrap, bootstrap.reloadContext.cwd, {
      sessionId: resumeSession?.sessionId,
    });
    const initialRoute: StandaloneReviewSurfaceRoute = {
      kind: "review",
      instanceId: 1,
      bootstrap,
      runtime: reviewRuntime,
      extensionSession,
      ...(resumeSession ? { resume: resumeSession } : {}),
    };
    // Reported before the renderer takes the terminal, so the record exists from the first frame.
    resumeSession?.start();
    let terminalEnded = false;
    runnerOwnsFailureCleanup = true;
    const exitCode = await runSession({
      startupSignal: deps.startupSignal,
      onReady: deps.onReady,
      onExternalQuit: (cause) => {
        terminalEnded ||= isTerminalEndedQuit(cause);
      },
      onRawTerminalWriter: (write) => {
        terminalWriter = write;
        resumeSession?.setTerminalWriter(write);
      },
      onTerminalRegained: () => resumeSession?.terminalRegained(),
      stdin: rendererStdin,
      stdout: process.stdout,
      useMouse: shouldUseMouseForApp({
        hasControllingTerminal: Boolean(controllingTerminal),
      }),
      signals: REVIEW_SHUTDOWN_SIGNALS,
      onRendererDestroy: closeTerminal,
      onFailure: async () => {
        try {
          await withinQuitLimit(Promise.resolve(repositoryShutdown?.()), deps.quitLimitMs);
        } finally {
          try {
            reviewRuntime?.stop();
            runtimeCleanupAttempted = true;
          } finally {
            await withinQuitLimit(extensionSession.shutdown(), deps.quitLimitMs);
          }
        }
      },
      beforeTeardown: async () => {
        try {
          await withinQuitLimit(Promise.resolve(repositoryShutdown?.()), deps.quitLimitMs);
        } finally {
          await withinQuitLimit(extensionSession.shutdown(), deps.quitLimitMs);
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
            prepareResume={programResumeToken ? prepareResume : undefined}
            onRegisterShutdown={registerRepositoryShutdown}
          />
        ) : (
          <HunkSessionHost {...props} />
        );
      },
    });
    if (exitCode !== undefined) process.exitCode = exitCode;
    endCause = terminalEnded ? "terminal" : "user";
  } catch (error) {
    if (!runnerOwnsFailureCleanup)
      await withinQuitLimit(extensionSession.shutdown(), deps.quitLimitMs);
    throw error;
  } finally {
    if (!runtimeCleanupAttempted) reviewRuntime?.stop();
    // The renderer is gone, so a clear goes straight to the terminal again.
    resumeSession?.setTerminalWriter(writeTerminalReport);
    resumeSession?.end(endCause);
    closeTerminal();
  }
}
