import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliRenderer } from "@opentui/core";
import type { createRoot } from "@opentui/react";
import type { VcsAdapter, VcsCatalog } from "../core/vcs/types";
import type { ExtensionVcsDescriptionReadResult } from "../extension-api/types";
import { QuitUnfinishedError, withinQuitLimit } from "../core/process/quitLimit";
import { runInteractiveLog } from "../ui/log/runInteractiveLog";
import { LogController } from "../ui/log/controller";
import { runHunkSession, type HunkSessionRunnerDeps } from "../ui/session/runHunkSession";
import { loadHistoryBootstrap } from "./historyBootstrap";
import * as mutationCoordinators from "./mutationCoordinator";

const fixtures: string[] = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Creates a real bootstrap whose admitted native work has a controlled original join. */
async function createTestShutdown(
  mode: "description" | "history",
  prepareTimeoutMs: number | undefined = 15,
) {
  const cwd = mkdtempSync(join(tmpdir(), "hunk-native-shutdown-"));
  fixtures.push(cwd);
  const events: string[] = [];
  let reads = 0;
  let releaseOriginal!: () => void;
  let providerReadId = "";
  const adapter: VcsAdapter = {
    id: "shutdown-test",
    name: "Shutdown test",
    detect: () => ({ id: "shutdown-test", repoRoot: cwd }),
    operations: {},
    history: {
      open: async () => ({
        read: async () => {
          reads++;
          if (mode === "history")
            await new Promise<void>((resolve) => {
              releaseOriginal = () => {
                events.push("original:joined");
                resolve();
              };
            });
          return { commits: [], done: true };
        },
        close: async () => {
          events.push("source:close");
        },
      }),
      planReview: async (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
    },
    mutations: {
      descriptions: {
        read: async (_source, context) => {
          reads++;
          providerReadId = context.readId;
          return new Promise<ExtensionVcsDescriptionReadResult>((resolve) => {
            releaseOriginal = () => {
              events.push("original:joined");
              resolve({
                kind: "cancelled",
                completion: {
                  readId: providerReadId,
                  commandStarted: true,
                  wasInterrupted: true,
                  settlement: {
                    kind: "settled",
                    readId: providerReadId,
                    proof: {
                      kind: "closed",
                      children: "closed",
                      streams: "collected",
                      tasks: "joined",
                      callbacks: "revoked",
                    },
                  },
                },
              });
            };
          });
        },
        settle: async (readId) => ({
          kind: "unknown",
          readId,
          reason: "Original work is held by the test.",
        }),
        dispose: () => undefined,
      },
      availability: async () => ({
        kind: "supported",
        kinds: ["describe"],
        providerVersion: "0.46.0",
      }),
      prepare: async () => {
        throw new Error("Shutdown must not prepare another command.");
      },
      apply: async () => {
        throw new Error("Shutdown must not dispatch a command.");
      },
      dispose: () => undefined,
    },
  };
  const catalog: VcsCatalog = {
    adapters: [adapter],
    defaultAdapterId: adapter.id,
    reservedIds: new Set([adapter.id]),
  };
  const createCoordinator = mutationCoordinators.createHistoryMutationCoordinator;
  const factory = spyOn(
    mutationCoordinators,
    "createHistoryMutationCoordinator",
  ).mockImplementation((options) => createCoordinator({ ...options, prepareTimeoutMs }));
  try {
    const runtime = await loadHistoryBootstrap({
      input: {
        kind: "history",
        vcs: adapter.id,
        color: "never",
        format: "compact",
        ascii: false,
        static: false,
        extensionsEnabled: false,
        extensionPaths: [],
      },
      cwd,
      env: { ...process.env, XDG_CONFIG_HOME: cwd },
      baseVcsCatalog: catalog,
    });
    const controller = new LogController(runtime);
    const reading = (
      mode === "description"
        ? runtime.mutations!.descriptions!.read({ revisionId: "selected" })
        : controller.loadMore()
    ).catch(() => undefined);
    await Bun.sleep(0);
    const shutdown = runtime.extensionSession.shutdown.bind(runtime.extensionSession);
    runtime.extensionSession.shutdown = async () => {
      events.push("extensions:close");
      await shutdown();
    };
    return {
      runtime,
      controller,
      events,
      reading,
      release: () => {
        const release = releaseOriginal;
        releaseOriginal = () => undefined;
        release();
      },
      reads: () => reads,
    };
  } finally {
    factory.mockRestore();
  }
}

/** Supplies only terminal mechanics while running the real session teardown owner. */
function createTestSessionDeps(events: string[]): HunkSessionRunnerDeps {
  let acknowledgeRendererDestroy: (() => void) | undefined;
  const renderer = {
    isDestroyed: false,
    keyInput: { on() {}, off() {} },
    suspend() {},
    resume() {},
    destroy() {
      events.push("renderer:destroy");
      acknowledgeRendererDestroy?.();
    },
  } as unknown as CliRenderer;
  const root = {
    render() {},
    unmount() {
      events.push("root:unmount");
    },
  } as unknown as ReturnType<typeof createRoot>;
  const support = () => ({ dispose() {} });
  return {
    createRenderer: (async (options: { onDestroy?: () => void }) => {
      acknowledgeRendererDestroy = options.onDestroy;
      return renderer;
    }) as never,
    createReactRoot: (() => root) as never,
    installInterrupt: support as never,
    installSuspend: support as never,
    installDisconnect: support as never,
    disposeWorker() {},
    onSignal() {},
    offSignal() {},
  };
}

for (const mode of ["description", "history"] as const) {
  test(`real history shutdown retains ${mode} ownership before extensions and renderer retire`, async () => {
    const fixture = await createTestShutdown(mode);
    let finish!: () => void;
    const running = runHunkSession(
      {
        stdin: { isTTY: true } as NodeJS.ReadStream,
        stdout: {} as NodeJS.WriteStream,
        useMouse: false,
        signals: [],
        beforeTeardown: async () => {
          // This is the actual interactive log teardown order; pending must never reach finally early.
          try {
            await fixture.controller.close();
          } finally {
            await fixture.runtime.extensionSession.shutdown();
          }
        },
        render: (context) => {
          finish = context.finish;
          return null;
        },
      },
      createTestSessionDeps(fixture.events),
    );
    try {
      await Bun.sleep(0);
      finish();
      const closing = fixture.controller.close();
      expect(fixture.controller.close()).toBe(closing);
      await Bun.sleep(60);
      expect(fixture.events).not.toContain("extensions:close");
      expect(fixture.events).not.toContain("root:unmount");
      expect(fixture.events).not.toContain("renderer:destroy");
      expect(fixture.reads()).toBe(1);
      fixture.release();
      await fixture.reading;
      await running;
      expect(fixture.events.filter((event) => event === "source:close")).toHaveLength(1);
      expect(fixture.events.slice(-3)).toEqual([
        "extensions:close",
        "root:unmount",
        "renderer:destroy",
      ]);
      expect(fixture.events.indexOf("original:joined")).toBeLessThan(
        fixture.events.indexOf("extensions:close"),
      );
    } finally {
      fixture.release();
      finish?.();
      await running.catch(() => undefined);
    }
  }, 10_000);
}

test("actual interactive log teardown keeps extensions alive behind a pending bootstrap close", async () => {
  const fixture = await createTestShutdown("description");
  const running = runInteractiveLog(
    { ...fixture.runtime, close: () => fixture.controller.close() },
    {
      stdin: { isTTY: false } as NodeJS.ReadStream,
      stdout: {} as NodeJS.WriteStream,
    },
  ).catch((error: unknown) => error);
  try {
    await Bun.sleep(60);
    expect(fixture.events).not.toContain("extensions:close");
    expect(fixture.events).not.toContain("source:close");
    fixture.release();
    await fixture.reading;
    expect(await running).toMatchObject({ message: "The `hunk log` browser requires a terminal." });
    expect(fixture.events).toEqual(["original:joined", "source:close", "extensions:close"]);
    expect(fixture.reads()).toBe(1);
  } finally {
    fixture.release();
    await running;
  }
}, 10_000);

test("the real history teardown gives the terminal back when a description read never ends", async () => {
  // The coordinator's own 30 s for a slow read must not be what quitting waits for.
  const fixture = await createTestShutdown("description", 30_000);
  let finish!: () => void;
  const started = performance.now();
  const running = runInteractiveLog(fixture.runtime, {
    stdin: { isTTY: true, setRawMode() {} } as unknown as NodeJS.ReadStream,
    stdout: { isTTY: true } as NodeJS.WriteStream,
    quitLimitMs: 100,
    runSession: (options) =>
      runHunkSession(
        {
          ...options,
          signals: [],
          render: (context) => {
            finish = context.finish;
            return null;
          },
        },
        createTestSessionDeps(fixture.events),
      ),
  }).catch((error: unknown) => error);
  try {
    while (!finish) await Bun.sleep(5);
    finish();
    expect(await running).toBeInstanceOf(QuitUnfinishedError);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(fixture.events).toEqual(["extensions:close", "root:unmount", "renderer:destroy"]);
  } finally {
    fixture.release();
    await fixture.reading;
  }
}, 10_000);

test("a history page that never ends loading doesn't hold up quitting either", async () => {
  const fixture = await createTestShutdown("history");
  try {
    await expect(withinQuitLimit(fixture.controller.close(), 100)).rejects.toBeInstanceOf(
      QuitUnfinishedError,
    );
  } finally {
    fixture.release();
    await fixture.reading;
  }
}, 10_000);

for (const ends of [true, false])
  test(`work the screen stopped waiting for ${ends ? "ends the run quietly once it's done" : "ends the run with the message when it never ends"}`, async () => {
    const fixture = await createTestShutdown("description");
    fixture.release();
    await fixture.reading;
    const outcome = await runInteractiveLog(fixture.runtime, {
      stdin: { isTTY: true, setRawMode() {} } as unknown as NodeJS.ReadStream,
      stdout: { isTTY: true } as NodeJS.WriteStream,
      quitLimitMs: 300,
      runSession: async (options) => {
        const surface = options.render({
          externalQuitSignal: new AbortController().signal,
          finish: () => undefined,
          claimInterrupt: () => () => undefined,
        }) as { props: { onQuitPending(work: Promise<unknown>): void } };
        surface.props.onQuitPending(ends ? Bun.sleep(100) : new Promise(() => {}));
        await options.beforeTeardown?.();
        return undefined;
      },
    }).catch((error: unknown) => error);
    if (ends) expect(outcome).toBeUndefined();
    else expect(outcome).toBeInstanceOf(QuitUnfinishedError);
    // History itself closed as usual first.
    expect(fixture.events.slice(-2)).toEqual(["source:close", "extensions:close"]);
  }, 10_000);
