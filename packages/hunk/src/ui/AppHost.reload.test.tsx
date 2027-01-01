import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { createTestHostClient } from "../../../../test/helpers/session-host-client";
import { removeTestDirectory } from "../../../../test/helpers/filesystem";
import type { HunkSessionServerMessage } from "../session/types";
import { ThemeController } from "./theme/controller";
import type { CommonOptions } from "../core/run/commandInputs";

const { getBundledVcsCatalog } = await import("../app/vcsCatalog");
const { loadAppBootstrap } = await import("../core/changeset/loaders");
const { loadStatusBootstrap } = await import("../app/statusBootstrap");
const { TestAppHost: AppHost } = await import("../../../../test/helpers/app-host");

/**
 * Return the backgrounds painted behind `marked` and behind the rest of its rendered line.
 *
 * An attention mark is only visible as a background the surrounding code does not share, so
 * comparing the two is how a test sees the mark that character frames cannot show.
 */
function markedLineBackgrounds(
  frame: ReturnType<Awaited<ReturnType<typeof testRender>>["captureSpans"]>,
  lineText: string,
  marked: string,
) {
  const line = frame.lines.find((candidate) =>
    candidate.spans
      .map((span) => span.text)
      .join("")
      .includes(lineText),
  );
  const spans = line?.spans ?? [];
  const renderedText = spans.map((span) => span.text).join("");
  const markStart = renderedText.indexOf(marked, renderedText.indexOf(lineText));
  const markEnd = markStart + marked.length;

  const markedBackgrounds = new Set<string>();
  const unmarkedBackgrounds = new Set<string>();
  let offset = 0;
  for (const span of spans) {
    const spanEnd = offset + span.text.length;
    const overlapsMark = markStart >= 0 && offset < markEnd && spanEnd > markStart;
    (overlapsMark ? markedBackgrounds : unmarkedBackgrounds).add(JSON.stringify(span.bg ?? null));
    offset = spanEnd;
  }

  return { markedBackgrounds, unmarkedBackgrounds };
}

async function flush(setup: Awaited<ReturnType<typeof testRender>>) {
  await act(async () => {
    await setup.renderOnce();
    await Bun.sleep(0);
    await setup.renderOnce();
  });
}

/** Settle renders long enough for the async syntax-highlight cache to populate.
 *  Without this, the plain-text fallback path masks the stale-cache bug. */
async function settleHighlights(setup: Awaited<ReturnType<typeof testRender>>) {
  for (let i = 0; i < 15; i++) {
    await flush(setup);
    await Bun.sleep(50);
  }
}

/** Create one repository whose config and diff can be reloaded by AppHost. */
function createReloadThemeRepository() {
  const dir = mkdtempSync(join(tmpdir(), "hunk-reload-themes-"));
  const configDir = join(dir, ".hunk");
  const configPath = join(configDir, "config.toml");
  const file = join(dir, "test.txt");
  mkdirSync(configDir);
  writeFileSync(configPath, "");
  writeFileSync(file, "original line\n");
  execSync("git init && git config user.email test@test && git config user.name test", {
    cwd: dir,
    stdio: "ignore",
  });
  execSync("git add . && git commit -m init", { cwd: dir, stdio: "ignore" });
  writeFileSync(file, "changed line\n");
  return { configPath, dir };
}

