import { useSessionActivity } from "../session/useSessionActivity";
import { useEffect, useLayoutEffect, useRef } from "react";
import { computeWatchSignature } from "../../core/watch/signature";
import { startInputWatch, type WatchedInputRuntime } from "../../core/watch/inputWatch";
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

/** Arm the shared input watch for the mounted input and re-arm it when the input changes. */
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
  const controllers = useRef(new Set<{ close(): void }>());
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
    let unchanged: ReturnType<typeof setTimeout> | undefined;
    const controller = startInputWatch({
      input,
      reloadContext,
      runtime: {
        ...runtime,
        async getSignature(input, context) {
          try {
            const signature = await track(() => getSignature(input, context));
            // A changed check calls refresh before this timer fires.
            if (observerRef.current)
              unchanged = setTimeout(() => {
                if (!context.signal?.aborted) observerRef.current?.unchanged();
              }, 0);
            return signature;
          } catch (error) {
            if (!context.signal?.aborted) observerRef.current?.failed(error);
            throw error;
          }
        },
      },
      onReloadPending: () => {
        if (activity.active) pendingRef.current?.();
      },
      async refresh() {
        clearTimeout(unchanged);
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
    });
    if (!controller) return;
    controllers.current.add(controller);
    return () => {
      controller.close();
      clearTimeout(unchanged);
      controllers.current.delete(controller);
    };
  }, [activity, enabled, input, reloadContext, runtime]);
}
