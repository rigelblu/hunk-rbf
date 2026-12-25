import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionVcsMutationCapability,
  ExtensionVcsMutationInvocation,
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationProcessOutcome,
  ExtensionVcsMutationResult,
} from "../extension-api/types";
import {
  HISTORY_MUTATION_BUSY_REASON,
  HISTORY_MUTATION_READ_PENDING_REASON,
  HISTORY_MUTATION_TIMEOUT_REASON,
  createHistoryMutationCoordinator,
  runCapturedMutationCommand,
} from "./mutationCoordinator";

// Hunk refuses to hand the terminal to an editor on Windows, so there is nothing to test there.
const unixTest = process.platform === "win32" ? test.skip : test;

const REQUEST = { kind: "abandon", sources: [{ revisionId: "a".repeat(40) }] } as const;

/** Builds a prepared mutation with only the fields these tests read. */
function createTestPrepared(handleId: string): ExtensionVcsMutationPrepared {
  return {
    handleId,
    request: REQUEST,
    facts: {
      providerVersion: "0.46.0",
      operationId: "op0",
      revisions: [],
      files: { kind: "clean" },
    },
    projection: { headline: "Abandon", notes: [], warnings: [], named: [] },
    isInteractive: false,
  };
}

/** Builds how a captured command ended. */
function createTestOutcome(
  overrides: Partial<ExtensionVcsMutationProcessOutcome> = {},
): ExtensionVcsMutationProcessOutcome {
  return {
    started: true,
    exitCode: 0,
    signal: null,
    wasInterrupted: false,
    terminal: "captured",
    terminalRestored: true,
    text: "",
    ...overrides,
  };
}

/** Builds a capability whose calls a test replaces one at a time. */
function createTestCapability(
  overrides: Partial<ExtensionVcsMutationCapability> = {},
): ExtensionVcsMutationCapability & { disposed: string[] } {
  const disposed: string[] = [];
  return {
    disposed,
    availability: async () => ({
      kind: "supported",
      kinds: ["abandon"],
      providerVersion: "0.46.0",
    }),
    prepare: async () => ({ kind: "ready", prepared: createTestPrepared("h1") }),
    apply: async () => ({ kind: "not-run", reason: "stale-handle" }),
    dispose: (handleId) => {
      disposed.push(handleId);
    },
    ...overrides,
  };
}

const CAPTURED: ExtensionVcsMutationInvocation = {
  executable: "jj",
  args: ["abandon"],
  cwd: "/repo",
  terminal: "captured",
};
const EDITOR_HANDOFF: ExtensionVcsMutationInvocation = {
  executable: "jj",
  args: ["describe", "--editor"],
  cwd: "/repo",
  terminal: "handed-over",
};

/** Supply the full-editor contract without exposing an environment or accepting a text payload. */
function createTestEditorPrepared(): ExtensionVcsMutationPrepared {
  return {
    ...createTestPrepared("editor-1"),
    request: {
      kind: "describe-editor",
      source: { revisionId: "a".repeat(40), logicalId: "source" },
      originalObservationId: "original",
    },
    isInteractive: true,
  };
}

/** Include the strict reader capability required before the host binds either description action. */
function createTestEditorCapability(overrides: Partial<ExtensionVcsMutationCapability>) {
  return createTestCapability({
    descriptions: {
      read: async () => {
        throw new Error("This binding test never reads.");
      },
      settle: async (readId) => ({ kind: "settled", readId, proof: { kind: "not-started" } }),
      dispose: () => undefined,
    },
    ...overrides,
  });
}