describe("reload theme catalog", () => {
  test("adopts reloaded custom themes without replacing the committed theme", async () => {
    const { configPath, dir } = createReloadThemeRepository();

    const bootstrap = await loadAppBootstrap(
      { kind: "vcs", staged: false, options: { mode: "unified", excludeUntracked: true } },
      { cwd: dir, vcsCatalog: getBundledVcsCatalog() },
    );
    const themeController = new ThemeController({
      initialTheme: "dracula",
      customThemes: [{ id: "original", accent: "#112233" }],
    });
    const setup = await testRender(
      <AppHost bootstrap={bootstrap} themeController={themeController} />,
      { width: 120, height: 20 },
    );

    try {
      await flush(setup);
      writeFileSync(configPath, '[themes.reloaded]\naccent = "#abcdef"\n');
      await act(async () => setup.mockInput.typeText("r"));

      for (let attempt = 0; attempt < 30; attempt++) {
        await flush(setup);
        if (themeController.getSnapshot().customThemes.some((theme) => theme.id === "reloaded")) {
          break;
        }
        await Bun.sleep(50);
      }

      expect(themeController.getSnapshot()).toMatchObject({
        themeId: "dracula",
        customThemes: [{ id: "reloaded", accent: "#abcdef" }],
      });
    } finally {
      await act(async () => setup.renderer.destroy());
      await removeTestDirectory(dir);
    }
  });

  test("keeps the current custom themes when reload publication fails", async () => {
    const { configPath, dir } = createReloadThemeRepository();
    const bootstrap = await loadAppBootstrap(
      { kind: "vcs", staged: false, options: { mode: "unified", excludeUntracked: true } },
      { cwd: dir, vcsCatalog: getBundledVcsCatalog() },
    );
    const themeController = new ThemeController({
      initialTheme: "dracula",
      customThemes: [{ id: "original", accent: "#112233" }],
    });
    const publicationError = new Error("publication failed");
    const { dispatchCommand, hostClient } = createTestHostClient({
      replaceSessionError: publicationError,
    });
    const setup = await testRender(
      <AppHost bootstrap={bootstrap} hostClient={hostClient} themeController={themeController} />,
      { width: 120, height: 20 },
    );

    try {
      await flush(setup);
      writeFileSync(configPath, '[themes.reloaded]\naccent = "#abcdef"\n');

      await expect(
        dispatchCommand({
          type: "command",
          requestId: "reload-theme-publication-failure",
          command: "reload_session",
          input: {
            sessionId: "session-1",
            nextInput: {
              kind: "vcs",
              staged: false,
              options: { mode: "unified", excludeUntracked: true },
            },
          },
        }),
      ).rejects.toThrow(publicationError.message);

      expect(themeController.getSnapshot()).toMatchObject({
        themeId: "dracula",
        customThemes: [{ id: "original", accent: "#112233" }],
      });
    } finally {
      await act(async () => setup.renderer.destroy());
      await removeTestDirectory(dir);
    }
  });
});

/** Create one refreshable review whose repository config names its theme. */
async function loadConfiguredThemeReview(themeConfig: string) {
  const { configPath, dir } = createReloadThemeRepository();
  writeFileSync(configPath, themeConfig);
  const bootstrap = await loadAppBootstrap(
    { kind: "vcs", staged: false, options: { mode: "unified", excludeUntracked: true } },
    { cwd: dir, vcsCatalog: getBundledVcsCatalog() },
  );
  return { bootstrap, configPath, dir };
}

/** Open the theme selector, wait until one theme row is active, then close the selector. */
async function expectActiveSelectorTheme(
  setup: Awaited<ReturnType<typeof testRender>>,
  themeId: string,
) {
  const isActiveRow = (line: string) =>
    line.split(/\s+/).includes(themeId) && line.includes("active");
  await act(async () => setup.mockInput.typeText("t"));
  let frame = setup.captureCharFrame();
  for (let attempt = 0; attempt < 20 && !frame.split("\n").some(isActiveRow); attempt++) {
    await flush(setup);
    await Bun.sleep(30);
    frame = setup.captureCharFrame();
  }
  expect(frame.split("\n").some(isActiveRow)).toBe(true);
  await act(async () => setup.mockInput.pressEscape());
  // Wait for the selector to close so the key parser cannot join this escape with the next key.
  for (
    let attempt = 0;
    attempt < 20 && setup.captureCharFrame().includes("Theme selector");
    attempt++
  ) {
    await flush(setup);
    await Bun.sleep(30);
  }
  expect(setup.captureCharFrame()).not.toContain("Theme selector");
}

/** Reload through the `r` refresh key and wait until the next bootstrap has mounted. */
async function reloadWithRefreshKey(
  setup: Awaited<ReturnType<typeof testRender>>,
  readActiveBootstrap: () => object,
) {
  const previous = readActiveBootstrap();
  await act(async () => setup.mockInput.typeText("r"));
  for (let attempt = 0; attempt < 40 && readActiveBootstrap() === previous; attempt++) {
    await flush(setup);
    await Bun.sleep(50);
  }
  expect(readActiveBootstrap()).not.toBe(previous);
}

