import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/react/test-utils";
import { act, type ComponentProps } from "react";
import { prepareDocumentBrowser } from "../../app/documents/bootstrap";
import { loadHistoryBootstrap } from "../../app/historyBootstrap";
import { loadStatusBootstrap } from "../../app/statusBootstrap";
import { getBundledVcsCatalog } from "../../app/vcsCatalog";
import { DocumentBrowserController } from "../documents/controller";
import { LogController } from "../log/controller";
import { StatusController } from "../status/controller";
import { HunkSessionHost } from "./HunkSessionHost";

type HostProps = ComponentProps<typeof HunkSessionHost>;
type Mode = "light" | "dark";
type Setup = Awaited<ReturnType<typeof testRender>>;

const PAIR = 'theme = { light = "github-light-default", dark = "github-dark-default" }\n';
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** Create a Git repository with two commits and one edit, and a config folder beside it. */
function createTestRepo(config: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-new-surfaces-")));
  roots.push(root);
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  mkdirSync(join(root, "config", "hunk"), { recursive: true });
  writeFileSync(join(root, "config", "hunk", "config.toml"), config);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(
      ["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      { cwd, stderr: "pipe" },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  git("init", "-qb", "main");
  writeFileSync(join(cwd, "a.ts"), "const a = 1;\n");
  git("add", ".");
  git("commit", "-qm", "First commit");
  git("tag", "v1");
  writeFileSync(join(cwd, "a.ts"), "const a = 2;\n");
  git("commit", "-qam", "Second commit");
  writeFileSync(join(cwd, "a.ts"), "const a = 3;\n");
  return { cwd, env: { ...process.env, XDG_CONFIG_HOME: join(root, "config") } };
}

/** Mount the host with an appearance the test switches, as macOS would. */
async function mountTestHost(
  props: Pick<HostProps, "initialRoute" | "initialization">,
  initial: Mode,
) {
  let mode = initial;
  let report: ((mode: Mode) => void) | undefined;
  const deps = {
    createReviewRuntime: () => ({
      activate: () => undefined,
      stop: () => undefined,
      hostClient: undefined,
      reviewProducer: undefined,
    }),
  } as unknown as HostProps["deps"];
  const setup = await testRender(
    <HunkSessionHost
      {...props}
      externalQuitSignal={new AbortController().signal}
      onQuit={() => undefined}
      systemAppearanceResolver={() => mode}
      systemAppearanceSubscriber={
        ((listener: (mode: Mode) => void) => {
          report = listener;
          return { dispose: () => undefined };
        }) as unknown as HostProps["systemAppearanceSubscriber"]
      }
      deps={deps}
    />,
    { width: 110, height: 16 },
  );
  const settle = async () => {
    for (let pass = 0; pass < 8; pass += 1) {
      await act(async () => {
        await Bun.sleep(50);
        await setup.renderOnce();
      });
    }
  };
  await settle();
  return {
    setup,
    /** Waits for a screen that loads, however busy the machine is. */
    async shows(text: string) {
      const limit = Date.now() + 15_000;
      while (!setup.captureCharFrame().includes(text) && Date.now() < limit) await settle();
      expect(setup.captureCharFrame()).toContain(text);
    },
    async press(key: string) {
      await act(async () => setup.mockInput.pressKey(key));
      await settle();
    },
    async switchTo(next: Mode) {
      mode = next;
      await act(async () => report?.(next));
      await settle();
    },
  };
}

const hex = (color: { r: number; g: number; b: number; a: number }) =>
  color.a === 0
    ? "clear"
    : `#${[color.r, color.g, color.b]
        .map((part) =>
          Math.round(part * 255)
            .toString(16)
            .padStart(2, "0"),
        )
        .join("")}`;

/** Tell whether most of the screen is painted light or dark. */
function surface(setup: Setup): Mode {
  let light = 0;
  let dark = 0;
  for (const line of setup.captureSpans().lines) {
    for (const span of line.spans) {
      if (span.bg.a === 0) continue;
      if (span.bg.r + span.bg.g + span.bg.b > 1.5) light += span.width;
      else dark += span.width;
    }
  }
  return light > dark ? "light" : "dark";
}

/** List every drawn word with its colors. */
function paint(setup: Setup) {
  return setup
    .captureSpans()
    .lines.map((line) =>
      line.spans
        .filter((span) => span.text.trim())
        .map((span) => `${span.text.trim()} ${hex(span.fg)} on ${hex(span.bg)}`),
    );
}

async function mountTestStatus(config: string, mode: Mode) {
  const { cwd, env } = createTestRepo(config);
  const runtime = await loadStatusBootstrap({
    input: {
      kind: "status",
      static: false,
      json: false,
      color: "always",
      options: { vcs: "git", extensions: false },
    } as never,
    cwd,
    env,
    baseVcsCatalog: getBundledVcsCatalog(),
  });
  const controller = new StatusController(runtime);
  const host = await mountTestHost(
    {
      initialRoute: { kind: "status", runtime, controller },
      initialization: runtime.initialization,
    },
    mode,
  );
  return {
    ...host,
    cwd,
    env,
    async close() {
      host.setup.renderer.destroy();
      await controller.close();
      await runtime.extensionSession.shutdown();
    },
  };
}

describe("a light and dark theme pair on the surfaces upstream added", () => {
  test("status follows a live switch", async () => {
    const host = await mountTestStatus(PAIR, "light");
    try {
      expect(surface(host.setup)).toBe("light");
      await host.switchTo("dark");
      expect(surface(host.setup)).toBe("dark");
      await host.switchTo("light");
      expect(surface(host.setup)).toBe("light");
    } finally {
      await host.close();
    }
  }, 30_000);

  test("a review opened from status follows it, also after a reload", async () => {
    const host = await mountTestStatus(PAIR, "light");
    try {
      await host.press("u");
      await host.shows("const a = 3;");
      expect(surface(host.setup)).toBe("light");
      await host.press("r");
      await host.shows("const a = 3;");
      expect(surface(host.setup)).toBe("light");
      await host.switchTo("dark");
      expect(surface(host.setup)).toBe("dark");
    } finally {
      await host.close();
    }
  }, 30_000);

  test("a review opened from status's history follows it", async () => {
    const host = await mountTestStatus(PAIR, "light");
    try {
      await host.press("l");
      await host.shows("Second commit");
      expect(surface(host.setup)).toBe("light");
      await host.press("RETURN");
      await host.shows("const a = 2;");
      expect(surface(host.setup)).toBe("light");
    } finally {
      await host.close();
    }
  }, 30_000);

  test("an opened file starts in the current one and follows a live switch", async () => {
    const { cwd, env } = createTestRepo(PAIR);
    const bootstrap = await prepareDocumentBrowser(
      { kind: "open", path: join(cwd, "a.ts"), options: {} } as never,
      cwd,
      env,
    );
    const controller = new DocumentBrowserController(bootstrap.source);
    await controller.initialize();
    const host = await mountTestHost(
      {
        initialRoute: { kind: "documents", bootstrap, controller },
        initialization: bootstrap.initialization,
      },
      "light",
    );
    try {
      await host.shows("const a = 3;");
      expect(surface(host.setup)).toBe("light");
      await host.switchTo("dark");
      expect(surface(host.setup)).toBe("dark");
    } finally {
      host.setup.renderer.destroy();
      await controller.close();
    }
  }, 30_000);
});

describe("history opened from status on a see-through background", () => {
  const drawsTheSame = async (mode: Mode) => {
    const host = await mountTestStatus(`${PAIR}transparent_background = true\n`, mode);
    const runtime = await loadHistoryBootstrap({
      input: {
        kind: "history",
        color: "always",
        format: "medium",
        ascii: false,
        static: false,
        extensionsEnabled: false,
        extensionPaths: [],
        vcs: "git",
      } as never,
      interactive: true,
      cwd: host.cwd,
      env: host.env,
      baseVcsCatalog: getBundledVcsCatalog(),
    });
    const controller = new LogController(runtime);
    await controller.loadMore();
    const direct = await mountTestHost(
      {
        initialRoute: { kind: "history", runtime, controller },
        initialization: runtime.initialization,
      },
      mode,
    );
    try {
      await host.press("l");
      const rows = (setup: Setup) => paint(setup).filter((row) => /commit|v1/.test(row.join(" ")));
      expect(rows(direct.setup).length).toBeGreaterThan(0);
      expect(rows(host.setup)).toEqual(rows(direct.setup));
    } finally {
      direct.setup.renderer.destroy();
      await host.close();
    }
  };

  test("draws hunk log's colors in light", () => drawsTheSame("light"), 30_000);

  test("draws hunk log's colors in dark", () => drawsTheSame("dark"), 30_000);
});
