import { describe, expect, mock, test } from "bun:test";
import { join, resolve } from "node:path";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { retireExtensionLoadResult } from "../extensions/events";
import { createEmptyExtensionLoadResult } from "../extensions/types";
import { persistedViewPreferencesFromOptions } from "../core/run/config";
import { prepareEmbeddedHistoryReview } from "./historyReview";

const viewPreferences = persistedViewPreferencesFromOptions({});

/** Provide only the provider-neutral fields embedded review startup consumes. */
function createTestRequest() {
  const extensionSession = createEmptyExtensionLoadResult(resolve("invocation"));
  return {
    action: { kind: "revision-show", revisionId: "--opaque:id" } as const,
    watch: false,
    startupCwd: resolve("invocation"),
    providerId: "opaque-vcs",
    extensionPaths: ["extensions/provider.ts"],
    extensionsEnabled: true,
    extensionSession,
  };
}

describe("embedded history review bootstrap", () => {
  test("preserves opaque actions, invocation-relative extensions, cwd, theme, and signal", async () => {
    const abort = new AbortController();
    let captured: { argv: string[]; deps: Record<string, unknown> } | undefined;
    const request = createTestRequest();
    const result = await prepareEmbeddedHistoryReview(
      { ...request, themeId: "github-dark", themeMode: "dark" },
      {
        signal: abort.signal,
        env: {},
        prepareStartupPlanImpl: (async (argv: string[], deps: Record<string, unknown>) => {
          captured = { argv, deps };
          return {
            kind: "app",
            bootstrap: { extensions: { ...request.extensionSession } },
            cliInput: {},
            controllingTerminal: null,
            initialization: { theme: { customThemes: [] }, viewPreferences },
          };
        }) as never,
      },
    );

    expect(result.bootstrap).toBeDefined();
    expect(result.initialization).toEqual({ theme: { customThemes: [] }, viewPreferences });
    expect(captured?.argv).toContain(resolve("invocation", "extensions/provider.ts"));
    expect(captured?.deps).toMatchObject({
      cwd: resolve("invocation"),
      terminalThemeMode: "dark",
      signal: abort.signal,
    });
    expect(captured?.deps.borrowedExtensionLoad).toBe(request.extensionSession);
    expect(result.borrowsExtensions).toBe(true);
    expect(captured?.argv.join(" ")).not.toContain("--opaque:id");
  });

  test("does not retire an aliased borrowed registry when cancellation wins after startup", async () => {
    const abort = new AbortController();
    const request = createTestRequest();
    const close = mock(() => undefined);

    await expect(
      prepareEmbeddedHistoryReview(request, {
        signal: abort.signal,
        prepareStartupPlanImpl: (async () => {
          abort.abort();
          return {
            kind: "app",
            bootstrap: { extensions: { ...request.extensionSession } },
            cliInput: {},
            controllingTerminal: { close },
            initialization: { theme: { customThemes: [] }, viewPreferences },
          };
        }) as never,
      }),
    ).rejects.toThrow();

    expect(close).toHaveBeenCalledTimes(1);
    expect(request.extensionSession.registry.retirementPromise).toBeUndefined();
  });

  test("refuses an already-cancelled bootstrap before startup", async () => {
    const abort = new AbortController();
    abort.abort();
    let called = false;
    await expect(
      prepareEmbeddedHistoryReview(
        { ...createTestRequest(), action: { kind: "revision-show", revisionId: "opaque" } },
        {
          signal: abort.signal,
          prepareStartupPlanImpl: (async () => {
            called = true;
            return { kind: "help", text: "unexpected" };
          }) as never,
        },
      ),
    ).rejects.toThrow();
    expect(called).toBe(false);
  });
});

for (const kind of ["revision-show", "revision-range"] as const) {
  test(`embedded ${kind} reads the selected checkout instead of the process launch folder`, async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "hunk-embedded-cwd-")));
    const repo = join(root, "alpha");
    mkdirSync(repo);
    /** Run Git only in the independently identifiable target checkout. */
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
      if (result.exitCode) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    let result: Awaited<ReturnType<typeof prepareEmbeddedHistoryReview>> | undefined;
    try {
      git("init");
      writeFileSync(join(repo, "alpha.txt"), "alpha first content\n");
      git("add", ".");
      git(
        "-c",
        "user.name=Embedded Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "alpha first",
      );
      const first = git("rev-parse", "HEAD");
      writeFileSync(join(repo, "alpha.txt"), "alpha selected content\n");
      git("add", ".");
      git(
        "-c",
        "user.name=Embedded Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "alpha selected",
      );
      const second = git("rev-parse", "HEAD");
      result = await prepareEmbeddedHistoryReview(
        {
          action:
            kind === "revision-show"
              ? { kind, revisionId: second }
              : { kind, fromRevisionId: first, toRevisionId: second },
          watch: false,
          startupCwd: repo,
          providerId: "git",
          extensionsEnabled: false,
          extensionPaths: [],
          themeMode: "dark",
        },
        { env: { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config") } },
      );
      expect(result.bootstrap.reloadContext.cwd).toBe(repo);
      // Git writes a Windows path with forward slashes.
      expect(resolve(result.bootstrap.reloadContext.repoRoot!)).toBe(repo);
      expect(result.bootstrap.changeset.files.map((file) => file.path)).toEqual(["alpha.txt"]);
      expect(JSON.stringify(result.bootstrap.changeset)).toContain("alpha selected content");
    } finally {
      if (result) await retireExtensionLoadResult(result.bootstrap.extensions);
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("a live handoff decides watching itself, whatever the `watch` config key says", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-history-live-")));
  const repo = join(root, "repo");
  mkdirSync(join(root, "config", "hunk"), { recursive: true });
  const git = (...args: string[]) =>
    Bun.spawnSync(
      ["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      { cwd: repo, stdin: "ignore" },
    ).stdout.toString();
  try {
    mkdirSync(repo);
    git("init");
    writeFileSync(join(repo, "alpha.txt"), "alpha\n");
    git("add", ".");
    git("commit", "-m", "alpha");
    for (const configured of [true, false]) {
      writeFileSync(join(root, "config", "hunk", "config.toml"), `watch = ${configured}\n`);
      for (const watch of [true, false]) {
        const review = await prepareEmbeddedHistoryReview(
          {
            action: { kind: "revision-show", revisionId: "HEAD" },
            watch,
            startupCwd: repo,
            providerId: "git",
            extensionsEnabled: false,
            extensionPaths: [],
            themeMode: "dark",
          },
          { env: { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config") } },
        );
        expect(review.bootstrap.input.options.watch, `${configured} ${watch}`).toBe(watch);
        await retireExtensionLoadResult(review.bootstrap.extensions);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
