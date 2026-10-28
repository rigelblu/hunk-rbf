import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { utf8Receipt } from "@hunk/vcs/utf8";
import type {
  ExtensionVcsDescribeRequest,
  ExtensionVcsDescriptionReader,
  ExtensionVcsMutationCapability,
} from "../extension-api/types";
import { createHistoryMutationCoordinator } from "./mutationCoordinator";

const unixTest = process.platform === "win32" ? test.skip : test;
const fixtures: string[] = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Supplies the optional description shape without admitting any native read. */
function createTestClosedDescriptionReader(): ExtensionVcsDescriptionReader {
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
    settle: async (readId) => ({
      kind: "unknown",
      readId,
      reason: "No native read was started by this test.",
    }),
    dispose: () => undefined,
  };
}

/** Returns a real captured command while leaving only provider preparation/readback simulated. */
function createTestCleanupCapability(
  request: ExtensionVcsDescribeRequest,
  cwd: string,
  childPidPath: string,
) {
  let dispatches = 0;
  const capability: ExtensionVcsMutationCapability = {
    descriptions: createTestClosedDescriptionReader(),
    availability: async () => ({
      kind: "supported",
      kinds: ["describe"],
      providerVersion: "0.46.0",
    }),
    prepare: async () => ({
      kind: "ready",
      prepared: {
        handleId: "h",
        request,
        description: request.description,
        stdin: utf8Receipt(request.description),
        facts: {
          providerVersion: "0.46.0",
          operationId: "B",
          revisions: [],
          files: { kind: "clean" },
        },
        projection: { headline: "Save", warnings: [], notes: [], named: [] },
        isInteractive: false,
      },
    }),
    apply: async (_id, execution) => {
      dispatches++;
      const outcome = await execution.run({
        executable: process.execPath,
        args: [
          "-e",
          "await Bun.write(Bun.argv.at(-1), String(process.pid)); await Bun.stdin.arrayBuffer()",
          childPidPath,
        ],
        cwd,
        terminal: "captured",
        stdin: { encoding: "utf-8", text: request.description },
      });
      return {
        kind: "ran",
        process: outcome,
        change: { kind: "read", value: { operations: [], revisions: [], bookmarks: [] } },
        verdict: {
          outcome: "failed",
          headline: "Cleanup pending",
          notes: [],
          warnings: [],
          named: [],
        },
        isWorkingCopyStale: false,
      };
    },
    dispose: () => undefined,
  };
  return { capability, dispatches: () => dispatches };
}

/** Fails group probes only for the isolated child that records its own PID, then restores the original function. */
function failTestChildGroupPermission(childPidPath: string): () => void {
  const originalKill = process.kill;
  process.kill = ((pid: number, signal?: number | NodeJS.Signals) => {
    if (existsSync(childPidPath) && pid === -Number(readFileSync(childPidPath, "utf8"))) {
      throw Object.assign(new Error("Simulated owned-group permission failure."), {
        code: "EPERM",
      });
    }
    return originalKill(pid, signal);
  }) as typeof process.kill;
  return () => {
    process.kill = originalKill;
  };
}

unixTest(
  "close retries original captured group cleanup without redispatch",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "hunk-description-cleanup-"));
    fixtures.push(cwd);
    const childPidPath = join(cwd, "child-pid");
    const request: ExtensionVcsDescribeRequest = {
      kind: "describe",
      source: { revisionId: "id" },
      originalObservationId: "O",
      description: "",
    };
    const provider = createTestCleanupCapability(request, cwd, childPidPath);
    const host = createHistoryMutationCoordinator({
      capability: provider.capability,
      cwd,
      prepareTimeoutMs: 20,
    });
    await host.prepare(request);
    const restoreKill = failTestChildGroupPermission(childPidPath);
    try {
      const result = await host.apply("h", new AbortController().signal);
      expect(result).toMatchObject({
        kind: "ran",
        process: { started: true, terminalRestored: false },
      });
      expect(host.hasUnsettledReads()).toBe(true);
    } finally {
      restoreKill();
    }
    await host.close();
    expect(provider.dispatches()).toBe(1);
  },
  10_000,
);
