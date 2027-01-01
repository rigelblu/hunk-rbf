import { relative, resolve, sep } from "node:path";
import { resolveCanonicalPath } from "../core/run/paths";
import type {
  CommonOptions,
  HistoryCommandInput,
  HistoryExpressionInput,
  HistoryView,
} from "../core/run/commandInputs";
import { HunkUserError } from "../core/run/errors";
import {
  persistedViewPreferencesFromOptions,
  type PersistedViewPreferences,
  type UserKeyBinding,
} from "../core/run/config";
import { collectSessionCustomThemes } from "../core/theme/customThemes";
import { isThemePairPreference, resolveThemePreference } from "../core/themePreference";
import {
  createInteractiveSessionInitialization,
  type InteractiveSessionInitialization,
} from "../core/session/initialization";
import { buildJjFindDestinationExpressions } from "@hunk/jj";
import type { HistoryDestinationLookup } from "../core/history/destinationLookup";
import type { HistoryQueryReplacement, HistoryQueryTarget } from "../core/history/queryReplacement";
import type {
  ExtensionVcsHistoryCommit,
  ExtensionVcsHistoryInput,
  ExtensionVcsHistoryRangeReviewAction,
  ExtensionVcsHistoryRangeSelection,
  ExtensionVcsHistoryReviewAction,
  ExtensionVcsHistoryReviewOptions,
  ExtensionVcsWatchPlan,
  NamedCustomThemeConfig,
} from "../extension-api/types";
import { sanitizeTerminalLine } from "../lib/terminalText";
import {
  detectVcs,
  extendVcsCatalog,
  getDefaultVcsAdapter,
  getVcsAdapter,
  openVcsHistory,
  planVcsHistoryRangeReview,
  planVcsHistoryReview,
  getVcsHistoryWatchPlan,
  getVcsHistoryWatchSignature,
} from "../core/vcs";
import type { VcsCatalog, VcsHistorySource } from "../core/vcs/types";
import { resolveExtensionVcsAdapters, resolveSessionVcsId } from "../extensions/apply";
import { mergeStartupNotices } from "../extensions/startup";
import { createExtensionSession, type ExtensionSession } from "../extensions/session";
import type { ExtensionLoadResult } from "../extensions/types";
import { resolveConfiguredExtensions } from "./extensionBootstrap";
import {
  createHistoryMutationCoordinator,
  type HistoryMutationCoordinator,
} from "./mutationCoordinator";
import { HistoryMutationCleanupPendingError } from "./mutationCleanupPending";
import { createHistoryNativeAdmission } from "./historyNativeAdmission";
import { createHistoryCursorLifecycle } from "./historyCursorLifecycle";

/** Fully owned resources required by static or interactive history output. */
export interface HistoryBootstrap {
  input: HistoryCommandInput;
  source: VcsHistorySource;
  providerId: string;
  providerName: string;
  startupCwd: string;
  repoRoot: string;
  /** Command-owned extension authority borrowed by embedded reviews. */
  extensionSession: ExtensionSession;
  /** Theme named by `hunk log --theme`, which reviews opened from history keep as CLI authority. */
  cliThemeOverride?: string;
  notices: readonly string[];
  /** Surface-neutral catalog used by static history rendering. */
  customThemes: readonly NamedCustomThemeConfig[];
  initialization: InteractiveSessionInitialization;
  /** User command overrides resolved by the active interactive surface. */
  keybindings: Readonly<Record<string, UserKeyBinding>>;
  /** Launch baseline retained so the owning history surface can persist theme changes on quit. */
  initialViewPreferences: PersistedViewPreferences;
  viewPreferencesConfigPath?: string;
  promptSaveViewPreferences: boolean;
  /** Graph view state the history controller starts in; the controller owns later View-menu toggles. */
  initialGraphView?: boolean;
  /** Effective configured view, after any unavailable-native fallback; history owns this startup state. */
  initialHistoryView?: HistoryView;
  /** Initial author metadata visibility; later session toggles stay with the controller. */
  initialShowAuthor?: boolean;
  initialShowDate?: boolean;
  initialShowDecorations?: boolean;
  initialMinimal?: boolean;
  transparentBackground?: boolean;
  /** Effective configured launch expression, also used by Reset and traversal guards. */
  initialHistoryInput?: HistoryExpressionInput;
  planReview(
    commit: ExtensionVcsHistoryCommit,
    options?: ExtensionVcsHistoryReviewOptions,
    signal?: AbortSignal,
  ): Promise<ExtensionVcsHistoryReviewAction>;
  planRangeReview?(
    selection: ExtensionVcsHistoryRangeSelection,
    options?: ExtensionVcsHistoryReviewOptions,
    signal?: AbortSignal,
  ): Promise<ExtensionVcsHistoryRangeReviewAction>;
  /** Follows the accepted query, so a custom revset moves its watch with it. */
  planHistoryWatch?(): ExtensionVcsWatchPlan;
  readonly historyWatchSignature?: (signal?: AbortSignal) => string | Promise<string>;
  /** Present only when the selected provider accepts expression input. */
  queryReplacement?: HistoryQueryReplacement;
  /** Borrow provider query reads without replacing the accepted history view. */
  destinationLookup?: HistoryDestinationLookup;
  recordWorkingCopy?(signal?: AbortSignal): Promise<void>;
  reopenSource(signal?: AbortSignal): Promise<VcsHistorySource>;
  acceptSource(source: VcsHistorySource): Promise<void>;
  mutations?: HistoryMutationCoordinator;
  close(): Promise<void>;
}