describe("reload configured theme", () => {
  test("a refresh with a changed configured theme switches the review and keeps the committed theme", async () => {
    const { bootstrap, configPath, dir } = await loadConfiguredThemeReview('theme = "nord"\n');
    bootstrap.initialTheme = "nord";
    bootstrap.configuredThemePreference = "nord";
    const themeController = new ThemeController({ initialTheme: "nord" });
    let activeBootstrap = bootstrap;
    const setup = await testRender(
      <AppHost
        bootstrap={bootstrap}
        onActiveBootstrapChange={(next) => {
          activeBootstrap = next;
        }}
        themeController={themeController}
      />,
      { width: 120, height: 20 },
    );

    try {
      await flush(setup);
      await expectActiveSelectorTheme(setup, "nord");
      writeFileSync(configPath, 'theme = "dracula"\n');
      await reloadWithRefreshKey(setup, () => activeBootstrap);

      expect(activeBootstrap.configuredThemePreference).toBe("dracula");
      await expectActiveSelectorTheme(setup, "dracula");
      expect(themeController.getSnapshot().themeId).toBe("nord");
    } finally {
      await act(async () => setup.renderer.destroy());
      await removeTestDirectory(dir);
    }
  });

  test("a picked theme keeps masking a changed configured theme across a refresh", async () => {
    const { bootstrap, configPath, dir } = await loadConfiguredThemeReview('theme = "nord"\n');
    bootstrap.initialTheme = "nord";
    bootstrap.configuredThemePreference = "nord";
    const themeController = new ThemeController({ initialTheme: "nord" });
    let activeBootstrap = bootstrap;
    const setup = await testRender(
      <AppHost
        bootstrap={bootstrap}
        onActiveBootstrapChange={(next) => {
          activeBootstrap = next;
        }}
        themeController={themeController}
      />,
      { width: 120, height: 20 },
    );

    try {
      await flush(setup);
      await act(async () => themeController.commitTheme("github-dark-dimmed"));
      await expectActiveSelectorTheme(setup, "github-dark-dimmed");
      writeFileSync(configPath, 'theme = "dracula"\n');
      await reloadWithRefreshKey(setup, () => activeBootstrap);

      expect(activeBootstrap.configuredThemePreference).toBe("dracula");
      await expectActiveSelectorTheme(setup, "github-dark-dimmed");
      expect(themeController.getSnapshot().themeId).toBe("github-dark-dimmed");
    } finally {
      await act(async () => setup.renderer.destroy());
      await removeTestDirectory(dir);
    }
  });

  test("an appearance change after a refresh still switches a configured light/dark pair", async () => {
    const pair = { light: "catppuccin-latte", dark: "nord" };
    const { bootstrap, dir } = await loadConfiguredThemeReview(
      'theme = { light = "catppuccin-latte", dark = "nord" }\n',
    );
    bootstrap.initialTheme = pair.light;
    bootstrap.initialThemeMode = "light";
    bootstrap.configuredThemePreference = pair;
    let emitSystemMode: (mode: "light" | "dark") => void = () => undefined;
    let activeBootstrap = bootstrap;
    const setup = await testRender(
      <AppHost
        bootstrap={bootstrap}
        onActiveBootstrapChange={(next) => {
          activeBootstrap = next;
        }}
        systemAppearanceResolver={() => "light"}
        systemAppearanceSubscriber={(onMode) => {
          emitSystemMode = onMode;
          return { dispose: () => undefined };
        }}
      />,
      { width: 120, height: 20 },
    );

    try {
      await flush(setup);
      await expectActiveSelectorTheme(setup, pair.light);
      await reloadWithRefreshKey(setup, () => activeBootstrap);

      expect(activeBootstrap.configuredThemePreference).toEqual(pair);
      await act(async () => emitSystemMode("dark"));
      await flush(setup);
      await expectActiveSelectorTheme(setup, pair.dark);
    } finally {
      await act(async () => setup.renderer.destroy());
      await removeTestDirectory(dir);
    }
  });

  test("a refresh with no configured theme lets a theme configured later apply", async () => {
    const { bootstrap, configPath, dir } = await loadConfiguredThemeReview("");
    // Config resolution records its built-in default when no layer names a theme.
    bootstrap.configuredThemePreference = "github-dark-default";
    let activeBootstrap = bootstrap;
    const setup = await testRender(
      <AppHost
        bootstrap={bootstrap}
        onActiveBootstrapChange={(next) => {
          activeBootstrap = next;
        }}
      />,
      { width: 120, height: 20 },
    );

    try {
      await flush(setup);
      // The second refresh starts from a bootstrap that config resolution built with no theme.
      await reloadWithRefreshKey(setup, () => activeBootstrap);
      await reloadWithRefreshKey(setup, () => activeBootstrap);
      writeFileSync(configPath, 'theme = "dracula"\n');
      await reloadWithRefreshKey(setup, () => activeBootstrap);

      expect(activeBootstrap.configuredThemePreference).toBe("dracula");
      await expectActiveSelectorTheme(setup, "dracula");
    } finally {
      await act(async () => setup.renderer.destroy());
      await removeTestDirectory(dir);
    }
  });
});

