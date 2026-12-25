import { expect, mock, test } from "bun:test";
import { CliRenderEvents, type KeyEvent } from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act } from "react";
import { createTestVcsAppBootstrap } from "../../../../../test/helpers/app-bootstrap";
import { createTestDiffFile } from "../../../../../test/helpers/diff-helpers";
import { createTestExtensionSession } from "../../../../../test/helpers/extension-session";
import {
  TEST_DARK_HISTORY_THEME,
  TEST_LIGHT_HISTORY_THEME,
} from "../../../../../test/helpers/history-theme";
import { capturedTestColorToHex } from "../../../../../test/helpers/test-color-helpers";
import { captureRepositoryLaunch } from "../../app/repositorySwitch/input";
import {
  fileLanguageRegistrationSnapshot,
  restoreFileLanguageRegistrations,
} from "../../core/changeset/fileLanguage";
import { persistedViewPreferencesFromOptions } from "../../core/run/config";
import type { TerminalThemeMode } from "../../core/theme/detection";
import { setDetectedTerminalColors } from "../../core/theme/terminalColors";
import {
  isThemePairPreference,
  resolveThemePreference,
  type ThemePreference,
} from "../../core/themePreference";
import { createEmptyExtensionLoadResult } from "../../extensions/types";
import type { ExtensionVcsMutationPrepared } from "../../extension-api/types";
import type { InteractiveHistoryRuntime } from "../history/types";
import { LogController } from "../log/controller";
import { PreviousInputs } from "./previousInputs";
import { availableThemes, resolveTheme } from "../themes";
import {
  HunkSessionHost,
  prepareRepositoryTarget,
  type HistorySurfaceRoute,
  type HunkSessionHostDeps,
  type RepositoryHostControls,
} from "./HunkSessionHost";
import { SessionActivity } from "./sessionActivity";
import { SessionActivityProvider } from "./useSessionActivity";

mock.restore();

const historyCustomTheme = {
  id: "history-only",
  label: "History only",
  accent: "#112233",
} as const;
const reviewCustomTheme = {
  id: "review-only",
  label: "Review only",
  accent: "#abcdef",
} as const;

/** Create a loaded history route for session-host navigation tests. */
async function createHistoryRoute(subjects = ["History row"]) {
  const commits = subjects.map((subject, index) => ({
    revisionId: `revision-${String.fromCharCode(97 + index)}`,
    displayId: index === 0 ? "revision" : `rev-${index}`,
    parentRevisionIds:
      index + 1 < subjects.length ? [`revision-${String.fromCharCode(98 + index)}`] : [],
    subject,
    authorName: "Ada",
    authoredAt: "2026-01-01T00:00:00Z",
    decorations: [],
  }));
  const initialViewPreferences = persistedViewPreferencesFromOptions({});
  const runtime: InteractiveHistoryRuntime = {
    input: {
      kind: "history",
      color: "never",
      format: "compact",
      ascii: false,
      static: false,
      extensionsEnabled: false,
      extensionPaths: [],
    },
    extensionSession: createTestExtensionSession(),
    source: {
      async read() {
        return { commits, done: true };
      },
      async close() {},
    },
    providerId: "test",
    providerName: "Test",
    repoRoot: "/repo",
    notices: [],
    customThemes: [],
    initialization: { theme: { customThemes: [] }, viewPreferences: initialViewPreferences },
    keybindings: {},
    initialViewPreferences,
    promptSaveViewPreferences: true,
    async planReview(commit) {
      return { kind: "revision-show", revisionId: commit.revisionId };
    },
    async planRangeReview(selection, options) {
      return {
        kind: "revision-range",
        fromRevisionId:
          options?.parentRevisionId ?? selection.oldestCommit.parentRevisionIds[0] ?? "empty",
        toRevisionId: selection.newestCommit.revisionId,
      };
    },
    async reopenSource() {
      return this.source;
    },
    async close() {},
  };
  const controller = new LogController(runtime);
  await controller.loadMore();
  return { kind: "history", controller, runtime } satisfies HistorySurfaceRoute;
}

/** Select Quit through the live history menu while review preparation owns the input lock. */
async function selectHistoryMenuQuit(setup: Awaited<ReturnType<typeof testRender>>) {
  await act(async () => setup.mockInput.pressKey("F10"));
  await act(async () => setup.mockInput.pressKey("q"));
}

/** Flush async history planning and mounted review shutdown work. */
async function settle(setup: Awaited<ReturnType<typeof testRender>>) {
  await act(async () => {
    await Bun.sleep(20);
    await setup.renderOnce();
    await Bun.sleep(20);
    await setup.renderOnce();
  });
}

/** Activate one visible session control through its mounted mouse target. */
async function clickSessionTestText(setup: Awaited<ReturnType<typeof testRender>>, text: string) {
  const lines = setup.captureCharFrame().split("\n");
  const row = lines.findIndex((line) => line.includes(text));
  if (row < 0) throw new Error(`Missing ${text}:\n${lines.join("\n")}`);
  await act(async () => setup.mockMouse.click(lines[row]!.indexOf(text), row));
  await settle(setup);
}

/** Await the standalone Escape decoder before issuing the next session gesture. */
async function pressSessionTestEscape(setup: Awaited<ReturnType<typeof testRender>>) {
  await act(async () => {
    const decoded = new Promise<void>((resolve) => {
      const acknowledgeEscape = (key: KeyEvent) => {
        if (key.name !== "escape") return;
        setup.renderer.keyInput.off("keypress", acknowledgeEscape);
        resolve();
      };
      setup.renderer.keyInput.prependListener("keypress", acknowledgeEscape);
    });
    setup.mockInput.pressEscape();
    await decoded;
  });
  await settle(setup);
}

/** Preview the trailing custom theme from one known committed bundled theme. */
async function previewTrailingCustomTheme(
  setup: Awaited<ReturnType<typeof testRender>>,
  committedThemeId: string,
) {
  const committedIndex = availableThemes().findIndex((theme) => theme.id === committedThemeId);
  if (committedIndex < 0) throw new Error(`Unknown bundled theme: ${committedThemeId}`);
  await act(async () => {
    for (let step = 0; step <= committedIndex; step++) setup.mockInput.pressArrow("up");
  });
  await setup.renderOnce();
}

test("routes repeated history reviews through fresh runtimes and returns instead of quitting", async () => {
  const history = await createHistoryRoute();
  const quit = mock(() => undefined);
  const stops: Array<ReturnType<typeof mock>> = [];
  let instance = 0;
  const deps: HunkSessionHostDeps = {
    prepareReview: (async () => {
      const bootstrap = createTestVcsAppBootstrap({
        changesetId: `review-${++instance}`,
        files: [createTestDiffFile({ id: "review.ts", path: "review.ts" })],
      });
      bootstrap.extensions = history.runtime.extensionSession.current;
      return {
        bootstrap,
        initialization: history.runtime.initialization,
        borrowsExtensions: true,
      };
    }) as never,
    createReviewRuntime: (() => {
      const stop = mock(() => undefined);
      stops.push(stop);
      return { activate: () => undefined, hostClient: undefined, reviewProducer: undefined, stop };
    }) as never,
  };
  const abort = new AbortController();
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={abort.signal}
      onQuit={quit}
      deps={deps}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("History row");

    await act(async () => setup.mockInput.pressEnter());
    await settle(setup);
    const reviewFrame = setup.captureCharFrame();
    expect(reviewFrame).not.toContain("Commits on");
    expect(reviewFrame).toContain("History row");
    expect(
      reviewFrame
        .split("\n")
        .find((line) => line.includes("History row"))
        ?.trimEnd(),
    ).toEndWith("revision ⧉");
    expect(reviewFrame).toContain("Ada ·");
    expect(reviewFrame).not.toContain("Ada · Test");
    await act(async () => setup.mockInput.pressKey("q"));
    await settle(setup);
    expect(setup.captureCharFrame()).toContain("History row");

    await act(async () => setup.mockInput.pressEnter());
    await settle(setup);
    await act(async () => setup.mockInput.pressKey("q"));
    await settle(setup);

    expect(stops).toHaveLength(2);
    expect(stops[0]).toHaveBeenCalledTimes(1);
    expect(stops[1]).toHaveBeenCalledTimes(1);
    expect(quit).not.toHaveBeenCalled();
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
  }
});

