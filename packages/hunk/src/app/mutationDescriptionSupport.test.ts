import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodeStrictUtf8, isValidUtf16, utf8Receipt } from "@hunk/vcs/utf8";
import type {
  ExtensionVcsDescribeRequest,
  ExtensionVcsDescriptionReader,
  ExtensionVcsDescriptionReadResult,
  ExtensionVcsMutationCapability,
  ExtensionVcsMutationExecution,
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationProcessOutcome,
  ExtensionVcsMutationInvocation,
} from "../extension-api/types";
import { createHistoryNativeAdmission } from "./historyNativeAdmission";
import {
  HISTORY_MUTATION_READ_PENDING_REASON,
  createHistoryMutationCoordinator,
  runCapturedMutationCommand,
} from "./mutationCoordinator";

const TEXT = "subject \u0000 café 😀\r\n\r\nbody\n";
const REQUEST: ExtensionVcsDescribeRequest = {
  kind: "describe",
  source: { revisionId: "a".repeat(40), logicalId: "z".repeat(32) },
  originalObservationId: "original",
  description: TEXT,
};
const fixtures: string[] = [];
afterEach(() => {
  while (fixtures.length) rmSync(fixtures.pop()!, { recursive: true, force: true });
});

/** Produces one confirmation independently from the host's retained copy. */
function createTestPrepared(request = REQUEST, handleId = "h1"): ExtensionVcsMutationPrepared {
  return {
    handleId,
    request: structuredClone(request),
    description: request.description,
    stdin: utf8Receipt(request.description),
    facts: {
      providerVersion: "0.46.0",
      operationId: "op1",
      revisions: [],
      files: { kind: "clean" },
    },
    projection: { headline: "Save summary", notes: [], warnings: [], named: [] },
    isInteractive: false,
  };
}

/** Supplies the optional reader without performing native work in host-binding tests. */
function createTestReader(): ExtensionVcsDescriptionReader {
  return {
    read: async (_source, { readId }) => ({
      kind: "cancelled",
      completion: {
        readId,
        commandStarted: false,
        wasInterrupted: false,
        settlement: { kind: "settled", readId, proof: { kind: "not-started" } },
      },
    }),
    settle: async (readId) => ({ kind: "unknown", readId, reason: "unconfirmed" }),
    dispose: () => undefined,
  };
}

/** Provides a real host coordinator with only native execution replaced. */
function createTestHost(
  overrides: Partial<ExtensionVcsMutationCapability> = {},
  runCaptured?: (
    invocation: ExtensionVcsMutationInvocation,
    signal: AbortSignal,
  ) => Promise<ExtensionVcsMutationProcessOutcome>,
) {
  const capability: ExtensionVcsMutationCapability = {
    descriptions: createTestReader(),
    availability: async () => ({
      kind: "supported",
      kinds: ["describe"],
      providerVersion: "0.46.0",
    }),
    prepare: async (request) => ({
      kind: "ready",
      prepared: createTestPrepared(request as ExtensionVcsDescribeRequest),
    }),
    apply: async (_id, execution) => {
      const process = await execution.run({
        executable: "jj",
        args: ["describe", "--stdin"],
        cwd: "/repo",
        terminal: "captured",
        stdin: { encoding: "utf-8", text: TEXT },
      });
      return !process.started && process.startFailure
        ? {
            kind: "not-run",
            reason: "input-invalid",
            code: process.startFailure.code,
            text: process.text,
          }
        : { kind: "not-run", reason: "cancelled" };
    },
    dispose: () => undefined,
    ...overrides,
  };
  return createHistoryMutationCoordinator({
    capability,
    cwd: "/repo",
    prepareTimeoutMs: 15,
    runCaptured,
  });
}

/** Builds a fixed captured outcome without echoing input. */
function createTestOutcome(): ExtensionVcsMutationProcessOutcome {
  return {
    started: true,
    exitCode: 0,
    signal: null,
    wasInterrupted: false,
    terminal: "captured",
    terminalRestored: true,
    text: "",
  };
}