/** Prepare original-cwd history authority without opening a cursor or applying review config. */
export async function prepareHistoryExtensions({
  input,
  cwd,
  env,
  baseVcsCatalog,
  previousLoad,
  signal,
  launchOptions,
}: {
  input: HistoryCommandInput;
  cwd: string;
  env: NodeJS.ProcessEnv;
  baseVcsCatalog: VcsCatalog;
  previousLoad?: ExtensionLoadResult;
  signal?: AbortSignal;
  /** Raw launch authority supplied by an in-session repository replacement. */
  launchOptions?: CommonOptions;
}) {
  // Reuse the established extension/config discovery with a non-executed review-shaped input.
  // History-specific flags remain separate and never inherit review view preferences.
  const runtimeInput = {
    kind: "show" as const,
    options: {
      ...(input.vcs ? { vcs: input.vcs } : {}),
      ...(input.theme ? { theme: input.theme } : {}),
      extensions: input.extensionsEnabled,
      ...(input.extensionPaths.length ? { extensionPaths: [...input.extensionPaths] } : {}),
      extensionSelectionOverrides: [...(input.extensionSelectionOverrides ?? [])],
      ...launchOptions,
    },
  };
  return await resolveConfiguredExtensions({
    runtimeInput,
    // The synthetic show input must not apply show-only configuration to history.
    includeCommandConfig: false,
    cwd,
    env,
    baseVcsCatalog,
    previousLoad,
    assertActive: () => signal?.throwIfAborted(),
  });
}

/** Spell plain launch paths from the repository root; undefined when one only means something in `cwd`. */
function anchorHistoryPathspecs(
  pathspecs: readonly string[] | undefined,
  cwd: string,
  repoRoot: string,
) {
  if (!pathspecs?.length) return undefined;
  const root = resolveCanonicalPath(repoRoot);
  const from = resolveCanonicalPath(cwd);
  const anchored = pathspecs.map((path) =>
    /^[A-Za-z0-9_./-]+$/.test(path) ? relative(root, resolve(from, path)) || "." : undefined,
  );
  const spelled = anchored.map((path) => path?.replaceAll(sep, "/"));
  // The launch folder's own name joins the path here, so it has to be plain too.
  return spelled.every(
    (path): path is string =>
      path !== undefined && (path === "." || /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(path)),
  )
    ? spelled
    : undefined;
}

