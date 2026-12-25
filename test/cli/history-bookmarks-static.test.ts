import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { createJjBookmarkFixtureTest } from "../helpers/jjBookmarkFixtureTest";

const fixtures: ReturnType<typeof createJjBookmarkFixtureTest>[] = [];
const jjTest = Bun.which("jj") && Bun.which("git") ? test : test.skip;
// Building the shared fixture runs many jj and Git commands, so it outlasts bun's 5 s default.
setDefaultTimeout(60_000);

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

/** Run `hunk log --static --vcs jj --all` over the shared bookmark fixture and return its output. */
function runStaticJjLogTest(): string {
  const fixture = createJjBookmarkFixtureTest();
  fixtures.push(fixture);
  /** Run the same source or private executable as the PTY harness, with non-TTY output. */
  const command = process.env.HUNK_TEST_EXECUTABLE
    ? [process.env.HUNK_TEST_EXECUTABLE]
    : [process.execPath, join(import.meta.dir, "../../packages/hunk/src/main.tsx")];
  const result = Bun.spawnSync(
    [...command, "log", "--static", "--vcs", "jj", "--color", "never", "--no-extensions", "--all"],
    {
      cwd: fixture.repo,
      env: {
        ...process.env,
        JJ_CONFIG: fixture.env.JJ_CONFIG,
        GIT_CONFIG_GLOBAL: fixture.env.GIT_CONFIG_GLOBAL,
        GIT_CONFIG_NOSYSTEM: fixture.env.GIT_CONFIG_NOSYSTEM,
        HUNK_MCP_DISABLE: "1",
        XDG_CONFIG_HOME: fixture.env.XDG_CONFIG_HOME,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString();
}

describe("HK-116 each bookmark once in static history", () => {
  jjTest("static output prints a bookmark and tag once after the commit id", () => {
    const output = runStaticJjLogTest();
    expect(output).toMatch(/commit [0-9a-f]{40} \(main, tag: v0\.1\)/);
    expect(output).toContain("(feat-conflict??, feat-conflict@origin)");
    expect(output).toContain("(feat-conflict??, feat-conflict@git)");
    expect(output).not.toContain("main@");
    expect(output.match(/@git/g)?.length, "no other @git in static output").toBe(1);
  });
});

describe("HK-111 unpushed marks in static history", () => {
  jjTest("static output marks unpushed bookmarks after the commit id", () => {
    const output = runStaticJjLogTest();
    for (const label of ["feat-ahead*", "feat-back*", "local-only", "feat-ahead@origin"]) {
      expect(output).toMatch(new RegExp(`commit [0-9a-f]{40} \\(${label.replace("*", "\\*")}\\)`));
    }
    expect(output).not.toContain("??*");
  });
});