for (const didRun of [true, false])
  test(`embedded review omits the saved viewer ${didRun ? "after a mutation" : "before any mutation"} without losing its filter`, async () => {
    const history = await createHistoryRoute(["Source A", "Review B"]);
    history.runtime.promptSaveViewPreferences = false;
    const commits = history.controller.getSnapshot().rows.map((row) => row.commit);
    const source = commits[0]!;
    const sourceFacts = {
      revisionId: source.revisionId,
      parents: source.parentRevisionIds.map((revisionId) => ({ revisionId })),
      description: source.subject,
      isEmpty: false,
      hasConflict: false,
      isDivergent: false,
      isWorkingCopy: false,
      isImmutable: false,
      isRoot: false,
      bookmarks: [],
    };
    const prepare = mock(async (request: ExtensionVcsMutationPrepared["request"]) => ({
      kind: "ready" as const,
      prepared: {
        handleId: "session-preview",
        request,
        facts: {
          providerVersion: "test",
          operationId: "before-operation",
          files: { kind: "clean" as const },
          revisions: [sourceFacts],
        },
        projection: { headline: "Abandon Source A", named: [], notes: [], warnings: [] },
        isInteractive: false,
      },
    }));
    const apply = mock(async () => ({
      kind: "ran" as const,
      process: {
        started: true,
        exitCode: 0,
        signal: null,
        wasInterrupted: false,
        terminal: "captured" as const,
        terminalRestored: true,
        text: "",
      },
      change: {
        kind: "read" as const,
        value: {
          operations: [
            {
              operationId: "session-actual-operation",
              description: "abandon source",
              isOwn: true,
              isSnapshot: false,
            },
          ],
          revisions: [{ before: [sourceFacts], after: [] }],
          bookmarks: [],
        },
      },
      verdict: {
        outcome: "completed" as const,
        headline: "Abandoned Source A",
        named: [],
        notes: [],
        warnings: [],
      },
      isWorkingCopyStale: false,
    }));
    const dispose = mock(async () => {});
    history.runtime.mutations = {
      availability: async () => ({
        kind: "supported",
        providerVersion: "test",
        kinds: ["abandon"],
      }),
      prepare,
      apply,
      dispose,
    };
    const reopenSource = mock(async () => ({
      read: async () => ({ commits: commits.slice(1), done: true }),
      close: async () => {},
    }));
    history.runtime.reopenSource = reopenSource;
    const quit = mock(() => undefined);
    const stop = mock(() => undefined);
    const interruptClaims = new Set<() => boolean>();
    const claimInterrupt = (claim: () => boolean) => {
      interruptClaims.add(claim);
      return () => interruptClaims.delete(claim);
    };
    const prepareReview = mock(async () => {
      const bootstrap = createTestVcsAppBootstrap({
        changesetId: "current-result-review",
        files: [createTestDiffFile({ id: "review.ts", path: "review.ts" })],
      });
      bootstrap.extensions = history.runtime.extensionSession.current;
      return {
        bootstrap,
        initialization: history.runtime.initialization,
        borrowsExtensions: true,
      };
    });
    const setup = await testRender(
      <HunkSessionHost
        initialRoute={history}
        initialization={history.runtime.initialization}
        externalQuitSignal={new AbortController().signal}
        claimInterrupt={claimInterrupt}
        onQuit={quit}
        deps={{
          prepareReview: prepareReview as never,
          createReviewRuntime: (() => ({
            activate: () => undefined,
            hostClient: undefined,
            reviewProducer: undefined,
            stop,
          })) as never,
        }}
      />,
      { width: 100, height: 28, exitOnCtrlC: false },
    );
    try {
      await settle(setup);
      if (didRun) {
        await clickSessionTestText(setup, "Commit");
        await clickSessionTestText(setup, "Abandon revision…");
        expect(setup.captureCharFrame()).toContain('Abandon revision "Source A"?');
        await clickSessionTestText(setup, "Enter Abandon");
        expect(setup.captureCharFrame()).toContain("Abandoned Source A");
        await pressSessionTestEscape(setup);
        await act(async () => history.controller.select(0, 20));
        await settle(setup);
      }
      await act(async () => setup.mockInput.pressEnter());
      await settle(setup);
      expect(setup.captureCharFrame()).toContain("review.ts");
      expect(prepareReview).toHaveBeenCalledTimes(1);
      const baselineRefreshes = reopenSource.mock.calls.length;
      const baselineDisposals = dispose.mock.calls.length;
      expect(apply).toHaveBeenCalledTimes(didRun ? 1 : 0);
      expect(prepare).toHaveBeenCalledTimes(didRun ? 1 : 0);
      expect(reopenSource).toHaveBeenCalledTimes(didRun ? 1 : 0);
      expect(dispose).toHaveBeenCalledTimes(didRun ? 1 : 0);

      // Keep a live focused filter across File-menu navigation.
      await act(async () => setup.mockInput.pressTab());
      await act(async () => setup.mockInput.typeText("review"));
      await settle(setup);
      expect([...interruptClaims].some((claim) => claim())).toBe(false);
      await clickSessionTestText(setup, "File");
      expect(setup.captureCharFrame()).not.toContain("Operation result");
      await pressSessionTestEscape(setup);
      const frame = setup.captureCharFrame();
      expect(frame).toContain("review.ts");
      expect(frame).toContain("filter: review");
      expect(prepareReview).toHaveBeenCalledTimes(1);
      expect(reopenSource).toHaveBeenCalledTimes(baselineRefreshes);
      expect(dispose).toHaveBeenCalledTimes(baselineDisposals);
      expect(apply).toHaveBeenCalledTimes(didRun ? 1 : 0);
      expect(stop).not.toHaveBeenCalled();
      expect(quit).not.toHaveBeenCalled();
      await act(async () => setup.mockInput.typeText(".ts"));
      await settle(setup);
      expect(setup.captureCharFrame()).toContain("filter: review.ts");
    } finally {
      setup.renderer.destroy();
      await history.controller.close();
    }
  });

test("keeps one previous-input list across history reviews for the whole session", async () => {
  const history = await createHistoryRoute();
  const created: PreviousInputs[] = [];
  let instance = 0;
  const deps: HunkSessionHostDeps = {
    createPreviousInputs: () => {
      const inputs = new PreviousInputs();
      created.push(inputs);
      return inputs;
    },
    prepareReview: (async () => {
      const bootstrap = createTestVcsAppBootstrap({
        changesetId: `review-${++instance}`,
        files: [createTestDiffFile({ id: "review.ts", path: "review.ts" })],
      });
      bootstrap.extensions = history.runtime.extensionSession.current;
      return {
        bootstrap,
        initialization: history.runtime.initialization,
        borrowsExtensions: true,
      };
    }) as never,
    createReviewRuntime: (() => ({
      activate: () => undefined,
      hostClient: undefined,
      reviewProducer: undefined,
      stop: mock(() => undefined),
    })) as never,
  };
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={mock(() => undefined)}
      deps={deps}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    expect(created).toHaveLength(1);
    created[0]!.record("@-");

    for (let trip = 0; trip < 2; trip += 1) {
      await act(async () => setup.mockInput.pressEnter());
      await settle(setup);
      expect(setup.captureCharFrame()).not.toContain("Commits on");
      await act(async () => setup.mockInput.pressKey("q"));
      await settle(setup);
      expect(setup.captureCharFrame()).toContain("History row");
    }

    // Two round trips through a review neither rebuilt nor emptied the list.
    expect(created).toHaveLength(1);
    expect(created[0]!.list()).toEqual(["@-"]);
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
  }
});

