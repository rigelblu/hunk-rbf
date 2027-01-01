import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HistoryCommandInput } from "../core/run/commandInputs";
import type { VcsAdapter, VcsCatalog, VcsHistorySource } from "../core/vcs/types";
import { utf8Receipt } from "@hunk/vcs/utf8";
import type {
  ExtensionVcsMutationCapability,
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationResult,
} from "../extension-api/types";
import { loadHistoryBootstrap } from "./historyBootstrap";
import { loadStatusBootstrap } from "./statusBootstrap";
import { createTestStatusSnapshot } from "../../../../test/helpers/vcsStatus";
import { getBundledVcsCatalog } from "./vcsCatalog";
import * as extensionSessions from "../extensions/session";
import { LogController } from "../ui/log/controller";

// Hunk refuses to hand the terminal to an editor on Windows, so there is nothing to test there.
const unixTest = process.platform === "win32" ? test.skip : test;

const input: HistoryCommandInput = {
  kind: "history",
  color: "never",
  format: "compact",
  ascii: false,
  static: false,
  vcs: "test",
  extensionsEnabled: false,
  extensionPaths: [],
};

describe("HK-94.4 initial graph ownership", () => {
  /** Observe actual bootstrap adoption and cursor retirement through a controlled provider. */
  function createAppearanceBootstrapTest({
    config = 'history_view = "jj"\nhistory_show_author = false\n',
    native = true,
    rejectNative = false,
    rejectDefaultClose = false,
    initialStyle = "default" as "default" | "native",
    mutations = undefined as ExtensionVcsMutationCapability | undefined,
  } = {}) {
    const cwd = mkdtempSync(join(tmpdir(), "hunk-appearance-bootstrap-"));
    const configHome = mkdtempSync(join(tmpdir(), "hunk-appearance-config-"));
    mkdirSync(join(configHome, "hunk"), { recursive: true });
    writeFileSync(join(configHome, "hunk", "config.toml"), config);
    const events: string[] = [];
    const openedInputs: unknown[] = [];
    const createSession = extensionSessions.createExtensionSession;
    const factory = spyOn(extensionSessions, "createExtensionSession").mockImplementation(
      (...args) => {
        const session = createSession(...args);
        const shutdown = session.shutdown.bind(session);
        session.shutdown = async () => {
          events.push("extensions:close");
          await shutdown();
        };
        return session;
      },
    );
    /** Preserve the captured query and snapshot when the provider opens another graph cursor. */
    function source(style: "default" | "native", expression?: string): VcsHistorySource {
      events.push(`open:${style}`);
      return {
        graphStyle: style,
        graphSnapshotId: "appearance-snapshot",
        ...(expression ? { expression } : {}),
        ...(native
          ? {
              async openGraph(next: "default" | "native") {
                if (rejectNative) throw new Error("Controlled native open failure.");
                return source(next, expression);
              },
            }
          : {}),
        async read() {
          events.push(`read:${style}`);
          return { commits: [], done: true };
        },
        async close() {
          events.push(`close:${style}`);
          if (style === "default" && rejectDefaultClose)
            throw new Error("Controlled cleanup failure.");
        },
      };
    }
    const adapter: VcsAdapter = {
      id: "test",
      name: "Test provider",
      detect: () => ({ id: "test", repoRoot: cwd }),
      operations: {},
      ...(mutations ? { mutations } : {}),
      history: {
        acceptsExpression: true,
        async open(query) {
          openedInputs.push(query);
          return source(initialStyle, query.kind === "expression" ? query.expression : undefined);
        },
        async planReview(commit) {
          return { kind: "revision-show", revisionId: commit.revisionId };
        },
      },
    };
    const catalog: VcsCatalog = {
      adapters: [adapter],
      defaultAdapterId: "test",
      reservedIds: new Set(["test"]),
    };
    return {
      events,
      openedInputs,
      load: (interactive = true) =>
        loadHistoryBootstrap({
          input,
          interactive,
          cwd,
          env: { ...process.env, XDG_CONFIG_HOME: configHome },
          baseVcsCatalog: catalog,
        }),
      dispose() {
        factory.mockRestore();
        rmSync(cwd, { recursive: true, force: true });
        rmSync(configHome, { recursive: true, force: true });
      },
    };
  }

  test("HK-94.4 opens capability-based native cursor before the first read and closes each owner once", async () => {
    const f = createAppearanceBootstrapTest({
      config:
        'history_view = "jj"\nhistory_show_author = false\nhistory_show_date = false\nhistory_show_decorations = false\nhistory_minimal = true\ntransparent_background = true\nhistory_revset = "all()"\n',
    });
    try {
      const bootstrap = await f.load();
      expect(f.events).toEqual(["open:default", "open:native", "close:default"]);
      expect(bootstrap).toMatchObject({
        initialHistoryView: "jj",
        initialGraphView: true,
        initialShowAuthor: false,
        initialShowDate: false,
        initialShowDecorations: false,
        initialMinimal: true,
        transparentBackground: true,
        source: { graphStyle: "native", expression: "all()" },
      });
      expect(f.openedInputs).toEqual([{ kind: "expression", expression: "all()" }]);
      expect(bootstrap.initialization).not.toHaveProperty("initialShowAuthor");
      expect(bootstrap.initialViewPreferences).not.toHaveProperty("historyShowAuthor");
      await bootstrap.source.read({ limit: 1 });
      await bootstrap.close();
      await bootstrap.close();
      await bootstrap.extensionSession.shutdown();
      expect(f.events).toEqual([
        "open:default",
        "open:native",
        "close:default",
        "read:native",
        "close:native",
        "extensions:close",
      ]);
    } finally {
      f.dispose();
    }
  });

  unixTest(
    "editor original cleanup gates history cursor and extension retirement through the same bootstrap close",
    async () => {
      let nativeClosed = false,
        retries = 0;
      const request = {
        kind: "describe-editor" as const,
        source: { revisionId: "source" },
        originalObservationId: "original",
      };
      const capability: ExtensionVcsMutationCapability = {
        descriptions: {
          read: async () => {
            throw new Error("No read needed for this retained-owner integration test.");
          },
          settle: async (readId) => ({ kind: "settled", readId, proof: { kind: "not-started" } }),
          dispose: () => undefined,
        },
        availability: async () => ({
          kind: "supported",
          kinds: ["describe-editor"],
          providerVersion: "test",
        }),
        prepare: async () => ({
          kind: "ready",
          prepared: {
            handleId: "editor",
            request,
            facts: {
              providerVersion: "test",
              operationId: "before",
              files: { kind: "clean" },
              revisions: [],
            },
            projection: { headline: "Edit", notes: [], warnings: [], named: [] },
            isInteractive: true,
          },
        }),
        apply: async (_id, execution, context) => ({
          kind: "ran",
          process: await execution.run({
            executable: "jj",
            args: ["describe", "--editor"],
            cwd: context.cwd,
            terminal: "handed-over",
          }),
          change: { kind: "unread", reason: "settlement test" },
          verdict: {
            outcome: "failed",
            headline: "Editor cleanup is incomplete.",
            notes: [],
            warnings: [],
            named: [],
          },
          isWorkingCopyStale: false,
        }),
        dispose: () => undefined,
      };
      const f = createAppearanceBootstrapTest({ config: "", mutations: capability });
      const bootstrap = await f.load();
      let closing: Promise<void> | undefined;
      try {
        expect((await bootstrap.mutations!.prepare(request)).kind).toBe("ready");
        await bootstrap.mutations!.apply(
          "editor",
          new AbortController().signal,
          async (_invocation, _signal, context) => {
            context.onUnsettled(async () => {
              retries++;
              return nativeClosed;
            });
            return {
              started: true,
              exitCode: 0,
              signal: null,
              wasInterrupted: false,
              terminal: "handed-over",
              terminalRestored: false,
              text: "",
            };
          },
        );
        closing = (async () => {
          await bootstrap.close();
          await bootstrap.extensionSession.shutdown();
        })();
        for (let i = 0; i < 100 && retries === 0; i++) await Bun.sleep(10);
        expect(retries).toBeGreaterThan(0);
        expect(f.events).not.toContain("close:default");
        expect(f.events).not.toContain("extensions:close");
        nativeClosed = true;
        await closing;
        expect(retries).toBeGreaterThan(1);
        expect(f.events.slice(-2)).toEqual(["close:default", "extensions:close"]);
      } finally {
        nativeClosed = true;
        await closing;
        await bootstrap.close();
        await bootstrap.extensionSession.shutdown();
        f.dispose();
      }
    },
  );

  test("HK-94.4 missing native capability opens noticed Hunk Graph and retains author visibility", async () => {
    const f = createAppearanceBootstrapTest({ native: false });
    try {
      const bootstrap = await f.load();
      expect(bootstrap).toMatchObject({
        initialHistoryView: "graph",
        initialGraphView: true,
        initialShowAuthor: false,
      });
      expect(bootstrap.notices).toContain(
        'Configured history_view "jj" is unavailable for Test provider; using Graph view.',
      );
      await bootstrap.close();
      await bootstrap.extensionSession.shutdown();
      expect(f.events).toEqual(["open:default", "close:default", "extensions:close"]);
    } finally {
      f.dispose();
    }
  });

  test.each([false, true])(
    "HK-94.4 accepts an already-native cursor with reopening capability %s",
    async (native) => {
      const f = createAppearanceBootstrapTest({ initialStyle: "native", native });
      const bootstrap = await f.load();
      const controller = new LogController(bootstrap);
      try {
        expect(f.events).toEqual(["open:native"]);
        expect(bootstrap.initialHistoryView).toBe("jj");
        expect(bootstrap.notices).toEqual([]);
        await controller.loadMore();
        expect(controller.getSnapshot()).toMatchObject({
          graphStyle: "native",
          presentation: { graph: true, author: false },
        });
      } finally {
        await controller.close();
        await bootstrap.extensionSession.shutdown();
        f.dispose();
      }
    },
  );

  test.each([
    { native: false, legacy: false },
    { native: true, legacy: false },
    { native: false, legacy: true },
  ])(
    "HK-94.4 keeps Hunk Graph honest on a default-native provider %j",
    async ({ native, legacy }) => {
      const f = createAppearanceBootstrapTest({
        initialStyle: "native",
        native,
        config: `${legacy ? "history_graph = true" : 'history_view = "graph"'}\nhistory_show_author = false\n`,
      });
      const bootstrap = await f.load();
      const controller = new LogController(bootstrap);
      try {
        const style = native ? "default" : "native";
        expect(bootstrap.initialHistoryView).toBe(native ? "graph" : "jj");
        expect(f.events).toEqual(
          native ? ["open:native", "open:default", "close:native"] : ["open:native"],
        );
        expect(bootstrap.notices).toEqual(
          native
            ? []
            : [
                'Configured history_view "graph" is unavailable for Test provider; using Graph view (jj style).',
              ],
        );
        await controller.loadMore();
        expect(controller.getSnapshot().graphStyle).toBe(style);
        expect(await controller.refresh()).toBe(true);
        expect(controller.getSnapshot().graphStyle).toBe(style);
        expect((await controller.replaceQuery({ kind: "apply", expression: "all()" })).status).toBe(
          "applied",
        );
        expect(controller.getSnapshot().graphStyle).toBe(style);
        expect(controller.getSnapshot().presentation).toMatchObject({ graph: true, author: false });
      } finally {
        await controller.close();
        await bootstrap.extensionSession.shutdown();
        f.dispose();
      }
    },
  );

  test.each([false, true])(
    "HK-94.4 native-open failure preserves its reason despite cleanup rejection %s",
    async (rejectDefaultClose) => {
      const f = createAppearanceBootstrapTest({
        rejectNative: true,
        rejectDefaultClose,
        config: 'history_view = "jj"\nhistory_revset = "all()"\n',
      });
      try {
        const failure = await f.load().catch((error: unknown) => error);
        expect(failure).toMatchObject({
          message: "Configured history_view could not load: Controlled native open failure.",
          suggestions: [
            "Correct history_view in your Hunk config, or remove it to use the default view.",
          ],
        });
        expect(f.events).toEqual(["open:default", "close:default", "extensions:close"]);
      } finally {
        f.dispose();
      }
    },
  );

  test("HK-94.4 keeps the acquired native cursor when closing the replaced cursor rejects", async () => {
    const f = createAppearanceBootstrapTest({ rejectDefaultClose: true });
    try {
      const bootstrap = await f.load();
      expect(bootstrap).toMatchObject({
        initialHistoryView: "jj",
        source: { graphStyle: "native" },
      });
      expect(bootstrap.notices).toEqual([]);
      await bootstrap.close();
      await bootstrap.extensionSession.shutdown();
      expect(f.events).toEqual([
        "open:default",
        "open:native",
        "close:default",
        "close:native",
        "extensions:close",
      ]);
    } finally {
      f.dispose();
    }
  });

  test("HK-94.4 static startup never opens native graph or applies the new author preference", async () => {
    const f = createAppearanceBootstrapTest();
    try {
      const bootstrap = await f.load(false);
      expect(f.events).toEqual(["open:default"]);
      expect(bootstrap.initialHistoryView).toBeUndefined();
      expect(bootstrap.initialShowAuthor).toBeUndefined();
      expect(bootstrap.notices).toEqual([]);
      await bootstrap.close();
      await bootstrap.extensionSession.shutdown();
    } finally {
      f.dispose();
    }
  });
});