unixTest("editor binding rejects captured mode and payload before handing over", async () => {
  for (const invocation of [
    { ...CAPTURED, args: ["describe", "--editor"] },
    {
      ...EDITOR_HANDOFF,
      stdin: { encoding: "utf-8" as const, text: "forged" },
    } as unknown as ExtensionVcsMutationInvocation,
    { ...EDITOR_HANDOFF, cwd: "/elsewhere" },
  ]) {
    const prepared = createTestEditorPrepared();
    let handed = 0;
    const capability = createTestEditorCapability({
      prepare: async () => ({ kind: "ready", prepared }),
      apply: async (_id, execution) => ({
        kind: "ran",
        process: await execution.run(invocation),
        change: { kind: "unread", reason: "fixture" },
        verdict: { outcome: "failed", headline: "", notes: [], warnings: [], named: [] },
        isWorkingCopyStale: false,
      }),
    });
    const host = createHistoryMutationCoordinator({ capability, cwd: "/repo" });
    expect((await host.prepare(prepared.request)).kind).toBe("ready");
    const result = await host.apply(prepared.handleId, new AbortController().signal, async () => {
      handed++;
      return createTestOutcome();
    });
    expect(result).toMatchObject({
      kind: "ran",
      process: {
        started: false,
        startFailure: {
          code: invocation.terminal === "captured" ? "wrong-terminal" : "payload-mismatch",
        },
      },
    });
    expect(handed).toBe(0);
    await host.close();
  }
});

test("editor handoff has frozen first-statement environment, no idle bound, and one consumed binding", async () => {
  const prepared = createTestEditorPrepared();
  const key = "HUNK_TEST_EDITOR_ENV_CAPTURE";
  const old = process.env[key];
  let runs = 0;
  const capability = createTestEditorCapability({
    prepare: async () => ({ kind: "ready", prepared }),
    apply: async (_id, execution) => ({
      kind: "ran",
      process: await execution.run(EDITOR_HANDOFF),
      change: { kind: "unread", reason: "fixture" },
      verdict: { outcome: "unexpected", headline: "", notes: [], warnings: [], named: [] },
      isWorkingCopyStale: false,
    }),
  });
  const host = createHistoryMutationCoordinator({ capability, cwd: "/repo", applyTimeoutMs: 10 });
  try {
    process.env[key] = "at-entry";
    await host.prepare(prepared.request);
    await host.apply(
      prepared.handleId,
      new AbortController().signal,
      async (_invocation, signal, context) => {
        runs++;
        process.env[key] = "later";
        await Bun.sleep(30);
        expect(signal.aborted).toBe(false);
        expect(context.requestKind).toBe("describe-editor");
        expect(context.nativeEnv[key]).toBe("at-entry");
        expect(Object.isFrozen(context.nativeEnv)).toBe(true);
        return createTestOutcome({ terminal: "handed-over" });
      },
    );
    expect(await host.apply(prepared.handleId, new AbortController().signal)).toEqual({
      kind: "not-run",
      reason: "stale-handle",
    });
    expect(runs).toBe(1);
  } finally {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
    await host.close();
  }
});

test("failed editor settlement retains the original receipt through close and blocks native reads", async () => {
  const prepared = createTestEditorPrepared();
  let settled = false,
    attempts = 0;
  const capability = createTestEditorCapability({
    prepare: async () => ({ kind: "ready", prepared }),
    apply: async (_id, execution) => ({
      kind: "ran",
      process: await execution.run(EDITOR_HANDOFF),
      change: { kind: "unread", reason: "fixture" },
      verdict: { outcome: "failed", headline: "", notes: [], warnings: [], named: [] },
      isWorkingCopyStale: false,
    }),
  });
  const host = createHistoryMutationCoordinator({ capability, cwd: "/repo" });
  await host.prepare(prepared.request);
  await host.apply(
    prepared.handleId,
    new AbortController().signal,
    async (_invocation, _signal, context) => {
      context.onUnsettled(async () => {
        attempts++;
        return settled;
      });
      return createTestOutcome({ terminal: "handed-over", terminalRestored: false });
    },
  );
  expect(host.hasUnsettledReads()).toBe(true);
  await expect(host.close()).rejects.toThrow();
  expect(attempts).toBe(1);
  settled = true;
  await host.close();
  expect(attempts).toBe(2);
});