describe("status-owned reload configuration", () => {
  test("bare broker and manual reloads keep launch authority, effective overrides and live preferences", async () => {
    const { configPath, dir } = createReloadThemeRepository();
    const configHome = mkdtempSync(join(tmpdir(), "hunk-status-reload-config-"));
    const globalConfig = join(configHome, "hunk", "config.toml");
    mkdirSync(join(configHome, "hunk"));
    writeFileSync(
      globalConfig,
      'prompt_save_view_preferences = false\n\n[keybindings]\n"hunk.view.toggleLineNumbers" = "ctrl+n"\n',
    );
    writeFileSync(configPath, '[themes.launch-palette]\naccent = "#123456"\n');
    const sourceCwd = join(realpathSync(dir), "source");
    mkdirSync(sourceCwd);
    const status = await loadStatusBootstrap({
      input: {
        kind: "status",
        static: false,
        json: false,
        color: "always",
        options: {
          vcs: "git",
          extensions: false,
          experimental: true,
          mode: "unified",
          theme: "launch-palette",
          transparentBackground: true,
          excludeUntracked: true,
          tabWidth: 7,
          fileGap: 3,
        },
      },
      cwd: dir,
      env: { ...process.env, XDG_CONFIG_HOME: configHome },
      baseVcsCatalog: getBundledVcsCatalog(),
    });
    const bootstrap = await status.prepareReview(
      { kind: "vcs", staged: false, options: { excludeUntracked: false } },
      dir,
    );
    const published: (typeof bootstrap)[] = [];
    const clientOptions: { replaceSessionError?: Error } = {};
    const { dispatchCommand, hostClient } = createTestHostClient(clientOptions);
    const themeController = new ThemeController(status.initialization.theme);
    const setup = await testRender(
      <AppHost
        bootstrap={bootstrap}
        extensionSession={status.extensionSession}
        extensionOwnership="borrowed"
        retainLaunchConfig
        sessionCustomThemes={status.initialization.theme.customThemes}
        hostClient={hostClient}
        themeController={themeController}
        onActiveBootstrapChange={(active) => published.push(active as typeof bootstrap)}
      />,
      { width: 120, height: 20 },
    );
    /** Reload through the real broker bridge, optionally changing source cwd or effective options. */
    const reload = (options: CommonOptions = {}, sourcePath?: string) =>
      dispatchCommand({
        type: "command",
        requestId: `status-reload-${published.length}`,
        command: "reload_session",
        input: {
          sessionId: "session-1",
          nextInput: { kind: "vcs", staged: false, options },
          ...(sourcePath ? { sourcePath } : {}),
        },
      });
    try {
      await flush(setup);
      await act(async () => setup.mockInput.pressKey("n", { ctrl: true }));
      await flush(setup);
      // Neither changed user config nor the source repository can replace launch policy.
      writeFileSync(globalConfig, '[keybindings]\n"hunk.view.toggleLineNumbers" = false\n');
      writeFileSync(
        configPath,
        'tab_width = 2\ntransparent_background = false\nexclude_untracked = true\n\n[themes.foreign]\naccent = "#abcdef"\n',
      );
      await reload(
        { tabWidth: undefined, theme: undefined, transparentBackground: undefined },
        sourceCwd,
      );
      await flush(setup);
      const active = published.at(-1)!;
      expect(active.reloadContext.cwd).toBe(sourceCwd);
      expect(active.input.options).toMatchObject({
        experimental: true,
        transparentBackground: true,
        excludeUntracked: false,
        tabWidth: 7,
        fileGap: 3,
        lineNumbers: false,
        theme: "launch-palette",
      });
      expect(active.keybindings).toEqual(bootstrap.keybindings);
      expect(active.viewPreferencesConfigPath).toBe(bootstrap.viewPreferencesConfigPath);
      expect(themeController.getSnapshot().customThemes).toEqual(bootstrap.customThemes ?? []);
      expect(status.launchOptions.excludeUntracked).toBe(true);
      expect(setup.captureCharFrame()).toContain("changed line");
      await act(async () => setup.mockInput.pressKey("r"));
      for (let attempt = 0; attempt < 30 && published.at(-1) === active; attempt++) {
        await flush(setup);
        await Bun.sleep(10);
      }
      expect(published.at(-1)).not.toBe(active);
      expect(published.at(-1)!.input.options.excludeUntracked).toBe(false);
      await reload({ excludeUntracked: true, tabWidth: 5 });
      await flush(setup);
      await reload();
      await flush(setup);
      expect(published.at(-1)!.input.options).toMatchObject({
        excludeUntracked: true,
        tabWidth: 5,
        lineNumbers: false,
        transparentBackground: true,
        experimental: true,
      });
      // The retained launch keybinding still controls the mounted App after reload.
      await act(async () => setup.mockInput.pressKey("n", { ctrl: true }));
      await flush(setup);
      await reload();
      await flush(setup);
      expect(published.at(-1)!.initialShowLineNumbers).toBe(true);
      const committed = published.at(-1)!;
      clientOptions.replaceSessionError = new Error("routed publication rejected");
      await expect(reload({ tabWidth: 2, lineNumbers: true })).rejects.toThrow(
        "routed publication rejected",
      );
      await flush(setup);
      expect(published.at(-1)).toBe(committed);
      expect(themeController.getSnapshot().customThemes).toEqual(bootstrap.customThemes ?? []);
      clientOptions.replaceSessionError = undefined;
      await reload();
      await flush(setup);
      expect(published.at(-1)!.input.options.tabWidth).toBe(5);
    } finally {
      await act(async () => setup.renderer.destroy());
      await status.close();
      await status.extensionSession.shutdown();
      await removeTestDirectory(configHome);
      await removeTestDirectory(dir);
    }
  });
});

