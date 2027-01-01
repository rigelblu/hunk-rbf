import { SESSION_BROKER_REGISTRATION_VERSION } from "@hunk/session-broker-core";
import type { HunkSessionBrokerClient } from "../../packages/hunk/src/session/broker/brokerClient";
import type {
  HunkSessionRegistration,
  HunkSessionServerMessage,
  HunkSessionSnapshot,
} from "../../packages/hunk/src/session/types";

/** Stand in for the session daemon so a test can send the commands agents send. */
export function createTestHostClient(options?: { replaceSessionError?: Error }) {
  type Bridge = Parameters<HunkSessionBrokerClient["setBridge"]>[0];

  let bridge: Bridge = null;
  let registration: HunkSessionRegistration = {
    registrationVersion: SESSION_BROKER_REGISTRATION_VERSION,
    sessionId: "session-1",
    pid: process.pid,
    cwd: process.cwd(),
    repoRoot: process.cwd(),
    launchedAt: "2026-03-24T00:00:00.000Z",
    info: { inputKind: "diff", title: "before.ts → after.ts", sourceLabel: "after.ts", files: [] },
  };

  return {
    hostClient: {
      getRegistration: () => registration,
      replaceSession: (nextRegistration: HunkSessionRegistration) => {
        if (options?.replaceSessionError) throw options.replaceSessionError;
        registration = nextRegistration;
      },
      subscribeConnectionNotice: () => () => undefined,
      setBridge: (nextBridge: Bridge) => {
        bridge = nextBridge;
      },
      updateSnapshot: (_snapshot: HunkSessionSnapshot) => {},
    } as unknown as HunkSessionBrokerClient,
    dispatchCommand: async (message: HunkSessionServerMessage) => {
      if (!bridge) {
        throw new Error("Expected App to register a bridge before running the test command.");
      }

      return bridge.dispatchCommand(message);
    },
  };
}
