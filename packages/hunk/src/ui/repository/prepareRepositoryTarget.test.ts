import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureRepositoryLaunch } from "../../app/repositorySwitch/input";
import { createSessionReloadBounds } from "../../app/session/reloadBounds";
import { persistedViewPreferencesFromOptions } from "../../core/run/config";
import {
  fileLanguageRegistrationSnapshot,
  restoreFileLanguageRegistrations,
} from "../../core/changeset/fileLanguage";
import { prepareRepositoryTarget } from "../session/HunkSessionHost";

/** Create one real changed checkout with independent config and an invocation-owned tool. */
function createTargetTestFixture() {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "hunk-switch-bootstrap-")));
  const root = join(parent, "alpha");
  mkdirSync(root);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode) throw new Error(result.stderr.toString());
  };
  git("init");
  writeFileSync(join(root, "alpha.txt"), "old alpha\n");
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
    "alpha history",
  );
  writeFileSync(join(root, "alpha.txt"), "fresh alpha\n");
  mkdirSync(join(root, ".hunk"));
  const log = join(parent, "tool.log");
  writeFileSync(log, "");
  writeFileSync(
    join(parent, "tool.ts"),
    `import { appendFileSync } from "node:fs";
export default (hunk) => { appendFileSync(${JSON.stringify(log)}, "factory\\n"); hunk.on("startup", ({cwd}) => appendFileSync(${JSON.stringify(log)}, "startup:" + cwd + "\\n")); hunk.on("shutdown", () => appendFileSync(${JSON.stringify(log)}, "shutdown\\n")); };`,
  );
  return { parent, root, log, config: join(root, ".hunk", "config.toml") };
}

for (const watch of [undefined, false, true]) {
  test(`fresh target resolves watch ${String(watch)} independently and drops old content/grants`, async () => {
    const f = createTargetTestFixture();
    const globals = fileLanguageRegistrationSnapshot();
    let prepared: Awaited<ReturnType<typeof prepareRepositoryTarget>> | undefined;
    try {
      writeFileSync(f.config, "watch = true\n[extensions]\nenabled = false\n");
      const launch = captureRepositoryLaunch(
        {
          kind: "show",
          ref: "beta-only",
          pathspecs: ["beta.txt"],
          options: {
            agentContext: "beta-notes.json",
            watch,
            extensionPaths: ["./tool.ts"],
            experimental: watch === true,
            fast: watch !== true,
          },
        },
        f.parent,
        "entry.ts",
      )!;
      prepared = await prepareRepositoryTarget({
        kind: "review",
        cwd: f.root,
        launch,
        preferences: persistedViewPreferencesFromOptions({ mode: "unified", theme: "dracula" }),
        sessionThemeId: "dracula",
        themeMode: "light",
        signal: new AbortController().signal,
      });
      expect(prepared.route.kind).toBe("review");
      if (prepared.route.kind !== "review") throw new Error("Expected review");
      const bootstrap = prepared.route.bootstrap;
      expect(bootstrap.input.kind).toBe("vcs");
      if (bootstrap.input.kind !== "vcs") throw new Error("Expected fresh working copy");
      expect(bootstrap.input.staged).toBe(false);
      expect(bootstrap.input.range).toBeUndefined();
      expect(bootstrap.input.pathspecs).toBeUndefined();
      expect(bootstrap.input.options.watch).toBe(watch ?? true);
      expect(bootstrap.input.options.experimental).toBe(watch === true);
      expect(bootstrap.input.options.fast).toBe(watch !== true);
      expect(bootstrap.input.options.agentContext).toBeUndefined();
      expect(bootstrap.initialAgentContextResource).toBeUndefined();
      expect(bootstrap.changeset.files.some((file) => file.path === "alpha.txt")).toBe(true);
      const bounds = createSessionReloadBounds(bootstrap, { cwd: f.root });
      expect(bounds.roots).toEqual([f.root]);
      expect(bounds.agentContextResource).toBeUndefined();
      expect(bootstrap.initialMode).toBe("unified");
      expect(bootstrap.initialTheme).toBe("dracula");
      expect(prepared.initialization.theme.sessionThemeId).toBe("dracula");
      // An absent extension CLI flag defers to alpha's disabled config even with an explicit tool path.
      expect(readFileSync(f.log, "utf8")).toBe("");
    } finally {
      await prepared?.dispose();
      restoreFileLanguageRegistrations(globals);
      rmSync(f.parent, { recursive: true, force: true });
    }
  });
}

