import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import type {
  DiscoverySnapshot,
  RepositorySelectionController,
  RepositorySelectionPlan,
} from "../../core/run/repositorySelection";
import type { TerminalThemeMode } from "../../core/theme/detection";
import type { runHunkSession } from "../session/runHunkSession";
import { resolveTheme } from "../themes";
import { runRepositorySelector } from "./runRepositorySelector";

/** Runs the startup chooser with one checkout already opening, and quits before it's done. */
async function runTestSelector(quitWhileOpening: boolean) {
  const selected = {
    path: "/work/alpha",
    canonicalPath: "/work/alpha",
    label: "alpha",
    provider: "git" as const,
    providers: ["git" as const],
  };
  const snapshot: DiscoverySnapshot = {
    phase: "opening",
    results: [selected],
    directories: 1,
    selected,
  };
  const scanClosed = Promise.withResolvers<void>();
  const controller: RepositorySelectionController = {
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
    start: () => undefined,
    open: async () => undefined,
    cancel: async () => undefined,
    dispose: () => scanClosed.promise,
  };
  const plan: RepositorySelectionPlan = {
    kind: "repository-selection",
    input: { kind: "vcs", staged: false, options: {} },
    command: "diff",
    cwd: "/work",
  };
  const runSession = (async (options: Parameters<typeof runHunkSession>[0]) => {
    const quit = new AbortController();
    const finished = Promise.withResolvers<number | undefined>();
    const setup = await testRender(
      <>
        {options.render({
          externalQuitSignal: quit.signal,
          finish: (code?: number) => finished.resolve(code),
          claimInterrupt: () => () => undefined,
        })}
      </>,
      { width: 80, height: 24 },
    );
    try {
      await act(async () => setup.renderOnce());
      if (quitWhileOpening) quit.abort();
      scanClosed.resolve();
      return await finished.promise;
    } finally {
      await act(async () => setup.renderer.destroy());
    }
  }) as typeof runHunkSession;
  return {
    selected,
    selection: await runRepositorySelector(
      plan,
      controller,
      new AbortController().signal,
      process.stdin,
      runSession,
    ),
  };
}

test("quitting while a checkout is opening opens nothing and exits 130", async () => {
  const { selection } = await runTestSelector(true);
  expect(selection.target).toBeUndefined();
  expect(selection.code).toBe(130);
});

test("a checkout that finished opening is the one Hunk goes on with", async () => {
  const { selection, selected } = await runTestSelector(false);
  expect(selection.target).toBe(selected);
  expect(selection.code).toBeUndefined();
});

test("the startup chooser shows the configured theme and follows light and dark", async () => {
  const customThemes = [
    { id: "paper", base: "github-light-default", background: "#fff1e0" },
    { id: "ink", base: "github-dark-default", background: "#101024" },
  ];
  for (const [configuredPreference, light, dark, hasSystem = true] of [
    [{ light: "paper", dark: "ink" }, "paper", "ink"],
    [{ light: "paper", dark: "ink" }, "paper", "ink", false],
    ["ink", "ink", "ink"],
    // An extension that isn't loaded yet, or a typing error: still readable in light and dark.
    ["no-such-theme", "no-such-theme", "no-such-theme"],
  ] as const) {
    let report: ((mode: TerminalThemeMode) => void) | undefined;
    let disposed = 0;
    let reads = 0;
    const phase = { current: "scanning" as DiscoverySnapshot["phase"] };
    const listeners = new Set<() => void>();
    const snapshot = () => ({ phase: phase.current, results: [], directories: 0 });
    let latest: DiscoverySnapshot = snapshot();
    const backgrounds: string[] = [];
    await runRepositorySelector(
      {
        kind: "repository-selection",
        input: { kind: "vcs", staged: false, options: {} },
        command: "diff",
        cwd: "/work",
        theme: {
          configuredPreference,
          customThemes,
          initialThemeMode: hasSystem ? "dark" : "light",
        },
      },
      {
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        getSnapshot: () => latest,
        start: () => undefined,
        open: async () => undefined,
        cancel: async () => undefined,
        dispose: async () => undefined,
      },
      new AbortController().signal,
      process.stdin,
      (async (options: Parameters<typeof runHunkSession>[0]) => {
        const finished = Promise.withResolvers<number | undefined>();
        const setup = await testRender(
          <>
            {options.render({
              externalQuitSignal: new AbortController().signal,
              finish: (code?: number) => finished.resolve(code),
              claimInterrupt: () => () => undefined,
            })}
          </>,
          { width: 80, height: 24 },
        );
        /** Read the color behind the empty middle of the screen. */
        const read = async () => {
          await act(async () => setup.renderOnce());
          const spans = setup.captureSpans().lines[12]!.spans;
          const [r, g, b] = spans.at(-1)!.bg.toInts();
          backgrounds.push(`#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`);
        };
        try {
          // Once macOS has answered, the terminal has no say.
          if (hasSystem) await act(async () => void setup.renderer.emit("theme_mode", "dark"));
          await read();
          await act(async () => report!("dark"));
          await read();
          phase.current = "cancelled";
          latest = snapshot();
          await act(async () => listeners.forEach((listener) => listener()));
          return await finished.promise;
        } finally {
          await act(async () => setup.renderer.destroy());
        }
      }) as typeof runHunkSession,
      {
        // What macOS says at launch, if it says anything, beats what the terminal said, from the first frame on.
        resolveSystemAppearance: () => (reads++ || !hasSystem ? null : "light"),
        subscribeSystemAppearance: (onMode) => {
          report = onMode;
          return { dispose: () => (disposed += 1) };
        },
      },
    );
    expect(backgrounds).toEqual([
      resolveTheme(light, "light", customThemes).background,
      resolveTheme(dark, "dark", customThemes).background,
    ]);
    expect(disposed).toBe(1);
  }
});
