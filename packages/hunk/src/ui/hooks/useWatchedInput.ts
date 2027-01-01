import { useSessionActivity } from "../session/useSessionActivity";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { computeWatchSignature } from "../../core/watch/signature";
import {
  startInputWatch,
  type InputWatch,
  type WatchedInputRuntime,
} from "../../core/watch/inputWatch";
import type { ReloadContext } from "../../core/bootstrap";
import type { CliInput } from "../../core/run/commandInputs";

export type { WatchedInputRuntime };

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

/**
 * Arm the shared input watch for the mounted input and re-arm it after every reload. The running
 * watch is handed to the next arming rather than closed first, so a reload can keep its observer.
 */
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
  const watchRef = useRef<InputWatch | undefined>(undefined);
  const unchanged = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const settlements = useRef(new Set<Promise<unknown>>());
  useLayoutEffect(
    () =>
      activity.registerDrain(async () => {
        watchRef.current?.close();
        watchRef.current = undefined;
        clearTimeout(unchanged.current);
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

  // Keep the tracked runtime stable so an unchanged plan can reuse its observer.
  const trackedRuntime = useMemo<WatchedInputRuntime>(() => {
    const getSignature = runtime.getSignature ?? computeWatchSignature;
    return {
      ...runtime,
      async getSignature(input, context) {
        try {
          const signature = await track(() => getSignature(input, context));
          // A changed check calls refresh before this timer fires.
          if (observerRef.current)
            unchanged.current = setTimeout(() => {
              if (!context.signal?.aborted) observerRef.current?.unchanged();
            }, 0);
          return signature;
        } catch (error) {
          if (!context.signal?.aborted) observerRef.current?.failed(error);
          throw error;
        }
      },
    };
  }, [activity, runtime]);

  useEffect(() => {
    if (!enabled) {
      clearTimeout(unchanged.current);
      watchRef.current?.close();
      watchRef.current = undefined;
      return;
    }

    watchRef.current = startInputWatch(
      {
        input,
        reloadContext,
        runtime: trackedRuntime,
        onReloadPending: () => {
          if (activity.active) pendingRef.current?.();
        },
        async refresh() {
          clearTimeout(unchanged.current);
          try {
            return await track(() => refreshRef.current());
          } catch (error) {
            observerRef.current?.failed(error);
            throw error;
          }
        },
        reportError(error, stage) {
          if (stage === "plan") {
            if (observerRef.current) observerRef.current.failed(error);
            else console.error("Failed to initialize watch mode.", error);
          } else if (!observerRef.current)
            console.error("Failed to auto-reload the current diff.", error);
        },
      },
      watchRef.current,
    );
  }, [activity, enabled, input, reloadContext, trackedRuntime]);

  // Only unmounting ends the watch; the effect above replaces it between reloads.
  useEffect(
    () => () => {
      clearTimeout(unchanged.current);
      watchRef.current?.close();
      watchRef.current = undefined;
    },
    [],
  );
}
