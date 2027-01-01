import { prepareRepositoryBootstrap } from "../../app/repositorySwitch/prepareTarget";
import {
  RepositoryDiscoveryController,
  createDiscoveryDependencies,
  revalidateRepository,
} from "../../app/repositoryDiscovery/controller";
import type { NativeProvider } from "../../core/run/repositorySelection";
import { resolveTheme, type AppTheme } from "../themes";
import { useSessionActivity } from "./useSessionActivity";
import type { ReviewStore } from "../../core/review/store";
import { useRenderer } from "@opentui/react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  prepareEmbeddedHistoryReview,
  type EmbeddedHistoryReview,
  type EmbeddedHistoryReviewRequest,
} from "../../app/historyReview";
import type { ReviewResumeBinding } from "../../app/session/programResumeSession";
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
import type { DocumentBrowserBootstrap } from "../../core/documents/bootstrap";
import { DocumentApp } from "../documents/DocumentApp";
import type { DocumentBrowserController } from "../documents/controller";
import type { InteractiveHistoryRuntime } from "../history/types";
import type { ViewPreferenceQuitScheduler } from "../hooks/useViewPreferenceQuitController";
import { interactiveLogUsesColor } from "../log/colorPolicy";
import { LogApp, type LogAppOutcome } from "../log/LogApp";
import { runHandedOverMutationProcess } from "../../app/mutationTerminalProcess";
import { runHistoryMutationInTerminal } from "../lib/runHistoryMutationInTerminal";
import { HistoryMutationFlowController } from "../log/HistoryMutationFlowController";
import { LogController } from "../log/controller";
import { resolveHistoryAuthorLabel } from "../log/formatting";
import { catalogOffers, displayedThemeId, ThemeController } from "../theme/controller";
import { trackLiveAppearance } from "../theme/liveAppearance";
import { createTerminalProbeGate, watchTerminalColors } from "../theme/terminalColorWatcher";
import { PreviousInputs } from "./previousInputs";
import type { HunkSessionRenderContext } from "./runHunkSession";
import { StatusApp, type StatusOutcome } from "../status/StatusApp";
import type { StatusController } from "../status/controller";
import type { StatusRuntime } from "../status/types";
import { applySessionViewPreferences } from "./viewPreferences";
import { createPreparationTransaction } from "./preparationTransaction";

/** Bind private native discovery behind the existing app/session composition adapter. */
export function createRepositoryDiscoveryServices(entrypoint: string | URL) {
  const dependencies = createDiscoveryDependencies(entrypoint);
  return {
    createDiscovery: (root: string, provider?: NativeProvider) =>
      new RepositoryDiscoveryController(root, dependencies, provider, undefined, undefined, {
        autoOpenSingleResult: false,
      }),
    validate: (
      target: Parameters<typeof revalidateRepository>[0],
      signal: AbortSignal,
      provider?: NativeProvider,
    ) => revalidateRepository(target, dependencies, signal, provider),
  };
}