describe("history bootstrap cursor ownership", () => {
  test("cancels refresh before opening and closes each active provider cursor once", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "hunk-history-bootstrap-"));
    const configHome = mkdtempSync(join(tmpdir(), "hunk-history-config-"));
    const configPath = join(configHome, "hunk", "config.toml");
    mkdirSync(join(configHome, "hunk"), { recursive: true });
    writeFileSync(
      configPath,
      'theme = "github-dark-dimmed"\nline_numbers = false\nhistory_auto_refresh = true\nprompt_save_view_preferences = false\n\n[keybindings]\n"hunk.history.nextCommit" = "ctrl+n"\n',
    );
    const closeCounts: number[] = [];
    let opens = 0;
    const makeSource = (): VcsHistorySource => {
      const index = opens++;
      closeCounts[index] = 0;
      return {
        async read() {
          return { commits: [], done: true };
        },
        async close() {
          closeCounts[index]! += 1;
        },
      };
    };
    const adapter: VcsAdapter = {
      id: "test",
      name: "Test",
      detect: () => ({ id: "test", repoRoot: cwd }),
      operations: {},
      history: {
        async open() {
          return makeSource();
        },
        async planReview(commit) {
          return { kind: "revision-show", revisionId: commit.revisionId };
        },
      },
    };
    const catalog: VcsCatalog = {
      adapters: [adapter],
      defaultAdapterId: "test",
      reservedIds: new Set(["test"]),
    };

    try {
      const bootstrap = await loadHistoryBootstrap({
        input,
        cwd,
        env: { ...process.env, XDG_CONFIG_HOME: configHome },
        baseVcsCatalog: catalog,
      });
      expect(bootstrap.input.theme).toBe("github-dark-dimmed");
      expect(bootstrap.customThemes).toEqual([]);
      expect(bootstrap.initialization).toEqual({
        theme: {
          initialTheme: "github-dark-dimmed",
          configuredPreference: "github-dark-dimmed",
          customThemes: [],
        },
        viewPreferences: bootstrap.initialViewPreferences,
        historyAutoRefreshEnabled: true,
        historyAutoRefreshUserLevel: true,
      });
      expect(bootstrap.initialViewPreferences).toMatchObject({
        theme: "github-dark-dimmed",
        showLineNumbers: false,
      });
      expect(bootstrap.keybindings).toEqual({ "hunk.history.nextCommit": "ctrl+n" });
      expect(bootstrap.viewPreferencesConfigPath).toBe(configPath);
      expect(bootstrap.promptSaveViewPreferences).toBe(false);

      const cancelled = new AbortController();
      cancelled.abort();
      await expect(bootstrap.reopenSource(cancelled.signal)).rejects.toThrow();
      expect(opens).toBe(1);

      const replacement = await bootstrap.reopenSource();
      expect(opens).toBe(2);
      expect(closeCounts).toEqual([0, 0]);
      await bootstrap.acceptSource(replacement);
      expect(closeCounts).toEqual([1, 0]);
      await bootstrap.close();
      await bootstrap.close();
      expect(closeCounts).toEqual([1, 1]);
      expect(bootstrap.extensionSession.current.registry.eventBusPhase).toBe("ready");
      await bootstrap.extensionSession.shutdown();
      await bootstrap.extensionSession.shutdown();
      expect(bootstrap.extensionSession.current.registry.eventBusPhase).toBe("closed");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(configHome, { recursive: true, force: true });
    }
  });
});

