import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { createTestExtensionSession } from "../../../../../test/helpers/extension-session";
import { persistedViewPreferencesFromOptions } from "../../core/run/config";
import { createInteractiveSessionInitialization } from "../../core/session/initialization";
import type { InteractiveHistoryRuntime } from "../history/types";
import { ThemeController } from "../theme/controller";
import { LogApp } from "./LogApp";
import { LogController } from "./controller";

type TestHarness = Awaited<ReturnType<typeof testRender>>;

async function flushTestFrame(setup: TestHarness) {
  await act(async () => {
    await setup.renderOnce();
    await Bun.sleep(0);
    await setup.renderOnce();
  });
  return setup.captureCharFrame();
}

test("View menu presents Graph view (jj style) adjacent to Graph view and toggles it", async () => {
  const commits = [
    {
      revisionId: "c111111111111111111111111111111111111111",
      displayId: "c1111111",
      parentRevisionIds: [],
      subject: "First commit",
      authorName: "Ada",
      authoredAt: "2026-10-11T00:00:00Z",
      decorations: [],
    },
    {
      revisionId: "c222222222222222222222222222222222222222",
      displayId: "c2222222",
      parentRevisionIds: [],
      subject: "Second commit",
      authorName: "Ada",
      authoredAt: "2026-10-11T00:00:00Z",
      decorations: [],
    },
  ];

  const defaultSource = {
    graphStyle: "default" as const,
    graphSnapshotId: "snap-1",
    read: async () => ({ commits, done: true }),
    close: async () => {},
    openGraph: async (style: string) => {
      if (style === "native") {
        return {
          graphStyle: "native" as const,
          graphSnapshotId: "snap-1",
          read: async () => ({
            commits: [
              {
                ...commits[0]!,
                nativeGraph: {
                  body: ["@  ", "│  ", "│  "] as [string, string, string],
                  after: ["├──"],
                },
              },
              {
                ...commits[1]!,
                nativeGraph: { body: ["○  ", "│  ", "│  "] as [string, string, string], after: [] },
              },
            ],
            done: true,
          }),
          close: async () => {},
        };
      }
      return defaultSource;
    },
  };

  const preferences = persistedViewPreferencesFromOptions({});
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
    source: defaultSource,
    providerId: "test-jj",
    providerName: "Jujutsu",
    repoRoot: "test-repo",
    notices: [],
    customThemes: [],
    keybindings: {},
    initialViewPreferences: preferences,
    initialCompactRows: true,
    promptSaveViewPreferences: false,
    extensionSession: createTestExtensionSession(),
    initialization: createInteractiveSessionInitialization({
      theme: {},
      viewPreferences: preferences,
    }),
    planReview: async (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
    reopenSource: async () => defaultSource,
    close: async () => {},
  };

  const controller = new LogController(runtime);
  controller.togglePresentation("graph");
  await controller.loadMore();

  const setup = await testRender(
    <LogApp
      controller={controller}
      runtime={runtime}
      onOutcome={() => {}}
      sessionViewPreferences={preferences}
      autoRefreshEnabled={false}
      onAutoRefreshEnabledChange={() => {}}
      refreshOnMountGeneration={0}
      themeController={new ThemeController({})}
      useColor={false}
    />,
    { width: 100, height: 25 },
  );

  let frame = await flushTestFrame(setup);
  expect(frame).toContain("First commit");

  // Open View menu
  await act(async () => setup.mockInput.pressKey("F10"));
  await act(async () => setup.mockInput.pressArrow("right")); // File -> View
  frame = await flushTestFrame(setup);

  expect(frame).toContain("Graph view");
  expect(frame).toContain("[ ] Graph view (jj style)");
  // Outside jj style the item says where it applies, and still shows the session's value.
  expect(frame).toContain("[x] Compact rows (jj style)");

  // Trigger toggleNativeGraph via keybinding Ctrl+G
  await act(async () => setup.mockInput.pressKey("g", { ctrl: true }));
  // Allow staging to complete
  await act(async () => {
    await Bun.sleep(50);
  });
  frame = await flushTestFrame(setup);

  // Check that native graph rendered '@' and after row '├──'
  expect(frame).toContain("@");
  expect(frame).toContain("├──");

  // Open View menu again to verify checkbox state and disabled Unicode lines (JJ config)
  await act(async () => setup.mockInput.pressKey("F10"));
  await act(async () => setup.mockInput.pressArrow("right"));
  frame = await flushTestFrame(setup);

  expect(frame).toContain("[x] Graph view (jj style)");
  expect(frame).toContain("Unicode lines (JJ config)");
  // Compact rows sits under the jj-style item, checked because the config chose it.
  expect(frame).toMatch(/\[x\] Graph view \(jj style\)[^\n]*\n[^\n]*\[x\] Compact rows(?! \(jj)/u);

  await act(async () => setup.renderer.destroy());
  await controller.close();
});

/** Serve these unrelated root commits as a history whose mainline is unavailable. */
function createFallbackTestRuntime(subjects: string[]) {
  const commits = subjects.map((subject, index) => ({
    revisionId: `c${index + 1}`.padEnd(40, "1"),
    displayId: `c${index + 1}`.padEnd(8, "1"),
    parentRevisionIds: [],
    subject,
    authorName: "Ada",
    authoredAt: "2026-10-11T00:00:00Z",
    decorations: [],
  }));
  const source = {
    scope: { kind: "fallback" as const, reason: "unavailable" as const },
    read: async () => ({ commits, done: true }),
    close: async () => {},
  };
  const preferences = persistedViewPreferencesFromOptions({});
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
    source,
    providerId: "test-jj",
    providerName: "Jujutsu",
    repoRoot: "test-repo",
    notices: [],
    customThemes: [],
    keybindings: {},
    initialViewPreferences: preferences,
    promptSaveViewPreferences: false,
    extensionSession: createTestExtensionSession(),
    initialization: createInteractiveSessionInitialization({
      theme: {},
      viewPreferences: preferences,
    }),
    planReview: async (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
    reopenSource: async () => source,
    close: async () => {},
  };
  return { runtime, preferences };
}

test("HK-93.2 a short window shows why a range was refused before repeating the launch context", async () => {
  const { runtime, preferences } = createFallbackTestRuntime(["First commit", "Second commit"]);
  const controller = new LogController(runtime);
  await controller.loadMore();
  const setup = await testRender(
    <LogApp
      controller={controller}
      runtime={runtime}
      onOutcome={() => {}}
      sessionViewPreferences={preferences}
      autoRefreshEnabled={false}
      onAutoRefreshEnabledChange={() => {}}
      refreshOnMountGeneration={0}
      themeController={new ThemeController({})}
      useColor={false}
    />,
    { width: 110, height: 10 },
  );
  try {
    await flushTestFrame(setup);
    await act(async () => setup.mockInput.pressKey("m"));
    await act(async () => controller.select(1, 4, { extend: true }));
    const frame = await flushTestFrame(setup);
    expect(frame).toContain("Multi-commit selection is unavailable");
    expect(frame).toContain("First commit");
  } finally {
    await act(async () => setup.renderer.destroy());
    await controller.close();
  }
});

test("HK-93.2 short viewport keeps fallback status chrome bounded without overflowing", async () => {
  const { runtime, preferences } = createFallbackTestRuntime(["First commit"]);
  const controller = new LogController(runtime);
  await controller.loadMore();
  for (const [width, height] of [
    [40, 8],
    [40, 7],
    [40, 6],
  ] as const) {
    const setup = await testRender(
      <LogApp
        controller={controller}
        runtime={runtime}
        onOutcome={() => {}}
        sessionViewPreferences={preferences}
        autoRefreshEnabled={false}
        onAutoRefreshEnabledChange={() => {}}
        refreshOnMountGeneration={0}
        themeController={new ThemeController({})}
        useColor={false}
      />,
      { width, height },
    );
    const frame = await flushTestFrame(setup);
    const lines = frame.replace(/\n$/, "").split("\n");
    expect(lines).toHaveLength(height);
    expect(frame).toContain("First commit");
    expect(frame).not.toContain("No commits");
    if (height === 8) {
      expect(frame).toContain("Mainline unavailable; showing visible");
      expect(frame).toContain("history.");
    }
    if (height === 7) {
      expect(frame).toContain("Mainline unavailable; showing visible…");
    }
    if (height === 6) {
      expect(frame).not.toContain("Mainline unavailable");
    }
    expect(lines.at(-1)).toContain("F10 Menu");
    await act(async () => setup.renderer.destroy());
  }

  const promptSetup = await testRender(
    <LogApp
      controller={controller}
      runtime={runtime}
      onOutcome={() => {}}
      sessionViewPreferences={preferences}
      autoRefreshEnabled={false}
      onAutoRefreshEnabledChange={() => {}}
      refreshOnMountGeneration={0}
      themeController={new ThemeController({})}
      useColor={false}
    />,
    { width: 40, height: 6 },
  );
  await flushTestFrame(promptSetup);
  await act(async () => {
    promptSetup.mockInput.pressKey("/");
  });
  const promptFrame = await flushTestFrame(promptSetup);
  const promptLines = promptFrame.replace(/\n$/, "").split("\n");
  expect(promptLines).toHaveLength(6);
  expect(promptFrame).toContain("First commit");
  expect(promptFrame).not.toContain("No commits");
  expect(promptFrame).toContain("Mainline unavailable; showing visible…");
  expect(promptLines.at(-1)).toContain("/");
  await act(async () => promptSetup.renderer.destroy());
  await controller.close();
});

test("HK-93.2 LogApp restarts history watch observer when acceptSource adds a new watch target", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hunk-logapp-watch-plan-")));
  const initialFile = join(dir, "initial.toml");
  const addedFile = join(dir, "added.toml");
  let signature = "sig-0";
  let watchPlan = {
    coverage: "hybrid" as const,
    targets: [
      {
        kind: "directory-entries" as const,
        directory: dir,
        entries: [initialFile],
        sources: ["vcs-metadata" as const],
      },
    ],
  };
  let refreshCount = 0;
  let onAccept = () => {};
  const makeSource = (subject: string) => ({
    read: async () => ({
      commits: [
        {
          revisionId: "c111111111111111111111111111111111111111",
          displayId: "c1111111",
          parentRevisionIds: [],
          subject,
          authorName: "Ada",
          authoredAt: "2026-10-11T00:00:00Z",
          decorations: [],
        },
      ],
      done: true,
    }),
    close: async () => {},
  });
  const preferences = persistedViewPreferencesFromOptions({});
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
    source: makeSource("Commit v0"),
    providerId: "test-jj",
    providerName: "Jujutsu",
    repoRoot: dir,
    notices: [],
    customThemes: [],
    keybindings: {},
    initialViewPreferences: preferences,
    promptSaveViewPreferences: false,
    extensionSession: createTestExtensionSession(),
    initialization: createInteractiveSessionInitialization({
      theme: {},
      viewPreferences: preferences,
    }),
    planReview: async (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
    get historyWatchPlan() {
      return watchPlan;
    },
    historyWatchSignature: async () => signature,
    reopenSource: async () => makeSource(`Commit v${++refreshCount}`),
    acceptSource: async () => {
      onAccept();
      watchPlan = {
        coverage: "hybrid",
        targets: [
          ...watchPlan.targets,
          {
            kind: "directory-entries",
            directory: dir,
            entries: [addedFile],
            sources: ["vcs-metadata"],
          },
        ],
      };
    },
    close: async () => {},
  };
  const controller = new LogController(runtime);
  await controller.loadMore();
  const setup = await testRender(
    <LogApp
      controller={controller}
      runtime={runtime}
      onOutcome={() => {}}
      sessionViewPreferences={preferences}
      autoRefreshEnabled={true}
      onAutoRefreshEnabledChange={() => {}}
      refreshOnMountGeneration={1}
      themeController={new ThemeController({})}
      useColor={false}
    />,
    { width: 80, height: 20 },
  );
  try {
    const deadlineReturn = Date.now() + 5_000;
    while (refreshCount < 1 && Date.now() < deadlineReturn) {
      await flushTestFrame(setup);
      await Bun.sleep(30);
    }
    expect(refreshCount).toBe(1);
    await flushTestFrame(setup);
    await Bun.sleep(150);
    expect(refreshCount).toBe(1);

    signature = "sig-2";
    writeFileSync(addedFile, "v2\n");
    const deadline2 = Date.now() + 5_000;
    while (refreshCount < 2 && Date.now() < deadline2) {
      await flushTestFrame(setup);
      await Bun.sleep(30);
    }
    expect(refreshCount).toBe(2);
    expect(await flushTestFrame(setup)).toContain("Commit v2");

    // History changes again while refresh 3 is landing and nothing watches the new target yet.
    onAccept = () => {
      signature = "sig-4";
    };
    signature = "sig-3";
    writeFileSync(addedFile, "v3\n");
    const deadline4 = Date.now() + 5_000;
    while (refreshCount < 4 && Date.now() < deadline4) {
      await flushTestFrame(setup);
      await Bun.sleep(30);
    }
    expect(refreshCount).toBe(4);
    expect(await flushTestFrame(setup)).toContain("Commit v4");
    await Bun.sleep(150);
    expect(refreshCount).toBe(4);
  } finally {
    await act(async () => setup.renderer.destroy());
    await controller.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
