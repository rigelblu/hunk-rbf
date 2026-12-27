import { useSessionActivity } from "../session/useSessionActivity";
import { useEffect, useLayoutEffect, useRef } from "react";
import {
  createWatchController,
  type WatchControllerClock,
  type WatchEventSourceCallbacks,
} from "../../core/watch/controller";
import { createWatchEventSource } from "../../core/watch/observer";
import { resolveWatchPlan, type WatchPlan } from "../../core/watch/plan";
import { computeWatchSignature } from "../../core/watch/signature";
import type { ReloadContext } from "../../core/bootstrap";
import type { CliInput } from "../../core/run/commandInputs";

export interface WatchedInputRuntime {
  clock?: WatchControllerClock;
  getSignature?: (
    input: CliInput,
    context: ReloadContext & { signal?: AbortSignal },
  ) => string | Promise<string>;
  resolvePlan?: (input: CliInput, context: ReloadContext) => WatchPlan | null;
  createEventSource?: (plan: WatchPlan, callbacks: WatchEventSourceCallbacks) => { close(): void };
}

/**
 * Hears how each check and reload ends, at its source. The controller's own error report leaves
 * repeated errors out for a while, which is right for a log and wrong for a state on screen.
 */
export interface WatchedInputObserver {
  /** A check found the version that is on screen. */
  unchanged(): void;
  /** A check or a reload failed. */
  failed(error: unknown): void;
}

const defaultRuntime: WatchedInputRuntime = {};
const DIRECT_FILE_WATCH_SAFETY_CHECK_MS = 2_000;

/** Return whether a watch plan needs the short file-stat safety check. */
function hasDirectFileContent(plan: WatchPlan) {
  return plan.targets.some(
    (target) => target.kind === "directory-entries" && target.sources.includes("content"),
  );
}

/** Own the observer and controller lifecycle for one reloadable input. */
export function useWatchedInput({
  enabled,
  input,
  reloadContext,
  onReloadPending,
  observer,
  refresh,
  runtime = defaultRuntime,
}: {
  enabled: boolean;
  input: CliInput;
  onReloadPending?: () => void;
  /** Replaces the console report of failed checks and reloads. */
  observer?: WatchedInputObserver;
  reloadContext: ReloadContext;
  /** Return `false` when the change had to wait; the next check then offers it again. */
  refresh: () => void | boolean | Promise<void | boolean>;
  runtime?: WatchedInputRuntime;
}) {
  const { activity } = useSessionActivity();
  const controllers = useRef(new Set<ReturnType<typeof createWatchController>>());
  const settlements = useRef(new Set<Promise<unknown>>());
  useLayoutEffect(
    () =>
      activity.registerDrain(async () => {
        for (const controller of controllers.current) controller.close();
        while (settlements.current.size) await Promise.allSettled(settlements.current);
      }),
    [activity],
  );
  /** Join actual signature/refresh work even when its abort is only advisory. */
  const track = <T>(run: () => T | Promise<T>): Promise<T> => {
    if (!activity.active) return Promise.reject(new Error("Repository watch is paused."));
    const work = Promise.resolve().then(run);
    settlements.current.add(work);
    const done = () => {
      settlements.current.delete(work);
    };
    void work.then(done, done);
    return work;
  };
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const pendingRef = useRef(onReloadPending);
  pendingRef.current = onReloadPending;
  const observerRef = useRef(observer);
  observerRef.current = observer;

  useEffect(() => {
    if (!enabled) return;

    const getSignature = runtime.getSignature ?? computeWatchSignature;
    let plan: WatchPlan | null;
    try {
      plan = (runtime.resolvePlan ?? resolveWatchPlan)(input, reloadContext);
      if (!plan) return;
    } catch (error) {
      if (observerRef.current) observerRef.current.failed(error);
      else console.error("Failed to initialize watch mode.", error);
      return;
    }

    const eventSourceFactory = runtime.createEventSource
      ? (callbacks: WatchEventSourceCallbacks) => runtime.createEventSource!(plan, callbacks)
      : createWatchEventSource(plan);
    // A changed check goes straight on to `refresh`, before any timer: no refresh means no change.
    let unchanged: ReturnType<typeof setTimeout> | undefined;
    const controller = createWatchController({
      clock: runtime.clock,
      createEventSource: eventSourceFactory,
      async getSignature(signal) {
        try {
          const signature = await track(() => getSignature(input, { ...reloadContext, signal }));
          if (observerRef.current)
            unchanged = setTimeout(() => {
              if (!signal.aborted) observerRef.current?.unchanged();
            }, 0);
          return signature;
        } catch (error) {
          if (!signal.aborted) observerRef.current?.failed(error);
          throw error;
        }
      },
      healthyCheckMs: hasDirectFileContent(plan) ? DIRECT_FILE_WATCH_SAFETY_CHECK_MS : undefined,
      initialSignature: reloadContext.initialWatchSignature,
      onReloadPending: () => {
        if (activity.active) pendingRef.current?.();
      },
      pollOnly: plan.coverage === "poll-only",
      async refresh() {
        clearTimeout(unchanged);
        try {
          return await track(() => refreshRef.current());
        } catch (error) {
          observerRef.current?.failed(error);
          throw error;
        }
      },
      reportError(error) {
        if (!observerRef.current) console.error("Failed to auto-reload the current diff.", error);
      },
    });

    controllers.current.add(controller);
    return () => {
      controller.close();
      clearTimeout(unchanged);
      controllers.current.delete(controller);
    };
  }, [activity, enabled, input, reloadContext, runtime]);
}
