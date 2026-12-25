import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import type {
  DiscoverySnapshot,
  RepositorySelectionController,
  RepositorySelectionPlan,
} from "../../core/run/repositorySelection";
import type { runHunkSession } from "../session/runHunkSession";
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
