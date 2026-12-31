import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createJjBookmarkFixtureTest } from "../helpers/jjBookmarkFixtureTest";
import type { Session } from "tuistory";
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

/** Press Home until the screen satisfies `ready`: a refresh or a view toggle can leave the top scrolled off. */
async function homeUntilTest(session: Session, ready: (text: string) => boolean) {
  const deadline = Date.now() + 20_000;
  let text = "";
  while (Date.now() < deadline) {
    await session.press("home");
    text = await session.text();
    if (ready(text)) return text;
    await Bun.sleep(500);
  }
  return text;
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
        (text) => text.includes("feat-synced v0.9") && !text.includes("Commits on"),
        15_000,
      );
      const lines = screen.split("\n");
      const synced = lines.find((line) => line.includes("feat-synced v0.9"));
      expect(synced?.trimEnd(), "feat-synced's first line").toEndWith("feat-synced v0.9");
      expect(screen).toContain("feat-conflict?? feat-conflict@origin");
      expect(screen).toContain("feat-conflict?? feat-conflict@git");
      expect(screen.match(/@git/g)?.length, "no other @git on screen").toBe(1);
      expect(screen).not.toContain("main@");
      expect(screen).not.toContain("feat-synced@");
      expect(screen).toContain("feat-ahead@origin");
    } finally {
      session.close();
    }
  });
});

describe("HK-111 unpushed marks in history", () => {
  jjTest("the jj-style graph marks an unpushed bookmark, and a shell push clears it", async () => {
    const { fixture, env } = createBookmarksTestFixture();
    mkdirSync(join(fixture.repo, ".hunk"));
    writeFileSync(join(fixture.repo, ".hunk", "config.toml"), "history_auto_refresh = true\n");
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
      const before = await homeUntilTest(
        session,
        (text) => text.includes("feat-ahead*") && !text.includes("Commits on"),
      );
      const lines = before.split("\n");
      const marked = lines.findIndex((line) => line.trimEnd().endsWith("feat-ahead*"));
      const remoteCopy = lines.findIndex((line) => line.trimEnd().endsWith("feat-ahead@origin"));
      expect(marked, "feat-ahead's row ends with the mark").toBeGreaterThanOrEqual(0);
      expect(remoteCopy, "the remote copy sits on a revision below it").toBeGreaterThan(marked);
      expect(before).toContain("local-only");

      // A push from another shell clears the mark and the remote copy with no refresh key pressed.
      fixture.jj("git", "push", "-b", "feat-ahead");
      // A refresh keeps the focused row near its screen row, so press Home until the top shows.
      const after = await homeUntilTest(
        session,
        (text) =>
          /(?:ago|just now) feat-ahead\s*$/m.test(text) && !text.includes("feat-ahead@origin"),
      );
      expect(after).not.toContain("feat-ahead*");
      expect(after).not.toContain("feat-ahead@origin");
      expect(after).toMatch(/(?:ago|just now) feat-ahead\s*$/m);
    } finally {
      session.close();
    }
  });

  jjTest("the jj-style graph marks a working-copy bookmark once jj records an edit", async () => {
    const { fixture, env } = createBookmarksTestFixture();
    fixture.addWorkingCopyBookmark();
    mkdirSync(join(fixture.repo, ".hunk"));
    writeFileSync(join(fixture.repo, ".hunk", "config.toml"), "history_auto_refresh = true\n");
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
      const before = await homeUntilTest(
        session,
        (text) => text.includes("on-wc") && !text.includes("Commits on"),
      );
      expect(before).toContain("on-wc");
      expect(before).not.toContain("on-wc*");

      // An edit alone changes nothing: history never records the working copy. `jj st` records it.
      writeFileSync(join(fixture.repo, "edit.txt"), "edit\n");
      fixture.jj("st");
      const after = await homeUntilTest(session, (text) => text.includes("on-wc*"));
      expect(after).toContain("on-wc*");
      expect(after).not.toContain("on-wc@origin");
    } finally {
      session.close();
    }
  });
});