test("retains review view preferences across repeated history reviews", async () => {
  const history = await createHistoryRoute();
  const initialViewPreferences = persistedViewPreferencesFromOptions({ mode: "split" });
  history.runtime.initialViewPreferences = initialViewPreferences;
  history.runtime.initialization = {
    ...history.runtime.initialization,
    viewPreferences: initialViewPreferences,
  };
  const quit = mock(() => undefined);
  const deps: HunkSessionHostDeps = {
    prepareReview: (async () => {
      const bootstrap = createTestVcsAppBootstrap({
        changesetId: "preference-review",
        files: [createTestDiffFile({ id: "review.ts", path: "review.ts" })],
        initialMode: "split",
      });
      bootstrap.extensions = history.runtime.extensionSession.current;
      return {
        bootstrap,
        initialization: history.runtime.initialization,
        borrowsExtensions: true,
      };
    }) as never,
    createReviewRuntime: (() => ({
      activate: () => undefined,
      hostClient: undefined,
      reviewProducer: undefined,
      stop: mock(() => undefined),
    })) as never,
  };
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={quit}
      deps={deps}
    />,
    { width: 120, height: 20 },
  );
  try {
    await setup.renderOnce();
    await act(async () => setup.mockInput.pressEnter());
    await settle(setup);
    expect(setup.captureCharFrame()).toMatch(/▌.*▌/);

    await act(async () => setup.mockInput.typeText("1q"));
    await settle(setup);
    expect(setup.captureCharFrame()).toContain("Test history");
    expect(setup.captureCharFrame()).not.toContain("Save view preferences?");

    await act(async () => setup.mockInput.pressEnter());
    await settle(setup);
    expect(setup.captureCharFrame()).not.toMatch(/▌.*▌/);

    await act(async () => setup.mockInput.pressKey("q"));
    await settle(setup);
    await act(async () => setup.mockInput.pressKey("q"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Save view preferences?");
    expect(setup.captureCharFrame()).toContain('- mode = "split"');
    expect(setup.captureCharFrame()).toContain('+ mode = "unified"');
    expect(quit).not.toHaveBeenCalled();
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
  }
});

test("saving from history keeps the configured light and dark pair, and adds what a review changed", async () => {
  const history = await createHistoryRoute();
  const configHome = mkdtempSync(join(tmpdir(), "hunk-log-keeps-pair-"));
  const configPath = join(configHome, "config.toml");
  const configuredPair = 'theme = { light = "github-light-default", dark = "github-dark-default" }';
  writeFileSync(configPath, `# my themes\n${configuredPair}\n`);
  const initialViewPreferences = persistedViewPreferencesFromOptions({ mode: "split" });
  history.runtime.initialViewPreferences = initialViewPreferences;
  history.runtime.initialization = {
    ...history.runtime.initialization,
    viewPreferences: initialViewPreferences,
  };
  history.runtime.viewPreferencesConfigPath = configPath;
  history.runtime.keybindings = { "hunk.history.toggleWorkspaceNames": ["z"] };
  const deps: HunkSessionHostDeps = {
    prepareReview: (async () => {
      const bootstrap = createTestVcsAppBootstrap({
        changesetId: "pair-review",
        files: [createTestDiffFile({ id: "review.ts", path: "review.ts" })],
        initialMode: "split",
      });
      bootstrap.extensions = history.runtime.extensionSession.current;
      return {
        bootstrap,
        initialization: history.runtime.initialization,
        borrowsExtensions: true,
      };
    }) as never,
    createReviewRuntime: (() => ({
      activate: () => undefined,
      hostClient: undefined,
      reviewProducer: undefined,
      stop: mock(() => undefined),
    })) as never,
  };
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={() => undefined}
      deps={deps}
    />,
    { width: 120, height: 24 },
  );
  try {
    await setup.renderOnce();
    await act(async () => setup.mockInput.typeText("z"));
    await setup.renderOnce();
    await act(async () => setup.mockInput.pressEnter());
    await settle(setup);
    await act(async () => setup.mockInput.typeText("1q"));
    await settle(setup);
    await act(async () => setup.mockInput.typeText("q"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Save view preferences?");
    expect(setup.captureCharFrame()).not.toContain("+ theme");

    await act(async () => setup.mockInput.typeText("s"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Saved view preferences");
    expect(readFileSync(configPath, "utf8")).toBe(
      `# my themes\n${configuredPair}\nmode = "unified"\nhistory_workspace_names = false\n`,
    );
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
    rmSync(configHome, { recursive: true, force: true });
  }
});

test("shares committed themes across history and repeated review surfaces", async () => {
  const history = await createHistoryRoute();
  history.runtime.initialization = {
    ...history.runtime.initialization,
    theme: { customThemes: [historyCustomTheme] },
  };
  const requests: Array<{ themeId?: string }> = [];
  const deps: HunkSessionHostDeps = {
    prepareReview: (async (request: { themeId?: string }) => {
      requests.push(request);
      const bootstrap = createTestVcsAppBootstrap({
        changesetId: `theme-review-${requests.length}`,
        files: [createTestDiffFile({ id: "review.ts", path: "review.ts" })],
      });
      bootstrap.extensions = history.runtime.extensionSession.current;
      return {
        bootstrap,
        initialization: {
          ...history.runtime.initialization,
          theme: { customThemes: [reviewCustomTheme] },
        },
        borrowsExtensions: true,
      };
    }) as never,
    createReviewRuntime: (() => ({
      activate: () => undefined,
      hostClient: undefined,
      reviewProducer: undefined,
      stop: mock(() => undefined),
    })) as never,
  };
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={() => undefined}
      deps={deps}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    await act(async () => setup.mockInput.typeText("t"));
    await setup.renderOnce();
    await act(async () => setup.mockInput.pressArrow("down"));
    await act(async () => setup.mockInput.pressEnter());
    await setup.renderOnce();

    await act(async () => setup.mockInput.pressEnter());
    await settle(setup);
    // The unconfigured default `github-dark-default` is selected; one step down lands on `github-dark-dimmed`.
    expect(requests[0]?.themeId).toBe("github-dark-dimmed");

    await act(async () => setup.mockInput.typeText("t"));
    await setup.renderOnce();
    await previewTrailingCustomTheme(setup, "github-dark-dimmed");
    expect(setup.captureCharFrame()).toContain("Review only");
    expect(setup.captureCharFrame()).not.toContain("History only");
    await act(async () => setup.mockInput.pressEnter());
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Theme: Review only");

    await act(async () => setup.mockInput.pressKey("q"));
    await settle(setup);
    expect(setup.captureCharFrame()).toContain("Test history");
    await act(async () => setup.mockInput.typeText("t"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("›  Review only");
    expect(setup.captureCharFrame()).toContain("Review only");
    expect(setup.captureCharFrame()).not.toContain("History only");
    await act(async () => setup.mockInput.pressEnter());
    await settle(setup);
    expect(setup.captureCharFrame()).not.toContain("Theme selector");

    await act(async () => setup.mockInput.pressEnter());
    await settle(setup);
    expect(requests[1]?.themeId).toBe("review-only");
    await act(async () => setup.mockInput.typeText("t"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("›  Review only");

    await act(async () => setup.mockInput.pressEnter());
    await act(async () => setup.mockInput.pressKey("q"));
    await settle(setup);
    await act(async () => setup.mockInput.pressKey("q"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Save view preferences?");
    expect(setup.captureCharFrame()).toContain('+ theme = "review-only"');
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
  }
});

test("seeds the shared catalog from interactive initialization, not static history data", async () => {
  const history = await createHistoryRoute();
  history.runtime.customThemes = [
    {
      id: "static-only",
      label: "Static only",
      accent: "#112233",
    },
  ];
  history.runtime.initialization = {
    ...history.runtime.initialization,
    theme: {
      initialTheme: "session-only",
      customThemes: [
        {
          id: "session-only",
          label: "Session only",
          accent: "#abcdef",
        },
      ],
    },
  };
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={() => undefined}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    await act(async () => setup.mockInput.typeText("t"));
    await setup.renderOnce();

    const frame = setup.captureCharFrame();
    expect(frame).toContain("Session only");
    expect(frame).not.toContain("Static only");
    expect(frame).toContain("active");
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
  }
});

test("opens an extended history selection as one inclusive comparison", async () => {
  const history = await createHistoryRoute(["Newest", "Oldest"]);
  const requests: unknown[] = [];
  const deps: HunkSessionHostDeps = {
    prepareReview: (async (request: unknown) => {
      requests.push(request);
      const bootstrap = createTestVcsAppBootstrap({
        changesetId: "range-review",
        files: [createTestDiffFile({ id: "range.ts", path: "range.ts" })],
      });
      bootstrap.extensions = history.runtime.extensionSession.current;
      return {
        bootstrap,
        initialization: history.runtime.initialization,
        borrowsExtensions: true,
      };
    }) as never,
    createReviewRuntime: (() => ({
      activate: () => undefined,
      hostClient: undefined,
      reviewProducer: undefined,
      stop: mock(() => undefined),
    })) as never,
  };
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={() => undefined}
      deps={deps}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    await act(async () => setup.mockInput.typeText("J"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Review range: 2");
    await act(async () => setup.mockInput.pressEnter());
    await settle(setup);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      action: {
        kind: "revision-range",
        fromRevisionId: "empty",
        toRevisionId: "revision-a",
      },
    });
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
  }
});

test("quits the session from a standalone review route", async () => {
  const quit = mock(() => undefined);
  const stop = mock(() => undefined);
  const abort = new AbortController();
  const extensionSession = createTestExtensionSession();
  const bootstrap = createTestVcsAppBootstrap({
    changesetId: "standalone-review",
    files: [createTestDiffFile({ id: "standalone.ts", path: "standalone.ts" })],
  });
  bootstrap.extensions = extensionSession.current;
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={{
        kind: "review",
        instanceId: 1,
        bootstrap: bootstrap as never,
        runtime: {
          activate: () => undefined,
          hostClient: undefined,
          reviewProducer: undefined,
          stop,
        } as never,
        extensionSession,
      }}
      initialization={{
        theme: { initialTheme: bootstrap.initialTheme!, customThemes: [] },
        viewPreferences: persistedViewPreferencesFromOptions(bootstrap.input.options),
      }}
      externalQuitSignal={abort.signal}
      onQuit={quit}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    await clickSessionTestText(setup, "File");
    expect(setup.captureCharFrame()).not.toContain("Operation result…");
    await pressSessionTestEscape(setup);
    await act(async () => setup.mockInput.pressKey("q"));
    await settle(setup);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(1);
  } finally {
    setup.renderer.destroy();
  }
});

test("finishes review navigation even when broker shutdown throws", async () => {
  const quit = mock(() => undefined);
  const stop = mock(() => {
    throw new Error("broker close failed");
  });
  const abort = new AbortController();
  const extensionSession = createTestExtensionSession();
  const bootstrap = createTestVcsAppBootstrap({
    changesetId: "failing-broker-review",
    files: [createTestDiffFile({ id: "failing.ts", path: "failing.ts" })],
  });
  bootstrap.extensions = extensionSession.current;
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={{
        kind: "review",
        instanceId: 1,
        bootstrap: bootstrap as never,
        runtime: {
          activate: () => undefined,
          hostClient: undefined,
          reviewProducer: undefined,
          stop,
        } as never,
        extensionSession,
      }}
      initialization={{
        theme: { initialTheme: bootstrap.initialTheme!, customThemes: [] },
        viewPreferences: persistedViewPreferencesFromOptions(bootstrap.input.options),
      }}
      externalQuitSignal={abort.signal}
      onQuit={quit}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    await act(async () => setup.mockInput.pressKey("q"));
    await settle(setup);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(1);
  } finally {
    setup.renderer.destroy();
  }
});

test("does not start provider planning after shutdown wins the pre-dispatch window", async () => {
  const history = await createHistoryRoute();
  const planReview = mock(history.runtime.planReview);
  history.runtime.planReview = planReview;
  const abort = new AbortController();
  const quit = mock(() => undefined);
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={abort.signal}
      onQuit={quit}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    await act(async () => {
      setup.mockInput.pressEnter();
      abort.abort();
    });
    await settle(setup);
    expect(planReview).not.toHaveBeenCalled();
    expect(quit).toHaveBeenCalledTimes(1);
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
  }
});

test("refuses a nested review that returns independent extension authority", async () => {
  const history = await createHistoryRoute();
  history.runtime.initialization = {
    ...history.runtime.initialization,
    theme: { initialTheme: historyCustomTheme.id, customThemes: [historyCustomTheme] },
  };
  const foreign = createEmptyExtensionLoadResult("/repo");
  const createReviewRuntime = mock(() => {
    throw new Error("nested runtime mounted");
  });
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={() => undefined}
      deps={{
        prepareReview: (async () => ({
          bootstrap: {
            ...createTestVcsAppBootstrap({
              changesetId: "foreign-review",
              files: [createTestDiffFile({ id: "foreign.ts", path: "foreign.ts" })],
            }),
            extensions: foreign,
          },
          initialization: {
            ...history.runtime.initialization,
            theme: { customThemes: [reviewCustomTheme] },
          },
          borrowsExtensions: false,
        })) as never,
        createReviewRuntime: createReviewRuntime as never,
      }}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    await act(async () => setup.mockInput.pressEnter());
    await settle(setup);
    expect(setup.captureCharFrame()).toContain("History row");
    expect(setup.captureCharFrame()).toContain("cannot replace");
    expect(createReviewRuntime).not.toHaveBeenCalled();
    expect(foreign.registry.eventBusPhase).toBe("closed");
    expect(history.runtime.extensionSession.closing).toBe(false);
    await act(async () => setup.mockInput.typeText("t"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("History only");
    expect(setup.captureCharFrame()).not.toContain("Review only");
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
  }
});

test("keeps history mounted when review preparation fails", async () => {
  const history = await createHistoryRoute();
  const quit = mock(() => undefined);
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={quit}
      deps={{
        prepareReview: (async () => {
          throw new Error("provider failed");
        }) as never,
      }}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    await act(async () => setup.mockInput.pressEnter());
    await settle(setup);
    expect(setup.captureCharFrame()).toContain("History row");
    expect(setup.captureCharFrame()).toContain("provider failed");
    expect(quit).not.toHaveBeenCalled();
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
  }
});

test("opens a review in the mode a tmux palette switch gave after a terminal report", async () => {
  const history = await createHistoryRoute();
  const themeModes: Array<string | undefined> = [];
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={() => undefined}
      deps={{
        prepareReview: (async (request: { themeMode?: string }) => {
          themeModes.push(request.themeMode);
          throw new Error("provider failed");
        }) as never,
      }}
    />,
    { width: 100, height: 20 },
  );
  let background = "#000000";
  setup.renderer.clearPaletteCache = () => undefined;
  setup.renderer.getPalette = (async () => ({
    defaultForeground: background === "#000000" ? "#ffffff" : "#000000",
    defaultBackground: background,
    palette: [],
  })) as never;
  try {
    await setup.renderOnce();
    await act(async () => {
      setup.renderer.emit(CliRenderEvents.THEME_MODE, "dark");
      await Bun.sleep(150);
    });

    background = "#ffffff";
    await act(async () => {
      process.emit("SIGWINCH");
      await Bun.sleep(150);
    });
    await act(async () => setup.mockInput.pressEnter());
    await settle(setup);

    expect(themeModes).toEqual(["light"]);
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
    setDetectedTerminalColors(undefined);
  }
});

test("waits for non-cooperative provider planning before menu quit", async () => {
  const history = await createHistoryRoute();
  let resolvePlanning!: (value: { kind: "revision-show"; revisionId: string }) => void;
  const planning = new Promise<{ kind: "revision-show"; revisionId: string }>((resolve) => {
    resolvePlanning = resolve;
  });
  let planningSignal: AbortSignal | undefined;
  history.runtime.planReview = mock((_commit, _options, signal) => {
    planningSignal = signal;
    return planning;
  });
  const prepareReview = mock(async () => {
    throw new Error("cancelled planning reached preparation");
  });
  const quit = mock(() => undefined);
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={quit}
      deps={{ prepareReview: prepareReview as never }}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    await act(async () => setup.mockInput.pressEnter());
    await Bun.sleep(10);
    await selectHistoryMenuQuit(setup);
    expect(quit).not.toHaveBeenCalled();
    expect(planningSignal?.aborted).toBeTrue();

    resolvePlanning({ kind: "revision-show", revisionId: "revision-a" });
    await settle(setup);
    expect(prepareReview).not.toHaveBeenCalled();
    expect(quit).toHaveBeenCalledTimes(1);
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
  }
});

test("blocks reopening until dirty-quit cancellation settles", async () => {
  const history = await createHistoryRoute();
  const configHome = mkdtempSync(join(tmpdir(), "hunk-log-cancel-quit-"));
  const configPath = join(configHome, "config.toml");
  history.runtime.viewPreferencesConfigPath = configPath;
  let resolvePlanning!: (value: { kind: "revision-show"; revisionId: string }) => void;
  const planning = new Promise<{ kind: "revision-show"; revisionId: string }>((resolve) => {
    resolvePlanning = resolve;
  });
  let acknowledgePlanning!: () => void;
  const planningStarted = new Promise<void>((resolve) => {
    acknowledgePlanning = resolve;
  });
  let planningSignal: AbortSignal | undefined;
  const planReview = mock((...args: Parameters<InteractiveHistoryRuntime["planReview"]>) => {
    planningSignal = args[2];
    acknowledgePlanning();
    return planning;
  });
  history.runtime.planReview = planReview;
  const prepareReview = mock(async () => {
    throw new Error("cancelled planning reached preparation");
  });
  const quit = mock(() => undefined);
  const scheduleQuit = mock(() => undefined);
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={quit}
      deps={{
        prepareReview: prepareReview as never,
        viewPreferenceQuitScheduler: { schedule: scheduleQuit, cancel: () => undefined },
      }}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    await act(async () => setup.mockInput.typeText("t"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Theme selector");
    await act(async () => setup.mockInput.pressArrow("down"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("›  github-dark-dimmed");
    await act(async () => setup.mockInput.pressEnter());
    await setup.renderOnce();
    await act(async () => {
      setup.mockInput.pressEnter();
      await planningStarted;
    });
    expect(planReview).toHaveBeenCalledTimes(1);
    await selectHistoryMenuQuit(setup);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Save view preferences?");
    expect(planningSignal?.aborted).toBeTrue();

    await act(async () => {
      // A standalone Escape waits for the input decoder's ambiguity deadline.
      // Observe it before the prompt consumes propagation, then assert the commit.
      const decoded = new Promise<void>((resolve) => {
        const acknowledgeEscape = (key: KeyEvent) => {
          if (key.name !== "escape") return;
          setup.renderer.keyInput.off("keypress", acknowledgeEscape);
          resolve();
        };
        setup.renderer.keyInput.prependListener("keypress", acknowledgeEscape);
      });
      setup.mockInput.pressEscape();
      await decoded;
    });
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("Save view preferences?");
    expect(scheduleQuit).not.toHaveBeenCalled();
    expect(existsSync(configPath)).toBeFalse();
    await act(async () => setup.mockInput.pressEnter());
    expect(planReview).toHaveBeenCalledTimes(1);

    resolvePlanning({ kind: "revision-show", revisionId: "revision-a" });
    await settle(setup);
    await act(async () => Bun.sleep(20));
    await setup.renderOnce();
    expect(prepareReview).not.toHaveBeenCalled();
    expect(setup.captureCharFrame()).toContain("History row");
    expect(setup.captureCharFrame()).not.toContain("Preparing review");
    expect(quit).not.toHaveBeenCalled();
    expect(scheduleQuit).not.toHaveBeenCalled();
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
    rmSync(configHome, { recursive: true, force: true });
  }
});

test("preserves the original exit status while a saved-preferences quit is delayed", async () => {
  const history = await createHistoryRoute();
  const configHome = mkdtempSync(join(tmpdir(), "hunk-log-delayed-quit-"));
  history.runtime.viewPreferencesConfigPath = join(configHome, "config.toml");
  const quit = mock(() => undefined);
  let scheduledQuit: (() => void) | undefined;
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={quit}
      deps={{
        viewPreferenceQuitScheduler: {
          schedule(callback) {
            scheduledQuit = callback;
            return callback;
          },
          cancel() {},
        },
      }}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    await act(async () => setup.mockInput.typeText("t"));
    await setup.renderOnce();
    await act(async () => setup.mockInput.pressArrow("down"));
    await setup.renderOnce();
    await act(async () => setup.mockInput.pressEnter());
    await setup.renderOnce();
    await act(async () => setup.mockInput.typeText("q"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Save view preferences?");

    await act(async () => setup.mockInput.typeText("s"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Saved view preferences");
    await act(async () => setup.mockInput.pressKey("c", { ctrl: true }));
    expect(scheduledQuit).toBeDefined();
    await act(async () => scheduledQuit?.());

    expect(quit).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledWith(undefined);
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
    rmSync(configHome, { recursive: true, force: true });
  }
});

test("waits for non-cooperative provider planning after an external signal", async () => {
  const history = await createHistoryRoute();
  let resolvePlanning!: (value: { kind: "revision-show"; revisionId: string }) => void;
  const planning = new Promise<{ kind: "revision-show"; revisionId: string }>((resolve) => {
    resolvePlanning = resolve;
  });
  history.runtime.planReview = mock(() => planning);
  const abort = new AbortController();
  const quit = mock(() => undefined);
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={abort.signal}
      onQuit={quit}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    await act(async () => setup.mockInput.pressEnter());
    await Bun.sleep(10);
    act(() => abort.abort());
    expect(quit).not.toHaveBeenCalled();

    resolvePlanning({ kind: "revision-show", revisionId: "revision-a" });
    await settle(setup);
    expect(quit).toHaveBeenCalledTimes(1);
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
  }
});

test("defers menu quit until cancelled preparation and retirement settle", async () => {
  const history = await createHistoryRoute();
  const events: string[] = [];
  const quit = mock(() => events.push("quit"));
  let resolvePreparation!: (value: unknown) => void;
  const preparation = new Promise((resolve) => {
    resolvePreparation = resolve;
  });
  history.runtime.extensionSession.trackPrepared = mock(() => undefined);
  history.runtime.extensionSession.retirePrepared = mock(async () => {
    events.push("retire");
  });
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={quit}
      deps={{ prepareReview: (() => preparation) as never }}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    await act(async () => setup.mockInput.pressEnter());
    await Bun.sleep(10);
    await selectHistoryMenuQuit(setup);
    expect(quit).not.toHaveBeenCalled();

    resolvePreparation({
      bootstrap: {
        ...createTestVcsAppBootstrap({
          changesetId: "cancelled-review",
          files: [createTestDiffFile({ id: "cancelled.ts", path: "cancelled.ts" })],
        }),
        extensions: createEmptyExtensionLoadResult("/repo"),
      },
      initialization: history.runtime.initialization,
      borrowsExtensions: false,
    });
    await settle(setup);
    expect(events).toEqual(["retire", "quit"]);
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
  }
});

test("cancels stale preparation, retires its owned registry, and quits once", async () => {
  const history = await createHistoryRoute();
  const events: string[] = [];
  const quit = mock(() => events.push("quit"));
  let resolveRetirement!: () => void;
  const retirement = new Promise<void>((resolve) => {
    resolveRetirement = resolve;
  });
  const retire = mock(async () => {
    events.push("retire-start");
    await retirement;
    events.push("retire-finish");
  });
  let resolvePreparation!: (value: unknown) => void;
  const preparation = new Promise((resolve) => {
    resolvePreparation = resolve;
  });
  const abort = new AbortController();
  history.runtime.extensionSession.trackPrepared = mock(() => undefined);
  history.runtime.extensionSession.retirePrepared = retire as never;
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={abort.signal}
      onQuit={quit}
      deps={{
        prepareReview: (() => preparation) as never,
        createReviewRuntime: mock(() => {
          throw new Error("stale review mounted");
        }) as never,
      }}
    />,
    { width: 100, height: 20 },
  );
  try {
    await setup.renderOnce();
    await act(async () => setup.mockInput.pressEnter());
    await Bun.sleep(10);
    act(() => abort.abort());
    expect(quit).not.toHaveBeenCalled();
    resolvePreparation({
      bootstrap: {
        ...createTestVcsAppBootstrap({
          changesetId: "stale-review",
          files: [createTestDiffFile({ id: "stale.ts", path: "stale.ts" })],
        }),
        extensions: createEmptyExtensionLoadResult("/repo"),
      },
      initialization: history.runtime.initialization,
      borrowsExtensions: false,
    });
    await act(async () => {
      await Bun.sleep(10);
      await setup.renderOnce();
    });
    expect(retire).toHaveBeenCalledTimes(1);
    expect(quit).not.toHaveBeenCalled();
    resolveRetirement();
    await settle(setup);
    expect(quit).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["retire-start", "retire-finish", "quit"]);
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
  }
});

test("quitting stops waiting for a review that never finishes opening, and hands that work on first", async () => {
  const history = await createHistoryRoute();
  const events: string[] = [];
  const stopSignal = new AbortController();
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={stopSignal.signal}
      onQuit={() => events.push("quit")}
      onQuitPending={() => events.push("pending")}
      deps={{ quitLimitMs: 100, prepareReview: (() => new Promise(() => {})) as never }}
    />,
    { width: 100, height: 24 },
  );
  try {
    await setup.renderOnce();
    await act(async () => setup.mockInput.pressEnter());
    await Bun.sleep(10);
    await act(async () => stopSignal.abort());
    expect(events).toEqual([]);
    await act(async () => Bun.sleep(200));
    expect(events).toEqual(["pending", "quit"]);
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
  }
});

test("quitting stops waiting for a history change that never ends", async () => {
  const history = await createHistoryRoute();
  let prepares = 0;
  history.runtime.mutations = {
    availability: async () => ({ kind: "supported", kinds: ["undo"], providerVersion: "test" }),
    prepare: () => {
      prepares++;
      return new Promise(() => {});
    },
    apply: async () => {
      throw new Error("Nothing was ready to apply");
    },
    dispose: async () => {},
  };
  history.runtime.promptSaveViewPreferences = false;
  const quit = mock(() => undefined);
  const stopSignal = new AbortController();
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={stopSignal.signal}
      onQuit={quit}
      deps={{ quitLimitMs: 100 }}
    />,
    { width: 100, height: 24 },
  );
  try {
    await settle(setup);
    await act(async () => setup.mockInput.typeText("u"));
    await settle(setup);
    expect(prepares).toBe(1);
    await act(async () => stopSignal.abort());
    await settle(setup);
    expect(quit).not.toHaveBeenCalled();
    await act(async () => Bun.sleep(200));
    expect(quit).toHaveBeenCalledTimes(1);
  } finally {
    setup.renderer.destroy();
    await history.controller.close();
  }
});

/** Expose only operation entry for retained-inspection tests; no provider command runs here. */
function enableSourceSelectionTestMutations(history: HistorySurfaceRoute) {
  history.runtime.mutations = {
    availability: async () => ({
      kind: "supported",
      kinds: ["squash", "rebase"],
      providerVersion: "test",
    }),
    prepare: async () => {
      throw new Error("Inspection unexpectedly prepared a mutation");
    },
    apply: async () => {
      throw new Error("Inspection unexpectedly applied a mutation");
    },
    dispose: async () => {},
  };
  history.runtime.promptSaveViewPreferences = false;
}

test("operation inspection borrows singleton review and returns to the same marks, range and reading position", async () => {
  const history = await createHistoryRoute(["Source A", "Inspect B", "Older C"]);
  enableSourceSelectionTestMutations(history);
  const planned: string[] = [];
  const originalPlan = history.runtime.planReview;
  history.runtime.planReview = async (commit, options, signal) => {
    planned.push(commit.revisionId);
    return originalPlan(commit, options, signal);
  };
  const quit = mock(() => undefined);
  const stop = mock(() => undefined);
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={quit}
      deps={{
        prepareReview: (async () => {
          const bootstrap = createTestVcsAppBootstrap({
            changesetId: "inspect",
            files: [createTestDiffFile({ id: "inspect.ts", path: "inspect.ts" })],
          });
          bootstrap.extensions = history.runtime.extensionSession.current;
          return {
            bootstrap,
            initialization: history.runtime.initialization,
            borrowsExtensions: true,
          };
        }) as never,
        createReviewRuntime: (() => ({
          activate: () => undefined,
          hostClient: undefined,
          reviewProducer: undefined,
          stop,
        })) as never,
      }}
    />,
    { width: 100, height: 24 },
  );
  try {
    await settle(setup);
    await act(async () => setup.mockInput.pressKey("R"));
    await settle(setup);
    await act(async () => history.controller.select(1, 15, { extend: true }));
    await settle(setup);
    const before = history.controller.getSnapshot();
    await act(async () => setup.mockInput.pressKey("I"));
    await settle(setup);
    expect(planned).toEqual(["revision-b"]);
    expect(setup.captureCharFrame()).toContain("inspect.ts");
    await act(async () => setup.mockInput.pressKey("q"));
    await settle(setup);
    const after = history.controller.getSnapshot();
    expect(setup.captureCharFrame()).toContain("Choose rebase sources");
    expect(setup.captureCharFrame()).toContain("I Inspect");
    expect(after.marks).toEqual(before.marks);
    expect(after.selected).toBe(before.selected);
    expect(after.selectionAnchor).toBe(before.selectionAnchor);
    expect(after.entryScroll).toBe(before.entryScroll);
    expect(after.top).toBe(before.top);
    expect(quit).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
    await act(async () => setup.mockInput.pressKey(" "));
    await settle(setup);
    expect(history.controller.getSnapshot().marks).toHaveLength(2);
  } finally {
    await act(async () => setup.renderer.destroy());
    await history.controller.close();
  }
});

test("failed inspection preparation resumes editable source selection without clearing marks", async () => {
  const history = await createHistoryRoute(["Source A", "Inspect B"]);
  enableSourceSelectionTestMutations(history);
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={() => {}}
      deps={{
        prepareReview: (async () => {
          throw new Error("Test inspection refused");
        }) as never,
      }}
    />,
    { width: 100, height: 24 },
  );
  try {
    await settle(setup);
    await act(async () => setup.mockInput.pressKey("R"));
    await settle(setup);
    await act(async () => setup.mockInput.pressArrow("down"));
    await settle(setup);
    await act(async () => setup.mockInput.pressKey("i"));
    await settle(setup);
    expect(setup.captureCharFrame()).toContain("Choose rebase sources");
    expect(history.controller.getSnapshot().marks).toHaveLength(1);
    await act(async () => setup.mockInput.pressKey(" "));
    await settle(setup);
    expect(history.controller.getSnapshot().marks).toHaveLength(2);
  } finally {
    await act(async () => setup.renderer.destroy());
    await history.controller.close();
  }
});