describe("reload watch runtime compatibility", () => {
  test("refuses a live reload that enables watch mode under an affected Bun runtime", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hunk-reload-watch-runtime-"));
    const file = join(dir, "test.txt");

    execSync("git init && git config user.email test@test && git config user.name test", {
      cwd: dir,
      stdio: "ignore",
    });
    writeFileSync(file, "original line\n");
    execSync("git add . && git commit -m init", { cwd: dir, stdio: "ignore" });
    writeFileSync(file, "original line\nfirst change\n");

    const bootstrap = await loadAppBootstrap(
      { kind: "vcs", staged: false, options: { mode: "unified", excludeUntracked: true } },
      { cwd: dir, vcsCatalog: getBundledVcsCatalog() },
    );
    const { dispatchCommand, hostClient } = createTestHostClient();
    const setup = await testRender(
      <AppHost bootstrap={bootstrap} hostClient={hostClient} bunVersion="1.3.10" />,
      { width: 120, height: 20 },
    );

    try {
      await flush(setup);

      await expect(
        dispatchCommand({
          type: "command",
          requestId: "reload-watch-runtime",
          command: "reload_session",
          input: {
            sessionId: "session-1",
            nextInput: {
              kind: "vcs",
              staged: false,
              options: { mode: "unified", excludeUntracked: true, watch: true },
            },
          },
        }),
      ).rejects.toThrow("can deadlock while closing filesystem watchers");

      await flush(setup);
      expect(setup.captureCharFrame()).toContain("first change");
    } finally {
      await act(async () => {
        setup.renderer.destroy();
      });
      await removeTestDirectory(dir);
    }
  });
});