describe("literal description contracts", () => {
  test("strict decoding preserves literal BOM/control/replacement text and rejects malformed bytes", () => {
    expect(decodeStrictUtf8(new TextEncoder().encode("\ufeff\u0000\ufffd"))).toBe(
      "\ufeff\u0000\ufffd",
    );
    expect(() => decodeStrictUtf8(new Uint8Array([0xc3, 0x28]))).toThrow();
    expect(isValidUtf16(String.fromCharCode(0xd800))).toBe(false);
    expect(isValidUtf16("😀\ufffd")).toBe(true);
  });

  test("freezes intent and confirmation independently of caller/provider mutation", async () => {
    const providerPrepared = createTestPrepared();
    const request = structuredClone(REQUEST);
    const host = createTestHost({
      prepare: async (received) => {
        expect(Object.isFrozen(received)).toBe(true);
        request.description = "changed caller";
        return { kind: "ready", prepared: providerPrepared };
      },
    });
    const result = await host.prepare(request);
    expect(result.kind).toBe("ready");
    if (result.kind !== "ready") return;
    providerPrepared.description = "changed provider";
    providerPrepared.projection.notes.push("late provider note");
    expect(result.prepared.description === TEXT).toBe(true);
    expect(result.prepared.projection.notes).toEqual([]);
    expect(Object.isFrozen(result.prepared.projection.notes)).toBe(true);
  });

  test("refuses a forged initial receipt before Apply", async () => {
    const prepared = createTestPrepared();
    prepared.stdin!.sha256 = "forged";
    const host = createTestHost({ prepare: async () => ({ kind: "ready", prepared }) });
    expect(await host.prepare(REQUEST)).toMatchObject({
      kind: "refused",
      code: "description-input-invalid",
    });
  });

  test("refuses invocation payload mismatch before the executor can run", async () => {
    let runs = 0;
    const host = createTestHost(
      {
        apply: async (_id, execution) => {
          const process = await execution.run({
            executable: "jj",
            args: [],
            cwd: "/repo",
            terminal: "captured",
            stdin: { encoding: "utf-8", text: "substituted" },
          });
          expect(process.started).toBe(false);
          expect(process.startFailure?.code).toBe("payload-mismatch");
          return {
            kind: "not-run",
            reason: "input-invalid",
            code: process.startFailure!.code,
            text: process.text,
          };
        },
      },
      async () => {
        runs++;
        return createTestOutcome();
      },
    );
    await host.prepare(REQUEST);
    expect(await host.apply("h1", new AbortController().signal)).toMatchObject({
      reason: "input-invalid",
      code: "payload-mismatch",
    });
    expect(runs).toBe(0);
  });

  test("registers refreshed preparations without inheriting the previous gesture", async () => {
    let applies = 0;
    let runs = 0;
    const host = createTestHost(
      {
        apply: async (_id, execution) => {
          if (++applies === 1)
            return {
              kind: "not-run",
              reason: "changed",
              detail: "changed",
              revisions: [],
              refreshed: { kind: "ready", prepared: createTestPrepared(REQUEST, "h2") },
            };
          await execution.run({
            executable: "jj",
            args: [],
            cwd: "/repo",
            terminal: "captured",
            stdin: { encoding: "utf-8", text: TEXT },
          });
          return { kind: "not-run", reason: "cancelled" };
        },
      },
      async () => {
        runs++;
        return createTestOutcome();
      },
    );
    await host.prepare(REQUEST);
    await host.apply("h1", new AbortController().signal);
    expect(runs).toBe(0);
    await host.apply("h2", new AbortController().signal);
    expect(runs).toBe(1);
  });

  test("rejects a substituted refreshed payload instead of binding it", async () => {
    const host = createTestHost({
      apply: async () => ({
        kind: "not-run",
        reason: "changed",
        detail: "changed",
        revisions: [],
        refreshed: {
          kind: "ready",
          prepared: createTestPrepared({ ...REQUEST, description: "other" }, "h2"),
        },
      }),
    });
    await host.prepare(REQUEST);
    expect(await host.apply("h1", new AbortController().signal)).toMatchObject({
      refreshed: { kind: "refused", code: "description-input-invalid" },
    });
  });

  test("revokes a saved execution callback when Apply returns", async () => {
    let saved!: ExtensionVcsMutationExecution;
    let runs = 0;
    const host = createTestHost(
      {
        apply: async (_id, execution) => {
          saved = execution;
          return { kind: "not-run", reason: "cancelled" };
        },
      },
      async () => {
        runs++;
        return createTestOutcome();
      },
    );
    await host.prepare(REQUEST);
    await host.apply("h1", new AbortController().signal);
    await expect(
      saved.run({
        executable: "jj",
        args: [],
        cwd: "/repo",
        terminal: "captured",
        stdin: { encoding: "utf-8", text: TEXT },
      }),
    ).rejects.toThrow("no longer active");
    expect(runs).toBe(0);
  });

  test("retains timed-out native reads and requires matching settlement plus host join", async () => {
    let readId = "";
    let release!: (value: ExtensionVcsDescriptionReadResult) => void;
    let settled = false;
    let settleCalls = 0;
    const reader = createTestReader();
    reader.read = (_source, context) => {
      readId = context.readId;
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    reader.settle = async (id) => {
      settleCalls++;
      return settled
        ? {
            kind: "settled",
            readId: id,
            proof: {
              kind: "closed",
              children: "closed",
              streams: "collected",
              tasks: "joined",
              callbacks: "revoked",
            },
          }
        : { kind: "unknown", readId: id, reason: "unconfirmed" };
    };
    const host = createTestHost({ descriptions: reader });
    await expect(host.descriptions!.read(REQUEST.source)).rejects.toThrow(
      "cleanup may still be pending",
    );
    expect(host.hasUnsettledReads()).toBe(true);
    expect(await host.availability()).toMatchObject({ kind: "unsupported" });
    expect(await host.prepare(REQUEST)).toMatchObject({ kind: "refused" });
    expect(await host.descriptions!.settle("foreign")).toMatchObject({ kind: "unknown" });
    expect(settleCalls).toBe(0);
    settled = true;
    expect(await host.descriptions!.settle(readId)).toMatchObject({ kind: "unknown" });
    release({
      kind: "cancelled",
      completion: {
        readId,
        commandStarted: true,
        wasInterrupted: true,
        settlement: { kind: "unknown", readId, reason: "unconfirmed" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.hasUnsettledReads()).toBe(true);
    expect(await host.descriptions!.settle(readId)).toMatchObject({ kind: "settled" });
    expect(host.hasUnsettledReads()).toBe(false);
  });

  test("pre-cancelled reads never call the provider", async () => {
    let calls = 0;
    const reader = createTestReader();
    reader.read = async () => {
      calls++;
      throw new Error("unexpected");
    };
    const host = createTestHost({ descriptions: reader });
    const abort = new AbortController();
    abort.abort();
    expect(await host.descriptions!.read(REQUEST.source, abort.signal)).toMatchObject({
      kind: "cancelled",
      completion: { commandStarted: false },
    });
    expect(calls).toBe(0);
    expect(host.hasUnsettledReads()).toBe(false);
  });
});

describe("captured literal stdin", () => {
  for (const [label, text] of [
    ["empty", ""],
    ["literal and chunked", TEXT.repeat(20_000)],
  ] as const) {
    test(`writes and closes ${label} input without diagnostic echo`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "hk43-input-"));
      fixtures.push(dir);
      const target = join(dir, "bytes");
      const result = await runCapturedMutationCommand(
        {
          executable: process.execPath,
          args: [
            "-e",
            "await Bun.write(Bun.argv.at(-1), await Bun.stdin.arrayBuffer()); console.error('native-secret-diagnostic')",
            target,
          ],
          cwd: dir,
          terminal: "captured",
          stdin: { encoding: "utf-8", text },
        },
        new AbortController().signal,
      );
      expect(result.started).toBe(true);
      expect(result.exitCode).toBe(0);
      expect(readFileSync(target).equals(Buffer.from(text))).toBe(true);
      expect(result.stdin).toMatchObject({
        expectedBytes: Buffer.byteLength(text),
        writtenBytes: Buffer.byteLength(text),
        write: "complete",
        close: "closed",
      });
      expect(result.text.includes("native-secret")).toBe(false);
    });
  }

  test("invalid UTF-16 refuses before a child can create its file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hk43-invalid-"));
    fixtures.push(dir);
    const target = join(dir, "started");
    const result = await runCapturedMutationCommand(
      {
        executable: process.execPath,
        args: ["-e", "await Bun.write(Bun.argv.at(-1), 'started')", target],
        cwd: dir,
        terminal: "captured",
        stdin: { encoding: "utf-8", text: String.fromCharCode(0xd800) },
      },
      new AbortController().signal,
    );
    expect(result.startFailure?.code).toBe("invalid-encoding");
    expect(result.started).toBe(false);
    expect(existsSync(target)).toBe(false);
  });
});

