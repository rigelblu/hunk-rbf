import type { TerminalThemeMode } from "../theme/detection";
import type { NamedCustomThemeConfig } from "../../extension-api/types";
import type { PersistedViewPreferences } from "../run/config";
import type { ThemePreference } from "../themePreference";

/** Theme inputs finalized during startup and retained for every surface in one session. */
export interface SessionThemeInitialization {
  initialTheme?: string;
  initialThemeMode?: TerminalThemeMode;
  /** The theme setting before it is resolved, for a surface that follows light and dark. */
  configuredPreference?: ThemePreference;
  /** A theme picked before a repository switch, carried into the new checkout's session. */
  sessionThemeId?: string;
  customThemes: readonly NamedCustomThemeConfig[];
}

/**
 * Carries launch inputs shared by every interactive surface in one Hunk session.
 * Add a concern here only when the session host owns its lifetime across routed surfaces.
 */
export interface InteractiveSessionInitialization {
  theme: SessionThemeInitialization;
  /** Resolved launch preferences that routed review surfaces may update in memory. */
  viewPreferences: PersistedViewPreferences;
  /** Initial history watcher state; the session host owns later F10 overrides. */
  historyAutoRefreshEnabled?: boolean;
  /** Whether the user, and not only a repository's config, turned automatic refresh on. */
  historyAutoRefreshUserLevel?: boolean;
}

/** Package finalized cross-surface inputs into one interactive-session launch record. */
export function createInteractiveSessionInitialization({
  theme,
  viewPreferences,
  historyAutoRefreshEnabled,
  historyAutoRefreshUserLevel,
}: {
  theme: Omit<SessionThemeInitialization, "customThemes"> & {
    customThemes?: readonly NamedCustomThemeConfig[];
  };
  viewPreferences: PersistedViewPreferences;
  historyAutoRefreshEnabled?: boolean;
  historyAutoRefreshUserLevel?: boolean;
}): InteractiveSessionInitialization {
  return {
    theme: {
      ...(theme.initialTheme === undefined ? {} : { initialTheme: theme.initialTheme }),
      ...(theme.initialThemeMode === undefined ? {} : { initialThemeMode: theme.initialThemeMode }),
      ...(theme.configuredPreference === undefined
        ? {}
        : { configuredPreference: theme.configuredPreference }),
      ...(theme.sessionThemeId === undefined ? {} : { sessionThemeId: theme.sessionThemeId }),
      customThemes: theme.customThemes ?? [],
    },
    viewPreferences,
    ...(historyAutoRefreshEnabled === undefined ? {} : { historyAutoRefreshEnabled }),
    ...(historyAutoRefreshUserLevel === undefined ? {} : { historyAutoRefreshUserLevel }),
  };
}