describe("history bootstrap query replacement", () => {
  /** Build a provider that records the input every open and watch call receives. */
  function createQueryAdapter(cwd: string, acceptsExpression: boolean, id = "test") {
    const calls = {
      open: [] as unknown[],
      closed: [] as string[],
      signature: [] as unknown[],
      plan: [] as unknown[],
    };
    let serial = 0;
    const adapter: VcsAdapter = {
      id,
      name: "Test",
      detect: () => ({ id, repoRoot: cwd }),
      operations: {},
      history: {
        ...(acceptsExpression && { acceptsExpression: true as const }),
        async open(historyInput) {
          calls.open.push(historyInput);
          const label = `source-${++serial}`;
          return {
            async read() {
              return { commits: [], done: true };
            },
            async close() {
              calls.closed.push(label);
            },
          } satisfies VcsHistorySource;
        },
        async planReview(commit) {
          return { kind: "revision-show", revisionId: commit.revisionId };
        },
        watchSignature(historyInput) {
          calls.signature.push(historyInput);
          return "signature";
        },
        watchPlan(historyInput) {
          calls.plan.push(historyInput);
          return {
            coverage: "poll-only",
            targets: [],
            // Distinguishes the plan built for each accepted query.
            ...(historyInput.kind === "expression" ? { pollIntervalMs: 1234 } : {}),
          } as never;
        },
      },
    };
    const catalog: VcsCatalog = {
      adapters: [adapter],
      defaultAdapterId: id,
      reservedIds: new Set([id]),
    };
    return { adapter, catalog, calls };
  }

  async function load(acceptsExpression: boolean, historyInput = input, id = "test") {
    const cwd = mkdtempSync(join(tmpdir(), "hunk-history-query-"));
    const configHome = mkdtempSync(join(tmpdir(), "hunk-history-query-config-"));
    const fixture = createQueryAdapter(cwd, acceptsExpression, id);
    const bootstrap = await loadHistoryBootstrap({
      input: { ...historyInput, vcs: id },
      cwd,
      env: { ...process.env, XDG_CONFIG_HOME: configHome },
      baseVcsCatalog: fixture.catalog,
    });
    return {
      ...fixture,
      bootstrap,
      cleanup: async () => {
        await bootstrap.close();
        await bootstrap.extensionSession.shutdown();
        rmSync(cwd, { recursive: true, force: true });
        rmSync(configHome, { recursive: true, force: true });
      },
    };
  }

  test("Find composes only JJ expression reads and never accepts its one-shot query", async () => {
    const f = await load(true, input, "jj");
    const without = await load(false, input, "jj");
    try {
      expect(without.bootstrap.destinationLookup).toBeUndefined();
      const lookup = f.bootstrap.destinationLookup!;
      expect(lookup.expressions("Main")).toMatchObject({
        names: 'bookmarks(substring-i:"Main") | tags(substring-i:"Main")',
      });
      const cursor = await lookup.query.open({
        kind: "expression",
        expression: "present(target)",
        maxCount: 21,
      });
      await cursor.read({ limit: 21 });
      await cursor.close();
      await f.bootstrap.reopenSource();
      expect(f.calls.open.at(-1)).toEqual({});
      expect(f.calls.closed).toContain("source-2");
      await f.bootstrap.close();
      await expect(lookup.query.open({ kind: "expression", expression: "all()" })).rejects.toThrow(
        "closed",
      );
    } finally {
      await f.cleanup();
      await without.cleanup();
    }
  });

  test("offers query replacement only for a provider that accepts expressions", async () => {
    const without = await load(false);
    const withFlag = await load(true);
    try {
      expect(without.bootstrap.queryReplacement).toBeUndefined();
      expect(withFlag.bootstrap.queryReplacement).toBeDefined();
      expect(withFlag.bootstrap.destinationLookup).toBeUndefined();
    } finally {
      await without.cleanup();
      await withFlag.cleanup();
    }
  });

  test("accepting an expression moves refresh, watch signature and watch plan to it together", async () => {
    const { bootstrap, calls, cleanup } = await load(true, { ...input, maxCount: 7 });
    try {
      const replacement = bootstrap.queryReplacement!;
      const target = { kind: "expression", expression: "@-", maxCount: 7 } as const;
      expect(bootstrap.planHistoryWatch!()).toEqual({ coverage: "poll-only", targets: [] });

      // Opening a candidate changes nothing the session reads.
      const candidate = await replacement.open(target);
      expect(calls.open.at(-1)).toEqual({ kind: "expression", expression: "@-", maxCount: 7 });
      await bootstrap.reopenSource();
      expect(calls.open.at(-1)).toEqual({ maxCount: 7 });
      await bootstrap.historyWatchSignature!();
      expect(calls.signature.at(-1)).toEqual({ maxCount: 7 });

      await replacement.accept(target, candidate);
      await bootstrap.reopenSource();
      expect(calls.open.at(-1)).toEqual({ kind: "expression", expression: "@-", maxCount: 7 });
      await bootstrap.historyWatchSignature!();
      expect(calls.signature.at(-1)).toEqual({ kind: "expression", expression: "@-", maxCount: 7 });
      expect(bootstrap.planHistoryWatch!()).toMatchObject({ pollIntervalMs: 1234 });
      // The launch source closed when the candidate was accepted.
      expect(calls.closed).toEqual(["source-1"]);
    } finally {
      await cleanup();
    }
  });

  test("a launch target restores the launch input for refresh and watch", async () => {
    const { bootstrap, calls, cleanup } = await load(true);
    try {
      const replacement = bootstrap.queryReplacement!;
      const custom = { kind: "expression", expression: "@-" } as const;
      await replacement.accept(custom, await replacement.open(custom));
      const launch = await replacement.open({ kind: "launch" });
      expect(calls.open.at(-1)).toEqual({});
      await replacement.accept({ kind: "launch" }, launch);
      await bootstrap.reopenSource();
      expect(calls.open.at(-1)).toEqual({});
      await bootstrap.historyWatchSignature!();
      expect(calls.signature.at(-1)).toEqual({});
      expect(bootstrap.planHistoryWatch!()).toEqual({ coverage: "poll-only", targets: [] });
    } finally {
      await cleanup();
    }
  });

  test("closes a candidate that arrives after the session closed", async () => {
    const { bootstrap, calls, cleanup } = await load(true);
    try {
      const replacement = bootstrap.queryReplacement!;
      const custom = { kind: "expression", expression: "@-" } as const;
      const candidate = await replacement.open(custom);
      await bootstrap.close();
      await expect(replacement.accept(custom, candidate)).rejects.toThrow("closed");
      expect(calls.closed).toContain("source-2");
    } finally {
      await cleanup();
    }
  });
});

