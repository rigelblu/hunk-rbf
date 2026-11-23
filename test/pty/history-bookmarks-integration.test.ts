import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { createJjBookmarkFixtureTest } from "../helpers/jjBookmarkFixtureTest";
import { createPtyHarness } from "./harness";

const harness = createPtyHarness();
const fixtures: ReturnType<typeof createJjBookmarkFixtureTest>[] = [];
const jjTest = Bun.which("jj") && Bun.which("git") ? test : test.skip;
setDefaultTimeout(60_000);

afterEach(async () => {
  await harness.cleanup();
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

/** Build the shared bookmark fixture and the environment that keeps jj and Git off developer config. */
function createBookmarksTestFixture() {
  const fixture = createJjBookmarkFixtureTest();
  fixtures.push(fixture);
  const env = {
    JJ_CONFIG: fixture.env.JJ_CONFIG,
    GIT_CONFIG_GLOBAL: fixture.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: fixture.env.GIT_CONFIG_NOSYSTEM,
  };
  return { fixture, env };
}

describe("HK-116 each bookmark once in history", () => {
  jjTest("the jj-style graph shows each bookmark and tag once", async () => {
    const { fixture, env } = createBookmarksTestFixture();
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
      cwd: fixture.repo,
      env,
      cols: 80,
      rows: 40,
    });
    try {
      await session.waitForText(/feat: feature B, pushed and in sync/, { timeout: 15_000 });
      session.sendKey(["ctrl", "g"]);
      const screen = await harness.waitForSnapshot(
        session,
        (text) => text.includes("(feat-synced, tag: v0.9)") && !text.includes("Commits on"),
        15_000,
      );
      const lines = screen.split("\n");
      const synced = lines.find((line) => line.includes("(feat-synced, tag: v0.9)"));
      expect(synced?.trimEnd(), "feat-synced's first line").toEndWith("(feat-synced, tag: v0.9)");
      expect(screen).toContain("(feat-conflict??, feat-conflict@origin)");
      expect(screen).toContain("(feat-conflict??, feat-conflict@git)");
      expect(screen.match(/@git/g)?.length, "no other @git on screen").toBe(1);
      expect(screen).not.toContain("main@");
      expect(screen).not.toContain("feat-synced@");
      expect(screen).toContain("(feat-ahead@origin)");
    } finally {
      session.close();
    }
  });

  jjTest("static output prints a bookmark and tag once after the commit id", () => {
    const { fixture, env } = createBookmarksTestFixture();
    /** Run the same source or private executable as the PTY harness, with non-TTY output. */
    const command = process.env.HUNK_TEST_EXECUTABLE
      ? [process.env.HUNK_TEST_EXECUTABLE]
      : [process.execPath, join(import.meta.dir, "../../packages/hunk/src/main.tsx")];
    const result = Bun.spawnSync(
      [
        ...command,
        "log",
        "--static",
        "--vcs",
        "jj",
        "--color",
        "never",
        "--no-extensions",
        "--all",
      ],
      {
        cwd: fixture.repo,
        env: {
          ...process.env,
          ...env,
          HUNK_MCP_DISABLE: "1",
          XDG_CONFIG_HOME: fixture.env.XDG_CONFIG_HOME,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const output = result.stdout.toString();
    expect(output).toMatch(/commit [0-9a-f]{40} \(main, tag: v0\.1\)/);
    expect(output).toContain("(feat-conflict??, feat-conflict@origin)");
    expect(output).toContain("(feat-conflict??, feat-conflict@git)");
    expect(output).not.toContain("main@");
    expect(output.match(/@git/g)?.length, "no other @git in static output").toBe(1);
  });
});