test("a terminal lost before the editor started doesn't hold up closing", async () => {
  const prepared = createTestEditorPrepared();
  const host = createHistoryMutationCoordinator({
    capability: createTestEditorCapability({
      prepare: async () => ({ kind: "ready", prepared }),
      apply: async (_id, execution) => ({
        kind: "ran",
        process: await execution.run(EDITOR_HANDOFF),
        change: { kind: "unread", reason: "fixture" },
        verdict: { outcome: "failed", headline: "", notes: [], warnings: [], named: [] },
        isWorkingCopyStale: false,
      }),
    }),
    cwd: "/repo",
  });
  await host.prepare(prepared.request);
  await host.apply(prepared.handleId, new AbortController().signal, async () =>
    createTestOutcome({ started: false, terminal: "handed-over", terminalRestored: false }),
  );
  // Input stays blocked, because nobody gave the terminal back.
  expect(host.hasUnsettledReads()).toBe(true);
  await host.close();
});

describe("createHistoryMutationCoordinator", () => {
  test("gives the provider the repository for every call", async () => {
    const seen: string[] = [];
    const capability = createTestCapability({
      availability: async ({ cwd }) => {
        seen.push(cwd);
        return { kind: "unsupported", reason: "too old" };
      },
      prepare: async (_request, { cwd }) => {
        seen.push(cwd);
        return { kind: "ready", prepared: createTestPrepared("h1") };
      },
      apply: async (_handleId, _execution, { cwd }) => {
        seen.push(cwd);
        return { kind: "not-run", reason: "cancelled" };
      },
    });
    const coordinator = createHistoryMutationCoordinator({ capability, cwd: "/repo" });

    expect(await coordinator.availability()).toEqual({ kind: "unsupported", reason: "too old" });
    expect(await coordinator.prepare(REQUEST)).toMatchObject({ kind: "ready" });
    await coordinator.apply("h1", new AbortController().signal);
    await coordinator.dispose("h1");

    expect(seen).toEqual(["/repo", "/repo", "/repo"]);
    expect(capability.disposed).toEqual(["h1"]);
  });

  test("runs a captured command once per Apply", async () => {
    const commands: ExtensionVcsMutationInvocation[] = [];
    let secondRun: unknown;
    const capability = createTestCapability({
      apply: async (_handleId, execution): Promise<ExtensionVcsMutationResult> => {
        const process = await execution.run(CAPTURED);
        secondRun = await execution.run(CAPTURED).catch((error: Error) => error.message);
        return {
          kind: "ran",
          process,
          change: { kind: "unread", reason: "test" },
          verdict: { outcome: "completed", headline: "", notes: [], warnings: [], named: [] },
          isWorkingCopyStale: false,
        };
      },
    });
    const coordinator = createHistoryMutationCoordinator({
      capability,
      cwd: "/repo",
      runCaptured: async (invocation) => {
        commands.push(invocation);
        return createTestOutcome();
      },
    });

    const result = await coordinator.apply("h1", new AbortController().signal);

    expect(result).toMatchObject({ kind: "ran", process: { started: true, exitCode: 0 } });
    expect(commands).toEqual([CAPTURED]);
    expect(secondRun).toBe("A history change may run its command only once.");
  });

  test("reports a command that needs the terminal as not started", async () => {
    let outcome: ExtensionVcsMutationProcessOutcome | undefined;
    const capability = createTestCapability({
      apply: async (_handleId, execution) => {
        outcome = await execution.run({ ...CAPTURED, terminal: "handed-over", stdin: undefined });
        return { kind: "not-run", reason: "start-failed", text: outcome.text };
      },
    });
    const coordinator = createHistoryMutationCoordinator({
      capability,
      cwd: "/repo",
      runCaptured: async () => {
        throw new Error("must not run");
      },
    });

    await coordinator.apply("h1", new AbortController().signal);

    expect(outcome).toMatchObject({ started: false, terminal: "handed-over" });
  });

  test("refuses a preparation while an Apply is still running, and allows it afterwards", async () => {
    let finish!: () => void;
    const running = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const capability = createTestCapability({
      apply: async () => {
        await running;
        return { kind: "not-run", reason: "cancelled" };
      },
    });
    const coordinator = createHistoryMutationCoordinator({ capability, cwd: "/repo" });

    const applying = coordinator.apply("h1", new AbortController().signal);
    expect(await coordinator.prepare(REQUEST)).toEqual({
      kind: "refused",
      reason: HISTORY_MUTATION_BUSY_REASON,
    });
    finish();
    await applying;

    expect(await coordinator.prepare(REQUEST)).toMatchObject({ kind: "ready" });
  });

  test("refuses a preparation that reads too long, and tells it from a cancel", async () => {
    const capability = createTestCapability({
      prepare: (_request, { signal }) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", () => resolve({ kind: "cancelled" }), { once: true });
        }),
    });
    const coordinator = createHistoryMutationCoordinator({
      capability,
      cwd: "/repo",
      prepareTimeoutMs: 5,
    });

    expect(await coordinator.prepare(REQUEST)).toEqual({
      kind: "refused",
      reason: HISTORY_MUTATION_TIMEOUT_REASON,
    });

    const patient = createHistoryMutationCoordinator({ capability, cwd: "/repo" });
    const cancel = new AbortController();
    const cancelled = patient.prepare(REQUEST, cancel.signal);
    cancel.abort();
    expect(await cancelled).toEqual({ kind: "cancelled" });
  });
});

