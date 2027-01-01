/** Own a temporary terminal surface and return only after its scan and renderer retire. */
import { useRenderer } from "@opentui/react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { openControllingTerminal } from "../../core/process/terminal";
import type {
  RepositorySelectionController,
  RepositorySelectionPlan,
} from "../../core/run/repositorySelection";
import {
  resolveSystemAppearanceMode,
  subscribeToSystemAppearanceMode,
} from "../../core/theme/systemAppearance";
import { type RendererInput, runHunkSession } from "../session/runHunkSession";
import { displayedThemeId, ThemeController } from "../theme/controller";
import { trackLiveAppearance, type SystemAppearanceSources } from "../theme/liveAppearance";
import { resolveTheme } from "../themes";
import { RepositorySelector } from "./RepositorySelector";

/** Show the configured theme and follow light and dark, as the session behind the chooser will. */
function useSelectorTheme(
  { theme }: RepositorySelectionPlan,
  { resolveSystemAppearance, subscribeSystemAppearance }: SystemAppearanceSources,
) {
  const renderer = useRenderer();
  const [controller] = useState(() => {
    const systemMode = resolveSystemAppearance?.() ?? null;
    return new ThemeController({
      customThemes: theme?.customThemes,
      initialThemeMode: systemMode ?? theme?.initialThemeMode ?? renderer.themeMode,
      systemAppearanceResolved: systemMode !== null,
    });
  });
  useEffect(
    () =>
      trackLiveAppearance(renderer, controller, {
        resolveSystemAppearance,
        subscribeSystemAppearance,
      }),
    [controller, renderer, resolveSystemAppearance, subscribeSystemAppearance],
  );
  const { themeMode, customThemes } = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
  );
  return resolveTheme(
    displayedThemeId(controller, theme?.configuredPreference),
    themeMode ?? null,
    customThemes,
  );
}

/** Acknowledge controller completion or process quit without bypassing owned resource cleanup. */
function SelectorLifetime({
  controller,
  plan,
  quit,
  finish,
  signal,
  appearance,
}: {
  controller: RepositorySelectionController;
  plan: RepositorySelectionPlan;
  quit: AbortSignal;
  finish(code?: number): void;
  signal: AbortSignal;
  appearance: SystemAppearanceSources;
}) {
  const theme = useSelectorTheme(plan, appearance);
  useEffect(() => {
    let finishing = false;
    const changed = () => {
      const phase = controller.getSnapshot().phase;
      if (finishing || (phase !== "opening" && phase !== "cancelled")) return;
      finishing = true;
      void controller
        .dispose()
        .then(() => finish(signal.aborted || quit.aborted ? 130 : undefined));
    };
    const cancel = () => {
      if (controller.getSnapshot().phase === "opening")
        void controller.dispose().then(() => finish(130));
      else void controller.cancel();
    };
    const off = controller.subscribe(changed);
    signal.addEventListener("abort", cancel);
    quit.addEventListener("abort", cancel);
    if (signal.aborted || quit.aborted) cancel();
    else if (!plan.recovery) controller.start();
    changed();
    return () => {
      off();
      signal.removeEventListener("abort", cancel);
      quit.removeEventListener("abort", cancel);
    };
  }, [controller, plan, quit, finish, signal]);
  return <RepositorySelector controller={controller} plan={plan} theme={theme} />;
}

/** Run selection on stdin or its controlling terminal without consuming piped notes input. */
export async function runRepositorySelector(
  plan: RepositorySelectionPlan,
  controller: RepositorySelectionController,
  signal: AbortSignal,
  controllingInput?: RendererInput,
  runSession: typeof runHunkSession = runHunkSession,
  appearance: SystemAppearanceSources = {
    resolveSystemAppearance: resolveSystemAppearanceMode,
    subscribeSystemAppearance: subscribeToSystemAppearanceMode,
  },
) {
  const terminal = process.stdin.isTTY || controllingInput ? null : openControllingTerminal();
  try {
    const code = await runSession({
      stdin: controllingInput ?? terminal?.stdin ?? process.stdin,
      stdout: process.stdout,
      useMouse: true,
      signals:
        process.platform === "win32"
          ? ["SIGINT", "SIGTERM", "SIGBREAK"]
          : ["SIGINT", "SIGTERM", "SIGHUP"],
      interruptExitCode: 130,
      signalExitCode: () => 130,
      startupSignal: signal,
      beforeTeardown: () => controller.dispose(),
      render: ({ externalQuitSignal, finish }) => (
        <SelectorLifetime
          controller={controller}
          plan={plan}
          quit={externalQuitSignal}
          finish={finish}
          signal={signal}
          appearance={appearance}
        />
      ),
    });
    const snapshot = controller.getSnapshot();
    return {
      // An exit code means the user quit, even when a checkout was already opening.
      target:
        !signal.aborted && code === undefined && snapshot.phase === "opening"
          ? snapshot.selected
          : undefined,
      results: snapshot.results,
      code,
    };
  } finally {
    await controller.dispose();
    terminal?.close();
  }
}
