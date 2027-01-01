import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ControllingTerminalInput } from "../../core/process/terminal";
import { prepareStartupPlan } from "../startup";
import { RepositoryDiscoveryController, createDiscoveryDependencies } from "./controller";
import { anchorRepositorySelectionInput } from "./startup";
import {
  getDetectedTerminalColors,
  setDetectedTerminalColors,
  type TerminalColors,
} from "../../core/theme/terminalColors";
import { retireExtensionLoadResult } from "../../extensions/events";
import {
  createSessionReloadBounds,
  validateSessionReloadWithinBounds,
} from "../session/reloadBounds";
import { loadAppBootstrap } from "../../core/changeset/loaders";

const fixtures: string[] = [];
afterEach(() => {
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true });
});
/** Isolate all configuration and repository state from the invoking checkout. */
function createStartupTestFixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "hunk-selection-startup-")));
  fixtures.push(root);
  const parent = join(root, "parent");
  const repo = join(parent, "beta");
  const home = join(root, "home");
  mkdirSync(repo, { recursive: true });
  mkdirSync(home);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode) throw new Error(result.stderr.toString());
  };
  git("init");
  writeFileSync(join(repo, "selected.txt"), "original selected content\n");
  git("add", ".");
  git(
    "-c",
    "user.name=Selection Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "selected history proof",
  );
  writeFileSync(join(repo, "selected.txt"), "changed selected content\n");
  return { parent, repo, home, root };
}

for (const command of ["log", "diff", "show"] as const) {
  test(`${command} selects before loading; continuation reads the selected checkout`, async () => {
    const { parent, repo, home } = createStartupTestFixture();
    const argv = ["bun", "hunk", command, "--no-extensions"];
    let preloads = 0;
    const deps = {
      onInteractiveReviewLoading: () => preloads++,
      cwd: parent,
      env: { HOME: home, XDG_CONFIG_HOME: join(home, "config") },
      stdinIsTTY: true,
      stdoutIsTTY: true,
      terminalThemeMode: "dark" as const,
      allowRepositoryDiscovery: true,
    };
    const plan = await prepareStartupPlan(argv, deps);
    expect(plan.kind).toBe("repository-selection");
    expect(preloads).toBe(0);
    if (plan.kind !== "repository-selection") throw new Error("No selection plan");
    const selected = await prepareStartupPlan(argv, {
      ...deps,
      cwd: repo,
      repositorySelectionResolved: true,
      parseCliImpl: async () => anchorRepositorySelectionInput(plan.input, parent),
    });
    try {
      expect(preloads).toBe(command === "log" ? 0 : 1);
      if (command === "log") {
        expect(selected.kind).toBe("history-interactive");
        if (selected.kind !== "history-interactive") throw new Error("No history");
        // Git prints forward slashes on Windows too.
        expect(resolve(selected.bootstrap.repoRoot)).toBe(repo);
        const page = await selected.bootstrap.source.read({ limit: 10 });
        expect(JSON.stringify(page)).toContain("selected history proof");
      } else {
        expect(selected.kind).toBe("app");
        if (selected.kind !== "app") throw new Error("No review");
        expect(selected.bootstrap.reloadContext.cwd).toBe(repo);
        // Git writes a Windows path with forward slashes.
        expect(resolve(selected.bootstrap.reloadContext.repoRoot!)).toBe(repo);
        expect(selected.bootstrap.changeset.files.map((file) => file.path)).toContain(
          "selected.txt",
        );
      }
    } finally {
      if (selected.kind === "app") {
        selected.controllingTerminal?.close();
        await retireExtensionLoadResult(selected.bootstrap.extensions);
      } else if (selected.kind === "history-interactive") {
        await selected.bootstrap.close();
        await selected.bootstrap.extensionSession.shutdown();
      }
    }
  });
}

