import { PreviousInputs } from "../session/previousInputs";
import { RepositoryDiscoveryController } from "../../app/repositoryDiscovery/controller";
import { expect, spyOn, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestVcsAppBootstrap } from "../../../../../test/helpers/app-bootstrap";
import { createTestDiffFile } from "../../../../../test/helpers/diff-helpers";
import { createTestExtensionSession } from "../../../../../test/helpers/extension-session";
import { createTestStoredNote } from "../../../../../test/helpers/review-store-helpers";
import { captureRepositoryLaunch } from "../../app/repositorySwitch/input";
import { createReviewSessionRuntime } from "../../app/session/reviewRuntime";
import type { DiscoveryWorkerMessage } from "../../app/repositoryDiscovery/types";
import type { ReviewStore } from "../../core/review/store";
import { persistedViewPreferencesFromOptions } from "../../core/run/config";
import type { InteractiveHistoryRuntime } from "../history/types";
import { LogController } from "../log/controller";
import type { RepositoryHostControls } from "../session/HunkSessionHost";
import { RepositorySessionHost } from "./RepositorySessionHost";

class TestRepositorySurfaceWorker extends EventEmitter {
  postMessage() {}
  async terminate() {
    return 0;
  }
  message(message: DiscoveryWorkerMessage) {
    this.emit("message", message);
  }
}
/** Observe actual rendered states and flush their scheduled commit acknowledgments. */
async function waitForTestFrame(setup: Awaited<ReturnType<typeof testRender>>, text: string) {
  for (let round = 0; round < 60; round++) {
    await act(async () => {
      await setup.renderOnce();
      await Bun.sleep(5);
    });
    if (setup.captureCharFrame().includes(text)) return setup.captureCharFrame();
  }
  throw new Error(`Missing ${text}:\n${setup.captureCharFrame()}`);
}

/** Build one history row. */
function createTestCommit(subject: string) {
  return {
    revisionId: "revision-a",
    displayId: "revision",
    parentRevisionIds: [],
    subject,
    authorName: "Ada",
    authoredAt: "2026-01-01T00:00:00Z",
    decorations: [],
  };
}

/** Build a real review owner and count broker activation without a network connection. */
function createMountedTestRoute(root: string, name: string) {
  const owner = createTestExtensionSession(root);
  const bootstrap = {
    ...createTestVcsAppBootstrap({
      files: [createTestDiffFile({ id: `${name}.ts`, path: `${name}.ts` })],
      sourceLabel: name,
    }),
    reloadContext: { cwd: root, repoRoot: root },
    extensions: owner.current,
  };
  const runtime = createReviewSessionRuntime(bootstrap, root, { active: false });
  const starts = spyOn(runtime.hostClient, "start").mockImplementation(() => undefined);
  return {
    route: {
      kind: "review" as const,
      instanceId: 1,
      bootstrap,
      runtime,
      extensionSession: owner,
    },
    starts,
  };
}