describe("reload stale highlight cache", () => {
  test("r key picks up new file content for file-pair diffs", async () => {
    const dir = mkdtempSync(join(process.cwd(), ".hunk-reload-file-"));
    const left = join(dir, "before.ts");
    const right = join(dir, "after.ts");

    writeFileSync(left, "export const answer = 41;\n");
    writeFileSync(right, "export const answer = 42;\nexport const first = true;\n");

    const bootstrap = await loadAppBootstrap({
      kind: "diff",
      left,
      right,
      options: { mode: "unified" },
    });

    const setup = await testRender(<AppHost bootstrap={bootstrap} />, {
      width: 220,
      height: 20,
    });

    try {
      await settleHighlights(setup);

      let frame = setup.captureCharFrame();
      expect(frame).toContain("first");

      // Modify the right file while hunk is open
      writeFileSync(right, "export const answer = 42;\nexport const second = true;\n");

      await act(async () => {
        await setup.mockInput.typeText("r");
      });

      let refreshed = false;
      for (let attempt = 0; attempt < 30; attempt++) {
        await flush(setup);
        frame = setup.captureCharFrame();
        if (frame.includes("second") && !frame.includes("first")) {
          refreshed = true;
          break;
        }
        await Bun.sleep(50);
      }

      expect(refreshed).toBe(true);
    } finally {
      await act(async () => {
        setup.renderer.destroy();
      });
      await removeTestDirectory(dir);
    }
  });

  test("r key moves a saved note with its line when lines are inserted above it", async () => {
    const dir = mkdtempSync(join(process.cwd(), ".hunk-reload-note-"));
    const left = join(dir, "before.ts");
    const right = join(dir, "after.ts");
    const balance = "export function getBalance() { return 2; }\n";
    const interest = "export function applyInterest() { return 2; }\n";
    writeFileSync(left, "// accounts\n");
    writeFileSync(right, `// accounts\n${balance}${interest}`);

    const bootstrap = await loadAppBootstrap({
      kind: "diff",
      left,
      right,
      options: { mode: "unified" },
    });
    const setup = await testRender(<AppHost bootstrap={bootstrap} />, { width: 120, height: 40 });

    /** Return the frame row that first contains the text. */
    const rowOf = (text: string) =>
      setup
        .captureCharFrame()
        .split("\n")
        .findIndex((row) => row.includes(text));

    try {
      await flush(setup);
      for (let step = 0; step < 2; step += 1) {
        await act(async () => {
          setup.mockInput.pressArrow("down");
        });
        await flush(setup);
      }
      for (const keys of ["c", "explain interest"]) {
        await act(async () => {
          await setup.mockInput.typeText(keys);
        });
        await flush(setup);
      }
      await act(async () => {
        setup.mockInput.pressKey("s", { ctrl: true });
      });
      await flush(setup);
      expect(setup.captureCharFrame()).toMatch(/Your note.*R3/);
      expect(rowOf("Your note") - rowOf("applyInterest")).toBe(1);

      const inserted = Array.from({ length: 5 }, (_unused, index) => `// inserted ${index}\n`);
      writeFileSync(right, `// accounts\n${balance}${inserted.join("")}${interest}`);
      await act(async () => {
        await setup.mockInput.typeText("r");
      });
      for (let attempt = 0; attempt < 30 && rowOf("inserted 4") < 0; attempt++) {
        await flush(setup);
        await Bun.sleep(50);
      }

      expect(rowOf("inserted 4")).toBeGreaterThan(0);
      expect(setup.captureCharFrame()).toMatch(/Your note.*R8/);
      expect(rowOf("Your note") - rowOf("applyInterest")).toBe(1);
    } finally {
      await act(async () => {
        setup.renderer.destroy();
      });
      await removeTestDirectory(dir);
    }
  });

  test("r key picks up new file content for git working tree diffs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hunk-reload-git-"));
    const file = join(dir, "test.txt");

    execSync("git init && git config user.email test@test && git config user.name test", {
      cwd: dir,
      stdio: "ignore",
    });
    writeFileSync(file, "original line\n");
    execSync("git add . && git commit -m init", { cwd: dir, stdio: "ignore" });

    writeFileSync(file, "original line\nfirst change\n");

    const bootstrap = await loadAppBootstrap(
      { kind: "vcs", staged: false, options: { mode: "unified", excludeUntracked: true } },
      { cwd: dir, vcsCatalog: getBundledVcsCatalog() },
    );

    const setup = await testRender(<AppHost bootstrap={bootstrap} />, {
      width: 120,
      height: 20,
    });

    try {
      await settleHighlights(setup);

      let frame = setup.captureCharFrame();
      expect(frame).toContain("first change");

      writeFileSync(file, "original line\nsecond change\n");

      await act(async () => {
        await setup.mockInput.typeText("r");
      });

      let refreshed = false;
      for (let attempt = 0; attempt < 30; attempt++) {
        await flush(setup);
        frame = setup.captureCharFrame();
        if (frame.includes("second change") && !frame.includes("first change")) {
          refreshed = true;
          break;
        }
        await Bun.sleep(50);
      }

      expect(refreshed).toBe(true);
    } finally {
      await act(async () => {
        setup.renderer.destroy();
      });
      await removeTestDirectory(dir);
    }
  });
});