test("the chooser gets the user's own theme setting, never a checkout's, and --theme wins", async () => {
  const { parent, repo, home } = createStartupTestFixture();
  mkdirSync(join(home, "config", "hunk"), { recursive: true });
  writeFileSync(
    join(home, "config", "hunk", "config.toml"),
    '[theme]\nlight = "paper"\ndark = "ink"\n[themes.paper]\nbase = "github-light-default"\n' +
      '[themes.ink]\nbase = "github-dark-default"\n',
  );
  // Neither a listed checkout nor a project folder around them has been picked.
  for (const folder of [repo, parent]) {
    mkdirSync(join(folder, ".hunk"));
    writeFileSync(join(folder, ".hunk", "config.toml"), 'theme = "nord"\n[themes.unchosen]\n');
  }
  const extension = join(home, "theme.ts");
  writeFileSync(
    extension,
    'export default (hunk) => hunk.registerTheme({ id: "brought", base: "nord" });\n',
  );
  for (const command of ["log", "diff"]) {
    const read = async (...flags: string[]) => {
      const plan = await prepareStartupPlan(
        ["bun", "hunk", command, "--extension", extension, ...flags],
        {
          cwd: parent,
          env: { HOME: home, XDG_CONFIG_HOME: join(home, "config") },
          stdinIsTTY: true,
          stdoutIsTTY: true,
          terminalThemeMode: "dark",
          allowRepositoryDiscovery: true,
        },
      );
      if (plan.kind !== "repository-selection") throw new Error("No selection plan");
      return plan.theme!;
    };
    const theme = await read();
    expect(theme.configuredPreference).toEqual({ light: "paper", dark: "ink" });
    expect(theme.customThemes.map(({ id }) => id)).toEqual(["paper", "ink", "brought"]);
    // Only a review reads the terminal's background before the chooser opens.
    expect(theme.initialThemeMode).toBe(command === "diff" ? "dark" : undefined);
    expect((await read("--theme", "dracula")).configuredPreference).toBe("dracula");
  }
});

test("a project folder's fixed theme doesn't hide that the user's own follows the terminal", async () => {
  const { parent, repo, home } = createStartupTestFixture();
  mkdirSync(join(home, "config", "hunk"), { recursive: true });
  mkdirSync(join(parent, ".hunk"));
  writeFileSync(join(parent, ".hunk", "config.toml"), 'theme = "nord"\n');
  let answer: TerminalColors | null = null;
  let asked = 0;
  const steps: string[] = [];
  const start = (userTheme: string, flags: string[], cwd: string, stdinIsTTY = true) => {
    writeFileSync(join(home, "config", "hunk", "config.toml"), userTheme);
    asked = 0;
    steps.length = 0;
    setDetectedTerminalColors(undefined);
    return prepareStartupPlan(["bun", "hunk", "diff", ...flags], {
      cwd,
      env: { HOME: home, XDG_CONFIG_HOME: join(home, "config") },
      stdinIsTTY,
      stdoutIsTTY: true,
      openControllingTerminalImpl: () => {
        steps.push("open");
        return {
          stdin: Object.create(ControllingTerminalInput.prototype),
          close: () => void steps.push("close"),
        };
      },
      detectTerminalColorsImpl: async () => {
        asked += 1;
        steps.push("ask");
        return answer;
      },
      // Startup loads from the process's own folder, which is this project while tests run.
      loadAppBootstrapImpl: (input, options) => loadAppBootstrap(input, { ...options, cwd }),
      allowRepositoryDiscovery: true,
    });
  };
  const open = async (userTheme: string, ...flags: string[]) => {
    const plan = await start(userTheme, flags, parent);
    if (plan.kind !== "repository-selection") throw new Error("No selection plan");
    return plan.theme!;
  };
  const pair = '[theme]\nlight = "github-light-default"\ndark = "github-dark-default"\n';
  try {
    answer = { background: "#ffffff", palette: [] };
    for (const userTheme of [pair, 'theme = "terminal"\n', 'theme = "auto"\n']) {
      const theme = await open(userTheme);
      expect([userTheme, asked, theme.initialThemeMode]).toEqual([userTheme, 1, "light"]);
      expect(getDetectedTerminalColors()).toEqual(answer);
    }
    // With piped stdin the question goes to the terminal itself, before Hunk lets go of it.
    await start(pair, [], parent, false);
    expect(steps).toEqual(["open", "ask", "close"]);
    // Inside a repository no chooser opens, so its fixed theme leaves nothing to ask.
    mkdirSync(join(repo, ".hunk"));
    writeFileSync(join(repo, ".hunk", "config.toml"), 'theme = "nord"\n');
    expect((await start(pair, ["--no-extensions"], repo)).kind).toBe("app");
    expect(asked).toBe(0);
    // A fixed theme needs no answer, and the terminal is asked once even when it gives none.
    expect((await open('theme = "dracula"\n')).initialThemeMode).toBeUndefined();
    expect(asked).toBe(0);
    await open(pair, "--theme", "dracula");
    expect(asked).toBe(0);
    answer = null;
    writeFileSync(join(parent, ".hunk", "config.toml"), 'theme = "auto"\n');
    expect((await open(pair)).initialThemeMode).toBeUndefined();
    expect(asked).toBe(1);
  } finally {
    setDetectedTerminalColors(undefined);
  }
});