for (const kind of ["review", "history"] as const)
  for (const pick of [undefined, "only-in-the-old-checkout"])
    test(`target ${kind} keeps its own theme when ${pick ? "it lacks the picked one" : "none was picked"}`, async () => {
      const f = createTargetTestFixture();
      const globals = fileLanguageRegistrationSnapshot();
      const configHome = process.env.XDG_CONFIG_HOME;
      process.env.XDG_CONFIG_HOME = join(f.parent, "xdg");
      let prepared: Awaited<ReturnType<typeof prepareRepositoryTarget>> | undefined;
      try {
        writeFileSync(f.config, 'theme = "nord"\n');
        prepared = await prepareRepositoryTarget({
          kind,
          cwd: f.root,
          launch: captureRepositoryLaunch(
            { kind: "vcs", staged: false, options: {} },
            f.parent,
            "entry.ts",
          )!,
          // The theme on screen in the checkout left behind, and a view option that does carry over.
          preferences: persistedViewPreferencesFromOptions({ theme: "dracula", wrapLines: true }),
          sessionThemeId: pick,
          themeMode: "dark",
          signal: new AbortController().signal,
        });
        expect(prepared.initialization.theme.initialTheme).toBe("nord");
        expect(prepared.initialization.viewPreferences).toMatchObject({
          theme: "nord",
          wrapLines: true,
        });
        if (prepared.route.kind === "review")
          expect(prepared.route.bootstrap).toMatchObject({
            initialTheme: "nord",
            initialWrapLines: true,
          });
      } finally {
        if (configHome === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = configHome;
        await prepared?.dispose();
        restoreFileLanguageRegistrations(globals);
        rmSync(f.parent, { recursive: true, force: true });
      }
    });

test("target history keeps explicit tools but defers startup, resolves target refresh and honors a later false override", async () => {
  const f = createTargetTestFixture();
  const globals = fileLanguageRegistrationSnapshot();
  let prepared: Awaited<ReturnType<typeof prepareRepositoryTarget>> | undefined;
  try {
    writeFileSync(f.config, "history_auto_refresh = true\n");
    const launch = captureRepositoryLaunch(
      {
        kind: "history",
        revision: "beta-only",
        author: "Nobody",
        pathspecs: ["beta.txt"],
        color: "never",
        format: "compact",
        ascii: false,
        static: false,
        extensionsEnabled: true,
        extensionPaths: ["./tool.ts"],
      },
      f.parent,
      "entry.ts",
    )!;
    prepared = await prepareRepositoryTarget({
      kind: "history",
      cwd: f.root,
      launch,
      preferences: persistedViewPreferencesFromOptions({}),
      themeMode: "dark",
      signal: new AbortController().signal,
    });
    expect(prepared.route.kind).toBe("history");
    if (prepared.route.kind !== "history") throw new Error("Expected history");
    expect(prepared.route.controller.getSnapshot().rows[0]?.commit.subject).toBe("alpha history");
    expect(prepared.initialization.historyAutoRefreshEnabled).toBe(true);
    expect(prepared.route.runtime.input.revision).toBeUndefined();
    expect(prepared.route.runtime.input.pathspecs).toBeUndefined();
    expect(prepared.route.runtime.input.author).toBeUndefined();
    expect(readFileSync(f.log, "utf8")).toBe("factory\n");
    prepared.route.runtime.extensionSession.startCurrent();
    expect(readFileSync(f.log, "utf8")).toContain("startup:" + f.root);
    await prepared.dispose();
    prepared = undefined;
    prepared = await prepareRepositoryTarget({
      kind: "history",
      cwd: f.root,
      launch,
      historyAutoRefreshOverride: false,
      preferences: persistedViewPreferencesFromOptions({}),
      themeMode: "dark",
      signal: new AbortController().signal,
    });
    expect(prepared.initialization.historyAutoRefreshEnabled).toBe(false);
  } finally {
    await prepared?.dispose();
    restoreFileLanguageRegistrations(globals);
    rmSync(f.parent, { recursive: true, force: true });
  }
});

for (const explicitDisable of [false, true]) {
  test(`target history honors ${explicitDisable ? "explicit disabled" : "target disabled"} extensions without carrying beta defaults`, async () => {
    const f = createTargetTestFixture();
    const globals = fileLanguageRegistrationSnapshot();
    let prepared: Awaited<ReturnType<typeof prepareRepositoryTarget>> | undefined;
    try {
      writeFileSync(f.config, `[extensions]\nenabled = ${explicitDisable ? "true" : "false"}\n`);
      const launch = captureRepositoryLaunch(
        {
          kind: "history",
          color: "never",
          format: "compact",
          ascii: false,
          static: false,
          extensionsEnabled: !explicitDisable,
          extensionPaths: ["./tool.ts"],
        },
        f.parent,
        "entry.ts",
      )!;
      prepared = await prepareRepositoryTarget({
        kind: "history",
        cwd: f.root,
        launch,
        preferences: persistedViewPreferencesFromOptions({}),
        themeMode: "dark",
        signal: new AbortController().signal,
      });
      expect(prepared.route.kind).toBe("history");
      expect(readFileSync(f.log, "utf8")).toBe("");
      if (prepared.route.kind === "history")
        expect(prepared.route.controller.getSnapshot().rows[0]?.commit.subject).toBe(
          "alpha history",
        );
    } finally {
      await prepared?.dispose();
      restoreFileLanguageRegistrations(globals);
      rmSync(f.parent, { recursive: true, force: true });
    }
  });
}

test("a selected checkout retains normal pending-trust UI without running its untrusted local factory", async () => {
  const f = createTargetTestFixture();
  const globals = fileLanguageRegistrationSnapshot();
  let prepared: Awaited<ReturnType<typeof prepareRepositoryTarget>> | undefined;
  try {
    mkdirSync(join(f.root, ".hunk", "extensions"));
    writeFileSync(
      join(f.root, ".hunk", "extensions", "alpha.ts"),
      `import { appendFileSync } from "node:fs"; export default () => appendFileSync(${JSON.stringify(f.log)}, "untrusted factory ran");`,
    );
    const launch = captureRepositoryLaunch(
      { kind: "vcs", staged: false, options: {} },
      f.parent,
      "entry.ts",
    )!;
    prepared = await prepareRepositoryTarget({
      kind: "review",
      cwd: f.root,
      launch,
      preferences: persistedViewPreferencesFromOptions({}),
      themeMode: "dark",
      signal: new AbortController().signal,
    });
    expect(prepared.route.kind).toBe("review");
    if (prepared.route.kind !== "review") throw new Error("Expected review");
    expect(prepared.route.extensionSession.current.pendingTrustRepoRoot).toBe(f.root);
    expect(readFileSync(f.log, "utf8")).toBe("");
    expect(prepared.route.bootstrap.changeset.files.some((file) => file.path === "alpha.txt")).toBe(
      true,
    );
  } finally {
    await prepared?.dispose();
    restoreFileLanguageRegistrations(globals);
    rmSync(f.parent, { recursive: true, force: true });
  }
});