describe("bundled providers and query replacement", () => {
  const jjTest = Bun.which("jj") ? test : test.skip;

  jjTest(
    "a nested JJ path survives graph switches, a revset edit and a summary refresh",
    async () => {
      const repo = mkdtempSync(join(tmpdir(), "hunk-jj-path-"));
      const configHome = mkdtempSync(join(tmpdir(), "hunk-jj-config-"));
      const jj = (...args: string[]) => {
        const result = Bun.spawnSync(["jj", ...args], { cwd: repo });
        if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      };

      try {
        jj("git", "init", "--no-colocate");
        mkdirSync(join(repo, "nested"));
        writeFileSync(join(repo, "nested", "README.md"), "nested\n");
        jj("commit", "-m", "Nested");
        writeFileSync(join(repo, "README.md"), "root\n");
        jj("commit", "-m", "Root");
        const bootstrap = await loadHistoryBootstrap({
          input: { ...input, vcs: "jj", pathspecs: ["README.md"] },
          cwd: join(repo, "nested"),
          env: { ...process.env, XDG_CONFIG_HOME: configHome },
          baseVcsCatalog: getBundledVcsCatalog(),
        });
        const subjects = async (source: VcsHistorySource) =>
          (await source.read({ limit: 10 })).commits.map((commit) => commit.subject);

        try {
          expect(await subjects(bootstrap.source)).toEqual(["Nested"]);
          const graph = await bootstrap.source.openGraph!("native");
          expect(await subjects(graph)).toEqual(["Nested"]);
          await graph.close();

          const query = bootstrap.queryReplacement!;
          const target = {
            kind: "expression",
            expression: `(${bootstrap.source.expression}) & all()`,
          } as const;
          const edited = await query.open(target);
          expect(await subjects(edited)).toEqual(["Nested"]);
          await query.accept(target, edited);
          jj("describe", "-r", "@--", "-m", "Edited");
          expect(await subjects(await bootstrap.reopenSource())).toEqual(["Edited"]);
          const restored = await query.open({ kind: "launch" });
          expect(await subjects(restored)).toEqual(["Edited"]);
          await restored.close();

          rmSync(join(repo, "nested"), { recursive: true, force: true });
          expect(await subjects(await bootstrap.reopenSource())).toContain("Edited");
        } finally {
          await bootstrap.close();
          await bootstrap.extensionSession.shutdown();
        }
      } finally {
        rmSync(repo, { recursive: true, force: true });
        rmSync(configHome, { recursive: true, force: true });
      }
    },
    30_000,
  );

  jjTest("the bundled Jujutsu provider takes part in query replacement", async () => {
    const repo = mkdtempSync(join(tmpdir(), "hunk-history-jj-"));
    const configHome = mkdtempSync(join(tmpdir(), "hunk-history-jj-config-"));
    try {
      const init = Bun.spawnSync(["jj", "git", "init", "--no-colocate", repo], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(init.exitCode).toBe(0);
      const bootstrap = await loadHistoryBootstrap({
        input: { ...input, vcs: "jj", extensionsEnabled: true },
        cwd: repo,
        env: { ...process.env, XDG_CONFIG_HOME: configHome },
        baseVcsCatalog: getBundledVcsCatalog(),
      });
      try {
        expect(bootstrap.providerId).toBe("jj");
        const replacement = bootstrap.queryReplacement;
        expect(replacement).toBeDefined();
        const target = { kind: "expression", expression: "none()" } as const;
        const candidate = await replacement!.open(target);
        expect(candidate.expression).toBe("none()");
        expect(candidate.scope).toBeUndefined();
        expect(await candidate.read({ limit: 5 })).toEqual({ commits: [], done: true });
        await replacement!.accept(target, candidate);
        expect(typeof bootstrap.historyWatchSignature).toBe("function");
      } finally {
        await bootstrap.close();
        await bootstrap.extensionSession.shutdown();
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  test("the bundled Git provider does not offer it", () => {
    const git = getBundledVcsCatalog().adapters.find((adapter) => adapter.id === "git");
    expect(git?.history).toBeDefined();
    expect(git?.history?.acceptsExpression).toBeUndefined();
  });
});

describe("history theme configuration scope", () => {
  for (const scenario of [
    { name: "user root", user: 'theme = "nord"', repo: "", cli: undefined, expected: "nord" },
    {
      name: "repository root",
      user: 'theme = "nord"',
      repo: 'theme = "dracula"',
      cli: undefined,
      expected: "dracula",
    },
    {
      name: "explicit CLI",
      user: 'theme = "nord"',
      repo: 'theme = "dracula"',
      cli: "one-dark-pro",
      expected: "one-dark-pro",
    },
    {
      name: "complete pair",
      user: 'theme = { light = "github-light", dark = "nord" }',
      repo: "",
      cli: undefined,
      expected: "nord",
      preference: { light: "github-light", dark: "nord" },
    },
    {
      name: "explicit auto over a pair",
      user: 'theme = { light = "github-light", dark = "nord" }',
      repo: "",
      cli: "auto",
      expected: "auto",
    },
    { name: "default", user: "", repo: "", cli: undefined, expected: "github-dark-default" },
  ]) {
    test(`ignores show overrides while preserving ${scenario.name}`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), "hunk-history-theme-repo-"));
      const configHome = mkdtempSync(join(tmpdir(), "hunk-history-theme-config-"));
      mkdirSync(join(configHome, "hunk"), { recursive: true });
      writeFileSync(
        join(configHome, "hunk", "config.toml"),
        `${scenario.user}\n[show]\ntheme = "github-dark-dimmed"\n`,
      );
      mkdirSync(join(cwd, ".hunk"), { recursive: true });
      writeFileSync(
        join(cwd, ".hunk", "config.toml"),
        `${scenario.repo}\n[show]\ntheme = "github-dark-dimmed"\n`,
      );
      const catalog: VcsCatalog = {
        defaultAdapterId: "test",
        reservedIds: new Set(["test"]),
        adapters: [
          {
            id: "test",
            name: "Test",
            detect: () => ({ id: "test", repoRoot: cwd }),
            operations: {},
            history: {
              async open() {
                return {
                  async read() {
                    return { commits: [], done: true };
                  },
                  async close() {},
                };
              },
              async planReview(commit) {
                return { kind: "revision-show", revisionId: commit.revisionId };
              },
            },
          },
        ],
      };
      try {
        const bootstrap = await loadHistoryBootstrap({
          input: { ...input, theme: scenario.cli },
          cwd,
          env: { XDG_CONFIG_HOME: configHome },
          baseVcsCatalog: catalog,
        });
        try {
          expect(bootstrap.input.theme).toBe(scenario.expected);
          expect(bootstrap.initialization.theme.initialTheme).toBe(scenario.expected);
          // The unresolved setting travels beside it, so the session host can follow macOS.
          expect(bootstrap.initialization.theme.configuredPreference).toEqual(
            scenario.preference ?? scenario.expected,
          );
          expect(bootstrap.initialViewPreferences.theme).toBe(scenario.expected);
        } finally {
          await bootstrap.close();
          await bootstrap.extensionSession.shutdown();
        }
      } finally {
        rmSync(cwd, { recursive: true, force: true });
        rmSync(configHome, { recursive: true, force: true });
      }
    });
  }
});

describe("history Graph view configuration", () => {
  test("hands the resolved value to the history surface without adding it to the session initialization", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "hunk-history-graph-repo-"));
    const configHome = mkdtempSync(join(tmpdir(), "hunk-history-graph-config-"));
    const configPath = join(configHome, "hunk", "config.toml");
    mkdirSync(join(configHome, "hunk"), { recursive: true });
    const catalog: VcsCatalog = {
      defaultAdapterId: "test",
      reservedIds: new Set(["test"]),
      adapters: [
        {
          id: "test",
          name: "Test",
          detect: () => ({ id: "test", repoRoot: cwd }),
          operations: {},
          history: {
            async open() {
              return {
                async read() {
                  return { commits: [], done: true };
                },
                async close() {},
              };
            },
            async planReview(commit) {
              return { kind: "revision-show", revisionId: commit.revisionId };
            },
          },
        },
      ],
    };
    const load = async () => {
      const bootstrap = await loadHistoryBootstrap({
        input,
        cwd,
        env: { ...process.env, XDG_CONFIG_HOME: configHome },
        baseVcsCatalog: catalog,
      });
      try {
        return {
          initialGraphView: bootstrap.initialGraphView,
          initialization: bootstrap.initialization,
          viewPreferences: bootstrap.initialViewPreferences,
        };
      } finally {
        await bootstrap.close();
        await bootstrap.extensionSession.shutdown();
      }
    };

    try {
      writeFileSync(configPath, "history_graph = true\n");
      const enabled = await load();
      expect(enabled.initialGraphView).toBe(true);
      // The session host does not own the graph flag, so the initialization carries no trace of it.
      expect(enabled.initialization).toEqual({
        theme: {
          initialTheme: "github-dark-default",
          configuredPreference: "github-dark-default",
          customThemes: [],
        },
        viewPreferences: enabled.viewPreferences,
        historyAutoRefreshEnabled: false,
        historyAutoRefreshUserLevel: false,
      });

      writeFileSync(configPath, "");
      expect((await load()).initialGraphView).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(configHome, { recursive: true, force: true });
    }
  });
});