test("original notes survive refresh without granting other files, roles or a retargeted symlink", async () => {
  const { parent, repo, home } = createStartupTestFixture();
  const notes = join(parent, "notes.json");
  const alias = join(parent, "notes-link.json");
  const other = join(parent, "other.json");
  writeFileSync(notes, JSON.stringify({ summary: "launch notes", files: [] }));
  writeFileSync(other, "{}");
  symlinkSync(notes, alias);
  const plan = await prepareStartupPlan(
    ["bun", "hunk", "diff", "--agent-context", alias, "--no-extensions"],
    {
      cwd: repo,
      env: { HOME: home },
      stdinIsTTY: true,
      stdoutIsTTY: true,
      terminalThemeMode: "dark",
      repositorySelectionResolved: true,
    },
  );
  expect(plan.kind).toBe("app");
  if (plan.kind !== "app") throw new Error("No review");
  try {
    const bounds = createSessionReloadBounds(plan.bootstrap);
    expect(bounds.defaultCwd).toBe(repo);
    expect(bounds.roots).toEqual([repo]);
    expect(() => validateSessionReloadWithinBounds(bounds, plan.bootstrap.input)).not.toThrow();
    expect(() =>
      validateSessionReloadWithinBounds(bounds, {
        ...plan.bootstrap.input,
        options: { agentContext: other },
      }),
    ).toThrow("outside");
    expect(() =>
      validateSessionReloadWithinBounds(bounds, {
        kind: "diff",
        left: alias,
        right: other,
        options: {},
      }),
    ).toThrow("outside");
    expect(() =>
      validateSessionReloadWithinBounds(bounds, plan.bootstrap.input, { sourcePath: parent }),
    ).toThrow("outside");
    unlinkSync(alias);
    symlinkSync(other, alias);
    expect(() => validateSessionReloadWithinBounds(bounds, plan.bootstrap.input)).toThrow(
      "outside",
    );
  } finally {
    plan.controllingTerminal?.close();
    await retireExtensionLoadResult(plan.bootstrap.extensions);
  }
});