test("raw interrupt during inspection planning yields to host cancellation and awaits planning before quit", async () => {
  const history = await createHistoryRoute(["Source A", "Inspect B"]);
  enableSourceSelectionTestMutations(history);
  let resolvePlan!: (value: { kind: "revision-show"; revisionId: string }) => void;
  const planning = new Promise<{ kind: "revision-show"; revisionId: string }>((resolve) => {
    resolvePlan = resolve;
  });
  let planningSignal: AbortSignal | undefined;
  history.runtime.planReview = async (_commit, _options, signal) => {
    planningSignal = signal;
    return planning;
  };
  let interruptClaim: (() => boolean) | undefined;
  const quit = mock(() => undefined);
  const prepareReview = mock(async () => {
    throw new Error("Cancelled inspection reached preparation");
  });
  const abort = new AbortController();
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={history.runtime.initialization}
      externalQuitSignal={abort.signal}
      onQuit={quit}
      claimInterrupt={(claim) => {
        interruptClaim = claim;
        return () => {
          interruptClaim = undefined;
        };
      }}
      deps={{ prepareReview: prepareReview as never }}
    />,
    { width: 100, height: 24 },
  );
  try {
    await settle(setup);
    await act(async () => setup.mockInput.pressKey("R"));
    await settle(setup);
    await act(async () => setup.mockInput.pressKey("I"));
    await settle(setup);
    expect(planningSignal).toBeDefined();
    expect(interruptClaim?.()).toBe(false);
    await act(async () => abort.abort());
    await settle(setup);
    expect(planningSignal?.aborted).toBe(true);
    expect(quit).not.toHaveBeenCalled();
    resolvePlan({ kind: "revision-show", revisionId: "revision-a" });
    await settle(setup);
    expect(prepareReview).not.toHaveBeenCalled();
    expect(quit).toHaveBeenCalledTimes(1);
    expect(history.controller.getSnapshot().marks).toHaveLength(0);
  } finally {
    await act(async () => setup.renderer.destroy());
    await history.controller.close();
  }
});