describe("history native ownership and shutdown", () => {
  test("blocks navigation during unresolved description cleanup and keeps source close available", async () => {
    let blocked = false;
    let reads = 0;
    let closes = 0;
    let graphs = 0;
    const admission = createHistoryNativeAdmission(() => blocked);
    const native = {
      read: async () => {
        reads++;
        return { commits: [], done: true };
      },
      close: async () => {
        closes++;
      },
      openGraph: async () => {
        graphs++;
        return native;
      },
    };
    const source = admission.guardSource(native);
    expect(admission.guardSource(source)).toBe(source);
    await source.read({ limit: 10 });
    blocked = true;
    await expect(source.read({ limit: 10 })).rejects.toThrow("cleanup");
    await expect(source.openGraph!("native")).rejects.toThrow("cleanup");
    await source.close();
    expect([reads, graphs, closes]).toEqual([1, 0, 1]);
  });

  test("an admitted native history read prevents a new description read or preparation", async () => {
    let release!: () => void;
    let nativePending = false;
    const host = createHistoryMutationCoordinator({
      capability: {
        descriptions: createTestReader(),
        availability: async () => ({
          kind: "supported",
          kinds: ["describe"],
          providerVersion: "0.46.0",
        }),
        prepare: async () => {
          throw new Error("must not start");
        },
        apply: async () => {
          throw new Error("must not start");
        },
        dispose: () => undefined,
      },
      cwd: "/repo",
      nativeReadPending: () => nativePending,
    });
    const admission = createHistoryNativeAdmission(() => host.hasUnsettledReads());
    const task = admission.run(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    nativePending = admission.hasPending();
    await Promise.resolve();
    expect(await host.descriptions!.read(REQUEST.source)).toMatchObject({
      kind: "failed",
      code: "busy",
    });
    expect(await host.prepare(REQUEST)).toMatchObject({ kind: "refused" });
    release();
    await task;
    expect(admission.hasPending()).toBe(false);
  });

  test("failed shutdown retains and settles the original read, and never reads again", async () => {
    let readId = "";
    let release!: (result: ExtensionVcsDescriptionReadResult) => void;
    let reads = 0;
    const reader = createTestReader();
    reader.read = (_source, context) => {
      reads++;
      readId = context.readId;
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    reader.settle = async (id) => ({
      kind: "settled",
      readId: id,
      proof: {
        kind: "closed",
        children: "closed",
        streams: "collected",
        tasks: "joined",
        callbacks: "revoked",
      },
    });
    const host = createTestHost({ descriptions: reader });
    await expect(host.descriptions!.read(REQUEST.source)).rejects.toThrow();
    await expect(host.close()).rejects.toThrow("still owns");
    expect(host.hasUnsettledReads()).toBe(true);
    release({
      kind: "cancelled",
      completion: {
        readId,
        commandStarted: true,
        wasInterrupted: true,
        settlement: {
          kind: "settled",
          readId,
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
    await new Promise((resolve) => setTimeout(resolve, 0));
    await host.close();
    expect(reads).toBe(1);
    expect(await host.descriptions!.read(REQUEST.source)).toMatchObject({
      kind: "failed",
      code: "busy",
    });
  });

  test("shutdown retains a late preparation and disposes its handle before finishing", async () => {
    let release!: (value: { kind: "ready"; prepared: ExtensionVcsMutationPrepared }) => void;
    const disposed: string[] = [];
    const host = createTestHost({
      prepare: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
      dispose: (id) => {
        disposed.push(id);
      },
    });
    expect(await host.prepare(REQUEST)).toMatchObject({ kind: "refused" });
    await expect(host.close()).rejects.toThrow("still owns");
    release({ kind: "ready", prepared: createTestPrepared() });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await host.close();
    expect(disposed).toEqual(["h1"]);
  });
});

test("started child input failure remains a started command with separate pipe outcome", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hk43-epipe-"));
  fixtures.push(dir);
  const text = "private-payload".repeat(300_000);
  const result = await runCapturedMutationCommand(
    {
      executable: process.execPath,
      args: ["-e", "console.error('private-payload'); process.exit(0)"],
      cwd: dir,
      terminal: "captured",
      stdin: { encoding: "utf-8", text },
    },
    new AbortController().signal,
  );
  expect(result.started).toBe(true);
  expect(result.exitCode).toBe(0);
  expect(result.stdin?.expectedBytes).toBe(Buffer.byteLength(text));
  expect(result.stdin?.write).not.toBe("complete");
  expect(result.stdin?.writtenBytes).toBeLessThan(Buffer.byteLength(text));
  expect(result.stdin?.errorCode).toBeDefined();
  expect(result.text).not.toContain("private-payload");
});

test("an original read settling does not release its still-running settlement callback", async () => {
  let readId = "";
  let finishRead!: (value: ExtensionVcsDescriptionReadResult) => void;
  let finishSettle!: (
    value: import("../extension-api/types").ExtensionVcsDescriptionReadSettlement,
  ) => void;
  const reader = createTestReader();
  reader.read = (_source, context) => {
    readId = context.readId;
    return new Promise((resolve) => {
      finishRead = resolve;
    });
  };
  reader.settle = () =>
    new Promise((resolve) => {
      finishSettle = resolve;
    });
  const host = createTestHost({ descriptions: reader });
  await expect(host.descriptions!.read(REQUEST.source)).rejects.toThrow();
  const settling = host.descriptions!.settle(readId);
  await Promise.resolve();
  const proof = {
    kind: "settled" as const,
    readId,
    proof: {
      kind: "closed" as const,
      children: "closed" as const,
      streams: "collected" as const,
      tasks: "joined" as const,
      callbacks: "revoked" as const,
    },
  };
  finishRead({
    kind: "cancelled",
    completion: { readId, commandStarted: true, wasInterrupted: true, settlement: proof },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(host.hasUnsettledReads()).toBe(true);
  expect(await host.availability()).toMatchObject({ kind: "unsupported" });
  finishSettle(proof);
  await settling;
  expect(host.hasUnsettledReads()).toBe(false);
});

test("raw reader failure reasons cannot enter generic host diagnostics", async () => {
  const reader = createTestReader();
  reader.read = async (_source, { readId }) => ({
    kind: "failed",
    code: "read-failed",
    reason: TEXT,
    completion: {
      readId,
      commandStarted: false,
      wasInterrupted: false,
      settlement: { kind: "settled", readId, proof: { kind: "not-started" } },
    },
  });
  const host = createTestHost({ descriptions: reader });
  const result = await host.descriptions!.read(REQUEST.source);
  expect(result).toMatchObject({ kind: "failed", code: "read-failed" });
  if (result.kind === "failed") expect(result.reason).not.toContain("café");
});

for (const action of ["consumed", "disposed", "rejected"] as const) {
  test(`known ${action} Describe handle never falls back to stdin-omitted legacy authority`, async () => {
    let applies = 0;
    let runs = 0;
    const prepared = createTestPrepared();
    if (action === "rejected") prepared.stdin!.sha256 = "forged";
    const host = createTestHost(
      {
        prepare: async () => ({ kind: "ready", prepared }),
        apply: async (_id, execution) => {
          applies++;
          await execution.run({
            executable: "jj",
            args: ["describe"],
            cwd: "/repo",
            terminal: "captured",
          });
          return { kind: "not-run", reason: "cancelled" };
        },
      },
      async () => {
        runs++;
        return createTestOutcome();
      },
    );
    await host.prepare(REQUEST);
    if (action === "consumed") await host.apply("h1", new AbortController().signal);
    if (action === "disposed") await host.dispose("h1");
    const before = applies;
    expect(await host.apply("h1", new AbortController().signal)).toMatchObject({
      kind: "not-run",
      reason: "stale-handle",
    });
    expect(applies).toBe(before);
    expect(runs).toBe(0);
  });
}

test("empty Describe handle cannot become an active host authorization", async () => {
  const host = createTestHost({
    prepare: async () => ({ kind: "ready", prepared: createTestPrepared(REQUEST, "") }),
  });
  expect(await host.prepare(REQUEST)).toMatchObject({
    kind: "refused",
    code: "description-input-invalid",
  });
});

test("a refreshed Describe cannot reuse a consumed handle identity", async () => {
  let runs = 0;
  const host = createTestHost(
    {
      apply: async () => ({
        kind: "not-run",
        reason: "changed",
        detail: "changed",
        revisions: [],
        refreshed: { kind: "ready", prepared: createTestPrepared() },
      }),
    },
    async () => {
      runs++;
      return createTestOutcome();
    },
  );
  await host.prepare(REQUEST);
  expect(await host.apply("h1", new AbortController().signal)).toMatchObject({
    kind: "not-run",
    reason: "changed",
    refreshed: { kind: "refused", code: "description-input-invalid" },
  });
  expect(await host.apply("h1", new AbortController().signal)).toMatchObject({
    kind: "not-run",
    reason: "stale-handle",
  });
  expect(runs).toBe(0);
});

test("an empty handle starts neither a provider Apply nor native execution", async () => {
  let applies = 0;
  const host = createTestHost({
    apply: async () => {
      applies++;
      return { kind: "not-run", reason: "cancelled" };
    },
  });
  expect(await host.apply("", new AbortController().signal)).toMatchObject({
    kind: "not-run",
    reason: "stale-handle",
  });
  expect(applies).toBe(0);
});

describe("description reads and this Hunk's own history reads", () => {
  test("a read that never settles refuses the description read at the bound; a cancel ends the wait", async () => {
    let calls = 0;
    const reader = createTestReader();
    const read = reader.read;
    reader.read = (...args) => {
      calls++;
      return read(...args);
    };
    const host = createHistoryMutationCoordinator({
      capability: {
        descriptions: reader,
        availability: async () => ({
          kind: "supported",
          kinds: ["describe"],
          providerVersion: "0.46.0",
        }),
        prepare: async () => {
          throw new Error("must not start");
        },
        apply: async () => {
          throw new Error("must not start");
        },
        dispose: () => undefined,
      },
      cwd: "/repo",
      readWaitMs: 20,
      nativeReadPending: () => true,
      nativeReadsSettled: () => new Promise<void>(() => {}),
    });
    expect(await host.descriptions!.read(REQUEST.source)).toMatchObject({
      kind: "failed",
      code: "busy",
      reason: HISTORY_MUTATION_READ_PENDING_REASON,
      completion: { commandStarted: false },
    });
    const cancel = new AbortController();
    const cancelled = host.descriptions!.read(REQUEST.source, cancel.signal);
    await Bun.sleep(5);
    cancel.abort();
    expect(await cancelled).toMatchObject({
      kind: "cancelled",
      completion: { commandStarted: false },
    });
    expect(calls).toBe(0);
    expect(host.hasUnsettledReads()).toBe(false);
  });
});