test("parent authority retires before fresh selected-context CLI factory; unchosen candidates never execute", async () => {
  const { parent, repo, home } = createStartupTestFixture();
  // A checkout the search finds and nobody opens. Its own extension would leave a file behind.
  const unchosen = join(parent, "unchosen");
  const executed = join(parent, "unchosen-ran");
  mkdirSync(join(unchosen, ".hunk", "extensions"), { recursive: true });
  expect(Bun.spawnSync(["git", "init"], { cwd: unchosen }).exitCode).toBe(0);
  writeFileSync(
    join(unchosen, ".hunk", "extensions", "probe.ts"),
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(executed)}, "ran"); export default function() {}`,
  );
  const extension = join(parent, "extension.ts");
  const log = join(parent, "authority.log");
  writeFileSync(
    extension,
    `import { appendFileSync } from "node:fs"; export default function(hunk) { appendFileSync(${JSON.stringify(log)}, "factory\\n"); hunk.on("shutdown", () => appendFileSync(${JSON.stringify(log)}, "shutdown\\n")); }`,
  );
  const argv = ["bun", "hunk", "diff", "--extension", extension];
  const deps = {
    env: { HOME: home },
    stdinIsTTY: true,
    stdoutIsTTY: true,
    terminalThemeMode: "dark" as const,
    allowRepositoryDiscovery: true,
  };
  const plan = await prepareStartupPlan(argv, { ...deps, cwd: parent });
  expect(plan.kind).toBe("repository-selection");
  expect(readFileSync(log, "utf8")).toBe("factory\nshutdown\n");
  if (plan.kind !== "repository-selection") throw new Error("No selection");
  const discovery = new RepositoryDiscoveryController(
    parent,
    createDiscoveryDependencies(new URL("../../main.tsx", import.meta.url).href),
  );
  try {
    discovery.start();
    for (let i = 0; i < 2_000 && discovery.getSnapshot().phase !== "complete"; i++)
      await Bun.sleep(5);
    expect(discovery.getSnapshot().results.map((result) => result.label)).toEqual([
      "beta",
      "unchosen",
    ]);
  } finally {
    await discovery.dispose();
  }
  const selected = await prepareStartupPlan(argv, {
    ...deps,
    cwd: repo,
    repositorySelectionResolved: true,
    parseCliImpl: async () => anchorRepositorySelectionInput(plan.input, parent),
  });
  try {
    expect(readFileSync(log, "utf8")).toBe("factory\nshutdown\nfactory\n");
    expect(existsSync(executed)).toBe(false);
  } finally {
    if (selected.kind === "app") await retireExtensionLoadResult(selected.bootstrap.extensions);
  }
});

test("one selected startup keeps repository pathspecs, original CLI files, and selected config together", async () => {
  const { parent, repo, home } = createStartupTestFixture();
  mkdirSync(join(parent, ".hunk"));
  mkdirSync(join(repo, ".hunk"));
  writeFileSync(join(parent, ".hunk", "config.toml"), 'theme = "dracula"\n');
  writeFileSync(join(repo, ".hunk", "config.toml"), 'theme = "nord"\n');
  writeFileSync(join(repo, "unselected.txt"), "must not enter the review\n");
  writeFileSync(
    join(parent, "notes.json"),
    JSON.stringify({ summary: "original launch notes", files: [] }),
  );
  const log = join(parent, "factory.log");
  writeFileSync(
    join(parent, "extension.ts"),
    `import { appendFileSync } from "node:fs"; export default function(hunk) { appendFileSync(${JSON.stringify(log)}, "factory\\n"); hunk.on("shutdown", () => appendFileSync(${JSON.stringify(log)}, "shutdown\\n")); }`,
  );
  // A selected checkout must win over the parent's configuration. Candidate-only data is never
  // involved in either preparation; the filesystem worker separately proves marker-only scanning.
  const argv = [
    "bun",
    "hunk",
    "diff",
    "--agent-context",
    "./notes.json",
    "--extension",
    "./extension.ts",
    "--",
    "selected.txt",
  ];
  const deps = {
    env: { HOME: home, XDG_CONFIG_HOME: join(home, "config") },
    stdinIsTTY: true,
    stdoutIsTTY: true,
    terminalThemeMode: "dark" as const,
    allowRepositoryDiscovery: true,
  };
  const plan = await prepareStartupPlan(argv, { ...deps, cwd: parent });
  expect(plan.kind).toBe("repository-selection");
  if (plan.kind !== "repository-selection") throw new Error("No selection");
  expect(readFileSync(log, "utf8")).toBe("factory\nshutdown\n");
  const selected = await prepareStartupPlan(argv, {
    ...deps,
    cwd: repo,
    repositorySelectionResolved: true,
    parseCliImpl: async () => anchorRepositorySelectionInput(plan.input, parent),
  });
  try {
    expect(selected.kind).toBe("app");
    if (selected.kind !== "app") throw new Error("No selected review");
    expect(selected.bootstrap.initialTheme).toBe("nord");
    expect(selected.bootstrap.reloadContext.cwd).toBe(repo);
    expect(selected.bootstrap.changeset.files.map((file) => file.path)).toEqual(["selected.txt"]);
    expect(selected.bootstrap.changeset.agentSummary).toBe("original launch notes");
    expect(selected.bootstrap.input.options.agentContext).toBe(join(parent, "notes.json"));
    expect(selected.bootstrap.input.options.extensionPaths).toEqual([join(parent, "extension.ts")]);
    expect(readFileSync(log, "utf8")).toBe("factory\nshutdown\nfactory\n");
    expect(() =>
      validateSessionReloadWithinBounds(
        createSessionReloadBounds(selected.bootstrap),
        selected.bootstrap.input,
      ),
    ).not.toThrow();
  } finally {
    if (selected.kind === "app") await retireExtensionLoadResult(selected.bootstrap.extensions);
  }
  expect(readFileSync(log, "utf8")).toBe("factory\nshutdown\nfactory\nshutdown\n");
});

test("a bare repository opens its commits, and only a plain diff offers another repository", async () => {
  const { repo, root, home } = createStartupTestFixture();
  const bare = join(root, "bare.git");
  const clone = Bun.spawnSync(["git", "clone", "--quiet", "--bare", repo, bare]);
  if (clone.exitCode) throw new Error(clone.stderr.toString());
  // Three names alone don't make a repository: `objects` and `refs` have to be folders.
  const lookalike = join(root, "lookalike");
  mkdirSync(lookalike);
  for (const name of ["HEAD", "objects", "refs"]) writeFileSync(join(lookalike, name), "");

  const plan = async (cwd: string, ...args: string[]) =>
    (
      await prepareStartupPlan(["bun", "hunk", ...args, "--no-extensions"], {
        cwd,
        env: { HOME: home, XDG_CONFIG_HOME: join(home, "config") },
        stdinIsTTY: true,
        stdoutIsTTY: true,
        terminalThemeMode: "dark",
        loadAppBootstrapImpl: (input, options) => loadAppBootstrap(input, { ...options, cwd }),
        allowRepositoryDiscovery: true,
      })
    ).kind;

  for (const cwd of [bare, join(bare, "refs", "heads")]) {
    expect(await plan(cwd, "log")).toBe("history-interactive");
  }
  expect(await plan(bare, "show", "HEAD")).toBe("app");
  expect(await plan(bare, "diff", "HEAD", "HEAD")).toBe("app");
  expect(await plan(bare, "diff")).toBe("repository-selection");
  expect(await plan(bare, "log", "--vcs", "jj")).toBe("repository-selection");
  for (const args of [["log"], ["show", "HEAD"], ["diff"]]) {
    expect(await plan(lookalike, ...args)).toBe("repository-selection");
  }
});
