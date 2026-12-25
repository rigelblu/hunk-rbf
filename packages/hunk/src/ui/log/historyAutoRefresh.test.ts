import { describe, expect, test } from "bun:test";
import { createWatchTestClock } from "../../../../../test/helpers/watchTest";
import type { WatchEventSourceCallbacks } from "../../core/watch/controller";
import {
  historyWatchTimings,
  startHistoryAutoRefresh,
  type HistoryAutoRefreshHost,
} from "./historyAutoRefresh";
import type { HistoryRefreshNotices } from "./controller";

const HYBRID = { coverage: "hybrid" as const, targets: [] };
const POLL_ONLY = { coverage: "poll-only" as const, targets: [] };
const WAITING = "History changed; refresh will run when the current interaction ends.";
type Refresh = Parameters<HistoryAutoRefreshHost["refresh"]>[0];

/** Let every settled promise run its callbacks; nothing here waits for real time. */
const settle = async () => {
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
};

/** Run one watch period over a fake clock, a fake event source and a log that a test controls. */
async function startTestPeriod({
  plan = (): ReturnType<HistoryAutoRefreshHost["planWatch"]> => HYBRID,
  signature = "s1",
  notices = "keep-notice" as HistoryRefreshNotices,
  timings = { healthyCheckMs: 60_000, degradedCheckMs: 60_000 },
  interactionActive = false,
  failReads = undefined as Error | undefined,
} = {}) {
  const { clock, advanceBy } = createWatchTestClock();
  const log = {
    signature,
    interactionActive,
    failReads,
    accepted: 0,
    /** Stands in for the rows a refresh reads; the default is a read that succeeds. */
    refresh: async ({ shouldApply }: Refresh) => shouldApply(),
    refreshes: [] as HistoryRefreshNotices[],
    notified: [] as string[],
    reads: 0,
    plans: 0,
    sources: [] as WatchEventSourceCallbacks[],
    beforeClose: new Set<() => void>(),
  };
  const watch = startHistoryAutoRefresh(
    {
      planWatch() {
        log.plans += 1;
        return plan();
      },
      async readSignature() {
        log.reads += 1;
        if (log.failReads) throw log.failReads;
        return log.signature;
      },
      async refresh(request) {
        log.refreshes.push(request.notices);
        const applied = await log.refresh(request);
        if (applied) log.accepted += 1;
        return applied;
      },
      acceptedRefreshes: () => log.accepted,
      isInteractionActive: () => log.interactionActive,
      notify: (message) => log.notified.push(message),
      onBeforeSourceClose(close) {
        log.beforeClose.add(close);
        return () => log.beforeClose.delete(close);
      },
    },
    {
      firstRefreshNotices: notices,
      clock,
      timings,
      createEventSource: (watched) =>
        watched.coverage === "poll-only"
          ? undefined
          : (callbacks) => {
              log.sources.push(callbacks);
              callbacks.onReady?.();
              return { close() {} };
            },
    },
  );
  await settle();
  return {
    log,
    watch,
    /** Move fake time in steps, so that work a timer starts can end before the next one is due. */
    async pass(milliseconds: number) {
      for (let passed = 0; passed < milliseconds; passed += 100) {
        advanceBy(Math.min(100, milliseconds - passed));
        await settle();
      }
    },
    async event(next?: string) {
      if (next) log.signature = next;
      log.sources.at(-1)!.onEvent();
      await settle();
    },
  };
}

