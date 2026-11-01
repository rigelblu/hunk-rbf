import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const hunkCommand = process.env.HUNK_TEST_EXECUTABLE
  ? [resolve(root, process.env.HUNK_TEST_EXECUTABLE)]
  : [process.execPath, join(root, "packages/hunk/src/main.tsx")];
const acknowledgement = "\x1b]777;hunk-watch-first-key-ack\x07";

interface FirstInteractionWatchTestFixture {
  temporary: string;
  fixture: string;
  config: string;
  extension: string;
}

type WatchTestCleanupOutcome = { ok: true } | { ok: false; error: unknown };

let preparedFixture: FirstInteractionWatchTestFixture | undefined;
let caseStarted = false;
let finishCaseCleanup!: (outcome: WatchTestCleanupOutcome) => void;
const caseCleanup = new Promise<WatchTestCleanupOutcome>((resolveCleanup) => {
  finishCaseCleanup = resolveCleanup;
});

/** Bound the hook's wait without deleting files a timed-out case may still use. */
async function waitForTestWatchCleanup(temporary: string) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = performance.now() + 3_000;
  const expired = () =>
    new Error(`Watch PTY cleanup did not settle; retained fixture: ${temporary}`);
  try {
    const outcome = await Promise.race([
      caseCleanup,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(expired()), 3_000);
      }),
    ]);
    // An overdue timer can lose to a cleanup microtask after synchronous work blocks the loop.
    if (performance.now() >= deadline) throw expired();
    return outcome;
  } finally {
    clearTimeout(timeout);
  }
}