for (const longNames of [false, true]) {
  test(`File switch disables active editing ${longNames ? "with long checkout names " : ""}and opens fresh alpha without a discard overlay`, async () => {
    const folder = await mkdtemp(join(tmpdir(), "hunk-switch-ui-"));
    const beta = join(folder, longNames ? "beta-" + "項目".repeat(35) : "beta"),
      alpha = join(folder, longNames ? "alpha-" + "項目".repeat(35) : "alpha");
    await mkdir(beta);
    await mkdir(alpha);
    const alphaRoot = await realpath(alpha);
    const preferences = persistedViewPreferencesFromOptions({});
    const old = createMountedTestRoute(beta, "beta"),
      target = createMountedTestRoute(alpha, "alpha");
    const workers: TestRepositorySurfaceWorker[] = [];
    let controls: RepositoryHostControls | null = null;
    let shutdown: (() => Promise<void>) | undefined;
    let prepares = 0;
    let crashTarget = false;
    const quits: (number | undefined)[] = [];
    Object.defineProperty(target.route.bootstrap.input.options, "experimental", {
      get: () => {
        if (crashTarget) throw new Error("alpha crashed after the switch");
        return false;
      },
    });
    const errorLog = spyOn(console, "error").mockImplementation(() => undefined);
    const launch = captureRepositoryLaunch(
      { kind: "vcs", staged: false, options: {} },
      folder,
      "entry.ts",
    )!;
    const setup = await testRender(
      <RepositorySessionHost
        initialRoute={old.route}
        initialization={{ theme: { customThemes: [] }, viewPreferences: preferences }}
        launch={launch}
        externalQuitSignal={new AbortController().signal}
        onQuit={(code) => quits.push(code)}
        onRepositoryControls={(next) => {
          controls = next;
        }}
        onRegisterShutdown={(next) => {
          shutdown = next;
        }}
        switchDeps={{
          createDiscovery: (root, provider) =>
            new RepositoryDiscoveryController(
              root,
              {
                worker: () => {
                  const worker = new TestRepositorySurfaceWorker();
                  workers.push(worker);
                  return worker;
                },
                validate: async () => true,
              },
              provider,
              undefined,
              undefined,
              { autoOpenSingleResult: false },
            ),
          validate: async () => true,
          prepareTarget: async () => {
            prepares++;
            return {
              route: target.route,
              initialization: { theme: { customThemes: [] }, viewPreferences: preferences },
              dispose: async () => {
                target.route.runtime.stop();
                await target.route.extensionSession.shutdown();
              },
            };
          },
        }}
      />,
      { width: 80, height: 24 },
    );
    const openChooser = async () => {
      await act(async () => {
        setup.mockInput.pressKey("F10");
        setup.mockInput.pressEnter();
      });
      await waitForTestFrame(setup, "Search in:");
      // The folder header can paint while old work is still joining; observe the worker too.
      for (let attempt = 0; attempt < 60 && workers.length === 0; attempt++) {
        await act(async () => {
          await setup.renderOnce();
          await Bun.sleep(5);
        });
      }
      expect(workers.length).toBeGreaterThan(0);
      await act(async () => {
        workers.at(-1)!.message({
          kind: "candidate",
          path: alpha,
          canonicalPath: alphaRoot,
          label: "alpha",
          providers: ["git"],
        });
        await Bun.sleep(0);
        workers.at(-1)!.message({ kind: "done" });
      });
      await waitForTestFrame(setup, "1 repository found");
      await act(async () => {
        setup.mockInput.pressEnter();
      });
      // The second Enter of a double tap lands on `Opening alpha…` and changes nothing.
      await act(async () => {
        setup.mockInput.pressEnter();
      });
    };
    try {
      await waitForTestFrame(setup, "beta.ts");
      const store = controls!.reviewStore() as ReviewStore;
      const fileKey = store.getSnapshot().document.files[0]!.key;
      await act(async () => {
        store.dispatch({
          type: "draft/start",
          draft: {
            id: "draft-beta",
            fileKey,
            hunkIndex: 0,
            side: "new",
            line: 1,
            body: "saved beta",
          },
        });
      });
      await waitForTestFrame(setup, "Draft note");
      await act(async () => setup.mockInput.pressKey("F10"));
      const disabled = await waitForTestFrame(setup, "Switch repository…");
      expect(disabled).toContain("Ctrl+O");
      expect(disabled).not.toContain("Finish or cancel editing first.");
      await act(async () => setup.mockInput.pressKey("o", { ctrl: true }));
      await waitForTestFrame(setup, "Finish or cancel editing first.");
      expect(setup.captureCharFrame()).not.toContain("Search in:");
      expect(prepares).toBe(0);
      expect(store.getSnapshot().draftNote?.body).toBe("saved beta");
      await act(async () => {
        store.dispatch({
          type: "draft/save",
          note: createTestStoredNote({
            id: "saved-beta",
            fileKey,
            source: "user",
            summary: "saved beta",
          }),
        });
      });
      await openChooser();
      await waitForTestFrame(setup, "alpha.ts");
      expect(prepares).toBe(1);
      expect(controls!.reviewStore()).not.toBe(store);
      expect(controls!.reviewStore()?.getSnapshot().userNotes).toEqual([]);
      expect(target.starts).toHaveBeenCalledTimes(1);
      expect(old.route.extensionSession.closing).toBe(true);
      // A crash of the checkout now shown ends the session, and says why once the terminal is back.
      crashTarget = true;
      await act(async () => {
        setup.resize(79, 24);
        await setup.renderOnce();
      });
      expect(quits).toEqual([1]);
      let reported: unknown;
      await act(async () => {
        reported = await shutdown!().catch((error: unknown) => error);
      });
      expect(String(reported)).toContain("alpha crashed after the switch");
    } finally {
      errorLog.mockRestore();
      await act(async () => {
        await shutdown?.().catch(() => undefined);
        setup.renderer.destroy();
      });
      old.route.runtime.stop();
      target.route.runtime.stop();
      await old.route.extensionSession.shutdown();
      await target.route.extensionSession.shutdown();
      old.starts.mockRestore();
      target.starts.mockRestore();
      await rm(folder, { recursive: true, force: true });
    }
  }, 15_000);
}