const TEST_HISTORY_PAIR = {
  light: TEST_LIGHT_HISTORY_THEME.id,
  dark: TEST_DARK_HISTORY_THEME.id,
};

/** Stand in for macOS appearance, through the two sources production passes to the host. */
function createTestMacOSAppearance(initial: TerminalThemeMode | null) {
  let mode = initial;
  let listener: ((mode: TerminalThemeMode) => void) | undefined;
  return {
    resolve: () => mode,
    subscribe: (onMode: (mode: TerminalThemeMode) => void) => {
      listener = onMode;
      return { dispose: () => void (listener = undefined) };
    },
    async switchTo(setup: Awaited<ReturnType<typeof testRender>>, next: TerminalThemeMode) {
      mode = next;
      await act(async () => listener?.(next));
      await settle(setup);
    },
  };
}

/** Open colored history in the session host as `hunk log` configures it for one theme setting. */
async function openThemedTestHistory({
  mode,
  preference = TEST_HISTORY_PAIR,
  extraThemes = [{ id: "test-third", label: "Third", background: "#102030" }],
  switchedFrom,
}: {
  mode: TerminalThemeMode | null;
  preference?: ThemePreference;
  extraThemes?: Array<{ id: string; label: string; background: string }>;
  /** The host left behind by a repository switch, which hands over what `prepareTarget` does. */
  switchedFrom?: RepositoryHostControls | null;
}) {
  const history = await createHistoryRoute(
    Array.from({ length: 30 }, (_, index) => `History row ${index}`),
  );
  const { runtime } = history;
  enableSourceSelectionTestMutations(history);
  runtime.promptSaveViewPreferences = true;
  runtime.input = { ...runtime.input, color: "always" };
  // History startup resolves the setting with no appearance, which gives a pair's dark member.
  const initialTheme = isThemePairPreference(preference)
    ? resolveThemePreference(preference, null)
    : preference;
  runtime.initialViewPreferences = persistedViewPreferencesFromOptions({ theme: initialTheme });
  runtime.initialization = {
    theme: {
      initialTheme,
      configuredPreference: preference,
      customThemes: [TEST_LIGHT_HISTORY_THEME, TEST_DARK_HISTORY_THEME, ...extraThemes],
      ...(switchedFrom
        ? {
            initialTheme: switchedFrom.viewPreferences().theme,
            sessionThemeId: switchedFrom.sessionThemeId() ?? undefined,
          }
        : {}),
    },
    viewPreferences: runtime.initialViewPreferences,
  };
  let controls: RepositoryHostControls | null = null;
  const appearance = createTestMacOSAppearance(mode);
  const requests: Array<{ themeId?: string; themeMode?: string }> = [];
  const quit = mock(() => undefined);
  const setup = await testRender(
    <HunkSessionHost
      initialRoute={history}
      initialization={runtime.initialization}
      externalQuitSignal={new AbortController().signal}
      onQuit={quit}
      systemAppearanceResolver={appearance.resolve}
      systemAppearanceSubscriber={appearance.subscribe}
      onRepositoryControls={(next) => {
        controls = next ?? controls;
      }}
      deps={{
        prepareReview: (async (request: { themeId?: string; themeMode?: string }) => {
          requests.push(request);
          const bootstrap = createTestVcsAppBootstrap({
            changesetId: "themed-review",
            files: [createTestDiffFile({ id: "review.ts", path: "review.ts" })],
          });
          bootstrap.extensions = runtime.extensionSession.current;
          return { bootstrap, initialization: runtime.initialization, borrowsExtensions: true };
        }) as never,
        createReviewRuntime: (() => ({
          activate: () => undefined,
          hostClient: undefined,
          reviewProducer: undefined,
          stop: () => undefined,
        })) as never,
      }}
    />,
    { width: 100, height: 24 },
  );
  await settle(setup);
  return {
    setup,
    appearance,
    requests,
    quit,
    controls: () => controls,
    /** Send keys one at a time, then let the screen settle. */
    async press(...keys: string[]) {
      for (const key of keys) {
        await act(async () => {
          if (key === "up" || key === "down") setup.mockInput.pressArrow(key);
          else if (key === "enter") setup.mockInput.pressEnter();
          else setup.mockInput.pressKey(key);
        });
        await setup.renderOnce();
      }
      await settle(setup);
    },
    async close() {
      await act(async () => setup.renderer.destroy());
      await history.controller.close();
    },
  };
}

