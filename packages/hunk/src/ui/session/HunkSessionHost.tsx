import { useRenderer } from "@opentui/react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  prepareEmbeddedHistoryReview,
  type EmbeddedHistoryReview,
  type EmbeddedHistoryReviewRequest,
} from "../../app/historyReview";
import {
  createReviewSessionRuntime,
  type ReviewSessionRuntime,
} from "../../app/session/reviewRuntime";
import { QuitUnfinishedError, withinQuitLimit } from "../../core/process/quitLimit";
import type { StartupNotice } from "../../core/process/startupNotice";
import type { AppBootstrap } from "../../core/bootstrap";
import type { PersistedViewPreferences } from "../../core/run/config";
import type { InteractiveSessionInitialization } from "../../core/session/initialization";
import { resolveThemePreference } from "../../core/themePreference";
import type {
  resolveSystemAppearanceMode,
  subscribeToSystemAppearanceMode,
} from "../../core/theme/systemAppearance";
import type { ExtensionVcsHistoryReviewAction } from "../../extension-api/types";
import { parseExtensionReviewDescriptor } from "../../core/reviewDescriptor";
import type { ExtensionSession } from "../../extensions/session";
import type { ExtensionLoadResult } from "../../extensions/types";
import { AppHost } from "../AppHost";
import type { InteractiveHistoryRuntime } from "../history/types";
import type { ViewPreferenceQuitScheduler } from "../hooks/useViewPreferenceQuitController";
import { interactiveLogUsesColor } from "../log/colorPolicy";
import { LogApp, type LogAppOutcome } from "../log/LogApp";
import { runHandedOverMutationProcess } from "../../app/mutationTerminalProcess";
import { runHistoryMutationInTerminal } from "../lib/runHistoryMutationInTerminal";
import {
  HistoryMutationFlowController,
  type HistoryInspectionToken,
} from "../log/HistoryMutationFlowController";
import type { LogController } from "../log/controller";
import { resolveHistoryAuthorLabel } from "../log/formatting";
import { ThemeController } from "../theme/controller";
import { trackLiveAppearance } from "../theme/liveAppearance";
import { createTerminalProbeGate, watchTerminalColors } from "../theme/terminalColorWatcher";
import { PreviousInputs } from "./previousInputs";
import type { HunkSessionRenderContext } from "./runHunkSession";
import { applySessionViewPreferences } from "./viewPreferences";

export interface HistorySurfaceRoute {
  kind: "history";
  controller: LogController;
  runtime: InteractiveHistoryRuntime;
}

export interface StandaloneReviewSurfaceRoute {
  kind: "review";
  instanceId: number;
  bootstrap: AppBootstrap<ExtensionLoadResult>;
  runtime: ReviewSessionRuntime;
  extensionSession: ExtensionSession;
}

export type HunkSurfaceRoute = HistorySurfaceRoute | StandaloneReviewSurfaceRoute;

interface ActiveReviewSurfaceRoute extends StandaloneReviewSurfaceRoute {
  extensionOwnership: "owned" | "borrowed";
  quitBehavior: "return-to-history" | "quit-session";
  mountMode: "initial" | "dynamic";
  returnRoute?: HistorySurfaceRoute;
  inspectionToken?: HistoryInspectionToken;
}

type ActiveSurfaceRoute = HistorySurfaceRoute | ActiveReviewSurfaceRoute;

export interface HunkSessionHostDeps {
  prepareReview?: typeof prepareEmbeddedHistoryReview;
  createReviewRuntime?: typeof createReviewSessionRuntime;
  viewPreferenceQuitScheduler?: ViewPreferenceQuitScheduler;
  /** Create the session's previous-input list; tests count calls to prove it is made once. */
  createPreviousInputs?: () => PreviousInputs;
  quitLimitMs?: number;
}