describe("reload agent attention marks", () => {
  test("r key keeps agent attention marks when nothing changed on disk", async () => {
    const dir = mkdtempSync(join(process.cwd(), ".hunk-reload-marks-"));
    const left = join(dir, "before.ts");
    const right = join(dir, "after.ts");

    writeFileSync(left, "export const answer = 41;\n");
    writeFileSync(right, "export const answer = 42;\n");

    const bootstrap = await loadAppBootstrap({
      kind: "diff",
      left,
      right,
      options: { mode: "unified" },
    });
    const { dispatchCommand, hostClient } = createTestHostClient();
    const setup = await testRender(<AppHost bootstrap={bootstrap} hostClient={hostClient} />, {
      width: 120,
      height: 20,
    });

    try {
      await flush(setup);

      await act(async () => {
        await dispatchCommand({
          type: "command",
          requestId: "highlight-1",
          command: "highlight",
          input: {
            sessionId: "session-1",
            filePath: "after.ts",
            side: "new",
            line: 1,
            start: 13,
            end: 19,
            tone: "current",
            reveal: true,
          },
        });
      });
      await flush(setup);
      const painted = markedLineBackgrounds(
        setup.captureSpans(),
        "export const answer = 42",
        "answer",
      );
      expect(painted.markedBackgrounds.size).toBe(1);
      expect(painted.unmarkedBackgrounds).not.toContain([...painted.markedBackgrounds][0]!);

      // Refresh with nothing changed on disk: the review is rebuilt, the marked line is not.
      await act(async () => {
        await setup.mockInput.typeText("r");
        await Bun.sleep(120);
        await setup.renderOnce();
      });
      await flush(setup);

      const repainted = markedLineBackgrounds(
        setup.captureSpans(),
        "export const answer = 42",
        "answer",
      );
      expect([...repainted.markedBackgrounds]).toEqual([...painted.markedBackgrounds]);
      expect(repainted.unmarkedBackgrounds).not.toContain([...repainted.markedBackgrounds][0]!);

      const cleared = await act(async () =>
        dispatchCommand({
          type: "command",
          requestId: "clear-1",
          command: "clear_highlights",
          input: { sessionId: "session-1" },
        }),
      );
      expect(cleared).toMatchObject({ removedCount: 1, remainingCount: 0 });
    } finally {
      await act(async () => {
        setup.renderer.destroy();
      });
      await removeTestDirectory(dir);
    }
  });

  test("r key keeps marks painted on an unchanged file whose runtime id shifts", async () => {
    // VCS file ids embed the file's index in the changeset, so an unrelated file joining
    // the review gives an untouched file a brand-new runtime id. The carried mark is
    // re-keyed onto that id and must still reach paint: a paint path that trusted the
    // previous file identity instead of the re-keyed id would silently drop it here.
    const dir = mkdtempSync(join(tmpdir(), "hunk-reload-marks-shift-"));
    const alpha = join(dir, "alpha.ts");
    const bravo = join(dir, "bravo.ts");

    execSync("git init && git config user.email test@test && git config user.name test", {
      cwd: dir,
      stdio: "ignore",
    });
    writeFileSync(alpha, "export const alpha = 1;\n");
    writeFileSync(bravo, "export const bravo = 1;\n");
    execSync("git add . && git commit -m init", { cwd: dir, stdio: "ignore" });

    // Only bravo starts out changed, so it is the changeset's first (index 0) file.
    writeFileSync(bravo, "export const bravo = 2;\n");

    const bootstrap = await loadAppBootstrap(
      { kind: "vcs", staged: false, options: { mode: "unified", excludeUntracked: true } },
      { cwd: dir, vcsCatalog: getBundledVcsCatalog() },
    );
    const { dispatchCommand, hostClient } = createTestHostClient();
    const setup = await testRender(<AppHost bootstrap={bootstrap} hostClient={hostClient} />, {
      width: 120,
      height: 40,
    });

    try {
      await flush(setup);

      await act(async () => {
        await dispatchCommand({
          type: "command",
          requestId: "highlight-1",
          command: "highlight",
          input: {
            sessionId: "session-1",
            filePath: "bravo.ts",
            side: "new",
            line: 1,
            start: 13,
            end: 18,
            tone: "current",
          },
        });
      });
      await flush(setup);
      const painted = markedLineBackgrounds(
        setup.captureSpans(),
        "export const bravo = 2",
        "bravo",
      );
      expect(painted.markedBackgrounds.size).toBe(1);
      expect(painted.unmarkedBackgrounds).not.toContain([...painted.markedBackgrounds][0]!);

      // Change alpha only: after reload the changeset is [alpha, bravo], so bravo keeps
      // its content but not its runtime id.
      writeFileSync(alpha, "export const alpha = 100;\n");
      await act(async () => {
        await setup.mockInput.typeText("r");
      });

      let reloaded = false;
      for (let attempt = 0; attempt < 30; attempt++) {
        await flush(setup);
        if (setup.captureCharFrame().includes("export const alpha = 100")) {
          reloaded = true;
          break;
        }
        await Bun.sleep(50);
      }
      expect(reloaded).toBe(true);

      const repainted = markedLineBackgrounds(
        setup.captureSpans(),
        "export const bravo = 2",
        "bravo",
      );
      expect([...repainted.markedBackgrounds]).toEqual([...painted.markedBackgrounds]);
      expect(repainted.unmarkedBackgrounds).not.toContain([...repainted.markedBackgrounds][0]!);

      // The carried mark still answers to clear, so it is live state, not a paint ghost.
      const cleared = await act(async () =>
        dispatchCommand({
          type: "command",
          requestId: "clear-2",
          command: "clear_highlights",
          input: { sessionId: "session-1" },
        }),
      );
      expect(cleared).toMatchObject({ removedCount: 1, remainingCount: 0 });
    } finally {
      await act(async () => {
        setup.renderer.destroy();
      });
      await removeTestDirectory(dir);
    }
  });
});