describe("history bootstrap auto-refresh probe and Apply", () => {
  const source = { revisionId: "a".repeat(40), logicalId: "z".repeat(32) };
  const destination = { revisionId: "b".repeat(40) };
  const DESCRIPTION = "Probe summary\n";
  const requests: Record<"rebase" | "squash" | "abandon", ExtensionVcsMutationRequest> = {
    rebase: {
      kind: "rebase",
      sources: [source],
      destination,
      placement: "onto",
    },
    squash: { kind: "squash", sources: [source], destination },
    abandon: { kind: "abandon", sources: [source] },
  };
  const ranResult = (): ExtensionVcsMutationResult => ({
    kind: "ran",
    process: {
      started: true,
      exitCode: 0,
      signal: null,
      wasInterrupted: false,
      terminal: "captured",
      terminalRestored: true,
      text: "",
    },
    change: { kind: "unread", reason: "probe test" },
    verdict: { outcome: "completed", headline: "Done.", notes: [], warnings: [], named: [] },
    isWorkingCopyStale: false,
  });
  const preparedFor = (request: ExtensionVcsMutationRequest): ExtensionVcsMutationPrepared => ({
    handleId: request.kind,
    request,
    ...(request.kind === "describe"
      ? { description: request.description, stdin: utf8Receipt(request.description) }
      : {}),
    facts: {
      providerVersion: "test",
      operationId: "before",
      files: { kind: "clean" },
      revisions: [],
    },
    projection: { headline: request.kind, notes: [], warnings: [], named: [] },
    isInteractive: request.kind === "describe-editor",
  });

  /**
   * Load a real bootstrap whose provider can hold its watch signature read open, and whose
   * mutation calls record whether the held check had settled when they started.
   */
  async function loadProbeBootstrapTest(
    kinds: readonly ExtensionVcsMutationRequest["kind"][],
    overrides: (
      record: (event: string) => void,
    ) => Partial<ExtensionVcsMutationCapability> = () => ({}),
  ) {
    const cwd = mkdtempSync(join(tmpdir(), "hunk-probe-apply-bootstrap-"));
    const configHome = mkdtempSync(join(tmpdir(), "hunk-probe-apply-config-"));
    mkdirSync(join(configHome, "hunk"), { recursive: true });
    writeFileSync(join(configHome, "hunk", "config.toml"), "history_auto_refresh = true\n");
    let probe: { held: Promise<void>; release: () => void; settled: boolean } | undefined;
    const events: string[] = [];
    const record = (event: string) =>
      events.push(`${event} probe-settled=${probe ? probe.settled : "none"}`);
    const capability: ExtensionVcsMutationCapability = {
      // Descriptions are what turn on native read admission, as the bundled JJ provider does.
      descriptions: {
        read: async () => {
          throw new Error("This action reads no description.");
        },
        settle: async (readId) => ({ kind: "settled", readId, proof: { kind: "not-started" } }),
        dispose: () => undefined,
      },
      availability: async () => {
        record("availability");
        return { kind: "supported", kinds: [...kinds], providerVersion: "test" };
      },
      prepare: async (request) => {
        record("prepare");
        return { kind: "ready", prepared: preparedFor(request) };
      },
      apply: async (handleId) => {
        record(`apply ${handleId}`);
        return ranResult();
      },
      dispose: () => undefined,
      ...overrides(record),
    };
    const adapter: VcsAdapter = {
      id: "test",
      name: "Test provider",
      detect: () => ({ id: "test", repoRoot: cwd }),
      operations: {},
      mutations: capability,
      history: {
        async open() {
          return { read: async () => ({ commits: [], done: true }), close: async () => {} };
        },
        async planReview(commit) {
          return { kind: "revision-show", revisionId: commit.revisionId };
        },
        // The JJ provider's signature is a full `jj log` of the revset; under load it takes a while.
        async watchSignature() {
          const current = probe;
          if (current && !current.settled) {
            await current.held;
            current.settled = true;
          }
          return "unchanged";
        },
        watchPlan: () => ({ coverage: "poll-only", targets: [] }),
      },
    };
    const bootstrap = await loadHistoryBootstrap({
      input,
      interactive: true,
      cwd,
      env: { ...process.env, XDG_CONFIG_HOME: configHome },
      baseVcsCatalog: {
        adapters: [adapter],
        defaultAdapterId: "test",
        reservedIds: new Set(["test"]),
      },
    });
    return {
      bootstrap,
      events,
      /** Start the auto-refresh signature check, held in flight until `releaseProbe`. */
      holdProbe() {
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        probe = { held, release, settled: false };
        return bootstrap.historyWatchSignature!();
      },
      releaseProbe: () => probe?.release(),
      /** Run `start` while a held probe is in flight, release it shortly after, and await both. */
      async duringProbe<T>(start: () => Promise<T>) {
        const checking = this.holdProbe();
        const started = start();
        setTimeout(() => this.releaseProbe(), 20);
        const result = await started;
        await checking;
        return result;
      },
      async dispose() {
        probe?.release();
        await bootstrap.close();
        await bootstrap.extensionSession.shutdown();
        rmSync(cwd, { recursive: true, force: true });
        rmSync(configHome, { recursive: true, force: true });
      },
    };
  }

  for (const kind of ["rebase", "squash", "abandon"] as const)
    test(`an auto-refresh signature probe in flight when Enter lands does not refuse the ${kind}`, async () => {
      const f = await loadProbeBootstrapTest([kind]);
      try {
        expect((await f.bootstrap.mutations!.prepare(requests[kind])).kind).toBe("ready");
        // Before HK-117 Apply threw "Another history change is still running in this Hunk." and
        // nothing ran, although the only pending work was this Hunk's own read-only probe.
        const result = await f.duringProbe(() =>
          f.bootstrap.mutations!.apply(kind, new AbortController().signal),
        );
        expect(result).toMatchObject({ kind: "ran" });
        expect(f.events.filter((event) => event.startsWith("apply"))).toEqual([
          `apply ${kind} probe-settled=true`,
        ]);
      } finally {
        await f.dispose();
      }
    });

  test("opening and previewing an action during a probe start once the probe settles", async () => {
    const f = await loadProbeBootstrapTest(["rebase"]);
    try {
      const [available, prepared] = await f.duringProbe(() =>
        Promise.all([
          f.bootstrap.mutations!.availability(),
          f.bootstrap.mutations!.prepare(requests.rebase),
        ]),
      );
      expect(available).toMatchObject({ kind: "supported" });
      expect(prepared).toMatchObject({ kind: "ready" });
      expect(f.events).toEqual(["availability probe-settled=true", "prepare probe-settled=true"]);
    } finally {
      await f.dispose();
    }
  });

  /** A provider reader that returns one exact observation of the source description. */
  const descriptionReader = (
    record: (event: string) => void,
  ): NonNullable<ExtensionVcsMutationCapability["descriptions"]> => ({
    read: async (revision, { readId }) => {
      record("read description");
      return {
        kind: "read",
        observation: {
          observationId: "original",
          providerVersion: "test",
          profileId: "test",
          operationId: "before",
          revision: {
            revisionId: revision.revisionId,
            logicalId: revision.logicalId,
            parents: [],
            description: DESCRIPTION,
            isEmpty: false,
            hasConflict: false,
            isDivergent: false,
            isWorkingCopy: false,
            isImmutable: false,
            isRoot: false,
            bookmarks: [],
          },
        },
        completion: {
          readId,
          commandStarted: true,
          wasInterrupted: false,
          settlement: {
            kind: "settled",
            readId,
            proof: {
              kind: "closed",
              children: "closed",
              streams: "collected",
              tasks: "joined",
              callbacks: "revoked",
            },
          },
        },
      };
    },
    settle: async (readId) => ({ kind: "settled", readId, proof: { kind: "not-started" } }),
    dispose: () => undefined,
  });

  test("Describe inline reads, prepares and saves during probes once each probe settles", async () => {
    const f = await loadProbeBootstrapTest(["describe"], (record) => ({
      descriptions: descriptionReader(record),
    }));
    try {
      const mutations = f.bootstrap.mutations!;
      const read = await f.duringProbe(() => mutations.descriptions!.read(source));
      // Before HK-117 this read failed with "Another history read or change is still settling."
      expect(read).toMatchObject({ kind: "read" });
      const request: ExtensionVcsMutationRequest = {
        kind: "describe",
        source,
        originalObservationId: "original",
        description: "Saved during a probe\n",
      };
      expect(await f.duringProbe(() => mutations.prepare(request))).toMatchObject({
        kind: "ready",
      });
      expect(
        await f.duringProbe(() => mutations.apply("describe", new AbortController().signal)),
      ).toMatchObject({ kind: "ran" });
      expect(f.events).toEqual([
        "read description probe-settled=true",
        "prepare probe-settled=true",
        "apply describe probe-settled=true",
      ]);
    } finally {
      await f.dispose();
    }
  });

  unixTest(
    "Describe in the editor reads, prepares and hands over during probes once each probe settles",
    async () => {
      const f = await loadProbeBootstrapTest(["describe-editor", "undo"], (record) => ({
        descriptions: descriptionReader(record),
        apply: async (handleId, execution, context) => {
          record(`apply ${handleId}`);
          const process = await execution.run({
            executable: "jj",
            args: ["describe", "--editor"],
            cwd: context.cwd,
            terminal: "handed-over",
          });
          return { ...ranResult(), process } as ExtensionVcsMutationResult;
        },
      }));
      try {
        const mutations = f.bootstrap.mutations!;
        const read = await f.duringProbe(() => mutations.descriptions!.read(source));
        expect(read).toMatchObject({ kind: "read" });
        const request: ExtensionVcsMutationRequest = {
          kind: "describe-editor",
          source,
          originalObservationId: "original",
        };
        expect(await f.duringProbe(() => mutations.prepare(request))).toMatchObject({
          kind: "ready",
        });
        const handedOver: string[] = [];
        const result = await f.duringProbe(() =>
          mutations.apply("describe-editor", new AbortController().signal, async (invocation) => {
            handedOver.push(invocation.args.join(" "));
            return {
              started: true,
              exitCode: 0,
              signal: null,
              wasInterrupted: false,
              terminal: "handed-over",
              terminalRestored: true,
              text: "",
            };
          }),
        );
        expect(result).toMatchObject({ kind: "ran", process: { started: true } });
        expect(handedOver).toEqual(["describe --editor"]);
        expect(f.events).toEqual([
          "read description probe-settled=true",
          "prepare probe-settled=true",
          "apply describe-editor probe-settled=true",
        ]);
      } finally {
        await f.dispose();
      }
    },
  );
});

