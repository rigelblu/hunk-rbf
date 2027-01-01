import { formatDiffLineMetadataHandshake } from "./core/process/diffLineMetadata";
import {
  captureRepositoryLaunch,
  captureResumedRepositoryLaunch,
} from "./app/repositorySwitch/input";
import { parseCli } from "./app/cli";
import { openControllingTerminal } from "./core/process/terminal";
import { createAgentContextStdinReader } from "./app/repositoryDiscovery/input";
import {
  anchorRepositorySelectionInput,
  type RepositorySelectionPlan,
} from "./app/repositoryDiscovery/startup";
import {
  RepositoryDiscoveryController,
  createDiscoveryDependencies,
  revalidateRepository,
} from "./app/repositoryDiscovery/controller";
import { pagePlainText } from "./core/process/pager";
import { explainNativeLibraryError } from "./core/process/nativeLibraryError";
import { reportCliFailure } from "./core/process/quitLimit";
import { writeStdout } from "./core/process/stdout";
import { prepareStartupPlan } from "./app/startup";
import { sanitizeTerminalLine, sanitizeTerminalText } from "./lib/terminalText";

/**
 * How long a review's loader has the thread to itself before UI modules start to load.
 *
 * Evaluating them blocks the event loop for longer than Git needs to start, so going first would
 * hold back the subprocesses this overlap is meant to hide behind.
 */
const INTERACTIVE_PRELOAD_DELAY_MS = 35;

/**
 * Load the interactive app while its changeset loads.
 *
 * Runs only once startup has settled on an interactive review. Failures are left for the real
 * imports below, which report them.
 */
function preloadInteractiveReview() {
  import("./highlightWorkerClient")
    .then(({ startHighlightWorker }) => startHighlightWorker())
    .catch(() => {});
  // Unreferenced, so a load that fails at once is not held open for modules nobody will use.
  setTimeout(() => {
    import("./ui/runInteractiveApp").catch(() => {});
  }, INTERACTIVE_PRELOAD_DELAY_MS).unref();
}

/**
 * Build a yes/no prompt for commands that must confirm destructive work. A confirmation needs a
 * real terminal on both sides; piped runs pass `--yes` instead and get no prompt function.
 */
async function createTerminalConfirm() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;
  const readline = await import("node:readline/promises");
  return async (question: string) => {
    const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await prompt.question(question);
      return ["y", "yes"].includes(answer.trim().toLowerCase());
    } finally {
      prompt.close();
    }
  };
}

/**
 * Build the `hunk feedback` prompt, which reads its answer from the terminal rather than stdin.
 *
 * A piped message (`... | hunk feedback --file -`) leaves stdin to the pipe, so the answer comes
 * from the controlling terminal behind stdout or stderr instead: the device `hunk pager` already
 * uses. Piped stdin is never read as the answer. Returns undefined when no terminal can be opened,
 * which the command treats as "cannot confirm".
 */
async function createFeedbackConfirm() {
  const readline = await import("node:readline/promises");
  if (process.stdin.isTTY) {
    return async (question: string) => {
      const prompt = readline.createInterface({ input: process.stdin, output: process.stderr });
      try {
        return ["y", "yes"].includes((await prompt.question(question)).trim().toLowerCase());
      } finally {
        prompt.close();
      }
    };
  }

  const probe = openControllingTerminal();
  if (!probe) {
    return undefined;
  }
  // Only proves a terminal exists; each prompt opens and closes its own handle.
  probe.close();

  return async (question: string) => {
    const terminal = openControllingTerminal();
    if (!terminal) return false;
    const prompt = readline.createInterface({
      input: terminal.stdin,
      output: process.stderr,
      terminal: false,
    });
    try {
      process.stderr.write(question);
      const answer = await new Promise<string>((resolve) => {
        prompt.once("line", resolve);
        prompt.once("close", () => resolve(""));
      });
      return ["y", "yes"].includes(answer.trim().toLowerCase());
    } finally {
      prompt.close();
      terminal.close();
    }
  };
}