describe("the coordinator's bounds", () => {
  test("refuses at the bound even when the provider ignores the signal", async () => {
    let resolveLate!: (value: { kind: "ready"; prepared: ExtensionVcsMutationPrepared }) => void;
    const capability = createTestCapability({
      prepare: () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
    });
    const coordinator = createHistoryMutationCoordinator({
      capability,
      cwd: "/repo",
      prepareTimeoutMs: 5,
    });

    expect(await coordinator.prepare(REQUEST)).toEqual({
      kind: "refused",
      reason: HISTORY_MUTATION_TIMEOUT_REASON,
    });
    // A preparation that arrives after the refusal is disposed, so its handle cannot be applied.
    resolveLate({ kind: "ready", prepared: createTestPrepared("late") });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(capability.disposed).toEqual(["late"]);
  });

  test("gives Apply's reads a signal that ends at the bound, and frees the coordinator", async () => {
    const capability = createTestCapability({
      apply: (_handleId, _execution, { signal }) =>
        new Promise((resolve) => {
          signal?.addEventListener(
            "abort",
            () => resolve({ kind: "not-run", reason: "cancelled" }),
            {
              once: true,
            },
          );
        }),
    });
    const coordinator = createHistoryMutationCoordinator({
      capability,
      cwd: "/repo",
      applyTimeoutMs: 5,
    });

    expect(await coordinator.apply("h1", new AbortController().signal)).toEqual({
      kind: "not-run",
      reason: "cancelled",
    });
    expect(await coordinator.prepare(REQUEST)).toMatchObject({ kind: "ready" });
  });
});