/** Commit one change to each file named, using an identity independent of the machine's config. */
function commitTestFiles(repo: string, subject: string, paths: readonly string[]) {
  const identity = [
    "user.name=Test",
    "user.email=test@example.com",
    "commit.gpgsign=false",
  ].flatMap((setting) => ["-c", setting]);

  for (const path of paths) writeFileSync(join(repo, path), `${subject}\n`);
  for (const args of [
    ["add", "."],
    ["commit", "--quiet", "-m", subject],
  ]) {
    const result = Bun.spawnSync(["git", ...identity, ...args], {
      cwd: repo,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }
}

describe("history pathspecs", () => {
  for (const [vcs, folder] of [
    ["git", "nested/[id]"],
    ["jj", "nested/[id]"],
    ["jj", "nested/(g)"],
    ["jj", "a&b"],
    ["jj", "my dir"],
    // A name with a backslash in it, where that isn't the separator.
    ...(process.platform === "win32" ? [] : ([["git", "back\\slash"]] as const)),
  ] as const) {
    test.skipIf(vcs === "jj" && !Bun.which("jj"))(
      `${vcs} keeps the literal launch folder ${folder}`,
      async () => {
        const repo = mkdtempSync(join(tmpdir(), "hunk-literal-path-"));
        const configHome = mkdtempSync(join(tmpdir(), "hunk-history-config-"));
        try {
          Bun.spawnSync(["git", "init", "--quiet"], { cwd: repo });
          mkdirSync(join(repo, folder), { recursive: true });
          mkdirSync(join(repo, "nested", "i"), { recursive: true });
          commitTestFiles(repo, "literal", [join(folder, "a.txt")]);
          commitTestFiles(repo, "other", [join("nested", "i", "a.txt")]);
          if (vcs === "jj") {
            const result = Bun.spawnSync(["jj", "git", "init", "--colocate"], { cwd: repo });
            if (result.exitCode !== 0) throw new Error(result.stderr.toString());
          }

          const bootstrap = await loadHistoryBootstrap({
            input: { ...input, vcs, pathspecs: ["a.txt"] },
            cwd: join(repo, folder),
            env: { ...process.env, XDG_CONFIG_HOME: configHome },
            baseVcsCatalog: getBundledVcsCatalog(),
          });
          try {
            if (folder === "my dir")
              expect(bootstrap.source.expression).toContain('files("a.txt")');
            const page = await bootstrap.source.read({ limit: 10 });
            expect(page.commits.map((commit) => commit.subject)).toEqual(["literal"]);
          } finally {
            await bootstrap.close();
            await bootstrap.extensionSession.shutdown();
          }
        } finally {
          rmSync(repo, { recursive: true, force: true });
          rmSync(configHome, { recursive: true, force: true });
        }
      },
    );
  }

  for (const [pathspec, changed] of [
    ["a.txt", "nested/a.txt"],
    ["../root.txt", "root.txt"],
    ["*.txt", "nested/a.txt"],
  ] as const) {
    test(`watches Git history from a subdirectory for ${pathspec}`, async () => {
      const repo = mkdtempSync(join(tmpdir(), "hunk-history-watch-"));
      const configHome = mkdtempSync(join(tmpdir(), "hunk-history-config-"));
      try {
        Bun.spawnSync(["git", "init", "--quiet"], { cwd: repo });
        mkdirSync(join(repo, "nested"));
        commitTestFiles(repo, "first", ["root.txt", "nested/a.txt"]);
        const bootstrap = await loadHistoryBootstrap({
          input: { ...input, vcs: "git", pathspecs: [pathspec] },
          cwd: join(repo, "nested"),
          env: { ...process.env, XDG_CONFIG_HOME: configHome },
          baseVcsCatalog: getBundledVcsCatalog(),
        });
        try {
          const before = await bootstrap.historyWatchSignature!();
          commitTestFiles(repo, "second", [changed]);
          const after = await bootstrap.historyWatchSignature!();
          expect(after).not.toEqual(before);
          if (pathspec === "*.txt") {
            // Move the HEAD decoration off the last matching commit before comparing.
            commitTestFiles(repo, "move head", ["other.md"]);
            const withoutHead = await bootstrap.historyWatchSignature!();
            commitTestFiles(repo, "outside", ["root.txt"]);
            expect(await bootstrap.historyWatchSignature!()).toEqual(withoutHead);
          }
        } finally {
          await bootstrap.close();
          await bootstrap.extensionSession.shutdown();
        }
      } finally {
        rmSync(repo, { recursive: true, force: true });
        rmSync(configHome, { recursive: true, force: true });
      }
    });
  }

  test("resolves a relative pathspec against the launch directory, as `git log` does", async () => {
    const repo = mkdtempSync(join(tmpdir(), "hunk-history-pathspec-"));
    const configHome = mkdtempSync(join(tmpdir(), "hunk-history-config-"));

    try {
      Bun.spawnSync(["git", "init", "--quiet"], { cwd: repo });
      mkdirSync(join(repo, "nested"));
      commitTestFiles(repo, "both", ["README.md", "nested/README.md"]);
      commitTestFiles(repo, "nested only", ["nested/README.md"]);
      commitTestFiles(repo, "root only", ["README.md"]);

      const bootstrap = await loadHistoryBootstrap({
        input: { ...input, vcs: "git", pathspecs: ["README.md"] },
        cwd: join(repo, "nested"),
        env: { ...process.env, XDG_CONFIG_HOME: configHome },
        baseVcsCatalog: getBundledVcsCatalog(),
      });
      const page = await bootstrap.source.read({ limit: 10 });
      rmSync(join(repo, "nested"), { recursive: true, force: true });
      const reopened = await bootstrap.reopenSource();
      expect((await reopened.read({ limit: 10 })).commits.map((commit) => commit.subject)).toEqual([
        "nested only",
        "both",
      ]);
      await bootstrap.close();
      await bootstrap.extensionSession.shutdown();

      expect(page.commits.map((commit) => commit.subject)).toEqual(["nested only", "both"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(configHome, { recursive: true, force: true });
    }
  });
});

describe("history launch directory", () => {
  test("reads a branch that shares its name with a local file, and outlives that directory", async () => {
    const repo = mkdtempSync(join(tmpdir(), "hunk-history-directory-"));
    const configHome = mkdtempSync(join(tmpdir(), "hunk-history-config-"));

    try {
      Bun.spawnSync(["git", "init", "--quiet"], { cwd: repo });
      mkdirSync(join(repo, "nested"));
      commitTestFiles(repo, "first", ["topic", "nested/topic"]);
      Bun.spawnSync(["git", "branch", "topic"], { cwd: repo });

      const bootstrap = await loadHistoryBootstrap({
        input: { ...input, vcs: "git", revision: "topic" },
        cwd: join(repo, "nested"),
        env: { ...process.env, XDG_CONFIG_HOME: configHome },
        baseVcsCatalog: getBundledVcsCatalog(),
      });
      rmSync(join(repo, "nested"), { recursive: true, force: true });
      const source = await bootstrap.reopenSource();
      const page = await source.read({ limit: 10 });
      await bootstrap.close();
      await bootstrap.extensionSession.shutdown();

      expect(page.commits.map((commit) => commit.subject)).toEqual(["first"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(configHome, { recursive: true, force: true });
    }
  });
});

/** Exercise cursor lifetime through both public bootstrap workflows, without a terminal. */
async function createTestCursorBootstrap(origin: "history" | "status") {
  const cwd = mkdtempSync(join(tmpdir(), "hunk-cursor-lifetime-"));
  const configHome = mkdtempSync(join(tmpdir(), "hunk-cursor-config-"));
  const counts: number[] = [];
  let open: (() => Promise<VcsHistorySource>) | undefined;
  let close: ((index: number) => Promise<void>) | undefined;

  /** Return a cursor whose disposal can be held independently from provider opening. */
  const createTestSource = (): VcsHistorySource => {
    const index = counts.length;
    counts.push(0);
    return {
      async read() {
        return { commits: [], done: true };
      },
      async close() {
        counts[index]!++;
        await close?.(index);
      },
    };
  };
  const adapter: VcsAdapter = {
    id: "test",
    name: "Test",
    detect: () => ({ id: "test", repoRoot: cwd }),
    operations: {},
    history: {
      open: () => (open ? open() : Promise.resolve(createTestSource())),
      async planReview(commit) {
        return { kind: "revision-show", revisionId: commit.revisionId };
      },
    },
    status: {
      async read() {
        return createTestStatusSnapshot(cwd);
      },
      async readSiblings() {
        return { worktrees: [], truncated: false };
      },
      async planReview() {
        return { cwd, input: { kind: "vcs", staged: false, options: {} } };
      },
    },
  };
  const baseVcsCatalog: VcsCatalog = {
    adapters: [adapter],
    defaultAdapterId: "test",
    reservedIds: new Set(["test"]),
  };
  const common = { cwd, env: { ...process.env, XDG_CONFIG_HOME: configHome }, baseVcsCatalog };
  const status =
    origin === "status"
      ? await loadStatusBootstrap({
          ...common,
          input: {
            kind: "status",
            static: false,
            json: false,
            color: "never",
            options: { vcs: "test", extensions: false },
          },
        })
      : undefined;
  const bootstrap = status
    ? await status.openHistory(cwd)
    : await loadHistoryBootstrap({ ...common, input });
  return {
    bootstrap,
    counts,
    createTestSource,
    holdOpen(next: () => Promise<VcsHistorySource>) {
      open = next;
    },
    holdClose(next: (index: number) => Promise<void>) {
      close = next;
    },
    async cleanup() {
      await bootstrap.close();
      await status?.close();
      await bootstrap.extensionSession.shutdown();
      rmSync(cwd, { recursive: true, force: true });
      rmSync(configHome, { recursive: true, force: true });
    },
  };
}

for (const origin of ["history", "status"] as const) {
  test(`${origin} close drains a late cursor open and repeated close shares its settlement`, async () => {
    const fixture = await createTestCursorBootstrap(origin);
    let finishOpen!: (source: VcsHistorySource) => void;
    fixture.holdOpen(
      () =>
        new Promise((resolve) => {
          finishOpen = resolve;
        }),
    );
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(fixture.bootstrap.reopenSource(cancelled.signal)).rejects.toThrow();
    expect(fixture.counts).toEqual([0]);
    const refresh = fixture.bootstrap.reopenSource();
    void refresh.catch(() => undefined);
    let released = false;
    let closed = false;
    const closing = fixture.bootstrap.close().then(() => {
      closed = true;
    });
    let repeatClosed = false;
    const repeat = fixture.bootstrap.close().then(() => {
      repeatClosed = true;
    });
    try {
      await Bun.sleep(0);
      expect(closed).toBe(false);
      expect(repeatClosed).toBe(false);
      expect(fixture.counts).toEqual([1]);
      finishOpen(fixture.createTestSource());
      released = true;
      await expect(refresh).rejects.toThrow("closed");
      await Promise.all([closing, repeat]);
      expect(fixture.counts).toEqual([1, 1]);
      await expect(fixture.bootstrap.reopenSource()).rejects.toThrow("closed");
    } finally {
      if (!released) finishOpen?.(fixture.createTestSource());
      await fixture.cleanup();
    }
  });

  test(`${origin} close drains previous cursor cleanup after replacement adoption`, async () => {
    const fixture = await createTestCursorBootstrap(origin);
    let finishClose!: () => void;
    fixture.holdClose((index) =>
      index === 0
        ? new Promise((resolve) => {
            finishClose = resolve;
          })
        : Promise.resolve(),
    );
    const refresh = fixture.bootstrap
      .reopenSource()
      .then((source) => fixture.bootstrap.acceptSource(source));
    try {
      await Bun.sleep(0);
      expect(fixture.counts).toEqual([1, 0]);
      let closed = false;
      const closing = fixture.bootstrap.close().then(() => {
        closed = true;
      });
      await Bun.sleep(0);
      expect(fixture.counts).toEqual([1, 1]);
      expect(closed).toBe(false);
      finishClose();
      await Promise.all([refresh, closing]);
      expect(closed).toBe(true);
      expect(fixture.counts).toEqual([1, 1]);
    } finally {
      finishClose?.();
      await fixture.cleanup();
    }
  });
}