describe("history auto-refresh", () => {
  test("refreshes from a watcher event before any safety check could run", async () => {
    const { log, event, pass } = await startTestPeriod();
    expect(log.refreshes).toHaveLength(1);
    await event("s2");
    await pass(1_200);
    expect(log.refreshes).toEqual(["keep-notice", "all"]);
  });

  test("starts without a baseline and refreshes once without a success notice", async () => {
    const { log, event, pass } = await startTestPeriod();
    expect(log.refreshes).toEqual(["keep-notice"]);
    await event();
    await pass(1_200);
    expect(log.refreshes).toHaveLength(1);
    expect(log.notified).toEqual([]);
  });

  test("keeps auto-refresh on and retries when the first signature read fails", async () => {
    const { log, pass } = await startTestPeriod({ failReads: new Error("boom") });
    expect(log.notified).toEqual(["Auto-refresh check failed: boom"]);
    // The rows may be old after a review, so they are read once although nothing could be checked.
    expect(log.refreshes).toEqual(["keep-notice"]);
    await pass(60_000);
    expect(log.refreshes).toHaveLength(1);
    log.failReads = undefined;
    await pass(60_000);
    expect(log.refreshes).toEqual(["keep-notice", "keep-notice"]);
    expect(log.notified).toHaveLength(1);
  });

  test("tries the unchecked refresh again when an interaction held it", async () => {
    const { log, pass } = await startTestPeriod({
      failReads: new Error("boom"),
      interactionActive: true,
    });
    expect(log.refreshes).toEqual([]);
    log.interactionActive = false;
    log.refresh = async ({ shouldApply }) => {
      log.interactionActive = true;
      return shouldApply();
    };
    await pass(60_000);
    expect(log.accepted).toBe(0);
    log.interactionActive = false;
    log.refresh = async ({ shouldApply }) => shouldApply();
    await pass(60_000);
    expect(log.accepted).toBe(1);
    await pass(120_000);
    expect(log.refreshes).toHaveLength(2);
  });

  test("refreshes when the repository went back to a state that a refresh by hand replaced", async () => {
    const { log, event, pass } = await startTestPeriod();
    // The repository was at s2 for a moment, and only the refresh by hand saw that.
    log.accepted += 1;
    await event("s1");
    await pass(300);
    expect(log.refreshes).toEqual(["keep-notice", "keep-notice"]);
    await event();
    await pass(120_000);
    expect(log.refreshes).toHaveLength(2);
  });

  test("shows a repeated check failure once until a check succeeds", async () => {
    const { log, pass } = await startTestPeriod();
    log.failReads = new Error("boom");
    await pass(180_000);
    expect(log.notified).toEqual(["Auto-refresh check failed: boom"]);
    log.failReads = undefined;
    await pass(60_000);
    log.failReads = new Error("boom");
    await pass(60_000);
    expect(log.notified).toEqual([
      "Auto-refresh check failed: boom",
      "Auto-refresh check failed: boom",
    ]);
  });

  test("shows a check failure with a different message once", async () => {
    const { log, pass } = await startTestPeriod();
    for (const message of ["a", "a", "b"]) {
      log.failReads = new Error(message);
      await pass(60_000);
    }
    expect(log.notified).toEqual(["Auto-refresh check failed: a", "Auto-refresh check failed: b"]);
  });

  test("waits during an interaction and refreshes once when it ends", async () => {
    const { log, watch, event, pass } = await startTestPeriod();
    log.interactionActive = true;
    await event("s2");
    await pass(300);
    expect(log.refreshes).toHaveLength(1);
    expect(log.notified).toEqual([WAITING]);
    log.interactionActive = false;
    watch.interactionChanged();
    await settle();
    expect(log.refreshes).toEqual(["keep-notice", "all"]);
    // The controller took the refresh as done: nothing is left to offer again.
    await pass(120_000);
    expect(log.refreshes).toHaveLength(2);
  });

  test("runs a waiting refresh when the interaction ends without a wake-up call", async () => {
    const { log, event, pass } = await startTestPeriod();
    log.interactionActive = true;
    await event("s2");
    await pass(300);
    log.interactionActive = false;
    await pass(500);
    expect(log.refreshes).toHaveLength(2);
  });

  test("holds the waiting refresh when an interaction starts during its read", async () => {
    const { log, watch, event, pass } = await startTestPeriod();
    const { promise: read, resolve: endRead } = Promise.withResolvers<void>();
    log.refresh = async ({ shouldApply }) => {
      log.interactionActive = true;
      const applied = shouldApply();
      // The interaction ends, and says so, while the read that it held is still closing.
      log.interactionActive = false;
      log.refresh = async (request) => request.shouldApply();
      watch.interactionChanged();
      await read;
      return applied;
    };
    await event("s2");
    await pass(300);
    endRead();
    await settle();
    expect(log.refreshes).toEqual(["keep-notice", "all", "all"]);
    await event("s3");
    await pass(300);
    expect(log.refreshes).toHaveLength(4);
  });

  test("refreshes once for two changes during one interaction", async () => {
    const { log, watch, event, pass } = await startTestPeriod();
    log.interactionActive = true;
    await event("s2");
    await pass(300);
    await event("s3");
    log.interactionActive = false;
    watch.interactionChanged();
    await pass(1_200);
    expect(log.refreshes).toHaveLength(2);
    expect(log.notified).toEqual([WAITING]);
  });

  test("keeps a waiting refresh from replacing rows when an interaction reopens during it", async () => {
    const { log, watch, event, pass } = await startTestPeriod();
    log.interactionActive = true;
    await event("s2");
    await pass(300);
    const applied: boolean[] = [];
    log.refresh = async ({ shouldApply }) => {
      log.interactionActive = true;
      applied.push(shouldApply());
      return applied.at(-1)!;
    };
    log.interactionActive = false;
    watch.interactionChanged();
    await settle();
    expect(applied).toEqual([false]);
    log.refresh = async ({ shouldApply }) => {
      applied.push(shouldApply());
      return applied.at(-1)!;
    };
    log.interactionActive = false;
    await pass(500);
    expect(applied).toEqual([false, true]);
    expect(log.notified).toEqual([WAITING]);
  });

  test("checks a signature-only plan at once, then every 2 seconds", async () => {
    const { log, pass } = await startTestPeriod({
      plan: () => POLL_ONLY,
      timings: historyWatchTimings({}),
    });
    expect(log.reads).toBe(1);
    await pass(2_000);
    expect(log.reads).toBe(2);
    await pass(2_000);
    expect(log.reads).toBe(3);
    expect(log.sources).toHaveLength(0);
  });

  test("turns a planning error into polling with one notice", async () => {
    const { log, pass } = await startTestPeriod({
      plan: () => {
        throw new Error("no\x1b[2J plan");
      },
      timings: historyWatchTimings({}),
    });
    log.signature = "s2";
    await pass(2_000);
    expect(log.refreshes).toHaveLength(2);
    expect(log.notified).toEqual(["History event watch unavailable; using polling: no plan"]);
  });

  test("watches what a new plan names once a refresh changed it", async () => {
    let directory = "/before";
    const { log, event, pass } = await startTestPeriod({
      plan: () => ({
        coverage: "hybrid",
        targets: [{ kind: "directory-entries", directory, entries: [], sources: ["vcs-metadata"] }],
      }),
    });
    expect(log.sources).toHaveLength(1);
    directory = "/after";
    await event("s2");
    await pass(300);
    expect(log.sources).toHaveLength(2);
    await event("s3");
    await pass(300);
    expect(log.refreshes).toHaveLength(3);
    expect(log.sources).toHaveLength(2);
  });

  test("resolves a waiting refresh with false and reads nothing more after close", async () => {
    const { log, watch, event, pass } = await startTestPeriod();
    log.interactionActive = true;
    await event("s2");
    await pass(300);
    for (const close of log.beforeClose) close();
    expect(log.beforeClose.size).toBe(0);
    const { reads } = log;
    log.interactionActive = false;
    watch.interactionChanged();
    await pass(120_000);
    expect(log.reads).toBe(reads);
    expect(log.refreshes).toHaveLength(1);
    await watch.drain();
  });

  for (const changed of [false, true])
    test(`waits silently when the first check meets an open interaction${changed ? ", and announces a change made during the wait" : ""}`, async () => {
      const { log, watch } = await startTestPeriod({ interactionActive: true });
      expect(log.notified).toEqual([]);
      if (changed) log.signature = "s2";
      log.interactionActive = false;
      watch.interactionChanged();
      await settle();
      expect(log.refreshes).toEqual([changed ? "all" : "keep-notice"]);
      expect(log.notified).toEqual([]);
    });

  test("announces no change when a refresh by hand is all that happened before a prompt", async () => {
    const { log, watch, pass } = await startTestPeriod();
    // The second time Hunk's own action has brought the change on screen itself.
    for (const signature of ["s1", "s2"]) {
      log.accepted += 1;
      log.signature = signature;
      log.interactionActive = true;
      await pass(60_000);
      log.interactionActive = false;
      watch.interactionChanged();
      await settle();
    }
    expect(log.refreshes).toEqual(["keep-notice", "keep-notice", "keep-notice"]);
    expect(log.notified).toEqual([]);
  });

  test("says two alternating refresh failures once each until a refresh works", async () => {
    const { log, event, pass } = await startTestPeriod();
    const succeed = log.refresh;
    let tries = 0;
    log.refresh = async ({ onFailure }) => {
      tries += 1;
      onFailure(new Error(tries % 2 ? "a" : "b"));
      return false;
    };
    await event("s2");
    await pass(360_000);
    expect(tries).toBeGreaterThan(4);
    expect(log.notified.toSorted()).toEqual(["a", "b"]);
    log.refresh = succeed;
    await event("s3");
    await pass(300);
    expect(log.refreshes.at(-1)).toBe("all");
  });

  test("says a failure again when it comes back after a refresh by hand", async () => {
    const { log, event, pass } = await startTestPeriod({
      timings: { healthyCheckMs: 10_000, degradedCheckMs: 10_000 },
    });
    log.refresh = async ({ onFailure }) => {
      onFailure(new Error("locked"));
      return false;
    };
    await event("s2");
    await pass(20_000);
    expect(log.notified).toEqual(["locked"]);
    log.accepted += 1;
    await pass(30_000);
    expect(log.notified).toEqual(["locked", "locked"]);
    // Also when the repository changes before the next check.
    log.accepted += 1;
    await event("s3");
    await pass(30_000);
    expect(log.notified).toEqual(["locked", "locked", "locked"]);
  });

  test("brings a change quietly when Hunk's own action has refreshed since", async () => {
    const { log, event, pass } = await startTestPeriod();
    log.accepted += 1;
    await event("s2");
    await pass(300);
    await event("s3");
    await pass(300);
    expect(log.refreshes).toEqual(["keep-notice", "keep-notice", "all"]);
  });

  test("says a refresh failure although the repository changes before every retry", async () => {
    const { log, event, pass } = await startTestPeriod();
    log.refresh = async ({ onFailure }) => {
      onFailure(new Error("no such bookmark"));
      return false;
    };
    for (const next of ["s2", "s3", "s4", "s5"]) {
      await event(next);
      await pass(300);
    }
    expect(log.refreshes).toHaveLength(5);
    expect(log.notified).toEqual(["no such bookmark"]);
  });

  test("retries a failed refresh once, then shows it once and tries that signature each minute", async () => {
    const { log, event, pass } = await startTestPeriod({
      timings: { healthyCheckMs: 10_000, degradedCheckMs: 10_000 },
    });
    const succeed = log.refresh;
    const fail = async ({ onFailure }: Refresh) => {
      onFailure(new Error("no such bookmark"));
      return false;
    };
    log.refresh = fail;
    await event("s2");
    await pass(300);
    expect(log.notified).toEqual([]);
    await pass(10_000);
    expect(log.notified).toEqual(["no such bookmark"]);
    expect(log.refreshes).toHaveLength(3);
    await pass(50_000);
    expect(log.refreshes).toHaveLength(3);
    await pass(20_000);
    expect(log.refreshes).toHaveLength(4);
    expect(log.notified).toHaveLength(1);

    // Another change is worth another try.
    log.refresh = succeed;
    await event("s3");
    await pass(300);
    expect(log.refreshes).toHaveLength(5);

    // And a refresh by hand means that the skipped one may work too.
    log.refresh = fail;
    await event("s4");
    await pass(20_000);
    expect(log.refreshes).toHaveLength(7);
    log.accepted += 1;
    log.refresh = succeed;
    await pass(120_000);
    expect(log.refreshes).toHaveLength(8);
    await event("s5");
    await pass(300);
    expect(log.refreshes).toHaveLength(9);
  });

  test("uses 10 s and 2 s checks unless a finite number above 0 replaces them", () => {
    for (const value of [undefined, "", "0", "-5", "abc", "Infinity"])
      expect(historyWatchTimings({ HUNK_TEST_HISTORY_WATCH_POLL_MS: value }), value).toEqual({
        healthyCheckMs: 10_000,
        degradedCheckMs: 2_000,
      });
    expect(historyWatchTimings({ HUNK_TEST_HISTORY_WATCH_POLL_MS: "60000" })).toEqual({
      healthyCheckMs: 60_000,
      degradedCheckMs: 60_000,
    });
  });
});