/** Prime a selected bootstrap for a quiet checkout host without adding another renderer. */
export async function prepareRepositoryTarget(
  request: Parameters<typeof prepareRepositoryBootstrap>[0],
): Promise<PreparedRepositoryTarget> {
  const prepared = await prepareRepositoryBootstrap(request);
  const { sessionThemeId, themeMode } = request;
  const { theme, viewPreferences } = prepared.initialization;
  const initialization =
    sessionThemeId !== undefined && catalogOffers(sessionThemeId, theme.customThemes, themeMode)
      ? {
          ...prepared.initialization,
          viewPreferences: { ...viewPreferences, theme: sessionThemeId },
        }
      : prepared.initialization;
  if (prepared.kind === "history") {
    const controller = new LogController(prepared.bootstrap);
    let disposal: Promise<void> | undefined;
    const dispose = () =>
      (disposal ??= (async () => {
        try {
          await controller.close();
        } finally {
          await prepared.dispose();
        }
      })());
    try {
      request.signal.throwIfAborted();
      await controller.loadMore({ throwOnError: true });
      request.signal.throwIfAborted();
      await controller.quiesce();
      return {
        route: { kind: "history", controller, runtime: prepared.bootstrap },
        initialization,
        dispose,
      };
    } catch (error) {
      await dispose();
      throw error;
    }
  }
  let runtime: ReviewSessionRuntime | undefined;
  let disposal: Promise<void> | undefined;
  const dispose = () =>
    (disposal ??= (async () => {
      try {
        runtime?.stop();
      } finally {
        await prepared.dispose();
      }
    })());
  try {
    request.signal.throwIfAborted();
    const bootstrap = applySessionViewPreferences(
      prepared.bootstrap,
      initialization.viewPreferences,
    );
    runtime = createReviewSessionRuntime(bootstrap, request.cwd, { active: false });
    return {
      route: {
        kind: "review",
        instanceId: 1,
        bootstrap,
        runtime,
        extensionSession: prepared.extensionSession,
      },
      initialization,
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

export interface HistorySurfaceRoute {
  kind: "history";
  controller: LogController;
  runtime: InteractiveHistoryRuntime;
  returnRoute?: StatusSurfaceRoute;
}

export interface StatusSurfaceRoute {
  kind: "status";
  controller: StatusController;
  runtime: StatusRuntime;
}

export interface StandaloneReviewSurfaceRoute {
  kind: "review";
  instanceId: number;
  bootstrap: AppBootstrap<ExtensionLoadResult>;
  runtime: ReviewSessionRuntime;
  extensionSession: ExtensionSession;
  /** Resume bookkeeping for the review this process was launched to show. */
  resume?: ReviewResumeBinding;
}

export interface DocumentSurfaceRoute {
  kind: "documents";
  bootstrap: DocumentBrowserBootstrap;
  controller: DocumentBrowserController;
}

export type HunkSurfaceRoute =
  | HistorySurfaceRoute
  | StandaloneReviewSurfaceRoute
  | DocumentSurfaceRoute
  | StatusSurfaceRoute;

/** Carry the selected checkout surface with its existing resource owners. */
export interface PreparedRepositoryTarget {
  route: HunkSurfaceRoute;
  initialization: InteractiveSessionInitialization;
  dispose(): Promise<void>;
}

interface ActiveReviewSurfaceRoute extends StandaloneReviewSurfaceRoute {
  extensionOwnership: "owned" | "borrowed";
  quitBehavior: "return-to-caller" | "quit-session";
  mountMode: "initial" | "dynamic";
  returnRoute?: HistorySurfaceRoute | StatusSurfaceRoute;
  initialFilePath?: string;
}

type ActiveSurfaceRoute =
  | StatusSurfaceRoute
  | HistorySurfaceRoute
  | ActiveReviewSurfaceRoute
  | DocumentSurfaceRoute;

/** Read the retained checkout without exporting or duplicating its review state. */
export interface RepositoryHostControls {
  kind(): "history" | "review";
  repoRoot(): string | undefined;
  providerName(): string;
  switchRefusal(): string | null;
  viewPreferences(): PersistedViewPreferences;
  /** Return the theme picked this session, or null while the configured theme applies. */
  sessionThemeId(): string | null;
  historyAutoRefreshOverride(): boolean | undefined;
  themeMode(): "dark" | "light";
  theme(): AppTheme;
  reviewStore(): Pick<ReviewStore, "getSnapshot"> | null;
  resume(): void;
  dispose(): Promise<void>;
}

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
 * Route retained status/history and fresh review surfaces inside one stable React root.
 *
 * Workspace inspection, history selections and standalone review startup converge here. The host owns route preparation
 * and review-surface disposal, draining preparation and cleanup before exposing a caller.
 * `runHunkSession` retains terminal ownership, while `AppHost` retains
 * review reload and extension-event commit ordering.
 */
export function HunkSessionHost({
  initialRoute,
  initialization,
  externalQuitSignal,
  claimInterrupt,
  onQuit,
  onQuitPending,
  onFirstFrameReady,
  onRepositoryControls,
  onSwitchRepository,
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
  onFirstFrameReady?: () => void;
  onRepositoryControls?: (controls: RepositoryHostControls | null) => void;
  onSwitchRepository?: () => void;
  startupNoticeResolver?: () => Promise<StartupNotice | null>;
  /** Read macOS appearance; production passes the macOS resolver and tests leave it unset. */
  systemAppearanceResolver?: typeof resolveSystemAppearanceMode;
  /** Watch macOS appearance changes; production passes the macOS watcher and tests leave it unset. */
  systemAppearanceSubscriber?: typeof subscribeToSystemAppearanceMode;
  deps?: HunkSessionHostDeps;
}) {
  const { activity, phase } = useSessionActivity();
  const renderer = useRenderer();
  const [probeGate] = useState(createTerminalProbeGate);
  const statusFlows = useRef(new WeakMap<LogController, HistoryMutationFlowController>());
  /** Keep the active history operation alive while its review owns the screen. */
  const createMutationFlow = (history: HistorySurfaceRoute) =>
    new HistoryMutationFlowController(
      history.controller,
      history.runtime.mutations && {
        ...history.runtime.mutations,
        apply: (handleId, signal) =>
          history.runtime.mutations!.apply(handleId, signal, (invocation, abort, context) =>
            runHistoryMutationInTerminal(invocation, abort, {
              renderer,
              probeGate,
              run: (command, signal, interrupt) =>
                runHandedOverMutationProcess(command, signal, interrupt, {
                  env: context.nativeEnv,
                  onUnsettled: context.onUnsettled,
                }),
              ...(context.requestKind === "describe-editor" ? { acknowledge: async () => {} } : {}),
              onUnsettled: context.onUnsettled,
              claimInterrupt,
              onRestoreFailure: () => requestQuit(1),
            }),
          ),
      },
      () => activity.active,
      history.runtime.destinationLookup,
    );
  const [mutationFlow] = useState(() =>
    initialRoute.kind === "history" ? createMutationFlow(initialRoute) : null,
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
      activity.active
        ? trackLiveAppearance(renderer, themeController, {
            resolveSystemAppearance: systemAppearanceResolver,
            subscribeSystemAppearance: systemAppearanceSubscriber,
          })
        : undefined,
    [
      activity,
      phase,
      renderer,
      systemAppearanceResolver,
      systemAppearanceSubscriber,
      themeController,
    ],
  );
  // Follow terminal theme switches (Omarchy, herdr, tmux, or a terminal's own light/dark toggle)
  // for the whole session, so history and review surfaces repaint together.
  useEffect(
    () =>
      activity.active
        ? watchTerminalColors({
            renderer,
            current: () => themeController.getSnapshot().terminalColors,
            onChange: (colors, trigger) => themeController.updateTerminalColors(colors, trigger),
            gate: probeGate,
          })
        : undefined,
    [activity, phase, probeGate, renderer, themeController],
  );
  const [route, setRoute] = useState<ActiveSurfaceRoute>(() =>
    initialRoute.kind !== "review"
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
  const historyAutoRefreshOverrideRef = useRef<boolean | undefined>(undefined);
  const changeAutoRefresh = useCallback(
    (enabled: boolean) => {
      if (!activity.active) return;
      historyAutoRefreshOverrideRef.current = enabled;
      setAutoRefreshEnabled(enabled);
    },
    [activity],
  );
  const [historyReturnGeneration, setHistoryReturnGeneration] = useState(0);
  const routeRef = useRef(route);
  routeRef.current = route;
  const mountedRef = useRef(true);
  const [preparation] = useState(createPreparationTransaction);
  const historyReturnRef = useRef<{
    route: HistorySurfaceRoute;
    settlement: Promise<void>;
  } | null>(null);
  const nextInstanceRef = useRef(initialRoute.kind === "review" ? initialRoute.instanceId + 1 : 1);
  const quitRequestedRef = useRef(false);
  const shutdownPendingRef = useRef(false);
  const pendingExitCodeRef = useRef<number | undefined>(undefined);
  const failedReviewStopsRef = useRef(new Set<ReviewSessionRuntime>());
  const reviewStoreRef = useRef<Pick<ReviewStore, "getSnapshot"> | null>(null);
  const observeReviewStore = useCallback((store: Pick<ReviewStore, "getSnapshot"> | null) => {
    reviewStoreRef.current = store;
  }, []);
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

  useLayoutEffect(
    () =>
      activity.registerDrain(async () => {
        await preparation.cancel(new Error("Repository switch cancelled review preparation."));
        if (initialRoute.kind === "history") await initialRoute.controller.quiesce();
      }),
    [activity, initialRoute, preparation],
  );

  useLayoutEffect(() => {
    if (activity.active && route.kind === "review") route.runtime.activate();
    if (activity.active && route.kind === "history") {
      route.controller.resume();
      route.runtime.extensionSession.startCurrent();
    }
  }, [activity, phase, route]);

  useLayoutEffect(() => {
    if (initialRoute.kind === "documents" || initialRoute.kind === "status") return;
    const repositoryRoute = () => {
      const current = routeRef.current;
      if (current.kind === "documents" || current.kind === "status")
        throw new Error("Documents have no repository session.");
      return current;
    };
    const controls: RepositoryHostControls = {
      kind: () => repositoryRoute().kind,
      repoRoot: () => {
        const current = repositoryRoute();
        return current.kind === "history"
          ? current.runtime.repoRoot
          : current.bootstrap.reloadContext.repoRoot;
      },
      providerName: () => {
        const current = repositoryRoute();
        if (current.kind === "history") return current.runtime.providerName;
        const provider = current.bootstrap.input.options.vcs;
        return provider === "jj"
          ? "JJ"
          : provider === "git"
            ? "Git"
            : (current.bootstrap.review?.provider ?? provider ?? "Repository");
      },
      switchRefusal: () =>
        shutdownPendingRef.current
          ? "The repository session is shutting down."
          : reviewStoreRef.current?.getSnapshot().draftNote
            ? "Finish or cancel editing first."
            : (mutationFlow?.repositorySwitchRefusal() ?? null),
      viewPreferences: () => ({
        ...sessionViewPreferencesRef.current,
        theme: themeController.getSnapshot().themeId,
      }),
      sessionThemeId: () => themeController.sessionThemeId,
      historyAutoRefreshOverride: () => historyAutoRefreshOverrideRef.current,
      themeMode: () => themeController.themeMode ?? "dark",
      theme: () => {
        const current = repositoryRoute();
        const { customThemes, themeMode } = themeController.getSnapshot();
        const configured =
          current.kind === "history"
            ? initialization.theme.configuredPreference
            : current.bootstrap.configuredThemePreference;
        return resolveTheme(
          displayedThemeId(themeController, configured),
          themeMode ?? null,
          customThemes,
        );
      },
      reviewStore: () => reviewStoreRef.current,
      resume: () => {
        if (initialRoute.kind === "history") initialRoute.controller.resume();
      },
      dispose: async () => {
        const current = routeRef.current;
        if (current.kind === "review") stopReviewRuntime(current.runtime);
        const retirement = (
          initialRoute.kind === "history"
            ? initialRoute.runtime.extensionSession
            : initialRoute.extensionSession
        ).shutdown();
        try {
          await preparation.cancel();
          await mutationFlow?.shutdown();
          if (initialRoute.kind === "history") await initialRoute.controller.close();
        } finally {
          await retirement;
        }
      },
    };
    onRepositoryControls?.(controls);
    return () => onRepositoryControls?.(null);
  }, [
    initialRoute,
    mutationFlow,
    onRepositoryControls,
    stopReviewRuntime,
    themeController,
    preparation,
  ]);

  const historyClosuresRef = useRef(new WeakMap<LogController, Promise<void>>());
  /** Drain each status-owned history once across return, shutdown, preparation and unmount. */
  const closeStatusHistory = useCallback((history: LogController, status: StatusController) => {
    const previous = historyClosuresRef.current.get(history);
    if (previous) return previous;
    const closing = Promise.resolve()
      .then(async () => {
        try {
          await statusFlows.current.get(history)?.shutdown();
        } finally {
          await history.close();
        }
      })
      .catch((error) => {
        status.setNotice(
          `History cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    historyClosuresRef.current.set(history, closing);
    return closing;
  }, []);

  const completeQuit = useCallback(() => {
    if (quitRequestedRef.current) return;
    quitRequestedRef.current = true;
    const current = routeRef.current;
    const history =
      current.kind === "history"
        ? current
        : current.kind === "review" && current.returnRoute?.kind === "history"
          ? current.returnRoute
          : undefined;
    const status =
      current.kind === "status"
        ? current
        : (history?.returnRoute ??
          (current.kind === "review" && current.returnRoute?.kind === "status"
            ? current.returnRoute
            : undefined));
    const stopped = (async () => {
      await Promise.all([
        preparation.cancel(),
        historyReturnRef.current?.settlement,
        mutationFlow?.shutdown(),
      ]);
      if (history?.returnRoute)
        await closeStatusHistory(history.controller, history.returnRoute.controller);
      await status?.controller.close();
    })();
    void withinQuitLimit(stopped, deps.quitLimitMs)
      .catch((error: unknown) => {
        if (error instanceof QuitUnfinishedError) onQuitPending?.(stopped);
        else if (status) pendingExitCodeRef.current ??= 1;
      })
      .then(() => onQuit(pendingExitCodeRef.current));
  }, [onQuit, onQuitPending, mutationFlow, deps.quitLimitMs, preparation, closeStatusHistory]);

  const requestQuit = useCallback(
    (exitCode?: number) => {
      shutdownPendingRef.current = true;
      if (pendingExitCodeRef.current === undefined) pendingExitCodeRef.current = exitCode;
      void preparation.cancel(new Error("Hunk surface preparation was cancelled during shutdown."));
      const current = routeRef.current;
      if (current.kind === "documents") {
        void current.controller.close().then(completeQuit);
      } else if (current.kind !== "review") {
        completeQuit();
      }
    },
    [completeQuit, preparation],
  );

  const retireReview = useCallback(() => {
    const current = routeRef.current;
    if (current.kind !== "review") return;
    stopReviewRuntime(current.runtime);
    if (
      externalQuitSignal.aborted ||
      shutdownPendingRef.current ||
      current.quitBehavior === "quit-session"
    ) {
      completeQuit();
      return;
    }
    const returnRoute = current.returnRoute;
    if (!returnRoute) {
      completeQuit();
      return;
    }
    routeRef.current = returnRoute;
    if (returnRoute.kind === "history") setHistoryReturnGeneration((generation) => generation + 1);
    setRoute(returnRoute);
  }, [completeQuit, externalQuitSignal, stopReviewRuntime, mutationFlow]);

  const handleHistoryOutcome = async (
    historyRoute: HistorySurfaceRoute,
    outcome: LogAppOutcome,
  ) => {
    if (historyReturnRef.current?.route === historyRoute) {
      await historyReturnRef.current.settlement;
      return;
    }
    if (routeRef.current !== historyRoute) return;
    if (outcome.kind === "cancel-open-review") {
      await preparation.cancel(
        new Error("Hunk review preparation was cancelled before a history quit decision."),
      );
      return;
    }
    if (outcome.kind === "quit") {
      const status = historyRoute.returnRoute;
      if (status && !externalQuitSignal.aborted && !shutdownPendingRef.current) {
        // Claim return before any await. Closing Log cannot open another review, and status
        // cannot observe provider work or cleanup still owned by the departing route.
        const returning = {
          route: historyRoute,
          settlement: Promise.resolve(),
        };
        historyReturnRef.current = returning;
        const drained = preparation.cancel();
        returning.settlement = (async () => {
          await Promise.all([
            drained,
            closeStatusHistory(historyRoute.controller, status.controller),
          ]);
          if (
            !mountedRef.current ||
            routeRef.current !== historyRoute ||
            externalQuitSignal.aborted ||
            shutdownPendingRef.current
          )
            return;
          routeRef.current = status;
          setRoute(status);
        })().finally(() => {
          if (historyReturnRef.current === returning) historyReturnRef.current = null;
        });
        await returning.settlement;
        return;
      }
      requestQuit(outcome.exitCode);
      return;
    }
    if (
      !activity.active ||
      !mountedRef.current ||
      shutdownPendingRef.current ||
      externalQuitSignal.aborted ||
      preparation.pending ||
      routeRef.current !== historyRoute
    ) {
      return;
    }
    const transaction = preparation.begin(externalQuitSignal);
    const { signal } = transaction;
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
      const follows = action.kind === "revision-show" && action.followsLogicalChange === true;
      // Checking a followed change lets its provider record edits in the background. A repository's
      // own config may refresh history, but only the user may turn that on.
      const userWantsRefresh =
        historyAutoRefreshOverrideRef.current ??
        initialization.historyAutoRefreshUserLevel ??
        false;
      const request: EmbeddedHistoryReviewRequest = {
        action,
        watch: follows && autoRefreshEnabled && userWantsRefresh,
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
      if (historyRoute.returnRoute) {
        const bootstrap = await historyRoute.returnRoute.runtime.prepareHistoryReview(
          action,
          historyRoute.runtime.repoRoot,
          signal,
          request.watch,
        );
        plan = {
          bootstrap,
          initialization,
          borrowsExtensions:
            bootstrap.extensions?.registry ===
            historyRoute.runtime.extensionSession.current.registry,
        };
      } else plan = await prepareReview(request, { signal });
      // A followed change can get a new title and author, so its header comes from each load.
      const historyReview = follows
        ? undefined
        : historyReviewDescriptor(historyRoute.runtime, outcome, action);
      if (historyReview) {
        plan.bootstrap.review = historyReview;
        plan.bootstrap.reviewSource = "caller";
      }
      if (!plan.bootstrap.extensions) {
        throw new Error("Embedded review startup did not provide extension authority.");
      }
      signal.throwIfAborted();
      if (
        !activity.active ||
        !mountedRef.current ||
        signal.aborted ||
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
      const reviewRuntime = createReviewRuntime(
        reviewBootstrap,
        historyRoute.returnRoute ? historyRoute.runtime.repoRoot : startupCwd,
        { active: activity.active },
      );
      themeController.replaceCustomThemes(plan.initialization.theme.customThemes);
      const reviewRoute: ActiveReviewSurfaceRoute = {
        kind: "review",
        instanceId: nextInstanceRef.current++,
        bootstrap: reviewBootstrap,
        runtime: reviewRuntime,
        extensionSession: historyRoute.runtime.extensionSession,
        extensionOwnership: "borrowed",
        quitBehavior: "return-to-caller",
        mountMode: "dynamic",
        returnRoute: historyRoute,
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
      preparation.finish(transaction);
    }
  };

  /** Prepare status child routes with launch-owned extensions and inspected-target source facts. */
  const handleStatusOutcome = async (status: StatusSurfaceRoute, outcome: StatusOutcome) => {
    if (outcome.kind === "cancel-prepare") {
      await preparation.cancel();
      return;
    }
    if (outcome.kind === "quit") {
      requestQuit();
      return;
    }
    if (
      !mountedRef.current ||
      shutdownPendingRef.current ||
      externalQuitSignal.aborted ||
      preparation.pending ||
      historyReturnRef.current ||
      routeRef.current !== status
    )
      return;
    const transaction = preparation.begin(externalQuitSignal);
    const { signal } = transaction;
    let history: LogController | undefined;
    let historyClosing: Promise<void> | undefined;
    const cancelHistory = () => {
      const closing = history;
      if (!closing || historyClosing) return;
      historyClosing = closeStatusHistory(closing, status.controller);
    };
    signal.addEventListener("abort", cancelHistory, { once: true });
    try {
      await status.controller.suspend();
      signal.throwIfAborted();
      const snapshot = status.controller.getSnapshot().snapshot;
      if (outcome.kind === "open-log") {
        const runtime = await status.runtime.openHistory(snapshot.worktree.path, signal);
        history = new LogController(runtime);
        if (signal.aborted) cancelHistory();
        signal.throwIfAborted();
        await history.loadMore();
        signal.throwIfAborted();
        if (!mountedRef.current || signal.aborted || routeRef.current !== status) return;
        const next: HistorySurfaceRoute = {
          kind: "history",
          runtime,
          controller: history,
          returnRoute: status,
        };
        statusFlows.current.set(history, createMutationFlow(next));
        setHistoryReturnGeneration(0);
        routeRef.current = next;
        setRoute(next);
        history = undefined;
      } else {
        const action = await status.runtime.planReview(snapshot, outcome.actionId, signal);
        signal.throwIfAborted();
        // An explicit visible untracked row overrides the launch exclusion only for this full
        // comparison; the effective input also survives AppHost manual/watch reloads.
        const input =
          outcome.filePath &&
          snapshot.paths.some(
            (path) => path.path === outcome.filePath && path.worktree === "untracked",
          )
            ? { ...action.input, options: { ...action.input.options, excludeUntracked: false } }
            : action.input;
        const bootstrap = await status.runtime.prepareReview(input, action.cwd, signal);
        if (bootstrap.extensions?.registry !== status.runtime.extensionSession.current.registry) {
          if (bootstrap.extensions) {
            status.runtime.extensionSession.trackPrepared(bootstrap.extensions);
            await status.runtime.extensionSession.retirePrepared(bootstrap.extensions);
          }
          throw new Error("An embedded review cannot replace the owning extension session.");
        }
        signal.throwIfAborted();
        if (!mountedRef.current || signal.aborted || routeRef.current !== status) return;
        const reviewBootstrap = applySessionViewPreferences(bootstrap, {
          ...sessionViewPreferencesRef.current,
          theme: themeController.getSnapshot().themeId,
        });
        const next: ActiveReviewSurfaceRoute = {
          kind: "review",
          instanceId: nextInstanceRef.current++,
          bootstrap: reviewBootstrap,
          runtime: createReviewRuntime(reviewBootstrap, action.cwd),
          extensionSession: status.runtime.extensionSession,
          extensionOwnership: "borrowed",
          quitBehavior: "return-to-caller",
          mountMode: "dynamic",
          returnRoute: status,
          initialFilePath: outcome.filePath,
        };
        routeRef.current = next;
        setRoute(next);
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      signal.removeEventListener("abort", cancelHistory);
      try {
        cancelHistory();
        await historyClosing;
      } finally {
        // Cleanup errors must never strand a cancelling caller or global shutdown.
        preparation.finish(transaction);
        if (
          mountedRef.current &&
          routeRef.current === status &&
          !shutdownPendingRef.current &&
          !externalQuitSignal.aborted
        )
          status.controller.resume();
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

  const activeHistory =
    route.kind === "history"
      ? route
      : route.kind === "review" && route.returnRoute?.kind === "history"
        ? route.returnRoute
        : undefined;
  const activeFlow =
    mutationFlow ?? (activeHistory && statusFlows.current.get(activeHistory.controller));

  // The session sees raw Ctrl-C before review keys; an open receipt keeps the review alive.
  useEffect(
    () =>
      claimInterrupt?.(() => {
        if (routeRef.current.kind !== "review") return false;
        const current = activeFlow?.getSnapshot();
        if (current?.phase !== "result" || current.modal?.presentation !== "overlay") return false;
        activeFlow!.closeResult(current.attempt);
        return true;
      }),
    [claimInterrupt, activeFlow],
  );

  useEffect(
    () => () => {
      mountedRef.current = false;
      void preparation.cancel(new Error("Hunk session host unmounted during surface preparation."));
      void mutationFlow?.shutdown();
      const current = routeRef.current;
      if (current.kind === "review") stopReviewRuntime(current.runtime);
      const history =
        current.kind === "history"
          ? current
          : current.kind === "review" && current.returnRoute?.kind === "history"
            ? current.returnRoute
            : undefined;
      if (history?.returnRoute)
        void closeStatusHistory(history.controller, history.returnRoute.controller);
      for (const runtime of failedReviewStopsRef.current) stopReviewRuntime(runtime);
    },
    [stopReviewRuntime, closeStatusHistory, preparation, mutationFlow],
  );

  if (route.kind === "documents") {
    return (
      <DocumentApp
        controller={route.controller}
        themeController={themeController}
        options={route.bootstrap.configured.input.options}
        keybindings={route.bootstrap.configured.keybindings}
        onQuit={() => requestQuit()}
      />
    );
  }

  if (route.kind === "review") {
    return (
      <AppHost
        key={route.instanceId}
        bootstrap={route.bootstrap}
        externalQuitSignal={externalQuitSignal}
        hostClient={route.runtime.hostClient}
        onQuit={retireReview}
        onViewPreferencesChange={retainSessionViewPreferences}
        onReviewStoreChange={observeReviewStore}
        onSwitchRepository={onSwitchRepository}
        onFirstFrameReady={
          onFirstFrameReady ?? (route.mountMode === "dynamic" ? () => undefined : undefined)
        }
        historyMutationFlow={activeFlow}
        returnToSurface={route.returnRoute?.kind}
        initialFilePath={route.initialFilePath}
        retainLaunchConfig={
          route.returnRoute?.kind === "status" ||
          (route.returnRoute?.kind === "history" && Boolean(route.returnRoute.returnRoute))
        }
        sessionCustomThemes={
          route.returnRoute?.kind === "status" ||
          (route.returnRoute?.kind === "history" && route.returnRoute.returnRoute)
            ? initialization.theme.customThemes
            : undefined
        }
        extensionSession={route.extensionSession}
        extensionOwnership={route.extensionOwnership}
        onRequestSessionShutdown={
          route.extensionOwnership === "owned"
            ? () => route.extensionSession.shutdown()
            : async () => undefined
        }
        reviewProducer={route.runtime.reviewProducer}
        resume={route.resume}
        startupNoticeResolver={startupNoticeResolver}
        themeController={themeController}
      />
    );
  }

  if (route.kind === "status")
    return (
      <StatusApp
        controller={route.controller}
        runtime={route.runtime}
        themeController={themeController}
        sessionViewPreferences={sessionViewPreferencesRef.current}
        onOutcome={(outcome) => handleStatusOutcome(route, outcome)}
        quitScheduler={deps.viewPreferenceQuitScheduler}
      />
    );

  return (
    <LogApp
      controller={route.controller}
      mutationFlow={activeFlow}
      runtime={route.runtime}
      returnToStatus={Boolean(route.returnRoute)}
      useColor={interactiveLogUsesColor(route.runtime.input.color, process.env)}
      onOutcome={(outcome) => handleHistoryOutcome(route, outcome)}
      quitScheduler={deps.viewPreferenceQuitScheduler}
      sessionViewPreferences={sessionViewPreferencesRef.current}
      onViewPreferencesChange={retainSessionViewPreferences}
      autoRefreshEnabled={autoRefreshEnabled}
      onAutoRefreshEnabledChange={setAutoRefreshEnabled}
      onAutoRefreshOverride={changeAutoRefresh}
      onSwitchRepository={onSwitchRepository}
      onFirstFrameReady={onFirstFrameReady}
      refreshOnMountGeneration={historyReturnGeneration}
      themeController={themeController}
      configuredThemePreference={initialization.theme.configuredPreference}
      previousInputs={previousInputs}
      {...(claimInterrupt ? { claimInterrupt } : {})}
    />
  );
}