async function main(entrypoint: string | URL, programResumeToken?: string) {
  const startup = new AbortController();
  const readAgentContextStdin = createAgentContextStdinReader(
    () => Bun.stdin.stream(),
    startup.signal,
  );
  const abort = () => startup.abort(new Error("Startup interrupted."));
  const signals: NodeJS.Signals[] =
    process.platform === "win32"
      ? ["SIGINT", "SIGTERM", "SIGBREAK"]
      : ["SIGINT", "SIGTERM", "SIGHUP"];
  const originalInput = await parseCli(process.argv);
  const repositoryLaunch = captureRepositoryLaunch(originalInput, process.cwd(), entrypoint);
  const nativeReview =
    (originalInput.kind === "vcs" || originalInput.kind === "show") &&
    (!originalInput.options.vcs || ["git", "jj"].includes(originalInput.options.vcs));
  const terminal =
    nativeReview && process.stdout.isTTY && !process.stdin.isTTY ? openControllingTerminal() : null;
  const ownsStartupSignals =
    originalInput.kind === "history"
      ? !originalInput.static && Boolean(process.stdin.isTTY && process.stdout.isTTY)
      : nativeReview && Boolean(process.stdout.isTTY && (process.stdin.isTTY || terminal));
  // One invocation owns the controlling stream; each renderer still retires all listeners/raw mode.
  // Reopening Bun tty streams between failed attempts can leave the next reader without input.
  const borrowedTerminal = terminal ? { stdin: terminal.stdin, close: () => undefined } : null;
  if (ownsStartupSignals) for (const signal of signals) process.on(signal, abort);
  const releaseSignals = () => {
    for (const signal of signals) process.off(signal, abort);
  };
  let mounted = false;
  const ready = () => {
    mounted = true;
    releaseSignals();
  };
  let recovery: RepositorySelectionPlan | undefined;
  try {
    let startupPlan = await prepareStartupPlan(process.argv, {
      parseCliImpl: (argv) =>
        argv === process.argv ? Promise.resolve(originalInput) : parseCli(argv),
      allowRepositoryDiscovery: true,
      onInteractiveReviewLoading: preloadInteractiveReview,
      signal: ownsStartupSignals ? startup.signal : undefined,
      readAgentContextStdin: ownsStartupSignals ? readAgentContextStdin : undefined,
      openControllingTerminalImpl: borrowedTerminal ? () => borrowedTerminal : undefined,
    });
    for (;;) {
      try {
        if (startupPlan.kind === "repository-selection") {
          const plan = startupPlan;
          // Only a chosen checkout can recover here; a broken chooser must report its own error.
          recovery = undefined;
          const { runRepositorySelector } = await import("./ui/repository/runRepositorySelector");
          const discovery = new RepositoryDiscoveryController(
            plan.cwd,
            createDiscoveryDependencies(entrypoint),
            plan.provider,
            undefined,
            plan.recovery,
          );
          const selection = await runRepositorySelector(
            plan,
            discovery,
            startup.signal,
            terminal?.stdin,
          );
          if (!selection.target || startup.signal.aborted) {
            return {
              startupExitCode: startup.signal.aborted ? 130 : (selection.code ?? 0),
              forceExit: Boolean(terminal),
            };
          }
          recovery = {
            ...plan,
            recovery: {
              results: selection.results,
              reason: "Repository changed or is no longer available. Retry the search.",
            },
          };
          if (
            !(await revalidateRepository(
              selection.target,
              createDiscoveryDependencies(entrypoint),
              startup.signal,
              plan.provider,
            ))
          )
            throw new Error("Repository changed or is no longer available. Retry the search.");
          const input = anchorRepositorySelectionInput(plan.input, plan.cwd);
          startupPlan = await prepareStartupPlan(process.argv, {
            parseCliImpl: async () => input,
            cwd: selection.target.canonicalPath,
            repositorySelectionResolved: true,
            onInteractiveReviewLoading: preloadInteractiveReview,
            readAgentContextStdin,
            openControllingTerminalImpl: borrowedTerminal ? () => borrowedTerminal : undefined,
            signal: startup.signal,
          });
          continue;
        }

        if (startupPlan.kind === "help") {
          writeStdout(startupPlan.text);
          process.exit(0);
        }

        if (startupPlan.kind === "extension-cli-exit") {
          process.exitCode = startupPlan.exitCode;
          return;
        }

        if (startupPlan.kind === "daemon-serve") {
          const { serveSessionBrokerDaemon } = await import("./session/broker/brokerServer");
          const server = await serveSessionBrokerDaemon();
          await server.stopped;
          return;
        }

        if (startupPlan.kind === "daemon-control") {
          const { runDaemonControlCommand } = await import("./session/agent/daemonCommands");
          process.exit(
            await runDaemonControlCommand(startupPlan.input, {
              stdout: (text) => writeStdout(text),
              stderr: (text) => process.stderr.write(text),
              confirm: await createTerminalConfirm(),
            }),
          );
        }

        if (startupPlan.kind === "session-command") {
          // Leave session wire schemas unloaded for other commands.
          const [{ runSessionCommand }, { DaemonBuildMismatchError }, { stringifyJson }] =
            await Promise.all([
              import("./session/agent/commands"),
              import("./session/agent/errors"),
              import("./session/agent/cliClient"),
            ]);
          try {
            writeStdout(await runSessionCommand(startupPlan.input));
          } catch (error) {
            // Agents parse `--json` output; a build mismatch is a decision point for them, so it is
            // returned in-band as a structured error rather than only as text on stderr.
            if (startupPlan.input.output === "json" && error instanceof DaemonBuildMismatchError) {
              writeStdout(stringifyJson({ error }));
              process.exit(1);
            }
            throw error;
          }
          process.exit(0);
        }

        if (startupPlan.kind === "extension-manage") {
          const { runExtensionManageCommand } = await import("./extensions/manage/cli");
          process.exit(
            await runExtensionManageCommand(startupPlan.input, {
              stdout: (text) => writeStdout(text),
              stderr: (text) => process.stderr.write(text),
              confirm: await createTerminalConfirm(),
            }),
          );
        }

        if (startupPlan.kind === "self-update") {
          const { runSelfUpdateCommand } = await import("./core/install/selfUpdate");
          process.exit(
            await runSelfUpdateCommand(startupPlan.input, {
              stdout: (text) => writeStdout(text),
              stderr: (text) => process.stderr.write(text),
            }),
          );
        }

        if (startupPlan.kind === "feedback") {
          const [{ runFeedbackCommand }, { resolveFeedbackEnabled }] = await Promise.all([
            import("./core/feedback/runFeedbackCommand"),
            import("./core/run/config"),
          ]);
          process.exit(
            await runFeedbackCommand(startupPlan.input, {
              stdout: (text) => writeStdout(text),
              stderr: (text) => process.stderr.write(text),
              feedbackEnabled: resolveFeedbackEnabled(),
              confirm: await createFeedbackConfirm(),
              // The form needs a real terminal on both sides; piped runs must pass a message instead.
              openForm:
                process.stdin.isTTY && process.stdout.isTTY
                  ? async (initial) =>
                      (await import("./ui/feedback/runFeedbackForm")).runFeedbackForm(initial)
                  : undefined,
            }),
          );
        }

        if (startupPlan.kind === "markup-guide") {
          const { runMarkupGuideCommand } = await import("./ui/lib/stml/cli");
          process.exit(runMarkupGuideCommand({ stdout: (text) => writeStdout(text) }));
        }

        if (startupPlan.kind === "markup-render") {
          const { runMarkupRenderCommand } = await import("./ui/lib/stml/cli");
          process.exit(
            await runMarkupRenderCommand(startupPlan.input, {
              stdout: (text) => writeStdout(text),
              stderr: (text) => process.stderr.write(text),
              stdoutIsTTY: Boolean(process.stdout.isTTY),
              readStdinText: () => new Response(Bun.stdin.stream()).text(),
            }),
          );
        }

        if (startupPlan.kind === "documents") {
          const { runDocumentBrowser } = await import("./ui/documents/runDocumentBrowser");
          await runDocumentBrowser(startupPlan.bootstrap);
          return;
        }

        if (startupPlan.kind === "status-static") {
          const { runStaticStatus } = await import("./ui/status/runStaticStatus");
          await runStaticStatus(startupPlan.bootstrap);
          return;
        }

        if (startupPlan.kind === "status-interactive") {
          const { runInteractiveStatus } = await import("./ui/status/runInteractiveStatus");
          await runInteractiveStatus(startupPlan.bootstrap, {
            startupSignal: startup.signal,
            onReady: ready,
          });
          return;
        }

        if (startupPlan.kind === "history-static") {
          const { runStaticHistory } = await import("./ui/history/runStaticHistory");
          await runStaticHistory(startupPlan.bootstrap);
          return;
        }

        if (startupPlan.kind === "history-interactive") {
          const { runInteractiveHistory } = await import("./ui/history/runInteractiveHistory");
          await runInteractiveHistory(startupPlan.bootstrap, {
            startupSignal: startup.signal,
            onReady: ready,
            throwInitialErrors: Boolean(recovery),
            repositoryLaunch: repositoryLaunch
              ? { ...repositoryLaunch, searchFolder: recovery?.cwd }
              : undefined,
          });
          return;
        }

        if (startupPlan.kind === "plain-text-pager") {
          await pagePlainText(startupPlan.text);
          process.exit(0);
        }

        if (startupPlan.kind === "passthrough") {
          writeStdout(
            (startupPlan.diffLineMetadata ? formatDiffLineMetadataHandshake() : "") +
              sanitizeTerminalText(startupPlan.text, {
                preserveAnsiStyle: startupPlan.preserveColor,
              }),
          );
          process.exit(0);
        }

        if (startupPlan.kind === "static-diff-pager") {
          const { renderStaticDiffPager } = await import("./ui/staticDiffPager");
          writeStdout(
            await renderStaticDiffPager(startupPlan.text, startupPlan.options, {
              customThemes: startupPlan.customThemes,
              diffLineMetadata: startupPlan.diffLineMetadata === true,
              stderr: process.stderr,
            }),
          );
          process.exit(0);
        }

        if (startupPlan.kind === "static-diff") {
          const [{ renderStaticDiff }, { retireExtensionLoadResult }] = await Promise.all([
            import("./ui/staticDiffPager"),
            import("./extensions/events"),
          ]);
          try {
            for (const notice of startupPlan.bootstrap.startupNotices ?? []) {
              process.stderr.write(`hunk: warning: ${sanitizeTerminalLine(notice.message)}\n`);
            }
            writeStdout(
              await renderStaticDiff(
                startupPlan.bootstrap.changeset,
                startupPlan.bootstrap.input.options,
                {
                  customThemes: startupPlan.bootstrap.customThemes,
                  color: false,
                  preserveFullLines: true,
                },
              ),
            );
          } finally {
            await retireExtensionLoadResult(startupPlan.bootstrap.extensions);
          }
          process.exit(0);
        }

        if (startupPlan.kind === "web") {
          // No OpenTUI and no highlight worker: a headless review renders nothing in this process.
          const { runHeadlessReview } = await import("./app/session/headlessReviewRunner");
          ready();
          process.exit(
            await runHeadlessReview(
              startupPlan.bootstrap as Parameters<typeof runHeadlessReview>[0],
            ),
          );
        }

        if (startupPlan.kind !== "app") {
          throw new Error("Unreachable startup plan.");
        }

        // Compile grammars while OpenTUI loads.
        const { warmHighlightWorkerForLaunch } =
          await import("./ui/diff/worker/highlightWorkerWarmup");
        warmHighlightWorkerForLaunch(
          startupPlan.bootstrap.changeset.files,
          startupPlan.initialization.theme,
        );

        // OpenTUI stays behind the interactive plan so headless commands never materialize its embedded
        // native library. The shared interactive runner owns the highlighting worker and terminal until
        // the mounted surface acknowledges graceful shutdown.
        const { runInteractiveApp } = await import("./ui/runInteractiveApp");
        const reviewLaunch = startupPlan.resumed
          ? captureResumedRepositoryLaunch(startupPlan.bootstrap, entrypoint)
          : repositoryLaunch;
        await runInteractiveApp(
          { ...startupPlan, programResumeToken },
          {
            startupSignal: startup.signal,
            onReady: ready,
            repositoryLaunch: reviewLaunch
              ? { ...reviewLaunch, searchFolder: recovery?.cwd }
              : undefined,
          },
        );
        return;
      } catch (error) {
        if (startup.signal.aborted) throw error;
        if (!recovery || mounted) throw error;
        startupPlan = {
          ...recovery,
          recovery: {
            results: recovery.recovery?.results ?? [],
            reason: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }
  } catch (error) {
    if (startup.signal.aborted && !mounted)
      return { startupExitCode: 130, forceExit: Boolean(terminal) };
    throw error;
  } finally {
    releaseSignals();
    terminal?.close();
  }
}

/** Dispatch a CLI invocation from the source or self-contained compiled worker-aware entrypoint. */
export async function runCli(entrypoint: string | URL, programResumeToken?: string) {
  const outcome = await main(entrypoint, programResumeToken).catch((error) =>
    reportCliFailure(explainNativeLibraryError(error)),
  );
  // Bun can retain a blocking custom-tty read after stream.destroy(). Cancellation has already
  // joined application cleanup and restored the terminal in main; terminate that native read now.
  if (outcome) {
    process.exitCode = outcome.startupExitCode;
    if (outcome.forceExit) process.exit(outcome.startupExitCode);
  }
}
