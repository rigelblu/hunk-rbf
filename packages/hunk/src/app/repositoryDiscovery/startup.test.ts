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
import { join } from "node:path";
import { prepareStartupPlan } from "../startup";
import { RepositoryDiscoveryController, createDiscoveryDependencies } from "./controller";
import { anchorRepositorySelectionInput } from "./startup";
import { retireExtensionLoadResult } from "../../extensions/events";
import {
  createSessionReloadBounds,
  validateSessionReloadWithinBounds,
} from "../session/reloadBounds";

const fixtures: string[] = [];
afterEach(() => {
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true });
});
/** Isolate all configuration and repository state from the invoking checkout. */
function createStartupTestFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-selection-startup-")));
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
    const deps = {
      cwd: parent,
      env: { HOME: home, XDG_CONFIG_HOME: join(home, "config") },
      stdinIsTTY: true,
      stdoutIsTTY: true,
      terminalThemeMode: "dark" as const,
      allowRepositoryDiscovery: true,
    };
    const plan = await prepareStartupPlan(argv, deps);
    expect(plan.kind).toBe("repository-selection");
    if (plan.kind !== "repository-selection") throw new Error("No selection plan");
    const selected = await prepareStartupPlan(argv, {
      ...deps,
      cwd: repo,
      repositorySelectionResolved: true,
      parseCliImpl: async () => anchorRepositorySelectionInput(plan.input, parent),
    });
    try {
      if (command === "log") {
        expect(selected.kind).toBe("history-interactive");
        if (selected.kind !== "history-interactive") throw new Error("No history");
        expect(selected.bootstrap.repoRoot).toBe(repo);
        const page = await selected.bootstrap.source.read({ limit: 10 });
        expect(JSON.stringify(page)).toContain("selected history proof");
      } else {
        expect(selected.kind).toBe("app");
        if (selected.kind !== "app") throw new Error("No review");
        expect(selected.bootstrap.reloadContext.cwd).toBe(repo);
        expect(selected.bootstrap.reloadContext.repoRoot).toBe(repo);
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
