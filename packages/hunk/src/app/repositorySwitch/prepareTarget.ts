/**
 * Prepare the explicitly selected checkout with its own config, extensions and native source.
 *
 * History and review share launch-owned tools and flags, while old content selectors and notes
 * grants are dropped. The UI adapter owns mounting and activation; these resources remain quiet
 * until that owner adopts them, and disposal joins any unadopted extension authority.
 */
import type { AppBootstrap } from "../../core/bootstrap";
import type { RepositoryLaunchContext } from "../../core/run/repositorySelection";
import type { PersistedViewPreferences } from "../../core/run/config";
import type { InteractiveSessionInitialization } from "../../core/session/initialization";
import type { ExtensionLoadResult } from "../../extensions/types";
import { createExtensionSession, type ExtensionSession } from "../../extensions/session";
import { loadHistoryBootstrap, type HistoryBootstrap } from "../historyBootstrap";
import { prepareStartupPlan } from "../startup";
import { getBundledVcsCatalog } from "../vcsCatalog";
import { createSessionReloadBounds } from "../session/reloadBounds";
import {
  repositorySwitchHistoryInput,
  repositorySwitchOptions,
  repositorySwitchReviewInput,
} from "./input";

interface PreparedRepositoryResources {
  initialization: InteractiveSessionInitialization;
  dispose(): Promise<void>;
}
export type PreparedRepositoryBootstrap = PreparedRepositoryResources &
  (
    | { kind: "history"; bootstrap: HistoryBootstrap }
    | {
        kind: "review";
        bootstrap: AppBootstrap<ExtensionLoadResult>;
        extensionSession: ExtensionSession;
      }
  );

/** Resolve only the chosen root through the normal startup/config/provider/trust pipeline. */
export async function prepareRepositoryBootstrap({
  kind,
  cwd,
  launch,
  preferences,
  sessionThemeId,
  historyAutoRefreshOverride,
  themeMode,
  signal,
}: {
  kind: "history" | "review";
  cwd: string;
  launch: RepositoryLaunchContext;
  preferences: PersistedViewPreferences;
  /**
   * A theme picked before the switch, which the target keeps when it offers it. Without a pick the
   * target keeps its own theme: the one in `preferences` belongs to the checkout left behind.
   */
  sessionThemeId?: string;
  historyAutoRefreshOverride?: boolean;
  themeMode: "dark" | "light";
  signal: AbortSignal;
}): Promise<PreparedRepositoryBootstrap> {
  const initialize = (
    initialization: InteractiveSessionInitialization,
  ): InteractiveSessionInitialization => ({
    ...initialization,
    theme: {
      ...initialization.theme,
      initialThemeMode: themeMode,
      ...(sessionThemeId === undefined ? {} : { sessionThemeId }),
    },
    viewPreferences: { ...preferences, theme: initialization.viewPreferences.theme },
  });
  if (kind === "history") {
    const bootstrap = await loadHistoryBootstrap({
      input: repositorySwitchHistoryInput(launch),
      cwd,
      env: process.env,
      baseVcsCatalog: getBundledVcsCatalog(),
      interactive: true,
      signal,
      launchOptions: repositorySwitchOptions(launch, historyAutoRefreshOverride),
      deferStartup: true,
    });
    let disposal: Promise<void> | undefined;
    const dispose = () =>
      (disposal ??= (async () => {
        try {
          await bootstrap.close();
        } finally {
          await bootstrap.extensionSession.shutdown();
        }
      })());
    try {
      signal.throwIfAborted();
      return {
        kind: "history",
        bootstrap,
        initialization: initialize(bootstrap.initialization),
        dispose,
      };
    } catch (error) {
      await dispose();
      throw error;
    }
  }
  const input = repositorySwitchReviewInput(launch);
  const plan = await prepareStartupPlan([], {
    parseCliImpl: async () => input,
    cwd,
    signal,
    repositorySelectionResolved: true,
    stdinIsTTY: true,
    stdoutIsTTY: true,
    terminalThemeMode: themeMode,
  });
  if (plan.kind !== "app")
    throw new Error("The selected repository did not open an interactive review.");
  if (!plan.bootstrap.extensions)
    throw new Error("The selected repository did not provide extension authority.");
  const bootstrap: AppBootstrap<ExtensionLoadResult> = {
    ...plan.bootstrap,
    extensions: plan.bootstrap.extensions,
  };
  const extensionSession = createExtensionSession(
    plan.bootstrap.extensions,
    createSessionReloadBounds(bootstrap, { cwd }).defaultCwd,
  );
  let disposal: Promise<void> | undefined;
  const dispose = () => (disposal ??= extensionSession.shutdown());
  try {
    signal.throwIfAborted();
    return {
      kind: "review",
      bootstrap,
      extensionSession,
      initialization: initialize(plan.initialization),
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