/** Read the background down the right edge, which no dialog reaches. */
function readTestBackground(setup: Awaited<ReturnType<typeof testRender>>) {
  const counts = new Map<string, number>();
  for (const line of setup.captureSpans().lines) {
    const bg = capturedTestColorToHex(line.spans.at(-1)!.bg)!;
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]![0];
}

test("quit prompt stays closed after a switch, or after the light member history opened in is accepted", async () => {
  for (const accept of [false, true]) {
    const f = await openThemedTestHistory({ mode: "light" });
    try {
      if (accept) await f.press("t", "enter");
      else await f.appearance.switchTo(f.setup, "dark");
      await f.press("q");
      expect(f.setup.captureCharFrame()).not.toContain("Save view preferences?");
      expect(f.quit).toHaveBeenCalledTimes(1);
    } finally {
      await f.close();
    }
  }
});

test("quit prompt offers the dark member accepted in history opened in light", async () => {
  const f = await openThemedTestHistory({ mode: "light" });
  try {
    await f.press("t", "down", "enter", "q");
    const frame = f.setup.captureCharFrame();
    expect(frame).toContain("Save view preferences?");
    expect(frame).toContain(`- theme = "${TEST_HISTORY_PAIR.light}"`);
    expect(frame).toContain(`+ theme = "${TEST_HISTORY_PAIR.dark}"`);
    expect(f.quit).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

test("a theme picked before a repository switch stays through macOS switches, with no quit question", async () => {
  const before = await openThemedTestHistory({ mode: "light" });
  await before.press("t", "down", "down", "enter");
  const after = await openThemedTestHistory({ mode: "light", switchedFrom: before.controls() });
  try {
    for (const mode of ["light", "dark", "light"] as const) {
      await after.appearance.switchTo(after.setup, mode);
      expect(readTestBackground(after.setup)).toBe("#102030");
    }
    await after.press("q");
    expect(after.setup.captureCharFrame()).not.toContain("Save view preferences?");
    expect(after.quit).toHaveBeenCalledTimes(1);
  } finally {
    for (const f of [before, after]) await f.close();
  }
});

test("a repository switch with no picked theme, or one the target lacks, follows the target's setting", async () => {
  for (const pick of [false, true]) {
    const before = await openThemedTestHistory({
      mode: "light",
      ...(pick ? {} : { preference: "test-third" }),
    });
    if (pick) await before.press("t", "down", "down", "enter");
    expect(readTestBackground(before.setup)).toBe("#102030");
    const after = await openThemedTestHistory({
      mode: "light",
      switchedFrom: before.controls(),
      ...(pick ? { extraThemes: [] } : {}),
    });
    try {
      expect(readTestBackground(after.setup)).toBe(TEST_LIGHT_HISTORY_THEME.background);
      await after.appearance.switchTo(after.setup, "dark");
      expect(readTestBackground(after.setup)).toBe(TEST_DARK_HISTORY_THEME.background);
      await after.press("q");
      expect(after.setup.captureCharFrame()).not.toContain("Save view preferences?");
      expect(after.quit).toHaveBeenCalledTimes(1);
    } finally {
      for (const f of [before, after]) await f.close();
    }
  }
});

test("the repository chooser takes the theme on screen, not the launch theme", async () => {
  const f = await openThemedTestHistory({ mode: "light" });
  try {
    expect(f.controls()!.theme().background).toBe(TEST_LIGHT_HISTORY_THEME.background);
    await f.appearance.switchTo(f.setup, "dark");
    expect(f.controls()!.theme().background).toBe(TEST_DARK_HISTORY_THEME.background);
    await f.press("t", "down", "enter");
    expect(f.controls()!.theme().background).toBe(readTestBackground(f.setup)!);
  } finally {
    await f.close();
  }
});

/** Create a changed Git checkout whose own setting follows macOS. */
function createTestSwitchTarget() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-theme-switch-")));
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode) throw new Error(result.stderr.toString());
  };
  git("init");
  writeFileSync(join(root, "beta.txt"), "old beta\n");
  git("add", ".");
  git(
    "-c",
    "commit.gpgsign=false",
    "-c",
    "user.name=Switch Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "beta history",
  );
  writeFileSync(join(root, "beta.txt"), "fresh beta\n");
  mkdirSync(join(root, ".hunk"));
  writeFileSync(join(root, ".hunk", "config.toml"), 'theme = "auto"\n');
  return root;
}