describe("HK-101 bookmarks in their own color on the jj-style graph", () => {
  jjTest("the run is bare, has its own color, and a click on it opens the review", async () => {
    const { fixture, env } = createBookmarksTestFixture();
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--color", "always", "--no-extensions"],
      cwd: fixture.repo,
      env,
      cols: 80,
      rows: 40,
    });
    try {
      await session.waitForText(/feat: feature B, pushed and in sync/, { timeout: 15_000 });
      session.sendKey(["ctrl", "g"]);
      const screen = await homeUntilTest(
        session,
        (text) =>
          /(?:ago|just now) feat-ahead\*\s*$/m.test(text) &&
          text.includes("@default") &&
          !text.includes("Commits on"),
      );
      expect(screen).not.toMatch(/\(feat-ahead|tag: /u);
      expect(screen).toMatch(/(?:ago|just now) feat-synced v0\.9\s*$/m);
      /** The foreground of the first span on screen whose text contains `needle`. */
      const foregroundOf = (needle: string) => {
        const span = session
          .getTerminalData()
          .lines.flatMap((line) => line.spans)
          .find((entry) => entry.text.includes(needle));
        expect(span, `${needle} is drawn`).toBeDefined();
        return span!.fg;
      };
      const run = foregroundOf("feat-ahead*");
      expect(run, "the run has a color").toBeTruthy();
      expect(run).not.toEqual(foregroundOf("designer"));
      expect(run).not.toEqual(foregroundOf("@default"));
      expect(foregroundOf("feat-synced v0.9")).toEqual(run);
      // One click on the run selects the row and opens its review.
      await session.click("feat-ahead*");
      await session.waitForText(/a2\.txt/, { timeout: 15_000 });
    } finally {
      session.close();
    }
  });

  /**
   * Open history under `themeConfig`, answer each color question like a terminal whose magenta is
   * `#ea9a97`, and return every color the bookmark had, in order. It watches for `settleMs` after
   * the last answer, or until the bookmark has the color `until`.
   */
  async function readBookmarkColorsTest(themeConfig: string, settleMs: number, until?: string) {
    const { fixture, env } = createBookmarksTestFixture();
    mkdirSync(join(fixture.repo, ".hunk"), { recursive: true });
    writeFileSync(
      join(fixture.repo, ".hunk", "config.toml"),
      `history_view = "jj"\n${themeConfig}\n`,
    );
    const rgbReply = (hex: string) =>
      `rgb:${[1, 3, 5].map((index) => hex.slice(index, index + 2).repeat(2)).join("/")}`;
    const palette =
      "#393552 #eb6f92 #3e8fb0 #f6c177 #9ccfd8 #ea9a97 #c4a7e7 #e0def4 #6e6a86 #eb6f92 #3e8fb0 #f6c177 #9ccfd8 #ea9a97 #c4a7e7 #e0def4".split(
        " ",
      );
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--color", "always", "--no-extensions"],
      cwd: fixture.repo,
      env,
      cols: 80,
      rows: 40,
    });
    try {
      let seen = 0;
      const colors: string[] = [];
      let answeredMagentaAt: number | undefined;
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const out = session.getRawOutput();
        const fresh = out.slice(seen);
        let reply = "";
        // Move past answered questions only: a read can end in the middle of the next one.
        for (const match of fresh.matchAll(/\x1b\](10|11|4;(\d+));\?/gu)) {
          const key = match[1]!;
          seen = out.length - fresh.length + match.index + match[0].length;
          if (key === "10") reply += `\x1b]10;${rgbReply("#e0def4")}\x1b\\`;
          else if (key === "11") reply += `\x1b]11;${rgbReply("#232136")}\x1b\\`;
          else if (palette[Number(match[2])]) {
            reply += `\x1b]4;${match[2]};${rgbReply(palette[Number(match[2])]!)}\x1b\\`;
          }
          if (key === "4;5") answeredMagentaAt = Date.now();
        }
        if (reply) session.writeRaw(reply);
        const color = session
          .getTerminalData()
          .lines.flatMap((line) => line.spans)
          .find((entry) => entry.text.includes("feat-ahead*"))
          ?.fg?.toLowerCase();
        if (color && color !== colors.at(-1)) colors.push(color);
        if (until && color === until) break;
        if (colors.length && answeredMagentaAt && Date.now() - answeredMagentaAt > settleMs) break;
        await Bun.sleep(10);
      }
      expect(answeredMagentaAt, "Hunk asked for the terminal's magenta").toBeDefined();
      return colors;
    } finally {
      session.close();
    }
  }

  jjTest("in the terminal theme, bookmarks take the terminal's reported magenta", async () => {
    const colors = await readBookmarkColorsTest('theme = "terminal"', 10_000, "#ea9a97");
    expect(colors.at(-1)).toBe("#ea9a97");
  });

  jjTest("in a named theme, bookmarks keep their color when the terminal answers", async () => {
    const theme = '[theme]\nlight = "github-dark-default"\ndark = "github-dark-default"';
    const colors = await readBookmarkColorsTest(theme, 2_000);
    expect(colors).toHaveLength(1);
    expect(colors[0]).not.toBe("#ea9a97");
  });
});