/** Truncate one display field without splitting Unicode code points or exceeding transport bytes. */
function truncateReviewText(value: string, maxBytes: number) {
  const encoder = new TextEncoder();
  let result = "";
  let bytes = 0;
  for (const character of value) {
    const characterBytes = encoder.encode(character).byteLength;
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

/** Describe a history selection with bounded metadata shared by every review surface. */
function historyReviewDescriptor(
  runtime: InteractiveHistoryRuntime,
  outcome: Extract<LogAppOutcome, { kind: "open-review" }>,
  action: ExtensionVcsHistoryReviewAction,
) {
  const newest = outcome.selection.newestCommit;
  if (outcome.count === 1) {
    return parseExtensionReviewDescriptor({
      kind: "commit",
      provider: runtime.providerName,
      title: newest.subject,
      revision: newest.revisionId,
      displayRevision: truncateReviewText(newest.displayId, 64),
      author: resolveHistoryAuthorLabel(newest),
      authoredAt: newest.authoredAt,
    });
  }

  const commits = outcome.commits.slice(0, 8).map((commit) => ({
    title: truncateReviewText(commit.subject, 128),
    author: truncateReviewText(resolveHistoryAuthorLabel(commit), 64),
    authoredAt: commit.authoredAt,
    revision: commit.revisionId,
    displayRevision: truncateReviewText(commit.displayId, 64),
  }));
  const comparison = {
    kind: "comparison" as const,
    provider: runtime.providerName,
    title: `${outcome.count} commits`,
    base:
      action.kind === "revision-range"
        ? action.fromRevisionId
        : outcome.selection.oldestCommit.revisionId,
    head: action.kind === "revision-range" ? action.toRevisionId : newest.revisionId,
    commitCount: outcome.count,
  };
  for (let count = commits.length; count >= 0; count -= 1) {
    const review = parseExtensionReviewDescriptor({
      ...comparison,
      ...(count > 0 ? { commits: commits.slice(0, count) } : {}),
    });
    if (review) return review;
  }
  return null;
}

/**
 * Route retained history and fresh review surfaces inside one stable React root.
 *
 * History selections and standalone review startup converge here. The host owns route preparation
 * and review-surface disposal; `runHunkSession` retains terminal ownership, while `AppHost` retains
 * review reload and extension-event commit ordering.
 */
export function HunkSessionHost({
  initialRoute,
  initialization,
  externalQuitSignal,
  claimInterrupt,
  onQuit,
  onQuitPending,
  startupNoticeResolver,
  systemAppearanceResolver,
  systemAppearanceSubscriber,
  deps = {},
}: {
  initialRoute: HunkSurfaceRoute;
  initialization: InteractiveSessionInitialization;
  externalQuitSignal: AbortSignal;
  /** Lets the history surface keep raw-mode Ctrl-C for an open overlay instead of quitting. */
  claimInterrupt?: HunkSessionRenderContext["claimInterrupt"];
  onQuit: (exitCode?: number) => void;
  /** Gets, before `onQuit`, the work the screen stopped waiting for, so closing can go on waiting. */
  onQuitPending?: (work: Promise<unknown>) => void;
  startupNoticeResolver?: () => Promise<StartupNotice | null>;
  /** Read macOS appearance; production passes the macOS resolver and tests leave it unset. */
  systemAppearanceResolver?: typeof resolveSystemAppearanceMode;
  /** Watch macOS appearance changes; production passes the macOS watcher and tests leave it unset. */
  systemAppearanceSubscriber?: typeof subscribeToSystemAppearanceMode;
  deps?: HunkSessionHostDeps;
}) {
  const renderer = useRenderer();
  const [probeGate] = useState(createTerminalProbeGate);
  const [mutationFlow] = useState(() =>
    initialRoute.kind === "history"
      ? new HistoryMutationFlowController(
          initialRoute.controller,
          initialRoute.runtime.mutations && {
            ...initialRoute.runtime.mutations,
            apply: (handleId, signal) =>
              initialRoute.runtime.mutations!.apply(handleId, signal, (invocation, abort) =>
                runHistoryMutationInTerminal(invocation, abort, {
                  renderer,
                  probeGate,
                  run: runHandedOverMutationProcess,
                  claimInterrupt,
                  onRestoreFailure: () => requestQuit(1),
                }),
              ),
          },
        )
      : null,
  );
  const prepareReview = deps.prepareReview ?? prepareEmbeddedHistoryReview;
  const createReviewRuntime = deps.createReviewRuntime ?? createReviewSessionRuntime;
  // Session lifetime: this list outlives every routed surface, so opening a diff from history and
  // returning keeps it, and quitting drops it.
  const [previousInputs] = useState(() =>
    (deps.createPreviousInputs ?? (() => new PreviousInputs()))(),
  );
  const [themeController] = useState(() => {
    const systemMode = systemAppearanceResolver?.() ?? null;
    const { configuredPreference, initialTheme } = initialization.theme;
    const initialThemeMode =
      systemMode ?? initialization.theme.initialThemeMode ?? renderer.themeMode;
    return new ThemeController({
      ...initialization.theme,
      // The launch theme is the one on screen, since the quit prompt compares against it.
      initialTheme: resolveThemePreference(configuredPreference, initialThemeMode) ?? initialTheme,
      initialThemeMode,
      systemAppearanceResolved: systemMode !== null,
    });
  });
  // The session tracks appearance once for every routed surface. AppHost tracks only a controller
  // it owns, so a mounted review never installs a second watcher.
  useEffect(
    () =>
      trackLiveAppearance(renderer, themeController, {
        resolveSystemAppearance: systemAppearanceResolver,
        subscribeSystemAppearance: systemAppearanceSubscriber,
      }),
    [renderer, systemAppearanceResolver, systemAppearanceSubscriber, themeController],
  );
  // Follow terminal theme switches (Omarchy, herdr, tmux, or a terminal's own light/dark toggle)
  // for the whole session, so history and review surfaces repaint together.
  useEffect(
    () =>
      watchTerminalColors({
        renderer,
        current: () => themeController.getSnapshot().terminalColors,
        onChange: (colors, trigger) => themeController.updateTerminalColors(colors, trigger),
        gate: probeGate,
      }),
    [probeGate, renderer, themeController],
  );
  const [route, setRoute] = useState<ActiveSurfaceRoute>(() =>
    initialRoute.kind === "history"
      ? initialRoute
      : {
          ...initialRoute,
          extensionOwnership: "owned",
          quitBehavior: "quit-session",
          mountMode: "initial",
        },
  );
  const [autoRefreshEnabled, setAutoRefreshEnabled] = useState(
    initialization.historyAutoRefreshEnabled ?? false,
  );
  const [historyReturnGeneration, setHistoryReturnGeneration] = useState(0);
  const routeRef = useRef(route);
  routeRef.current = route;
  const mountedRef = useRef(true);
  const preparingRef = useRef(false);
  const preparationControllerRef = useRef<AbortController | null>(null);
  const preparationGenerationRef = useRef(0);
  const preparationSettlementRef = useRef<Promise<void> | null>(null);
  const nextInstanceRef = useRef(initialRoute.kind === "review" ? initialRoute.instanceId + 1 : 1);
  const quitRequestedRef = useRef(false);
  const shutdownPendingRef = useRef(false);
  const pendingExitCodeRef = useRef<number | undefined>(undefined);
  const failedReviewStopsRef = useRef(new Set<ReviewSessionRuntime>());
  const sessionViewPreferencesRef = useRef(initialization.viewPreferences);
  const retainSessionViewPreferences = useCallback((preferences: PersistedViewPreferences) => {
    sessionViewPreferencesRef.current = preferences;
  }, []);

  /** Attempt broker cleanup and retain failed runtimes for the final unmount retry. */
  const stopReviewRuntime = useCallback((runtime: ReviewSessionRuntime) => {
    try {
      runtime.stop();
      failedReviewStopsRef.current.delete(runtime);
    } catch {
      failedReviewStopsRef.current.add(runtime);
    }
  }, []);

  const completeQuit = useCallback(() => {
    if (quitRequestedRef.current) return;
    quitRequestedRef.current = true;
    // Neither a review that's still opening nor a history change may hold the screen forever.
    const stopped = Promise.all([preparationSettlementRef.current, mutationFlow?.shutdown()]);
    void withinQuitLimit(stopped, deps.quitLimitMs)
      .catch((error: unknown) => {
        if (error instanceof QuitUnfinishedError) onQuitPending?.(stopped);
      })
      .then(() => onQuit(pendingExitCodeRef.current));
  }, [onQuit, onQuitPending, mutationFlow, deps.quitLimitMs]);

  const requestQuit = useCallback(
    (exitCode?: number) => {
      shutdownPendingRef.current = true;
      if (pendingExitCodeRef.current === undefined) pendingExitCodeRef.current = exitCode;
      preparationGenerationRef.current += 1;
      preparationControllerRef.current?.abort(
        new Error("Hunk surface preparation was cancelled during shutdown."),
      );
      if (routeRef.current.kind === "history") completeQuit();
    },
    [completeQuit],
  );

  const retireReview = useCallback(() => {
    const current = routeRef.current;
    if (current.kind !== "review") return;
    stopReviewRuntime(current.runtime);
    if (externalQuitSignal.aborted || current.quitBehavior === "quit-session") {
      completeQuit();
      return;
    }
    const returnRoute = current.returnRoute;
    if (!returnRoute) {
      completeQuit();
      return;
    }
    if (current.inspectionToken) mutationFlow?.finishInspection(current.inspectionToken);
    routeRef.current = returnRoute;
    setHistoryReturnGeneration((generation) => generation + 1);
    setRoute(returnRoute);
  }, [completeQuit, externalQuitSignal, stopReviewRuntime, mutationFlow]);

  const handleHistoryOutcome = async (
    historyRoute: HistorySurfaceRoute,
    outcome: LogAppOutcome,
  ) => {
    if (outcome.kind === "cancel-open-review") {
      const settlement = preparationSettlementRef.current;
      preparationGenerationRef.current += 1;
      preparationControllerRef.current?.abort(
        new Error("Hunk review preparation was cancelled before a history quit decision."),
      );
      await settlement;
      return;
    }
    if (outcome.kind === "quit") {
      requestQuit(outcome.exitCode);
      return;
    }
    if (
      !mountedRef.current ||
      shutdownPendingRef.current ||
      externalQuitSignal.aborted ||
      preparingRef.current ||
      routeRef.current.kind !== "history"
    ) {
      return;
    }
    preparingRef.current = true;
    let settlePreparation!: () => void;
    const preparationSettlement = new Promise<void>((resolve) => {
      settlePreparation = resolve;
    });
    preparationSettlementRef.current = preparationSettlement;
    const generation = ++preparationGenerationRef.current;
    const preparationController = new AbortController();
    preparationControllerRef.current = preparationController;
    const signal = AbortSignal.any([externalQuitSignal, preparationController.signal]);
    const startupCwd = historyRoute.runtime.startupCwd ?? historyRoute.runtime.repoRoot;
    let plan: EmbeddedHistoryReview | undefined;
    try {
      const reviewOptions =
        outcome.parentRevisionId === undefined
          ? undefined
          : { parentRevisionId: outcome.parentRevisionId };
      const action =
        outcome.count === 1
          ? await historyRoute.runtime.planReview(
              outcome.selection.newestCommit,
              reviewOptions,
              signal,
            )
          : await historyRoute.runtime.planRangeReview?.(outcome.selection, reviewOptions, signal);
      if (!action) {
        throw new Error("This history provider does not support multi-commit review.");
      }
      signal.throwIfAborted();
      const request: EmbeddedHistoryReviewRequest = {
        action,
        providerId: historyRoute.runtime.providerId,
        startupCwd,
        extensionsEnabled: historyRoute.runtime.input.extensionsEnabled,
        extensionPaths: historyRoute.runtime.input.extensionPaths,
        extensionSession: historyRoute.runtime.extensionSession.current,
        // The request names only a theme this session chose: a pick, or `hunk log --theme`. The
        // review itself opens in the session's committed theme, applied below, so a `[show]` theme
        // from config does not reach it; the mode is always set so startup never probes the
        // terminal this renderer owns.
        themeId: themeController.sessionThemeId ?? historyRoute.runtime.cliThemeOverride,
        themeMode: themeController.themeMode ?? "dark",
      };
      plan = await prepareReview(request, { signal });
      const historyReview = historyReviewDescriptor(historyRoute.runtime, outcome, action);
      if (historyReview) {
        plan.bootstrap.review = historyReview;
        plan.bootstrap.reviewSource = "caller";
      }
      if (!plan.bootstrap.extensions) {
        throw new Error("Embedded review startup did not provide extension authority.");
      }
      signal.throwIfAborted();
      if (
        !mountedRef.current ||
        generation !== preparationGenerationRef.current ||
        routeRef.current !== historyRoute
      ) {
        if (!plan.borrowsExtensions) {
          historyRoute.runtime.extensionSession.trackPrepared(plan.bootstrap.extensions);
          await historyRoute.runtime.extensionSession.retirePrepared(plan.bootstrap.extensions);
        }
        return;
      }
      if (!plan.borrowsExtensions) {
        historyRoute.runtime.extensionSession.trackPrepared(plan.bootstrap.extensions);
        await historyRoute.runtime.extensionSession.retirePrepared(plan.bootstrap.extensions);
        throw new Error("An embedded review cannot replace the owning extension session.");
      }
      const reviewBootstrap = applySessionViewPreferences(plan.bootstrap, {
        ...sessionViewPreferencesRef.current,
        theme: themeController.getSnapshot().themeId,
      });
      const reviewRuntime = createReviewRuntime(reviewBootstrap, startupCwd);
      themeController.replaceCustomThemes(plan.initialization.theme.customThemes);
      const reviewRoute: ActiveReviewSurfaceRoute = {
        kind: "review",
        instanceId: nextInstanceRef.current++,
        bootstrap: reviewBootstrap,
        runtime: reviewRuntime,
        extensionSession: historyRoute.runtime.extensionSession,
        extensionOwnership: "borrowed",
        quitBehavior: "return-to-history",
        mountMode: "dynamic",
        returnRoute: historyRoute,
        ...(outcome.inspectionToken ? { inspectionToken: outcome.inspectionToken } : {}),
      };
      routeRef.current = reviewRoute;
      setRoute(reviewRoute);
    } catch (error) {
      const preparedExtensions = plan?.bootstrap.extensions;
      if (
        plan &&
        preparedExtensions &&
        !plan.borrowsExtensions &&
        routeRef.current.kind !== "review"
      ) {
        historyRoute.runtime.extensionSession.trackPrepared(preparedExtensions);
        await historyRoute.runtime.extensionSession.retirePrepared(preparedExtensions);
      }
      if (!signal.aborted) throw error;
    } finally {
      if (preparationControllerRef.current === preparationController) {
        preparationControllerRef.current = null;
      }
      preparingRef.current = false;
      if (outcome.inspectionToken && routeRef.current.kind === "history")
        mutationFlow?.finishInspection(outcome.inspectionToken);
      if (preparationSettlementRef.current === preparationSettlement) {
        preparationSettlementRef.current = null;
      }
      settlePreparation();
      if (shutdownPendingRef.current && routeRef.current.kind === "history") {
        completeQuit();
      }
    }
  };

  useEffect(() => {
    const requestExternalQuit = () => requestQuit();
    if (externalQuitSignal.aborted) requestExternalQuit();
    else
      externalQuitSignal.addEventListener("abort", requestExternalQuit, {
        once: true,
      });
    return () => externalQuitSignal.removeEventListener("abort", requestExternalQuit);
  }, [externalQuitSignal, requestQuit]);

  // The session sees raw Ctrl-C before review keys; an open receipt keeps the review alive.
  useEffect(
    () =>
      claimInterrupt?.(() => {
        if (routeRef.current.kind !== "review") return false;
        const current = mutationFlow?.getSnapshot();
        if (
          current?.phase !== "result" ||
          current.suspended ||
          current.modal?.presentation !== "overlay"
        )
          return false;
        mutationFlow!.closeResult(current.attempt);
        return true;
      }),
    [claimInterrupt, mutationFlow],
  );

  useEffect(
    () => () => {
      mountedRef.current = false;
      preparationGenerationRef.current += 1;
      preparationControllerRef.current?.abort(
        new Error("Hunk session host unmounted during surface preparation."),
      );
      void mutationFlow?.shutdown();
      const current = routeRef.current;
      if (current.kind === "review") stopReviewRuntime(current.runtime);
      for (const runtime of failedReviewStopsRef.current) stopReviewRuntime(runtime);
    },
    [stopReviewRuntime, mutationFlow],
  );

  if (route.kind === "review") {
    return (
      <AppHost
        key={route.instanceId}
        bootstrap={route.bootstrap}
        externalQuitSignal={externalQuitSignal}
        hostClient={route.runtime.hostClient}
        onQuit={retireReview}
        {...(route.quitBehavior === "return-to-history"
          ? { onViewPreferencesChange: retainSessionViewPreferences }
          : {})}
        {...(route.mountMode === "dynamic" ? { onFirstFrameReady: () => undefined } : {})}
        returnToHistory={route.quitBehavior === "return-to-history"}
        historyMutationFlow={mutationFlow ?? undefined}
        extensionSession={route.extensionSession}
        extensionOwnership={route.extensionOwnership}
        onRequestSessionShutdown={
          route.extensionOwnership === "owned"
            ? () => route.extensionSession.shutdown()
            : async () => undefined
        }
        reviewProducer={route.runtime.reviewProducer}
        startupNoticeResolver={startupNoticeResolver}
        themeController={themeController}
      />
    );
  }

  return (
    <LogApp
      controller={route.controller}
      {...(mutationFlow ? { mutationFlow } : {})}
      runtime={route.runtime}
      useColor={interactiveLogUsesColor(route.runtime.input.color, process.env)}
      onOutcome={(outcome) => handleHistoryOutcome(route, outcome)}
      quitScheduler={deps.viewPreferenceQuitScheduler}
      sessionViewPreferences={sessionViewPreferencesRef.current}
      onViewPreferencesChange={retainSessionViewPreferences}
      autoRefreshEnabled={autoRefreshEnabled}
      onAutoRefreshEnabledChange={setAutoRefreshEnabled}
      refreshOnMountGeneration={historyReturnGeneration}
      themeController={themeController}
      configuredThemePreference={initialization.theme.configuredPreference}
      previousInputs={previousInputs}
      {...(claimInterrupt ? { claimInterrupt } : {})}
    />
  );
}
