/**
 * Keeps an open history log current while automatic refresh is on.
 *
 * One call to `startHistoryAutoRefresh` runs one watch period: at launch, when F10 turns automatic
 * refresh on, on the way back from a review, and after a query change. It watches the provider's
 * targets, reads its signature after every hint and at every safety check, and refreshes when the
 * rows on screen don't cover what it read. A refresh never replaces rows under an open prompt,
 * dialog or menu: it waits, and one refresh then covers whatever happened meanwhile.
 *
 * It never gives up. A failed check or refresh is said once and tried again: a check every few
 * seconds, and a refresh that failed twice for the same state of the repository once a minute. Only
 * the user turns automatic refresh off. `LogApp` decides what counts as an interaction, and `LogController` owns
 * the rows and the refresh itself.
 */
import {
  createWatchController,
  type WatchController,
  type WatchControllerClock,
  type WatchEventSource,
  type WatchEventSourceCallbacks,
} from "../../core/watch/controller";
import { createWatchEventSource } from "../../core/watch/observer";
import type { ExtensionVcsWatchPlan } from "../../extension-api/types";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import type { HistoryRefreshNotices } from "./controller";

const WAITING_NOTICE = "History changed; refresh will run when the current interaction ends.";
/** An interaction can end without a render, so a waiting refresh looks for itself this often. */
const WAITING_RECHECK_MS = 500;
/** How long to leave a state of the repository alone after its refresh failed twice. */
const FAILED_REFRESH_RETRY_MS = 60_000;

/** What the watch period needs from the log around it. */
export interface HistoryAutoRefreshHost {
  /** Throws when the provider can't plan. */
  planWatch(): ExtensionVcsWatchPlan;
  readSignature(signal: AbortSignal): Promise<string>;
  /** Refresh the rows; `false` when they were left as they are, for whatever reason. */
  refresh(request: {
    /** Asked again before the new rows go on screen. */
    shouldApply: () => boolean;
    signal: AbortSignal;
    notices: HistoryRefreshNotices;
    /** Gets the error in place of the status line. */
    onFailure: (error: unknown) => void;
  }): Promise<boolean>;
  /** How many refreshes reached the screen so far, those by hand included. */
  acceptedRefreshes(): number;
  /** Read from live state on every call, never from the last render. */
  isInteractionActive(): boolean;
  notify(message: string): void;
  /** Run a callback before the history source closes; returns how to take it back. */
  onBeforeSourceClose(close: () => void): () => void;
}

export interface HistoryAutoRefresh {
  /** Wake a waiting refresh, because an interaction may just have ended. */
  interactionChanged(): void;
  close(): void;
  /** Close, then wait for signature reads still running. */
  drain(): Promise<void>;
}

/** Take a safety-check interval for both rates from a PTY test, which must see events do the work. */
export function historyWatchTimings(env: NodeJS.ProcessEnv = process.env) {
  const override = Number(env.HUNK_TEST_HISTORY_WATCH_POLL_MS);
  return Number.isFinite(override) && override > 0
    ? { healthyCheckMs: override, degradedCheckMs: override }
    : { healthyCheckMs: 10_000, degradedCheckMs: 2_000 };
}

const errorText = (error: unknown) =>
  sanitizeTerminalLine(error instanceof Error ? error.message : String(error));

/** Be ready at once and stay silent: the first check must not wait for the first poll. */
const startWithoutEvents = (callbacks: WatchEventSourceCallbacks): WatchEventSource => {
  callbacks.onReady?.();
  return { close() {} };
};