describe("runCapturedMutationCommand", () => {
  test("captures the command's text and exit code", async () => {
    const outcome = await runCapturedMutationCommand(
      {
        executable: process.execPath,
        args: ["-e", "console.error('to stderr'); console.log('to stdout'); process.exit(3)"],
        cwd: process.cwd(),
        terminal: "captured",
      },
      new AbortController().signal,
    );
    expect(outcome).toMatchObject({
      started: true,
      exitCode: 3,
      wasInterrupted: false,
      text: "to stderr\nto stdout",
    });
  });

  test("reports a command that cannot start", async () => {
    const outcome = await runCapturedMutationCommand(
      { executable: "hunk-no-such-command", args: [], cwd: process.cwd(), terminal: "captured" },
      new AbortController().signal,
    );
    expect(outcome.started).toBe(false);
  });

  test("stops the command when Hunk is asked to", async () => {
    const abort = new AbortController();
    const running = runCapturedMutationCommand(
      {
        executable: process.execPath,
        args: ["-e", "setTimeout(() => {}, 60000)"],
        cwd: process.cwd(),
        terminal: "captured",
      },
      abort.signal,
    );
    setTimeout(() => abort.abort(), 50);
    expect(await running).toMatchObject({ started: true, wasInterrupted: true });
  });

  for (const mode of ["cancel", "normal-exit"] as const) {
    unixTest(`settles an owned child with closed output during ${mode}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "hunk-captured-group-"));
      const childReady = join(dir, "child-ready");
      const parentReady = join(dir, "parent-ready");
      const childPath = join(dir, "child.ts");
      const commandPath = join(dir, "command.ts");
      let childPid: number | undefined;
      const abort = new AbortController();
      try {
        writeFileSync(
          childPath,
          `import {writeFileSync} from 'node:fs';
           process.on('SIGTERM', () => {});
           writeFileSync(${JSON.stringify(childReady)}, String(process.pid));
           setInterval(() => {}, 1000);`,
        );
        writeFileSync(
          commandPath,
          `import {existsSync, writeFileSync} from 'node:fs';
           Bun.spawn([process.execPath, ${JSON.stringify(childPath)}], {
             stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
           });
           while (!existsSync(${JSON.stringify(childReady)})) await Bun.sleep(5);
           process.on('SIGTERM', () => process.exit(0));
           writeFileSync(${JSON.stringify(parentReady)}, 'ready');
           ${mode === "normal-exit" ? "process.exit(0);" : "setInterval(() => {}, 1000);"}`,
        );
        const running = runCapturedMutationCommand(
          { executable: process.execPath, args: [commandPath], cwd: dir, terminal: "captured" },
          abort.signal,
        );
        const deadline = Date.now() + 3000;
        while (!existsSync(parentReady) && Date.now() < deadline) await Bun.sleep(5);
        expect(existsSync(parentReady)).toBe(true);
        childPid = Number(readFileSync(childReady, "utf8"));
        if (mode === "cancel") abort.abort();
        expect(await running).toMatchObject({
          started: true,
          wasInterrupted: mode === "cancel",
          terminalRestored: true,
        });
        let death: unknown;
        try {
          process.kill(childPid!, 0);
        } catch (error) {
          death = error;
        }
        expect(death).toMatchObject({ code: "ESRCH" });
      } finally {
        abort.abort();
        if (childPid) {
          try {
            process.kill(childPid, "SIGKILL");
          } catch {
            // The runner already settled the fixture child.
          }
        }
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  unixTest("retains diagnostics when a detached child holds only stdout open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hunk-captured-output-"));
    const ready = join(dir, "child-ready");
    const childPath = join(dir, "child.ts");
    const commandPath = join(dir, "command.ts");
    let childPid: number | undefined;
    try {
      writeFileSync(
        childPath,
        `import {writeFileSync} from 'node:fs';
         writeFileSync(${JSON.stringify(ready)}, String(process.pid));
         setInterval(() => {}, 1000);`,
      );
      writeFileSync(
        commandPath,
        `import {existsSync} from 'node:fs';
         Bun.spawn([process.execPath, ${JSON.stringify(childPath)}], {
           detached: true, stdin: 'ignore', stdout: 'inherit', stderr: 'ignore',
         });
         while (!existsSync(${JSON.stringify(ready)})) await Bun.sleep(5);
         console.error('specific failure');
         console.log('before helper');
         process.exit(7);`,
      );
      const started = Date.now();
      const outcome = await runCapturedMutationCommand(
        { executable: process.execPath, args: [commandPath], cwd: dir, terminal: "captured" },
        new AbortController().signal,
      );
      childPid = Number(readFileSync(ready, "utf8"));
      expect(outcome).toMatchObject({
        exitCode: 7,
        text: "specific failure\nbefore helper",
        wasInterrupted: false,
      });
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      if (childPid) {
        try {
          process.kill(childPid, "SIGKILL");
        } catch {
          // The fixture may already have exited.
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  unixTest(
    "stops what the command started, so a child holding the output cannot keep it waiting",
    async () => {
      const abort = new AbortController();
      const started = Date.now();
      const running = runCapturedMutationCommand(
        {
          executable: "/bin/sh",
          // The shell exits on the signal; without the process group its child would keep the pipes open.
          args: ["-c", "sleep 30 & wait"],
          cwd: process.cwd(),
          terminal: "captured",
        },
        abort.signal,
      );
      setTimeout(() => abort.abort(), 50);

      expect(await running).toMatchObject({ started: true, wasInterrupted: true });
      expect(Date.now() - started).toBeLessThan(3000);
    },
  );

  const perlTest = process.platform !== "win32" && Bun.which("perl") ? test : test.skip;
  perlTest("does not wait for a process the command left behind holding the output", async () => {
    const started = Date.now();
    const outcome = await runCapturedMutationCommand(
      {
        executable: "/bin/sh",
        // The survivor starts its own session, so stopping the command's group would not reach it.
        args: ["-c", "perl -e 'use POSIX; POSIX::setsid(); sleep 8' & echo done"],
        cwd: process.cwd(),
        terminal: "captured",
      },
      new AbortController().signal,
    );

    expect(outcome).toMatchObject({ started: true, exitCode: 0, wasInterrupted: false });
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

test("handed-over executor owns the human wait without the captured-command deadline", async () => {
  let finalSignal: AbortSignal | undefined;
  const capability = createTestCapability({
    apply: async (_handle, execution, context) => {
      finalSignal = context.signal;
      const process = await execution.run({
        ...CAPTURED,
        terminal: "handed-over",
        stdin: undefined,
      });
      return { kind: "not-run", reason: "start-failed", text: process.text };
    },
  });
  const coordinator = createHistoryMutationCoordinator({
    capability,
    cwd: "/repo",
    applyTimeoutMs: 5,
  });
  let runs = 0;
  const result = await coordinator.apply("h", new AbortController().signal, async () => {
    runs++;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(finalSignal?.aborted).toBe(false);
    return createTestOutcome({ terminal: "handed-over", text: "editor returned" });
  });
  expect(runs).toBe(1);
  expect(result).toMatchObject({ text: "editor returned" });
});

describe("this Hunk's own history reads", () => {
  /** Model one admitted ordinary read (such as the auto-refresh check) that a test releases. */
  function createTestHeldRead() {
    let release!: () => void;
    let pending = true;
    const settled = new Promise<void>((resolve) => {
      release = () => {
        pending = false;
        resolve();
      };
    });
    return {
      release,
      options: {
        nativeReadPending: () => pending,
        nativeReadsSettled: () => settled,
      },
    };
  }

  test("availability and preparation wait for a held read instead of refusing", async () => {
    const read = createTestHeldRead();
    const calls: string[] = [];
    const capability = createTestCapability({
      availability: async () => {
        calls.push("availability");
        return { kind: "supported", kinds: ["abandon"], providerVersion: "0.46.0" };
      },
      prepare: async () => {
        calls.push("prepare");
        return { kind: "ready", prepared: createTestPrepared("h1") };
      },
    });
    const coordinator = createHistoryMutationCoordinator({
      capability,
      cwd: "/repo",
      ...read.options,
    });

    const available = coordinator.availability();
    const preparing = coordinator.prepare(REQUEST);
    await Bun.sleep(10);
    expect(calls).toEqual([]);
    read.release();

    expect(await available).toMatchObject({ kind: "supported" });
    expect(await preparing).toMatchObject({ kind: "ready" });
    expect(calls).toEqual(["availability", "prepare"]);
  });

  test("Apply claims the session, waits for the held read, then runs once", async () => {
    const read = createTestHeldRead();
    const applied: string[] = [];
    const capability = createTestCapability({
      apply: async (handleId) => {
        applied.push(handleId);
        return { kind: "not-run", reason: "cancelled" };
      },
    });
    const coordinator = createHistoryMutationCoordinator({
      capability,
      cwd: "/repo",
      ...read.options,
    });

    const applying = coordinator.apply("h1", new AbortController().signal);
    await Bun.sleep(10);
    expect(applied).toEqual([]);
    // The claim is what stops the history view from admitting a new read meanwhile.
    expect(coordinator.hasUnsettledReads()).toBe(true);
    read.release();

    expect(await applying).toEqual({ kind: "not-run", reason: "cancelled" });
    expect(applied).toEqual(["h1"]);
    expect(coordinator.hasUnsettledReads()).toBe(false);
  });

  test("a second Apply while one is applying is refused as not run, and never throws", async () => {
    let finish!: () => void;
    const running = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const applied: string[] = [];
    const capability = createTestCapability({
      apply: async (handleId) => {
        applied.push(handleId);
        await running;
        return { kind: "not-run", reason: "cancelled" };
      },
    });
    const coordinator = createHistoryMutationCoordinator({ capability, cwd: "/repo" });

    const first = coordinator.apply("h1", new AbortController().signal);
    expect(await coordinator.apply("h2", new AbortController().signal)).toEqual({
      kind: "not-run",
      reason: "busy",
      text: HISTORY_MUTATION_BUSY_REASON,
    });
    finish();
    await first;
    expect(applied).toEqual(["h1"]);
  });

  test("a read that never settles refuses at the bound, and the session recovers", async () => {
    const read = createTestHeldRead();
    const applied: string[] = [];
    const capability = createTestCapability({
      apply: async (handleId) => {
        applied.push(handleId);
        return { kind: "not-run", reason: "cancelled" };
      },
    });
    const coordinator = createHistoryMutationCoordinator({
      capability,
      cwd: "/repo",
      readWaitMs: 20,
      ...read.options,
    });

    const refusedApply = await coordinator.apply("h1", new AbortController().signal);
    expect(refusedApply).toEqual({
      kind: "not-run",
      reason: "busy",
      text: HISTORY_MUTATION_READ_PENDING_REASON,
    });
    const refusedPrepare = await coordinator.prepare(REQUEST);
    expect(refusedPrepare).toEqual({
      kind: "refused",
      reason: HISTORY_MUTATION_READ_PENDING_REASON,
    });
    // A pending read says so in its own words, never as another history change.
    for (const text of [
      "text" in refusedApply ? refusedApply.text : "",
      refusedPrepare.kind === "refused" ? refusedPrepare.reason : "",
    ]) {
      expect(text).toBe("Hunk is still reading history. Try again in a moment.");
      expect(text.toLowerCase()).not.toContain("another history change");
    }
    expect(applied).toEqual([]);
    expect(coordinator.hasUnsettledReads()).toBe(false);
    read.release();
    await coordinator.apply("h1", new AbortController().signal);
    expect(applied).toEqual(["h1"]);
  });

  test("a cancel during the wait ends it as cancelled without running", async () => {
    const read = createTestHeldRead();
    const capability = createTestCapability({
      apply: async () => {
        throw new Error("must not run");
      },
      prepare: async () => {
        throw new Error("must not prepare");
      },
    });
    // Separate sessions: a waiting Apply has claimed its own, which refuses any preparation.
    const applier = createHistoryMutationCoordinator({ capability, cwd: "/repo", ...read.options });
    const preparer = createHistoryMutationCoordinator({
      capability,
      cwd: "/repo",
      ...read.options,
    });
    const cancelApply = new AbortController();
    const cancelPrepare = new AbortController();
    const applying = applier.apply("h1", cancelApply.signal);
    const preparing = preparer.prepare(REQUEST, cancelPrepare.signal);
    await Bun.sleep(5);
    cancelApply.abort();
    cancelPrepare.abort();
    expect(await applying).toEqual({ kind: "not-run", reason: "cancelled" });
    expect(await preparing).toEqual({ kind: "cancelled" });
    read.release();
  });
});