/** Resolve configured/user VCS adapters and open the selected history capability. */
export async function loadHistoryBootstrap({
  input,
  interactive = false,
  cwd = process.cwd(),
  env = process.env,
  baseVcsCatalog,
  previousLoad,
  prepared,
  signal,
  launchOptions,
  deferStartup = false,
  statusOwner,
}: {
  input: HistoryCommandInput;
  /** The startup route has already resolved both terminal streams and --static. */
  interactive?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  baseVcsCatalog: VcsCatalog;
  previousLoad?: ExtensionLoadResult;
  prepared?: import("./extensionBootstrap").ResolvedConfiguredExtensions;
  signal?: AbortSignal;
  launchOptions?: CommonOptions;
  /** Keep provisional history extensions silent until the session host commits activation. */
  deferStartup?: boolean;
  /** Status supplies the trusted launch session and the inspected worktree. */
  statusOwner?: { extensionSession: ExtensionSession; targetCwd: string };
}): Promise<HistoryBootstrap> {
  const resolved =
    prepared ??
    (await prepareHistoryExtensions({
      input,
      cwd,
      env,
      baseVcsCatalog,
      previousLoad,
      signal,
      launchOptions,
    }));
  signal?.throwIfAborted();
  const extensionSession =
    statusOwner?.extensionSession ?? createExtensionSession(resolved.extensions, cwd);
  const extensionAdapters = resolveExtensionVcsAdapters(
    resolved.extensions.registry,
    baseVcsCatalog,
  );
  const sessionThemes = collectSessionCustomThemes(
    resolved.configured.customThemes,
    resolved.extensions.registry.themes,
  );
  const catalog = extendVcsCatalog(baseVcsCatalog, extensionAdapters.adapters);
  const explicitVcsId = input.vcs ?? resolved.configured.explicitVcsId;
  const detection = detectVcs(cwd, catalog);
  const settledVcs = resolveSessionVcsId(explicitVcsId, cwd, catalog);
  const providerId = settledVcs.vcsId ?? detection?.id ?? getDefaultVcsAdapter(catalog).id;
  let adapter;
  try {
    adapter = getVcsAdapter(providerId, catalog);
  } catch (error) {
    if (!statusOwner) await extensionSession.shutdown();
    throw error;
  }
  let selectedDetection;
  try {
    selectedDetection = adapter.detect(cwd);
  } catch {
    selectedDetection = null;
  }
  const repoRoot = statusOwner?.targetCwd ?? selectedDetection?.repoRoot ?? cwd;

  const configuredOptions = resolved.configured.input.options;
  let initialHistoryView = interactive ? configuredOptions.historyView : undefined;
  let configuredViewNotice: string | undefined;
  const hasCliQuery =
    input.revision !== undefined ||
    input.all ||
    input.firstParent ||
    input.author !== undefined ||
    input.grep !== undefined ||
    input.since !== undefined ||
    input.until !== undefined ||
    Boolean(input.pathspecs?.length);
  const configuredRevset =
    interactive && !hasCliQuery ? configuredOptions.historyRevset : undefined;
  const initialHistoryInput: HistoryExpressionInput | undefined =
    configuredRevset && adapter.history?.acceptsExpression
      ? {
          kind: "expression",
          expression: configuredRevset,
          ...(input.maxCount !== undefined ? { maxCount: input.maxCount } : {}),
        }
      : undefined;
  const configuredRevsetNotice =
    configuredRevset && !initialHistoryInput
      ? `Configured history_revset is unavailable for ${sanitizeTerminalLine(adapter.name)}; using its default history.`
      : undefined;
  const rootPathspecs = anchorHistoryPathspecs(input.pathspecs, cwd, repoRoot);
  const historyPathspecs = rootPathspecs ?? input.pathspecs;
  const launchHistoryInput: ExtensionVcsHistoryInput = initialHistoryInput ?? {
    ...(input.revision ? { revision: input.revision } : {}),
    ...(input.all ? { all: true } : {}),
    ...(input.firstParent ? { firstParent: true } : {}),
    ...(input.maxCount !== undefined ? { maxCount: input.maxCount } : {}),
    ...(input.author !== undefined ? { author: input.author } : {}),
    ...(input.grep !== undefined ? { grep: input.grep } : {}),
    ...(input.since !== undefined ? { since: input.since } : {}),
    ...(input.until !== undefined ? { until: input.until } : {}),
    ...(historyPathspecs ? { pathspecs: [...historyPathspecs] } : {}),
  };
  // The query refresh and watch use: the launch input until a custom expression is accepted.
  let acceptedHistoryInput: ExtensionVcsHistoryInput = launchHistoryInput;
  const historyInputFor = (target: HistoryQueryTarget): ExtensionVcsHistoryInput =>
    target.kind === "launch"
      ? launchHistoryInput
      : {
          kind: "expression",
          expression: target.expression,
          ...(target.maxCount !== undefined ? { maxCount: target.maxCount } : {}),
        };
  let closed = false;
  let mutations: HistoryMutationCoordinator | undefined;
  const admission = adapter.mutations?.descriptions
    ? createHistoryNativeAdmission(() => closed || mutations?.hasUnsettledReads() === true)
    : undefined;
  mutations = adapter.mutations
    ? createHistoryMutationCoordinator({
        capability: adapter.mutations,
        cwd: repoRoot,
        nativeReadPending: () => admission?.hasPending() === true,
        nativeReadsSettled: async () => admission?.join(),
      })
    : undefined;
  const nativeRead = <T>(start: () => Promise<T>) => (admission ? admission.run(start) : start());
  const guardSource = (opened: VcsHistorySource) => admission?.guardSource(opened) ?? opened;
  // The provider resolves relative pathspecs, so those need the launch directory. Without any, the
  // root keeps refresh working after a branch switch removes the launch directory.
  const historyCwd = input.pathspecs?.length && !rootPathspecs ? cwd : repoRoot;
  const openSource = (signal?: AbortSignal) =>
    nativeRead(async () =>
      guardSource(
        await openVcsHistory(adapter, acceptedHistoryInput, { cwd: historyCwd, signal }, catalog),
      ),
    );
  let source: VcsHistorySource;
  let openedSource: VcsHistorySource | undefined;
  let openingConfiguredGraph = false;
  try {
    source = await openSource(signal);
    openedSource = source;
    signal?.throwIfAborted();
    if (initialHistoryView === "jj" || initialHistoryView === "graph") {
      const previous = source;
      const targetStyle = initialHistoryView === "jj" ? "native" : "default";
      if ((previous.graphStyle ?? "default") !== targetStyle && previous.openGraph) {
        openingConfiguredGraph = true;
        source = await previous.openGraph(targetStyle, { signal });
        openedSource = source;
        openingConfiguredGraph = false;
        await previous.close().catch(() => {});
      } else if ((previous.graphStyle ?? "default") !== targetStyle) {
        const requested = initialHistoryView;
        initialHistoryView = targetStyle === "native" ? "graph" : "jj";
        const fallback = initialHistoryView === "jj" ? "Graph view (jj style)" : "Graph view";
        configuredViewNotice = `Configured history_view "${requested}" is unavailable for ${sanitizeTerminalLine(adapter.name)}; using ${fallback}.`;
      }
    }
    signal?.throwIfAborted();
    if (!deferStartup) extensionSession.startCurrent(cwd);
  } catch (error) {
    try {
      try {
        await openedSource?.close();
      } finally {
        if (!statusOwner) await extensionSession.shutdown();
      }
    } catch {
      // Both owners must retire; cleanup errors cannot replace the acquisition failure.
    }
    if (openingConfiguredGraph) {
      throw new HunkUserError(
        `Configured history_view could not load: ${sanitizeTerminalLine(error instanceof Error ? error.message : String(error))}`,
        ["Correct history_view in your Hunk config, or remove it to use the default view."],
      );
    }
    if (initialHistoryInput) {
      throw new HunkUserError(
        `Configured history_revset could not load: ${sanitizeTerminalLine(error instanceof Error ? error.message : String(error))}`,
        ["Correct history_revset in your Hunk config, or remove it to use the default history."],
      );
    }
    throw error;
  }

  // History startup never queries terminal appearance, so `--static` prints a pair's dark member.
  // The interactive session host resolves the unresolved setting against the appearance it reads.
  const resolvedTheme = isThemePairPreference(configuredOptions.theme)
    ? resolveThemePreference(configuredOptions.theme, null)
    : configuredOptions.theme;
  const initialViewPreferences = persistedViewPreferencesFromOptions({
    ...configuredOptions,
    theme: resolvedTheme,
  });
  const cursor = createHistoryCursorLifecycle(source, openSource);
  let closing: Promise<void> | undefined;
  let cleanupComplete = false;
  const queryReplacement: HistoryQueryReplacement | undefined = adapter.history?.acceptsExpression
    ? {
        open(target, signal) {
          if (closed) return Promise.reject(new Error("History session is closed."));
          return nativeRead(async () =>
            guardSource(
              await openVcsHistory(
                adapter,
                historyInputFor(target),
                { cwd: historyCwd, signal },
                catalog,
              ),
            ),
          );
        },
        async accept(target, replacement) {
          if (closed) {
            await replacement.close();
            throw new Error("History session is closed.");
          }
          acceptedHistoryInput = historyInputFor(target);
          await cursor.acceptSource(guardSource(replacement));
        },
      }
    : undefined;
  return {
    input: resolvedTheme ? { ...input, theme: resolvedTheme } : input,
    source,
    providerId: sanitizeTerminalLine(adapter.id),
    providerName: sanitizeTerminalLine(adapter.name),
    startupCwd: cwd,
    repoRoot,
    extensionSession,
    ...(input.theme ? { cliThemeOverride: input.theme } : {}),
    customThemes: sessionThemes.themes,
    initialization: createInteractiveSessionInitialization({
      theme: {
        initialTheme: resolvedTheme,
        configuredPreference: configuredOptions.theme,
        customThemes: sessionThemes.themes,
      },
      viewPreferences: initialViewPreferences,
      historyAutoRefreshEnabled: resolved.configured.input.options.historyAutoRefresh === true,
      historyAutoRefreshUserLevel: resolved.configured.historyAutoRefreshUserLevel,
    }),
    keybindings: resolved.configured.keybindings,
    initialViewPreferences,
    viewPreferencesConfigPath: resolved.configured.viewPreferencesConfigPath,
    promptSaveViewPreferences:
      resolved.configured.input.options.promptSaveViewPreferences !== false,
    initialGraphView: initialHistoryView
      ? initialHistoryView !== "timeline"
      : configuredOptions.historyGraph === true,
    ...(interactive
      ? {
          initialHistoryView,
          initialShowAuthor: configuredOptions.historyShowAuthor,
          initialShowDate: configuredOptions.historyShowDate,
          initialShowDecorations: configuredOptions.historyShowDecorations,
          initialMinimal: configuredOptions.historyMinimal,
          transparentBackground: configuredOptions.transparentBackground,
        }
      : {}),
    ...(initialHistoryInput ? { initialHistoryInput } : {}),
    notices: [
      ...(mergeStartupNotices(resolved.configured.startupNotices, resolved.extensions) ?? []).map(
        (notice) => sanitizeTerminalLine(notice.message),
      ),
      ...(configuredRevsetNotice ? [configuredRevsetNotice] : []),
      ...(configuredViewNotice ? [configuredViewNotice] : []),
      ...sessionThemes.notices.map((notice) => sanitizeTerminalLine(notice.message)),
      ...extensionAdapters.issues.map((issue) => sanitizeTerminalLine(issue.message)),
      ...(settledVcs.unknownVcsId
        ? [
            `Configured VCS "${sanitizeTerminalLine(settledVcs.unknownVcsId)}" is unavailable; using ${sanitizeTerminalLine(adapter.name)}.`,
          ]
        : []),
    ],
    planReview(commit, options, signal) {
      return nativeRead(() =>
        planVcsHistoryReview(adapter, commit, { cwd: repoRoot, signal }, options),
      );
    },
    ...(adapter.history?.planRangeReview && {
      planRangeReview(selection, options, signal) {
        return nativeRead(() =>
          planVcsHistoryRangeReview(adapter, selection, { cwd: repoRoot, signal }, options),
        );
      },
    }),
    ...(mutations && { mutations }),
    ...(adapter.history?.watchSignature && {
      historyWatchSignature: (signal?: AbortSignal) =>
        nativeRead(async () =>
          getVcsHistoryWatchSignature(adapter, acceptedHistoryInput, { cwd: historyCwd, signal }),
        ),
      planHistoryWatch: () =>
        getVcsHistoryWatchPlan(adapter, acceptedHistoryInput, { cwd: repoRoot })!,
    }),
    ...(queryReplacement && { queryReplacement }),
    ...(adapter.id === "jj" &&
      queryReplacement && {
        destinationLookup: {
          expressions: buildJjFindDestinationExpressions,
          query: queryReplacement,
        },
      }),
    ...(adapter.history?.recordWorkingCopy && {
      async recordWorkingCopy(signal?: AbortSignal) {
        await mutations?.settlePending();
        signal?.throwIfAborted();
        await nativeRead(async () =>
          adapter.history!.recordWorkingCopy!({ cwd: repoRoot, signal }),
        );
      },
    }),
    async reopenSource(signal) {
      if (closed) throw new Error("History session is closed.");
      if (mutations) await mutations.settlePending();
      return cursor.reopenSource(signal);
    },
    async acceptSource(replacement) {
      if (closed) {
        await replacement.close();
        throw new Error("History session is closed.");
      }
      await cursor.acceptSource(guardSource(replacement));
    },
    async close() {
      if (cleanupComplete) return;
      closed = true;
      closing ??= (async () => {
        // Native-pending is an attention bound, not permission to dispose extension authority.
        // Retry only original cleanup while the same outer close promise remains owned.
        for (;;) {
          try {
            await mutations?.close();
            break;
          } catch (error) {
            if (!(error instanceof HistoryMutationCleanupPendingError)) throw error;
            await new Promise<void>((resolve) => setTimeout(resolve, 250));
          }
        }
        try {
          await cursor.close();
        } finally {
          await admission?.join();
        }
        cleanupComplete = true;
      })();
      try {
        await closing;
      } finally {
        closing = undefined;
      }
    },
  };
}