/** Build a warm-index checkout without hiding watcher cost behind a large dirty diff. */
function createTestFirstInteractionWatchFixture(directory: string) {
  const git = (args: string[], allowed = [0]) => {
    const result = spawnSync("git", args, {
      cwd: directory,
      encoding: "utf8",
      timeout: 2_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" },
    });
    if (!allowed.includes(result.status ?? -1)) {
      throw new Error(
        `Watch fixture Git command failed: ${JSON.stringify({
          args,
          status: result.status,
          signal: result.signal,
          error: result.error?.message ?? null,
          stderr: result.stderr,
        })}`,
        { cause: result.error },
      );
    }
  };
  git(["init", "-q"]);
  writeFileSync(join(directory, ".gitignore"), "node_modules/\n");
  for (let branch = 0; branch < 20; branch++) {
    let child = join(directory, `b${branch}`);
    for (let depth = 0; depth < 100; depth++) {
      mkdirSync(child);
      writeFileSync(join(child, "file.txt"), "before\n");
      child = join(child, "d");
    }
  }
  git(["add", "."]);
  git([
    "-c",
    "user.name=Hunk Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  ]);
  writeFileSync(join(directory, "b0", "file.txt"), "after\n");
  git(["update-index", "--refresh"], [0, 1]);
}

// Fixture I/O has its own hook budget; the case budget measures terminal interaction.
beforeAll(() => {
  if (process.platform === "win32") return;
  const temporary = mkdtempSync(join(tmpdir(), "hunk-watch-first-key-"));
  const fixture = join(temporary, "repo");
  const config = join(temporary, "config");
  const extension = join(temporary, "first-key.ts");
  preparedFixture = { temporary, fixture, config, extension };
  mkdirSync(fixture);
  mkdirSync(join(config, "hunk"), { recursive: true });
  createTestFirstInteractionWatchFixture(fixture);
  writeFileSync(join(config, "hunk", "config.toml"), "watch = true\n");
  // Explicit --extension consent loads only test-owned code. writeSync bypasses the TUI's
  // stdout interception; the OSC acknowledgement originates inside real command dispatch.
  writeFileSync(
    extension,
    `import { writeSync } from "node:fs";
export default function (hunk) {
  hunk.registerCommand({ id: "ack", title: "Acknowledge test input", key: "f9" }, (ctx) => {
    writeSync(1, ${JSON.stringify(acknowledgement)});
    ctx.commands.execute("hunk.app.toggleHelp");
  });
}\n`,
  );
}, 120_000);

afterAll(async () => {
  if (!preparedFixture) return;
  // Bun can run this hook after a case timeout while that case's finally is still pending.
  if (caseStarted) {
    const outcome = await waitForTestWatchCleanup(preparedFixture.temporary);
    if (!outcome.ok) {
      throw new Error(`Watch PTY cleanup failed; retained fixture: ${preparedFixture.temporary}`, {
        cause: outcome.error,
      });
    }
  }
  rmSync(preparedFixture.temporary, { recursive: true, force: true });
}, 120_000);

// Bun's PTY API is Unix-only. In particular, this exercises Linux's portable watcher backend.
test.skipIf(process.platform === "win32")(
  "answers the first painted frame's key while starting a deeply nested watch",
  async () => {
    const { fixture, config, extension } = preparedFixture!;
    caseStarted = true;
    let terminal: Bun.Terminal | undefined;
    let child: ReturnType<typeof Bun.spawn> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let tearingDown = false;
    let interactionVerified = false;
    let primaryFailure: { error: unknown } | undefined;
    let childCleanupFailure: { error: unknown } | undefined;
    let output = "";
    let observedBytes = 0;
    let spawnStartedAt: number | undefined;
    let firstRawAt: number | undefined;
    try {
      let sentAt: number | undefined;
      let latency: number | undefined;
      let visibleLatency: number | undefined;
      let resolveInteraction!: () => void;
      let rejectInteraction!: (error: Error) => void;
      const interaction = new Promise<void>((resolvePromise, reject) => {
        resolveInteraction = resolvePromise;
        rejectInteraction = reject;
      });
      watchdog = setTimeout(() => rejectInteraction(new Error("No first frame within 3 s")), 3_000);
      const terminalOptions: Bun.TerminalOptions = {
        cols: 120,
        rows: 30,
        name: "xterm-truecolor",
        data(pty, bytes) {
          if (tearingDown) return;
          firstRawAt ??= performance.now();
          observedBytes += bytes.length;
          output += Buffer.from(bytes).toString();
          const text = stripVTControlCharacters(output);
          if (sentAt === undefined && text.includes("File  View")) {
            sentAt = performance.now();
            // No idle wait, warmup, retry, or second key before the dispatch acknowledgement.
            pty.write("\x1b[20~");
            clearTimeout(watchdog);
            watchdog = setTimeout(
              () => rejectInteraction(new Error("No first-key ACK within 1 s")),
              1_000,
            );
          }
          if (sentAt !== undefined && latency === undefined && output.includes(acknowledgement)) {
            latency = performance.now() - sentAt;
            console.log(`first-key dispatch ACK: ${latency.toFixed(1)} ms (${process.platform})`);
            clearTimeout(watchdog);
            watchdog = setTimeout(
              () => rejectInteraction(new Error("No ordinary help response within 2 s")),
              2_000,
            );
          }
          if (
            latency !== undefined &&
            visibleLatency === undefined &&
            text.includes("Controls help")
          ) {
            visibleLatency = performance.now() - sentAt!;
            resolveInteraction();
          }
        },
      };
      spawnStartedAt = performance.now();
      child = Bun.spawn(
        [...hunkCommand, "diff", "--theme", "github-dark-default", "--extension", extension],
        {
          cwd: fixture,
          // Inline PTY options give the child its own controlling terminal and process group.
          terminal: terminalOptions,
          env: {
            ...process.env,
            XDG_CONFIG_HOME: config,
            HUNK_MCP_DISABLE: "1",
            HUNK_DISABLE_UPDATE_NOTICE: "1",
            TERM: "xterm-truecolor",
            NO_COLOR: undefined,
          },
        },
      );
      terminal = child.terminal;
      await interaction;
      expect(output.split(acknowledgement)).toHaveLength(2);
      console.log(`first-key visible help: ${visibleLatency!.toFixed(1)} ms (${process.platform})`);
      expect(latency).toBeLessThanOrEqual(250);
      // Dispatch can beat the initial traversal even on main; bound the first key's actual
      // UI response too, or an early ACK would hide starvation of the requested render.
      expect(visibleLatency).toBeLessThanOrEqual(750);
      interactionVerified = true;
    } catch (error) {
      const diagnostics = {
        command: hunkCommand,
        observedBeforeFailureBytes: observedBytes,
        firstRawMsFromSpawnBegin:
          firstRawAt !== undefined && spawnStartedAt !== undefined
            ? firstRawAt - spawnStartedAt
            : null,
        elapsedMsFromSpawnBegin:
          spawnStartedAt === undefined ? null : performance.now() - spawnStartedAt,
        lastObservedOutput: stripVTControlCharacters(output).slice(-300),
      };
      primaryFailure = {
        error: new Error(
          `${error instanceof Error ? error.message : String(error)}\nWatch PTY diagnostics: ${JSON.stringify(diagnostics)}`,
          { cause: error },
        ),
      };
    } finally {
      tearingDown = true;
      clearTimeout(watchdog);
      try {
        if (child) {
          let forcedTermination = false;
          // Reap remaining members of Hunk's own PTY group after requesting shutdown.
          // Detached provider cleanup requires the verified graceful shutdown below.
          if (child.exitCode === null) {
            try {
              process.kill(-child.pid, "SIGTERM");
            } catch {
              child.kill("SIGTERM");
            }
            await Promise.race([child.exited, Bun.sleep(500)]);
          }
          try {
            process.kill(-child.pid, "SIGKILL");
            forcedTermination = true;
          } catch {
            if (child.exitCode === null) {
              child.kill("SIGKILL");
              forcedTermination = true;
            }
          }
          // Signal termination can resolve exited while leaving the numeric exitCode null.
          const exited = await Promise.race([
            child.exited.then(() => true),
            Bun.sleep(500).then(() => false),
          ]);
          expect(exited).toBeTrue();
          // Verified mounted interaction plus ordinary shutdown joins the repository's watch work.
          // Early or forced exit cannot attest detached provider cleanup, so retain its fixture.
          const exitCode = await child.exited;
          if (
            !interactionVerified ||
            forcedTermination ||
            exitCode !== 0 ||
            child.signalCode !== null
          ) {
            childCleanupFailure = { error: new Error("Watch repository shutdown is unconfirmed.") };
          }
        }
      } catch (error) {
        childCleanupFailure = { error };
      } finally {
        try {
          terminal?.close();
        } catch (error) {
          childCleanupFailure = {
            error: childCleanupFailure
              ? new AggregateError(
                  [childCleanupFailure.error, error],
                  "Watch child termination and terminal close both failed",
                )
              : error,
          };
        } finally {
          finishCaseCleanup(
            childCleanupFailure ? { ok: false, error: childCleanupFailure.error } : { ok: true },
          );
        }
      }
    }
    if (primaryFailure && childCleanupFailure) {
      throw new AggregateError(
        [primaryFailure.error, childCleanupFailure.error],
        "First-key interaction and cleanup both failed",
      );
    }
    if (primaryFailure) throw primaryFailure.error;
    if (childCleanupFailure) throw childCleanupFailure.error;
  },
  10_000,
);
