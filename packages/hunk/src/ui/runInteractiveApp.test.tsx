import { expect, mock, test } from "bun:test";
import { createTestVcsAppBootstrap } from "../../../../test/helpers/app-bootstrap";
import { persistedViewPreferencesFromOptions } from "../core/run/config";
import { createEmptyExtensionLoadResult, type ExtensionLoadResult } from "../extensions/types";
import { QuitUnfinishedError } from "../core/process/quitLimit";
import { runInteractiveApp } from "./runInteractiveApp";
import type { runHunkSession } from "./session/runHunkSession";

const viewPreferences = persistedViewPreferencesFromOptions({});

/** Register one shutdown observer on a test bootstrap's explicit extension authority. */
function onShutdown(
  bootstrap: ReturnType<typeof createTestVcsAppBootstrap>,
  handler: () => void | Promise<void>,
) {
  bootstrap.extensions ??= createEmptyExtensionLoadResult(bootstrap.reloadContext.cwd);
  (bootstrap.extensions as ExtensionLoadResult).registry.eventHandlers.shutdown.push({
    extensionId: "test",
    handler,
  });
}

test("retires extensions and closes the controlling terminal when review runtime creation fails", async () => {
  const bootstrap = createTestVcsAppBootstrap({
    changesetId: "runtime-failure",
    files: [],
  });
  const close = mock(() => undefined);
  const shutdown = mock(async () => undefined);
  onShutdown(bootstrap, shutdown);
  const runSession = mock(async () => undefined);
  const failure = new Error("registration failed");

  await expect(
    runInteractiveApp(
      {
        bootstrap: bootstrap as never,
        initialization: { theme: { customThemes: [] }, viewPreferences },
        controllingTerminal: {
          stdin: { isTTY: true } as never,
          close,
        },
      },
      {
        createReviewRuntime: mock(() => {
          throw failure;
        }) as never,
        runSession: runSession as never,
      },
    ),
  ).rejects.toBe(failure);

  expect(runSession).not.toHaveBeenCalled();
  expect(shutdown).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});

test("stops the broker and retires extensions before exceptional renderer teardown", async () => {
  const bootstrap = createTestVcsAppBootstrap({
    changesetId: "renderer-failure",
    files: [],
  });
  const events: string[] = [];
  const failure = new Error("render failed");
  const stop = mock(() => events.push("stop"));
  const shutdown = mock(async () => {
    events.push("retire-start");
    await Promise.resolve();
    events.push("retire-finish");
  });
  onShutdown(bootstrap, shutdown);
  const runSession = mock(
    async (options: Parameters<typeof import("./session/runHunkSession").runHunkSession>[0]) => {
      await options.onFailure?.(failure);
      events.push("destroy");
      throw failure;
    },
  );

  await expect(
    runInteractiveApp(
      {
        bootstrap: bootstrap as never,
        controllingTerminal: null,
        initialization: { theme: { customThemes: [] }, viewPreferences },
      },
      {
        createReviewRuntime: (() => ({
          hostClient: undefined,
          reviewProducer: undefined,
          stop,
        })) as never,
        runSession: runSession as never,
      },
    ),
  ).rejects.toBe(failure);

  expect(events).toEqual(["stop", "retire-start", "retire-finish", "destroy"]);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(shutdown).toHaveBeenCalledTimes(1);
});

test("retries broker cleanup before teardown when the exceptional stop attempt fails", async () => {
  const bootstrap = createTestVcsAppBootstrap({
    changesetId: "broker-stop-failure",
    files: [],
  });
  const events: string[] = [];
  const failure = new Error("render failed");
  let stopAttempts = 0;
  const stop = mock(() => {
    stopAttempts += 1;
    events.push(`stop-${stopAttempts}`);
    if (stopAttempts === 1) throw new Error("socket close failed");
  });
  onShutdown(bootstrap, async () => {
    events.push("retire");
  });
  const runSession = mock(
    async (options: Parameters<typeof import("./session/runHunkSession").runHunkSession>[0]) => {
      try {
        await options.onFailure?.(failure);
      } catch {}
      await options.beforeTeardown?.();
      events.push("destroy");
      throw failure;
    },
  );

  await expect(
    runInteractiveApp(
      {
        bootstrap: bootstrap as never,
        controllingTerminal: null,
        initialization: { theme: { customThemes: [] }, viewPreferences },
      },
      {
        createReviewRuntime: (() => ({
          hostClient: undefined,
          reviewProducer: undefined,
          stop,
        })) as never,
        runSession: runSession as never,
      },
    ),
  ).rejects.toBe(failure);

  expect(events).toEqual(["stop-1", "retire", "stop-2", "destroy"]);
  expect(stop).toHaveBeenCalledTimes(2);
});

test("exits with the code the session quit with", async () => {
  const before = process.exitCode;
  const run = async (exitCode: number | undefined) => {
    process.exitCode = 0;
    const bootstrap = createTestVcsAppBootstrap({ changesetId: "exit-code", files: [] });
    onShutdown(bootstrap, () => undefined);
    await runInteractiveApp(
      {
        bootstrap: bootstrap as never,
        controllingTerminal: null,
        initialization: { theme: { customThemes: [] }, viewPreferences },
      },
      {
        createReviewRuntime: (() => ({ stop: () => undefined })) as never,
        runSession: (async () => exitCode) as never,
      },
    );
    return process.exitCode;
  };
  try {
    expect(await run(130)).toBe(130);
    expect(await run(undefined)).toBe(0);
  } finally {
    process.exitCode = before ?? 0;
  }
});

test("quitting a review stops waiting for a repository switch that never ends", async () => {
  const bootstrap = createTestVcsAppBootstrap({ changesetId: "stuck-switch", files: [] });
  onShutdown(bootstrap, () => undefined);
  const failure = await runInteractiveApp(
    {
      bootstrap: bootstrap as never,
      controllingTerminal: null,
      initialization: { theme: { customThemes: [] }, viewPreferences },
    },
    {
      quitLimitMs: 50,
      repositoryLaunch: { launch: "test" } as never,
      createReviewRuntime: (() => ({ stop: () => undefined })) as never,
      runSession: (async (options: Parameters<typeof runHunkSession>[0]) => {
        const surface = options.render({
          externalQuitSignal: new AbortController().signal,
          finish: () => undefined,
          claimInterrupt: () => () => undefined,
        }) as { props: { onRegisterShutdown(shutdown: () => Promise<void>): void } };
        surface.props.onRegisterShutdown(() => new Promise(() => {}));
        await options.beforeTeardown?.();
      }) as never,
    },
  ).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(QuitUnfinishedError);
}, 5_000);