describe("HK-92.2 owned review preferences", () => {
  test("HK-92.2 an agent reload asks nothing about workspace names", async () => {
    const { resolveConfiguredCliInput } = await import("../core/run/config");
    const { loadConfiguredSessionBootstrap } = await import("../app/sessionBootstrap");
    const { dir } = createReloadThemeRepository();
    const xdg = mkdtempSync(join(tmpdir(), "hunk-reload-prefs-"));
    const userConfigPath = join(xdg, "hunk", "config.toml");
    const previousXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = xdg;
    const launchInput = { kind: "vcs" as const, staged: false, options: {} };
    const configured = resolveConfiguredCliInput(launchInput, {
      cwd: dir,
      env: process.env,
      vcsCatalog: getBundledVcsCatalog(),
    });
    const { bootstrap } = await loadConfiguredSessionBootstrap({
      configured,
      cwd: dir,
      loadAtCwd: true,
    });
    // Only its identity matters here: a new value means the reload landed.
    let activeBootstrap: unknown = bootstrap;
    let quits = 0;
    const { hostClient, dispatchCommand } = createTestHostClient();
    const setup = await testRender(
      <AppHost
        bootstrap={bootstrap}
        hostClient={hostClient}
        onQuit={() => {
          quits += 1;
        }}
        onActiveBootstrapChange={(next) => {
          activeBootstrap = next;
        }}
      />,
      { width: 160, height: 30 },
    );

    try {
      await flush(setup);
      // Another Hunk session saves its view preferences while this review is open.
      mkdirSync(join(xdg, "hunk"), { recursive: true });
      writeFileSync(userConfigPath, 'theme = "dracula"\nhistory_workspace_names = false\n');
      const before = activeBootstrap;
      await act(async () => {
        await dispatchCommand({
          type: "command",
          requestId: "agent-reload",
          command: "reload_session",
          input: { sessionId: "session-1", nextInput: launchInput },
        } as HunkSessionServerMessage);
      });
      for (let attempt = 0; attempt < 50 && activeBootstrap === before; attempt += 1) {
        await flush(setup);
        await Bun.sleep(20);
      }
      expect(activeBootstrap).not.toBe(before);

      await act(async () => setup.mockInput.typeText("q"));
      for (let attempt = 0; attempt < 50 && quits === 0; attempt += 1) {
        if (setup.captureCharFrame().includes("Save view preferences?")) break;
        await flush(setup);
        await Bun.sleep(20);
      }
      expect(setup.captureCharFrame()).not.toContain("Save view preferences?");
      expect(quits).toBe(1);
      expect(readFileSync(userConfigPath, "utf8")).toContain('theme = "dracula"');
    } finally {
      await act(async () => setup.renderer.destroy());
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      await removeTestDirectory(dir);
      await removeTestDirectory(xdg);
    }
  });
});