for (const switching of [false, true])
  test(`quitting history aborts a page that never finishes loading${switching ? ", also behind a switch" : ""}`, async () => {
    const extensionSession = createTestExtensionSession();
    const viewPreferences = persistedViewPreferencesFromOptions({});
    let reads = 0,
      aborted = false;
    const source: InteractiveHistoryRuntime["source"] = {
      read: ({ signal }) =>
        ++reads === 1
          ? Promise.resolve({ commits: [createTestCommit("first row")], done: false })
          : new Promise((_resolve, reject) => {
              signal!.addEventListener("abort", () => {
                aborted = true;
                reject(signal!.reason);
              });
            }),
      async close() {},
    };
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
      extensionSession,
      source,
      providerId: "test",
      providerName: "Test",
      repoRoot: "/repo",
      notices: [],
      customThemes: [],
      initialization: { theme: { customThemes: [] }, viewPreferences },
      keybindings: {},
      initialViewPreferences: viewPreferences,
      promptSaveViewPreferences: true,
      planReview: async (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
      planRangeReview: async (selection) => ({
        kind: "revision-range",
        fromRevisionId: "empty",
        toRevisionId: selection.newestCommit.revisionId,
      }),
      reopenSource: async () => source,
      async close() {},
    };
    const controller = new LogController(runtime);
    await controller.loadMore();
    let shutdown: (() => Promise<void>) | undefined;
    const setup = await testRender(
      <RepositorySessionHost
        initialRoute={{ kind: "history", controller, runtime }}
        initialization={runtime.initialization}
        launch={captureRepositoryLaunch(runtime.input, "/", "entry.ts")!}
        externalQuitSignal={new AbortController().signal}
        onQuit={() => undefined}
        onRegisterShutdown={(next) => {
          shutdown = next;
        }}
      />,
      { width: 80, height: 24 },
    );
    try {
      await waitForTestFrame(setup, "first row");
      void controller.loadMore();
      expect(reads).toBe(2);
      if (switching) {
        await act(async () => setup.mockInput.pressKey("o", { ctrl: true }));
        await waitForTestFrame(setup, "Finishing");
      }
      const quit = shutdown!().then(() => "quit");
      let ended = "";
      await act(async () => {
        ended = await Promise.race([quit, Bun.sleep(2_000).then(() => "still waiting")]);
      });
      expect(ended).toBe("quit");
      expect(aborted).toBe(true);
    } finally {
      await controller.close();
      await act(async () => setup.renderer.destroy());
      await extensionSession.shutdown();
    }
  }, 15_000);