test("a theme picked in a review stays in the review a repository switch opens", async () => {
  const before = await openThemedTestHistory({ mode: "light" });
  const root = createTestSwitchTarget();
  const globals = fileLanguageRegistrationSnapshot();
  let prepared: Awaited<ReturnType<typeof prepareRepositoryTarget>> | undefined;
  let after: Awaited<ReturnType<typeof testRender>> | undefined;
  const configHome = process.env.XDG_CONFIG_HOME;
  try {
    await before.press("enter");
    expect(before.setup.captureCharFrame()).toContain("review.ts");
    await before.press("t", "up", "enter");
    const controls = before.controls()!;
    expect(controls.kind()).toBe("review");
    const picked = controls.sessionThemeId()!;
    const pickedBackground = readTestBackground(before.setup);
    expect([TEST_LIGHT_HISTORY_THEME.background, TEST_DARK_HISTORY_THEME.background]).not.toContain(
      pickedBackground,
    );

    // The same request the switch controller hands to the real target preparation, which loads
    // user config: keep the developer's own settings and extensions out of it.
    process.env.XDG_CONFIG_HOME = join(root, "xdg");
    prepared = await prepareRepositoryTarget({
      kind: controls.kind(),
      cwd: root,
      launch: captureRepositoryLaunch(
        { kind: "vcs", staged: false, options: {} },
        root,
        "entry.ts",
      )!,
      preferences: controls.viewPreferences(),
      sessionThemeId: picked,
      themeMode: controls.themeMode(),
      signal: new AbortController().signal,
    });
    if (prepared.route.kind !== "review") throw new Error("Expected review");
    const appearance = createTestMacOSAppearance("light");
    after = await testRender(
      <HunkSessionHost
        // Nothing may register with a session daemon from a test.
        initialRoute={{
          ...prepared.route,
          runtime: {
            activate: () => undefined,
            stop: () => undefined,
            hostClient: undefined,
            reviewProducer: undefined,
          } as never,
        }}
        initialization={prepared.initialization}
        externalQuitSignal={new AbortController().signal}
        onQuit={() => undefined}
        systemAppearanceResolver={appearance.resolve}
        systemAppearanceSubscriber={appearance.subscribe}
      />,
      { width: 100, height: 24 },
    );
    await settle(after);
    expect(after.captureCharFrame()).toContain("beta.txt");
    for (const mode of ["light", "dark", "light"] as const) {
      await appearance.switchTo(after, mode);
      expect(readTestBackground(after)).toBe(pickedBackground);
    }
  } finally {
    if (configHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = configHome;
    if (after) await act(async () => after!.renderer.destroy());
    await prepared?.dispose();
    await before.close();
    restoreFileLanguageRegistrations(globals);
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

/** Read every cell's character and colors, so a color kept from the other theme shows up. */
function readTestScreen(setup: Awaited<ReturnType<typeof testRender>>) {
  return setup
    .captureSpans()
    .lines.map((line) =>
      line.spans.flatMap((span) =>
        [...span.text].map(
          (char) =>
            `${char} ${capturedTestColorToHex(span.fg)} on ${capturedTestColorToHex(span.bg)}`,
        ),
      ),
    );
}

test("history follows macOS, and a switch leaves it as if opened in that appearance", async () => {
  // Each step keeps what the one before did: a mark, then a scrolled list, then an open Rebase.
  const steps = [
    { keys: ["m", "down", "down"], shows: "History row 2" },
    { keys: Array<string>(20).fill("down"), shows: "History row 22" },
    { keys: ["R", "enter", "up"], shows: "Choose rebase destination" },
  ];
  const backgrounds = {
    light: TEST_LIGHT_HISTORY_THEME.background,
    dark: TEST_DARK_HISTORY_THEME.background,
  };
  const switched = await openThemedTestHistory({ mode: "light" });
  const fresh = {
    light: await openThemedTestHistory({ mode: "light" }),
    dark: await openThemedTestHistory({ mode: "dark" }),
  };
  try {
    expect(readTestBackground(switched.setup)).toBe(backgrounds.light);
    for (const step of steps) {
      for (const f of [switched, fresh.light, fresh.dark]) await f.press(...step.keys);
      expect(switched.setup.captureCharFrame()).toContain(step.shows);
      for (const mode of ["dark", "light"] as const) {
        await switched.appearance.switchTo(switched.setup, mode);
        expect(readTestBackground(switched.setup)).toBe(backgrounds[mode]);
        expect(readTestScreen(switched.setup)).toEqual(readTestScreen(fresh[mode].setup));
      }
    }
  } finally {
    for (const f of [switched, fresh.light, fresh.dark]) await f.close();
  }
});

for (const preference of ["auto", "system"] as const)
  test(`history follows macOS between the default themes under \`${preference}\``, async () => {
    const light = resolveTheme("github-light-default", null).background;
    const dark = resolveTheme("github-dark-default", null).background;
    const f = await openThemedTestHistory({ mode: "light", preference });
    try {
      expect(readTestBackground(f.setup)).toBe(light);
      await f.appearance.switchTo(f.setup, "dark");
      expect(readTestBackground(f.setup)).toBe(dark);
      await f.appearance.switchTo(f.setup, "light");
      expect(readTestBackground(f.setup)).toBe(light);
    } finally {
      await f.close();
    }
  });

test("history follows macOS only through the terminal's report where macOS can't be read", async () => {
  const f = await openThemedTestHistory({ mode: null });
  try {
    expect(readTestBackground(f.setup)).toBe(TEST_DARK_HISTORY_THEME.background);
    await act(async () => void f.setup.renderer.emit(CliRenderEvents.THEME_MODE, "light"));
    await settle(f.setup);
    expect(readTestBackground(f.setup)).toBe(TEST_LIGHT_HISTORY_THEME.background);
  } finally {
    await f.close();
  }
});

test("a chosen theme wins over every switch: one named theme, or a theme picked in history", async () => {
  // `--theme <id>` reaches the host as a one-theme setting, as config's scalar does.
  const chosen = [
    { preference: TEST_DARK_HISTORY_THEME.id, keys: [] },
    { preference: TEST_HISTORY_PAIR, keys: ["t", "down", "enter"] },
  ];
  for (const { preference, keys } of chosen) {
    const f = await openThemedTestHistory({ mode: "light", preference });
    try {
      await f.press(...keys);
      for (const mode of ["dark", "light"] as const) {
        await f.appearance.switchTo(f.setup, mode);
        expect(readTestBackground(f.setup)).toBe(TEST_DARK_HISTORY_THEME.background);
      }
    } finally {
      await f.close();
    }
  }
});

test("a chosen theme wins while previewed, and Esc returns to the member macOS shows now", async () => {
  const f = await openThemedTestHistory({ mode: "light" });
  try {
    await f.press("t", "down", "down");
    expect(readTestBackground(f.setup)).toBe("#102030");
    await f.appearance.switchTo(f.setup, "dark");
    expect(readTestBackground(f.setup)).toBe("#102030");
    await pressSessionTestEscape(f.setup);
    expect(readTestBackground(f.setup)).toBe(TEST_DARK_HISTORY_THEME.background);
  } finally {
    await f.close();
  }
});

test("returning from a review shows the member macOS switched to, and the review got no theme", async () => {
  const f = await openThemedTestHistory({ mode: "dark" });
  try {
    await f.press("enter");
    expect(f.setup.captureCharFrame()).toContain("review.ts");
    // No pick and no `--theme`, so the review resolves the setting itself and keeps following.
    expect(f.requests).toEqual([expect.objectContaining({ themeMode: "dark" })]);
    expect(f.requests[0]!.themeId).toBeUndefined();
    await f.appearance.switchTo(f.setup, "light");
    await f.press("q");
    expect(f.setup.captureCharFrame()).toContain("Test history");
    expect(readTestBackground(f.setup)).toBe(TEST_LIGHT_HISTORY_THEME.background);
  } finally {
    await f.close();
  }
});

test("history that changed while a repository switch was open refreshes when the switch is cancelled", async () => {
  const history = await createHistoryRoute(["Before the switch"]);
  const { runtime, controller } = history;
  let subject = "Before the switch";
  runtime.reopenSource = async () => ({
    ...runtime.source,
    read: async () => ({
      commits: [{ ...controller.getSnapshot().rows[0]!.commit, subject }],
      done: true,
    }),
  });
  runtime.historyWatchPlan = { coverage: "poll-only", targets: [] };
  runtime.historyWatchSignature = () => subject;
  runtime.initialization = { ...runtime.initialization, historyAutoRefreshEnabled: true };
  const activity = new SessionActivity();
  let controls: RepositoryHostControls | null = null;
  const setup = await testRender(
    <SessionActivityProvider activity={activity}>
      <HunkSessionHost
        initialRoute={history}
        initialization={runtime.initialization}
        externalQuitSignal={new AbortController().signal}
        onQuit={() => undefined}
        onRepositoryControls={(next) => {
          controls = next ?? controls;
        }}
      />
    </SessionActivityProvider>,
    { width: 100, height: 24 },
  );
  try {
    await settle(setup);
    expect(setup.captureCharFrame()).toContain("Before the switch");
    await act(async () => activity.quiesce());
    subject = "During the switch";
    await act(async () => {
      controls!.resume();
      activity.activate();
    });
    await settle(setup);
    await settle(setup);
    expect(setup.captureCharFrame()).toContain("During the switch");
  } finally {
    await act(async () => {
      await controls?.dispose();
      setup.renderer.destroy();
    });
    await controller.close();
    await runtime.extensionSession.shutdown();
  }
});

test("repository pause joins non-cooperative embedded-review planning and resumes the same history", async () => {
  const history = await createHistoryRoute();
  const activity = new SessionActivity();
  let entered = false,
    release!: () => void;
  const planning = new Promise<void>((resolve) => {
    release = resolve;
  });
  const originalPlan = history.runtime.planReview;
  history.runtime.planReview = async (...args) => {
    entered = true;
    await planning;
    return originalPlan(...args);
  };
  let controls: RepositoryHostControls | null = null;
  const prepareReview = mock(async () => {
    const bootstrap = {
      ...createTestVcsAppBootstrap({
        files: [createTestDiffFile({ id: "joined-review.ts", path: "joined-review.ts" })],
      }),
      extensions: history.runtime.extensionSession.current,
    };
    return { bootstrap, initialization: history.runtime.initialization, borrowsExtensions: true };
  });
  const setup = await testRender(
    <SessionActivityProvider activity={activity}>
      <HunkSessionHost
        initialRoute={history}
        initialization={history.runtime.initialization}
        externalQuitSignal={new AbortController().signal}
        onQuit={() => undefined}
        onRepositoryControls={(next) => {
          controls = next;
        }}
        deps={{
          prepareReview,
          createReviewRuntime: (() => ({
            activate: () => undefined,
            stop: () => undefined,
            hostClient: undefined,
            reviewProducer: undefined,
          })) as never,
        }}
      />
    </SessionActivityProvider>,
    { width: 100, height: 24 },
  );
  try {
    await settle(setup);
    await act(async () => {
      setup.mockInput.pressEnter();
    });
    await settle(setup);
    expect(entered).toBe(true);
    let drained = false;
    let pause!: Promise<void>;
    await act(async () => {
      pause = activity.quiesce().then(() => {
        drained = true;
      });
    });
    await settle(setup);
    expect(drained).toBe(false);
    expect(prepareReview).toHaveBeenCalledTimes(0);
    await act(async () => {
      release();
    });
    await settle(setup);
    await pause;
    expect(drained).toBe(true);
    expect(controls!.kind()).toBe("history");
    expect(prepareReview).toHaveBeenCalledTimes(0);
    await act(async () => {
      controls!.resume();
      activity.activate();
    });
    await settle(setup);
    expect(setup.captureCharFrame()).toContain("History row");
    await act(async () => {
      setup.mockInput.pressEnter();
    });
    await settle(setup);
    expect(setup.captureCharFrame()).toContain("joined-review.ts");
  } finally {
    release();
    await act(async () => {
      await controls?.dispose();
      setup.renderer.destroy();
    });
    await history.controller.close();
    await history.runtime.extensionSession.shutdown();
  }
});