const systemClock: WatchControllerClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function startHistoryAutoRefresh(
  host: HistoryAutoRefreshHost,
  {
    firstRefreshNotices,
    clock = systemClock,
    createEventSource = createWatchEventSource,
    timings = historyWatchTimings(),
  }: {
    /** Whether the refresh that starts the period says so when it brought nothing to worry about. */
    firstRefreshNotices: HistoryRefreshNotices;
    clock?: WatchControllerClock;
    createEventSource?: (
      plan: ExtensionVcsWatchPlan,
    ) => ((callbacks: WatchEventSourceCallbacks) => WatchEventSource) | undefined;
    timings?: ReturnType<typeof historyWatchTimings>;
  },
): HistoryAutoRefresh {
  const abort = new AbortController();
  const reads = new Set<Promise<unknown>>();
  /** Failures said since the last check that worked. */
  const reportedFailures = new Set<string>();
  let closed = false;
  let watch: WatchController | undefined;
  let watchedPlan = "";
  let firstCheck: string | undefined;
  let lastChecked: string | undefined;
  /** The signature that the rows on screen are known to cover, and the refresh that covered it. */
  let attested: { signature: string; refreshes: number } | undefined;
  let refreshedUnchecked = false;
  /**
   * The last state of the repository whose refresh failed, with the refreshes accepted by then, and
   * until when to leave it alone once it failed twice.
   */
  let failed: { signature: string; refreshes: number; skipUntil?: number } | undefined;
  let failuresInARow = 0;
  /** Refresh failures said since the last refresh that worked. */
  const reportedRefreshFailures = new Set<string>();
  let pending:
    | { resolve: (applied: boolean) => void; waking: boolean; timer?: unknown }
    | undefined;

  /** Rows that a refresh by hand or after an action replaced since may show an older or newer state. */
  const isCovered = (signature: string) =>
    attested?.signature === signature && attested.refreshes === host.acceptedRefreshes();

  const forgetFailures = () => {
    failed = undefined;
    failuresInARow = 0;
    reportedRefreshFailures.clear();
  };

  /** Remember that the rows now cover this signature, which also ends every failure before it. */
  const attest = (signature: string) => {
    attested = { signature, refreshes: host.acceptedRefreshes() };
    forgetFailures();
  };

  /** What the watch controller compares: other refreshes make it ask again too. */
  const watchKey = (signature: string, refreshes: number) => `${refreshes}\n${signature}`;

  const readSignature = async (signal: AbortSignal) => {
    const read = Promise.resolve().then(() => host.readSignature(signal));
    reads.add(read);
    try {
      lastChecked = await read;
      firstCheck ??= lastChecked;
      reportedFailures.clear();
      return lastChecked;
    } finally {
      reads.delete(read);
    }
  };

  const reportCheckFailure = (error: unknown) => {
    const message = errorText(error);
    if (closed || reportedFailures.has(message)) return;
    reportedFailures.add(message);
    host.notify(`Auto-refresh check failed: ${message}`);
  };

  /** Bring the rows up to date once although no check worked yet: they may be old by now. */
  const refreshUnchecked = async () => {
    if (closed || refreshedUnchecked || attested || pending || host.isInteractionActive()) return;
    refreshedUnchecked = true;
    let held = false;
    await host.refresh({
      shouldApply() {
        held = host.isInteractionActive();
        return !closed && !held;
      },
      signal: abort.signal,
      notices: "keep-notice",
      // The failed check was said already, and the next one that works refreshes again.
      onFailure: () => undefined,
    });
    if (held) refreshedUnchecked = false;
  };

  /** Say a refresh failure when it isn't the first in a row, and give its state a rest after two. */
  const recordRefreshFailure = (signature: string, error: unknown) => {
    const message = errorText(error);
    failuresInARow += 1;
    failed = {
      signature,
      refreshes: host.acceptedRefreshes(),
      ...(failed?.signature === signature && {
        skipUntil: clock.now() + FAILED_REFRESH_RETRY_MS,
      }),
    };
    if (failuresInARow < 2 || reportedRefreshFailures.has(message)) return;
    reportedRefreshFailures.add(message);
    host.notify(message);
  };

  const settle = (applied: boolean) => {
    const waited = pending;
    if (!waited) return;
    pending = undefined;
    clock.clearTimeout(waited.timer);
    waited.resolve(applied);
  };

  const scheduleRecheck = () => {
    if (pending)
      pending.timer = clock.setTimeout(() => {
        void wake();
        if (pending && !pending.waking) scheduleRecheck();
      }, WAITING_RECHECK_MS);
  };

  /** Hold a refresh until the interaction ends. Entered in the step that saw one, so none is lost. */
  const wait = (signature: string) =>
    new Promise<boolean>((resolve) => {
      pending = { resolve, waking: false };
      if (attested && noticesFor(signature, false) === "all") host.notify(WAITING_NOTICE);
      scheduleRecheck();
    });

  /** Refresh to one signature, and settle what the outcome means for the next checks. */
  const apply = async (signature: string, notices: HistoryRefreshNotices, whenHeld: () => void) => {
    let failure: { error: unknown } | undefined;
    const applied = await host.refresh({
      shouldApply() {
        if (closed) return false;
        if (!host.isInteractionActive()) return true;
        whenHeld();
        return false;
      },
      signal: abort.signal,
      notices,
      onFailure: (error) => {
        failure = { error };
      },
    });
    if (closed) return false;
    if (applied) {
      attest(signature);
      watchPlan();
    } else if (failure) recordRefreshFailure(signature, failure.error);
    return applied;
  };

  /**
   * Announce a refresh only for a change nobody has shown yet. One after a refresh by hand or after
   * Hunk's own action mostly brings what is on screen already.
   */
  const noticesFor = (signature: string, isFirst: boolean): HistoryRefreshNotices => {
    if (!attested) return isFirst ? firstRefreshNotices : "all";
    return attested.signature === signature || attested.refreshes !== host.acceptedRefreshes()
      ? "keep-notice"
      : "all";
  };

  /** Let a waiting refresh run, on a fresh reading that covers every change made meanwhile. */
  const wake = async () => {
    const waited = pending;
    if (!waited || waited.waking || host.isInteractionActive()) return;
    waited.waking = true;
    clock.clearTimeout(waited.timer);
    let held = false;
    let applied = false;
    try {
      const before = firstCheck;
      const fresh = await readSignature(abort.signal);
      if (pending !== waited) return;
      if (isCovered(fresh)) applied = true;
      else
        applied = await apply(fresh, noticesFor(fresh, fresh === before), () => {
          held = true;
        });
    } catch (error) {
      reportCheckFailure(error);
    }
    if (pending !== waited) return;
    if (!held) return settle(applied);
    waited.waking = false;
    scheduleRecheck();
  };

  /** Cover the signature the watch controller just read; `false` makes it offer it again. */
  const refresh = async (): Promise<boolean> => {
    const signature = lastChecked!;
    // A refresh by hand worked since, so this one may too.
    if (failed && failed.refreshes !== host.acceptedRefreshes()) forgetFailures();
    if (failed?.signature === signature && clock.now() < (failed.skipUntil ?? 0)) return false;
    if (isCovered(signature)) return true;
    if (host.isInteractionActive()) return wait(signature);
    let waiting: Promise<boolean> | undefined;
    const applied = await apply(signature, noticesFor(signature, true), () => {
      waiting ??= wait(signature);
    });
    return waiting ?? applied;
  };

  /** Watch what the provider names now; its targets can change with the repository's own files. */
  const watchPlan = () => {
    let plan: ExtensionVcsWatchPlan = { coverage: "poll-only", targets: [] };
    let problem: string | undefined;
    try {
      plan = host.planWatch();
    } catch (error) {
      problem = `History event watch unavailable; using polling: ${errorText(error)}`;
    }
    const key = JSON.stringify(plan);
    if (watch && key === watchedPlan) return;
    watchedPlan = key;
    if (problem) host.notify(problem);
    const eventSource = createEventSource(plan);
    const previous = watch;
    watch = createWatchController({
      // Nothing hints at a change here, so the checks come as often as with a broken watcher.
      healthyCheckMs: eventSource ? timings.healthyCheckMs : timings.degradedCheckMs,
      degradedCheckMs: timings.degradedCheckMs,
      clock,
      // Without a baseline the first check always refreshes: the rows may be older than it.
      initialSignature: attested && watchKey(attested.signature, attested.refreshes),
      createEventSource: eventSource ?? startWithoutEvents,
      // Counted before the read: a refresh that ends meanwhile may not cover what it returns.
      async getSignature(signal) {
        const refreshes = host.acceptedRefreshes();
        return watchKey(await readSignature(signal), refreshes);
      },
      refresh,
      // Said last, so that nothing the refresh says hides it.
      reportError: (error) => void refreshUnchecked().then(() => reportCheckFailure(error)),
    });
    previous?.close();
  };

  const close = () => {
    if (closed) return;
    closed = true;
    unregister();
    abort.abort();
    watch?.close();
    settle(false);
  };
  const unregister = host.onBeforeSourceClose(close);
  watchPlan();

  return {
    interactionChanged: () => void wake(),
    close,
    async drain() {
      close();
      while (reads.size) await Promise.allSettled(reads);
    },
  };
}