for (const lateFailure of [false, true]) {
  test(`pending checkout ${lateFailure ? "post-readiness" : "first"} render failure preserves the actual beta host and never starts alpha`, async () => {
    const folder = await mkdtemp(join(tmpdir(), "hunk-switch-render-fail-"));
    const beta = join(folder, "beta"),
      alpha = join(folder, "alpha");
    await mkdir(beta);
    await mkdir(alpha);
    const targetRoot = await realpath(alpha);
    const old = createMountedTestRoute(beta, "beta"),
      target = createMountedTestRoute(alpha, "alpha");
    const worker = new TestRepositorySurfaceWorker();
    const preferences = persistedViewPreferencesFromOptions({});
    let controls: RepositoryHostControls | null = null;
    let shutdown: (() => Promise<void>) | undefined;
    let visits = 0,
      validations = 0,
      breakTarget = false;
    let releaseValidation!: () => void;
    const validation = new Promise<void>((resolve) => {
      releaseValidation = resolve;
    });
    if (lateFailure)
      Object.defineProperty(target.route.bootstrap.input.options, "experimental", {
        get: () => {
          if (breakTarget) throw new Error("target first render failed");
          return false;
        },
      });
    const errors: unknown[][] = [];
    const errorLog = spyOn(console, "error").mockImplementation((...args) => {
      errors.push(args);
    });
    const launch = captureRepositoryLaunch(
      { kind: "vcs", staged: false, options: {} },
      folder,
      "entry.ts",
    )!;
    const setup = await testRender(
      <RepositorySessionHost
        initialRoute={old.route}
        initialization={{ theme: { customThemes: [] }, viewPreferences: preferences }}
        launch={launch}
        externalQuitSignal={new AbortController().signal}
        onQuit={() => undefined}
        onRepositoryControls={(next) => {
          controls = next;
        }}
        onRegisterShutdown={(next) => {
          shutdown = next;
        }}
        deps={{
          createPreviousInputs: () => {
            if (++visits > 1 && !lateFailure) throw new Error("target first render failed");
            return new PreviousInputs();
          },
        }}
        switchDeps={{
          createDiscovery: (root, provider) =>
            new RepositoryDiscoveryController(
              root,
              { worker: () => worker, validate: async () => true },
              provider,
              undefined,
              undefined,
              { autoOpenSingleResult: false },
            ),
          validate: async () => {
            if (++validations === 2 && lateFailure) await validation;
            return true;
          },
          prepareTarget: async () => ({
            route: target.route,
            initialization: { theme: { customThemes: [] }, viewPreferences: preferences },
            dispose: async () => {
              target.route.runtime.stop();
              await target.route.extensionSession.shutdown();
            },
          }),
        }}
      />,
      { width: 80, height: 24 },
    );
    try {
      await waitForTestFrame(setup, "beta.ts");
      const store = controls!.reviewStore() as ReviewStore;
      const fileKey = store.getSnapshot().document.files[0]!.key;
      await act(async () => {
        store.dispatch({
          type: "draft/start",
          draft: {
            id: "retained-draft",
            fileKey,
            hunkIndex: 0,
            side: "new",
            line: 1,
            body: "Keep beta after failure",
          },
        });
        store.dispatch({
          type: "draft/save",
          note: createTestStoredNote({
            id: "retained-note",
            fileKey,
            source: "user",
            summary: "Keep beta after failure",
          }),
        });
      });
      await act(async () => {
        setup.mockInput.pressKey("F10");
      });
      await waitForTestFrame(setup, "Switch repository…");
      await act(async () => {
        setup.mockInput.pressEnter();
      });
      await waitForTestFrame(setup, "Search in:");
      await act(async () => {
        worker.message({
          kind: "candidate",
          path: alpha,
          canonicalPath: targetRoot,
          label: "alpha",
          providers: ["git"],
        });
        await Bun.sleep(0);
        worker.message({ kind: "done" });
      });
      await waitForTestFrame(setup, "1 repository found");
      await act(async () => {
        setup.mockInput.pressEnter();
      });
      if (lateFailure) {
        for (let i = 0; i < 100 && validations < 2; i++)
          await act(async () => {
            await setup.renderOnce();
            await Bun.sleep(5);
          });
        expect(validations).toBe(2);
        await act(async () => {
          breakTarget = true;
          setup.resize(79, 24);
        });
        for (let i = 0; i < 20; i++)
          await act(async () => {
            await setup.renderOnce();
            await Bun.sleep(5);
          });
        await act(async () => releaseValidation());
      }
      await waitForTestFrame(setup, "target first render failed");
      expect(target.starts).toHaveBeenCalledTimes(0);
      expect(target.route.extensionSession.closing).toBe(true);
      expect(old.route.extensionSession.closing).toBe(false);
      expect(controls!.reviewStore()).toBe(store);
      expect(setup.captureCharFrame()).toContain("F2 Change folder");
      await act(async () => {
        setup.mockInput.pressKey("F2");
      });
      await waitForTestFrame(setup, "Change search folder");
      expect(controls!.reviewStore()).toBe(store);
      await act(async () => {
        setup.mockInput.pressEscape();
      });
      await waitForTestFrame(setup, "Switch repository…");
      await act(async () => {
        setup.mockInput.pressEscape();
      });
      await waitForTestFrame(setup, "beta.ts");
      expect(controls!.reviewStore()).toBe(store);
      expect(store.getSnapshot().userNotes[0]?.note.summary).toBe("Keep beta after failure");
      expect(old.starts).toHaveBeenCalledTimes(1);
      expect(
        errors.some((args) =>
          args.some((arg) => String(arg).includes("target first render failed")),
        ),
      ).toBe(true);
    } finally {
      breakTarget = false;
      releaseValidation();
      await act(async () => {
        await shutdown?.();
        setup.renderer.destroy();
      });
      old.route.runtime.stop();
      target.route.runtime.stop();
      await old.route.extensionSession.shutdown();
      await target.route.extensionSession.shutdown();
      old.starts.mockRestore();
      target.starts.mockRestore();
      errorLog.mockRestore();
      await rm(folder, { recursive: true, force: true });
    }
  }, 15_000);
}
