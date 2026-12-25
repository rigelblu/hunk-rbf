import { describe, expect, mock, test } from "bun:test";
import type { InteractiveHistoryRuntime } from "../history/types";
import { persistedViewPreferencesFromOptions } from "../../core/run/config";
import { logSignalExitCode, runInteractiveLog } from "./runInteractiveLog";

describe("interactive log lifecycle", () => {
  test.each([false, true])(
    "HK-94.4 rejects native first-read failure before renderer with query priority %s",
    async (configuredQuery) => {
      const events: string[] = [];
      const runtime = {
        input: { kind: "history", ascii: false, static: false, extensionPaths: [] },
        initialHistoryView: "jj",
        initialGraphView: true,
        ...(configuredQuery
          ? { initialHistoryInput: { kind: "expression", expression: "@" } }
          : {}),
        initialViewPreferences: persistedViewPreferencesFromOptions({}),
        notices: [],
        source: {
          graphStyle: "native",
          async read() {
            throw new Error("Controlled native first-read failure.");
          },
        },
        acceptSource: async () => {},
        async close() {
          events.push("native:close");
          throw new Error("Cleanup must not replace the primary reason.");
        },
        extensionSession: {
          async shutdown() {
            events.push("extensions:close");
          },
        },
      } as unknown as InteractiveHistoryRuntime;
      const terminal = new Proxy(
        { isTTY: true, setRawMode() {} },
        {
          get(target, key) {
            if (key === "isTTY" || key === "setRawMode") return Reflect.get(target, key);
            throw new Error(`Renderer accessed ${String(key)} before native history loaded.`);
          },
        },
      );
      const failure = await runInteractiveLog(runtime, {
        stdin: terminal as never,
        stdout: terminal as never,
      }).catch((error: unknown) => error);
      expect(failure).toMatchObject({
        message: `Configured ${configuredQuery ? "history_revset" : "history_view"} could not load: Controlled native first-read failure.`,
        suggestions: [
          configuredQuery
            ? "Correct history_revset in your Hunk config, or remove it to use the default history."
            : "Correct history_view in your Hunk config, or remove it to use the default view.",
        ],
      });
      expect(events).toEqual(["native:close", "extensions:close"]);
    },
  );

  test("rejects a deferred configured-query error before mounting and retires its resources", async () => {
    const events: string[] = [];
    const runtime = {
      input: { kind: "history", ascii: false, static: false, extensionPaths: [] },
      initialHistoryInput: { kind: "expression", expression: "@" },
      initialViewPreferences: persistedViewPreferencesFromOptions({}),
      notices: [],
      source: {
        async read() {
          throw new Error("Controlled first-read failure.");
        },
        async close() {
          events.push("source");
        },
      },
      async close() {
        events.push("runtime");
      },
      extensionSession: {
        async shutdown() {
          events.push("extensions");
        },
      },
    } as unknown as InteractiveHistoryRuntime;
    // The guard may inspect terminal eligibility; touching any renderer input is a test failure.
    const terminal = new Proxy(
      { isTTY: true, setRawMode() {} },
      {
        get(target, key) {
          if (key === "isTTY" || key === "setRawMode") return Reflect.get(target, key);
          throw new Error(`Renderer accessed ${String(key)} before configured history loaded.`);
        },
      },
    );
    const failure = await runInteractiveLog(runtime, {
      stdin: terminal as never,
      stdout: terminal as never,
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      message: "Configured history_revset could not load: Controlled first-read failure.",
      suggestions: [
        "Correct history_revset in your Hunk config, or remove it to use the default history.",
      ],
    });
    expect(events).toEqual(["source", "runtime", "extensions"]);
  });

  test("preserves conventional signal exit codes after cleanup", () => {
    expect(logSignalExitCode("SIGINT")).toBe(130);
    expect(logSignalExitCode("SIGHUP")).toBe(129);
    expect(logSignalExitCode("SIGTERM")).toBe(143);
  });

  test("closes cursor then extension authority when interactive input has no terminal", async () => {
    const events: string[] = [];
    const runtime = {
      close: mock(async () => {
        events.push("cursor");
      }),
      extensionSession: {
        shutdown: mock(async () => {
          events.push("extensions");
        }),
      },
    } as unknown as InteractiveHistoryRuntime;

    await expect(
      runInteractiveLog(runtime, {
        stdin: { isTTY: false } as never,
        stdout: { isTTY: true } as never,
      }),
    ).rejects.toThrow("requires a terminal");
    expect(events).toEqual(["cursor", "extensions"]);
  });

  test("still shuts down extensions when non-terminal cursor cleanup rejects", async () => {
    const events: string[] = [];
    const failure = new Error("cursor close failed");
    const runtime = {
      close: mock(async () => {
        events.push("cursor");
        throw failure;
      }),
      extensionSession: {
        shutdown: mock(async () => {
          events.push("extensions");
        }),
      },
    } as unknown as InteractiveHistoryRuntime;

    await expect(
      runInteractiveLog(runtime, {
        stdin: { isTTY: false } as never,
        stdout: { isTTY: true } as never,
      }),
    ).rejects.toBe(failure);
    expect(events).toEqual(["cursor", "extensions"]);
  });
});

test("startup abort reaches the pending first history read and joins owned cleanup", async () => {
  const events: string[] = [];
  const startup = new AbortController();
  let began!: () => void;
  const reading = new Promise<void>((done) => {
    began = done;
  });
  let readAborted = false;
  const runtime = {
    input: { kind: "history", ascii: false, static: false, extensionPaths: [] },
    initialViewPreferences: persistedViewPreferencesFromOptions({}),
    notices: [],
    source: {
      read({ signal }: { signal: AbortSignal }) {
        began();
        return new Promise((_, reject) =>
          signal.addEventListener(
            "abort",
            () => {
              readAborted = true;
              reject(signal.reason);
            },
            { once: true },
          ),
        );
      },
    },
    acceptSource: async () => {},
    close: async () => {
      events.push("source:close");
    },
    extensionSession: {
      shutdown: async () => {
        events.push("extensions:shutdown");
      },
    },
  } as unknown as InteractiveHistoryRuntime;
  const terminal = new Proxy(
    { isTTY: true, setRawMode() {} },
    {
      get(target, key) {
        if (key === "isTTY" || key === "setRawMode") return Reflect.get(target, key);
        throw new Error("Renderer touched before first read settled");
      },
    },
  );
  const running = runInteractiveLog(runtime, {
    stdin: terminal as never,
    stdout: terminal as never,
    startupSignal: startup.signal,
    throwInitialErrors: true,
  }).catch((error: unknown) => error);
  await reading;
  startup.abort(new Error("startup cancelled"));
  const outcome = await Promise.race([
    running,
    Bun.sleep(1000).then(() => new Error("Did not settle")),
  ]);
  expect(outcome).toMatchObject({ message: "startup cancelled" });
  expect(readAborted).toBe(true);
  expect(events).toEqual(["source:close", "extensions:shutdown"]);
});
