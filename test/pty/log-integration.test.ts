import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session } from "tuistory";
import { measureTextWidth } from "../../packages/hunk/src/ui/lib/text";
import { expectGroupedTimelineTestColumn } from "../helpers/historyTimeline";
import { createPtyHarness, rightmostColumnOf, rowCellBackgrounds, sleep } from "./harness";

const harness = createPtyHarness();
const tempDirs: string[] = [];
setDefaultTimeout(45_000);

/** Run one Git fixture command with deterministic author identity. */
function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "History Tester",
      GIT_AUTHOR_EMAIL: "history@example.com",
      GIT_COMMITTER_NAME: "History Tester",
      GIT_COMMITTER_EMAIL: "history@example.com",
      ...env,
    },
  });
  if (proc.exitCode !== 0) throw new Error(proc.stderr?.toString() ?? "Git fixture failed.");
}

/** Return from review only after history-specific chrome replaces the shared commit title. */
async function returnToHistory(session: Session) {
  return harness.pressAndWaitForSnapshot(
    session,
    "q",
    (text) =>
      text.includes("Git history") && (text.includes("Enter Open") || /\[[ x]\]/.test(text)),
    15_000,
  );
}

/** Create two commits whose selected diff is visible in ordinary Hunk review. */
function createHistoryRepo() {
  const cwd = mkdtempSync(join(tmpdir(), "hunk-log-pty-"));
  tempDirs.push(cwd);
  git(cwd, ["init", "-q"]);
  writeFileSync(join(cwd, "history.ts"), "export const historyValue = 'first';\n");
  writeFileSync(join(cwd, "root-only.ts"), "export const rootOnly = true;\n");
  git(cwd, ["add", "history.ts", "root-only.ts"]);
  const firstDate = new Date(2026, 8, 5, 12).toISOString();
  git(cwd, ["commit", "-qm", "First history commit"], {
    GIT_AUTHOR_DATE: firstDate,
    GIT_COMMITTER_DATE: firstDate,
  });
  writeFileSync(join(cwd, "history.ts"), "export const historyValue = 'second';\n");
  const secondDate = new Date(2026, 8, 6, 12).toISOString();
  git(cwd, ["commit", "-qam", "Second history commit", "-m", "Responsive description"], {
    GIT_AUTHOR_DATE: secondDate,
    GIT_COMMITTER_DATE: secondDate,
  });
  return cwd;
}

/** Clone the ordinary history fixture into a repository with no working tree. */
function createBareHistoryRepo() {
  const source = createHistoryRepo();
  const cwd = mkdtempSync(join(tmpdir(), "hunk-log-bare-pty-"));
  tempDirs.push(cwd);
  git(cwd, ["clone", "-q", "--bare", source, "."]);
  return cwd;
}

/** Create a merge whose second-parent comparison exposes only the main-side file. */
function createMergeHistoryRepo() {
  const cwd = mkdtempSync(join(tmpdir(), "hunk-log-merge-pty-"));
  tempDirs.push(cwd);
  git(cwd, ["init", "-q"]);
  writeFileSync(join(cwd, "base.ts"), "export const base = true;\n");
  git(cwd, ["add", "base.ts"]);
  git(cwd, ["commit", "-qm", "Root"]);
  const defaultBranch = Bun.spawnSync(["git", "branch", "--show-current"], {
    cwd,
    stdout: "pipe",
  })
    .stdout.toString()
    .trim();
  git(cwd, ["checkout", "-qb", "side"]);
  writeFileSync(join(cwd, "side.ts"), "export const side = true;\n");
  git(cwd, ["add", "side.ts"]);
  git(cwd, ["commit", "-qm", "Side"]);
  git(cwd, ["checkout", "-q", defaultBranch]);
  writeFileSync(join(cwd, "main.ts"), "export const main = true;\n");
  git(cwd, ["add", "main.ts"]);
  git(cwd, ["commit", "-qm", "Main"]);
  git(cwd, ["merge", "--no-ff", "-qm", "Merge side", "side"]);
  return cwd;
}

/** Run JJ against an isolated history fixture with a deterministic identity. */
function jj(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [
      "jj",
      "--config",
      'user.name="Workspace Tester"',
      "--config",
      'user.email="workspace@example.com"',
      ...args,
    ],
    {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

/** Create stable occupied commits so workspace moves change labels without rewriting history. */
function createWorkspaceHistoryTestRepo(workspaceName = "peer") {
  const root = mkdtempSync(join(tmpdir(), "hunk-workspace-log-pty-"));
  tempDirs.push(root);
  const cwd = join(root, "default");
  jj(root, "git", "init", "--no-colocate", cwd);
  writeFileSync(join(cwd, "history.ts"), "export const value = 'ancestor';\n");
  jj(cwd, "commit", "-m", "Workspace ancestor");
  writeFileSync(join(cwd, "history.ts"), "export const value = 'current';\n");
  jj(cwd, "describe", "-m", "Workspace current");
  const currentId = jj(cwd, "log", "--no-graph", "-r", "@", "-T", "commit_id").trim();
  const ancestorId = jj(cwd, "log", "--no-graph", "-r", "@-", "-T", "commit_id").trim();
  jj(cwd, "bookmark", "create", "current", "-r", currentId);
  jj(cwd, "bookmark", "create", "ancestor", "-r", ancestorId);
  const peer = join(root, "peer");
  jj(cwd, "workspace", "add", "--name", workspaceName, "-r", currentId, peer);
  jj(peer, "edit", currentId);
  return { cwd, peer, currentId, ancestorId };
}

/** Send a click at actual terminal cells, including Shift range extension. */
function clickWorkspaceTestCell(session: Session, x: number, y: number, shift = false) {
  const button = shift ? 4 : 0;
  session.writeRaw(`\x1b[<${button};${x + 1};${y + 1}M\x1b[<${button};${x + 1};${y + 1}m`);
}

afterEach(() => {
  harness.cleanup();
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("bare repositories", () => {
  test("opens a commit from the log", async () => {
    const session = await harness.launchHunk({
      args: ["log", "--no-extensions"],
      cwd: createBareHistoryRepo(),
      cols: 100,
      rows: 20,
    });

    try {
      await session.waitForText(/Second history commit/, { timeout: 15_000 });
      await session.press("enter");
      await session.waitForText(/historyValue = 'second'/, { timeout: 15_000 });
      expect(await returnToHistory(session)).toContain("First history commit");
    } finally {
      session.close();
    }
  });
});

describe("direct revision reviews", () => {
  test("shows commit information for hunk show", async () => {
    const cwd = createHistoryRepo();
    const session = await harness.launchHunk({
      args: ["show", "HEAD", "--no-extensions"],
      cwd,
      cols: 100,
      rows: 20,
    });

    try {
      const review = await harness.waitForSnapshot(
        session,
        (text) =>
          text.includes("Second history commit") && text.includes("historyValue = 'second'"),
        15_000,
      );
      expect(review).toContain("historyValue = 'second'");
      expect(review).toMatch(/Second history commit.*[0-9a-f]{8}\s+⧉/);
      expect(review).toMatch(/history · (?:in .*|.* ago)/);
    } finally {
      session.close();
    }
  });

  test("shows included commits for a direct revision comparison", async () => {
    const cwd = createHistoryRepo();
    writeFileSync(join(cwd, "history.ts"), "export const historyValue = 'third';\n");
    git(cwd, ["commit", "-qam", "Third history commit"]);
    const session = await harness.launchHunk({
      args: ["diff", "HEAD~2", "HEAD", "--no-extensions"],
      cwd,
      cols: 100,
      rows: 20,
    });

    try {
      const review = await session.waitForText(/Third history commit/, { timeout: 15_000 });
      expect(review).toContain("Second history commit");
      expect(review).toContain("historyValue = 'third'");
      expect(review.match(/[0-9a-f]{8} ⧉/g)).toHaveLength(2);
    } finally {
      session.close();
    }
  });
});

describe("interactive hunk log", () => {
  test("uses the root theme despite a conflicting show override", async () => {
    const cwd = createHistoryRepo();
    const configHome = mkdtempSync(join(tmpdir(), "hunk-log-theme-scope-"));
    tempDirs.push(configHome);
    mkdirSync(join(configHome, "hunk"), { recursive: true });
    writeFileSync(
      join(configHome, "hunk", "config.toml"),
      'theme = "nord"\nprompt_save_view_preferences = false\n[show]\ntheme = "github-dark-dimmed"\n',
    );
    const session = await harness.launchHunk({
      args: ["log", "--no-extensions"],
      cwd,
      cols: 100,
      rows: 24,
      env: { XDG_CONFIG_HOME: configHome, NO_COLOR: undefined, TERM: "xterm-256color" },
    });
    try {
      await session.waitForText(/Second history commit/, { timeout: 15_000 });
      expect(await session.text({ only: { foreground: "#d8dee9" } })).toContain(
        "Second history commit",
      );
      const picker = await harness.pressAndWaitForSnapshot(
        session,
        "t",
        (text) => /nord.*active/.test(text),
        15_000,
      );
      expect(picker).toMatch(/nord.*active/);
      await session.press("escape");
      await session.press("q");
    } finally {
      session.close();
    }
  });

  test("cancels a slow bundled Git review without blocking terminal input", async () => {
    const cwd = createHistoryRepo();
    const binDir = mkdtempSync(join(tmpdir(), "hunk-slow-git-bin-"));
    tempDirs.push(binDir);
    const gitPath = Bun.which("git");
    if (!gitPath) throw new Error("Git is required for the PTY history fixture.");
    const wrapper = join(binDir, "git");
    writeFileSync(
      wrapper,
      `#!/bin/sh\ncase " $* " in *" show "*|*" diff "*) sleep 10 ;; esac\nexec ${JSON.stringify(gitPath)} "$@"\n`,
    );
    chmodSync(wrapper, 0o755);
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 100,
      rows: 20,
      env: { PATH: `${binDir}:${process.env.PATH ?? ""}` },
    });

    try {
      await session.waitForText(/Second history commit/, { timeout: 15_000 });
      await harness.pressAndWaitForText(session, "enter", /Preparing review/, { timeout: 5_000 });
      const cancelledAt = Date.now();
      session.writeRaw("\x03");
      while (
        !session.getRawOutput().slice(-2_000).includes("\x1b[?1049l") &&
        Date.now() - cancelledAt < 3_000
      ) {
        await Bun.sleep(25);
      }
      expect(Date.now() - cancelledAt).toBeLessThan(3_000);
      expect(session.getRawOutput().slice(-2_000)).toContain("\x1b[?1049l");
      expect(session.getRawOutput()).not.toContain("historyValue = 'second'");
    } finally {
      session.writeRaw("\x03");
    }
  });

  test("opens an inclusive root range and retains it when returning", async () => {
    const cwd = createHistoryRepo();
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 100,
      rows: 20,
    });

    try {
      const history = await session.waitForText(/Second history commit/, { timeout: 15_000 });
      const rootRowIndex = history
        .split("\n")
        .findIndex((line) => line.includes("First history commit"));
      session.writeRaw("v");
      await session.waitForText(/Review range: 1/, { timeout: 5_000 });
      session.writeRaw("j");
      await session.waitForText(/Review range: 2/, { timeout: 5_000 });
      const review = await harness.pressAndWaitForText(session, "enter", /rootOnly = true/, {
        timeout: 15_000,
      });
      expect(review).toContain("historyValue = 'second'");
      expect(review).toContain("Second history commit");
      expect(review).toContain("First history commit");
      expect(review).toMatch(/history · .* ago\s+[0-9a-f]{8} ⧉/);
      await harness.pressAndWaitForText(session, "q", /Review range: 2/, { timeout: 15_000 });

      // Escape collapses visual mode before direct Shift selection starts another range.
      await harness.pressAndWaitForSnapshot(
        session,
        "escape",
        (text) => !text.includes("Review range:"),
        5_000,
      );
      session.writeRaw("k");

      // SGR mouse modifier bit 4 forwards Shift+click through capable terminals.
      session.writeRaw(`\x1b[<4;50;${rootRowIndex + 1}M\x1b[<4;50;${rootRowIndex + 1}m`);
      await session.waitForText(/Review range: 2/, { timeout: 5_000 });
      await session.press("q");
    } finally {
      session.close();
    }
  });

  test("opens the selected immutable commit and returns to the retained history", async () => {
    const cwd = createHistoryRepo();
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 100,
      rows: 20,
    });

    try {
      const history = await session.waitForText(/Second history commit/, {
        timeout: 15_000,
      });
      expect(history).toContain("First history commit");
      expect(history).toContain("File  View  Navigate  Commit  Help");
      expect(history).toContain("Enter Open");

      // Mouse and keyboard share the same menu model and actions.
      session.writeRaw("\x1b[<0;2;1M\x1b[<0;2;1m");
      await session.waitForText(/Open selection/, { timeout: 5_000 });
      await session.press("right");
      await harness.pressAndWaitForText(session, "enter", /Theme selector/, { timeout: 5_000 });
      await session.press("down");
      await harness.pressAndWaitForText(session, "enter", /Second history commit/, {
        timeout: 5_000,
      });

      // The first row's right-aligned commit id opens immediately without a double-click.
      const physicalLines = session
        .getTerminalData()
        .lines.map((line) => line.spans.map((span) => span.text).join(""));
      const firstRowIndex = physicalLines.findIndex((line) =>
        line.includes("Second history commit"),
      );
      const firstRow = physicalLines[firstRowIndex] ?? "";
      const commitColumn = firstRow.search(/[0-9a-f]{8}\s+⧉\s*$/);
      expect(commitColumn).toBeGreaterThan(0);
      const transitionOutputStart = session.getRawOutput().length;
      session.writeRaw(
        `\x1b[<0;${commitColumn + 1};${firstRowIndex + 1}M\x1b[<0;${commitColumn + 1};${firstRowIndex + 1}m`,
      );
      const review = await session.waitForText(/historyValue = 'second'/, {
        timeout: 15_000,
      });
      expect(review).toContain("history.ts");
      expect(review).toMatch(/Second history commit.*[0-9a-f]{8}\s+⧉/);
      expect(review).toMatch(/history · (?:in .*|.* ago)/);
      expect(review).not.toContain("history · Git");
      expect(session.getRawOutput().slice(transitionOutputStart)).not.toContain("\x1b[?1049l");

      const returnOutputStart = session.getRawOutput().length;
      const returned = await harness.pressAndWaitForSnapshot(
        session,
        "q",
        (text) => text.includes("Second history commit") && text.includes("Enter Open"),
        15_000,
      );
      expect(returned).toContain("Enter Open");
      expect(session.getRawOutput().slice(returnOutputStart)).not.toContain("\x1b[?1049l");

      // The adjacent icon copies without opening the review.
      session.writeRaw(
        `\x1b[<0;${commitColumn + 10};${firstRowIndex + 1}M\x1b[<0;${commitColumn + 10};${firstRowIndex + 1}m`,
      );
      await session.waitForText(/Copied [0-9a-f]{8}/, { timeout: 5_000 });

      // Scrolling the history body dismisses an open dropdown before scrolling the view.
      await harness.pressAndWaitForText(session, "f10", /Open selection/, { timeout: 5_000 });
      session.writeRaw("\x1b[<65;50;5M");
      await harness.waitForSnapshot(session, (text) => !text.includes("Open selection"), 5_000);

      // Clicking outside the id selects the second row without opening it.
      await session.click("First history commit");
      const rootReview = await harness.pressAndWaitForText(
        session,
        "enter",
        /historyValue = 'first'/,
        { timeout: 15_000 },
      );
      expect(rootReview).toContain("history.ts");
      await returnToHistory(session);

      // A command key closes an open menu and falls through to canonical dispatch.
      await harness.pressAndWaitForText(session, "f10", /Open selection/, { timeout: 5_000 });
      session.writeRaw("k\r");
      await session.waitForText(/historyValue = 'second'/, { timeout: 15_000 });
      await returnToHistory(session);

      // Opening again without moving proves return restored the immutable-id selection. The
      // coalesced trailing q must be consumed by the log transition rather than closing the child.
      session.writeRaw("\rq");
      await session.waitForText(/historyValue = 'second'/, { timeout: 15_000 });
      await returnToHistory(session);
      await session.press("q");
    } finally {
      session.close();
    }
  });

  test("searches commits through the status-line prompt and repeats the query", async () => {
    const cwd = createHistoryRepo();
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 100,
      rows: 20,
    });

    try {
      await session.waitForText(/Second history commit/, { timeout: 15_000 });
      await session.waitForText(/Git · 2 commits/, { timeout: 5_000 });

      // `/` opens a real inline input with a placeholder; typing paints in place.
      session.writeRaw("/");
      await harness.waitForSnapshot(session, (text) => text.includes("/ search commits"), 5_000);
      await session.type("first");
      await harness.waitForSnapshot(session, (text) => text.includes("/ first"), 5_000);

      // While the prompt is open, a bound key is text rather than a command.
      await session.type("q");
      await harness.waitForSnapshot(session, (text) => text.includes("/ firstq"), 5_000);
      await session.press("backspace");

      // Enter selects the match, closes the prompt, and leaves the query on the row.
      await session.press("enter");
      const found = await harness.waitForSnapshot(
        session,
        (text) => !text.includes("/ first") && text.includes("/first"),
        5_000,
      );
      expect(found).toContain("Git · 2 commits");
      await session.press("enter");
      const review = await session.waitForText(/historyValue = 'first'/, { timeout: 15_000 });
      expect(review).toContain("First history commit");
      await returnToHistory(session);

      // Reopening starts from the retained query; Escape clears a non-empty buffer first, then
      // leaves the prompt on the second press without touching the retained query.
      session.writeRaw("/");
      await harness.waitForSnapshot(session, (text) => text.includes("/ first"), 5_000);
      await session.press("escape");
      await harness.waitForSnapshot(session, (text) => text.includes("/ search commits"), 5_000);
      await session.press("escape");
      const closed = await harness.waitForSnapshot(
        session,
        (text) => !text.includes("/ search commits"),
        5_000,
      );
      expect(closed).toContain("/first");
    } finally {
      session.close();
    }
  });

  test("resolves canonical history command remaps from user keybindings", async () => {
    const cwd = createHistoryRepo();
    const configHome = mkdtempSync(join(tmpdir(), "hunk-log-keybindings-"));
    tempDirs.push(configHome);
    const configDir = join(configHome, "hunk");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "config.toml"),
      '[keybindings]\n"hunk.history.nextCommit" = "ctrl+n"\n"hunk.history.startVisualSelection" = "x"\n',
    );
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 100,
      rows: 20,
      env: { XDG_CONFIG_HOME: configHome },
    });

    try {
      const remapped = await session.waitForText(/Second history commit/, { timeout: 15_000 });
      expect(remapped).toContain("x Review range");
      expect(remapped).not.toContain("v Review range");
      session.writeRaw("x");
      await session.waitForText(/Review range: 1/, { timeout: 5_000 });
      await harness.pressAndWaitForSnapshot(
        session,
        "escape",
        (text) => !text.includes("Review range:"),
      );
      await session.press("down");
      await harness.pressAndWaitForText(session, "enter", /historyValue = 'second'/, {
        timeout: 15_000,
      });
      await returnToHistory(session);
      session.writeRaw("\x0e");
      await harness.pressAndWaitForText(session, "enter", /historyValue = 'first'/, {
        timeout: 15_000,
      });
      await returnToHistory(session);
      await session.press("q");
    } finally {
      session.close();
    }
  });

  test("prompts to save a changed theme when the history session quits", async () => {
    const cwd = createHistoryRepo();
    const configHome = mkdtempSync(join(tmpdir(), "hunk-log-view-preferences-"));
    tempDirs.push(configHome);
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 100,
      rows: 20,
      env: { XDG_CONFIG_HOME: configHome },
    });

    try {
      await session.waitForText(/Second history commit/, { timeout: 15_000 });
      await harness.pressAndWaitForText(session, "t", /Theme selector/, { timeout: 5_000 });
      await session.press("down");
      await session.press("enter");
      const prompt = await harness.pressAndWaitForText(session, "q", /Save view preferences\?/, {
        timeout: 5_000,
      });
      expect(prompt).toContain('- theme = "github-dark-default"');
      expect(prompt).toContain('+ theme = "github-dark-dimmed"');

      await session.press("s");
      const configPath = join(configHome, "hunk", "config.toml");
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !existsSync(configPath)) await Bun.sleep(50);
      expect(readFileSync(configPath, "utf8")).toContain('theme = "github-dark-dimmed"');
    } finally {
      session.close();
    }
  });

  test("retains changed review layout across repeated history reviews", async () => {
    const cwd = createHistoryRepo();
    const configHome = mkdtempSync(join(tmpdir(), "hunk-log-layout-preferences-"));
    tempDirs.push(configHome);
    const configDir = join(configHome, "hunk");
    const configPath = join(configDir, "config.toml");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(configPath, 'mode = "split"\n');
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 120,
      rows: 20,
      env: { XDG_CONFIG_HOME: configHome },
    });

    try {
      await session.waitForText(/Second history commit/, { timeout: 15_000 });
      const split = await harness.pressAndWaitForText(session, "enter", /historyValue = 'second'/, {
        timeout: 15_000,
      });
      expect(split).toMatch(/▌.*▌/);

      // Preserve the coalesced layout-and-return input; only history chrome proves q committed.
      session.writeRaw("1q");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("Git history") && text.includes("Enter Open"),
        15_000,
      );

      const retained = await harness.pressAndWaitForSnapshot(
        session,
        "enter",
        (text) => !/▌.*▌/.test(text) && text.includes("historyValue = 'second'"),
        15_000,
      );
      expect(retained).not.toMatch(/▌.*▌/);

      await returnToHistory(session);
      const prompt = await harness.pressAndWaitForText(session, "q", /Save view preferences\?/, {
        timeout: 5_000,
      });
      expect(prompt).toContain('- mode = "split"');
      expect(prompt).toContain('+ mode = "unified"');

      await session.press("q");
      expect(readFileSync(configPath, "utf8")).toBe('mode = "split"\n');
    } finally {
      session.close();
    }
  });

  test("adapts GitHub-style grouped rows and right-aligned ids on resize", async () => {
    const cwd = createHistoryRepo();
    const displayId = Bun.spawnSync(["git", "rev-parse", "--short=8", "HEAD"], {
      cwd,
      stdout: "pipe",
    })
      .stdout.toString()
      .trim();
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 110,
      rows: 20,
    });
    try {
      const wide = await session.waitForText(/Commits on Sep 6, 2026/, { timeout: 15_000 });
      expect(wide).toContain("history ·");
      expect(wide).toContain("○─ Commits on Sep 6, 2026");
      expect(wide).toContain("Commits on Sep 5, 2026");
      expect(wide).toMatch(/Commits on Sep 6, 2026\n\s*│\s*\n\s+│\s+Second history commit/);
      expectGroupedTimelineTestColumn(wide, ["Second history commit", "First history commit"], 3);
      expect(wide).not.toContain("Responsive description");
      expect(rightmostColumnOf(wide, displayId)).toBeGreaterThan(95);

      session.writeRaw("t");
      await session.waitForText(/Theme selector/, { timeout: 5_000 });
      await harness.pressAndWaitForText(session, "escape", /Commits on Sep 6, 2026/, {
        timeout: 5_000,
      });

      session.resize({ cols: 70, rows: 20 });
      await harness.waitForSnapshot(
        session,
        (text) =>
          text.includes("Second history commit") &&
          text.includes("history ·") &&
          rightmostColumnOf(text, displayId) > 55 &&
          rightmostColumnOf(text, displayId) < 70,
        5_000,
      );
      const medium = await session.text({ immediate: true });
      expectGroupedTimelineTestColumn(medium, ["Second history commit", "First history commit"], 3);
      expect(medium).toContain("○─ Commits on Sep 6, 2026");
      expect(medium).toContain("history ·");
      expect(rightmostColumnOf(medium, displayId)).toBeGreaterThan(55);
      session.resize({ cols: 42, rows: 18 });
      await harness.waitForSnapshot(
        session,
        (text) =>
          text.includes("Second history com") &&
          !text.includes("2026-") &&
          rightmostColumnOf(text, displayId) > 27 &&
          rightmostColumnOf(text, displayId) < 42,
        5_000,
      );
      const narrow = await session.text({ immediate: true });
      expectGroupedTimelineTestColumn(narrow, ["Second history com", "First history commit"], 3);
      expect(narrow).toContain("○─ Commits on Sep 6, 2026");
      const narrowCommitLine = narrow
        .split("\n")
        .find((line) => line.includes("Second history com"));
      expect(narrow).toContain("history ·");
      expect(narrowCommitLine).toContain(displayId);
      expect(narrowCommitLine?.trimStart()).toStartWith("│");
      expect(rightmostColumnOf(narrow, displayId)).toBeGreaterThan(27);
      await session.press("q");
    } finally {
      session.close();
    }
  });

  test("forces static scrollback output on a terminal", async () => {
    const cwd = createHistoryRepo();
    const session = await harness.launchHunk({
      args: ["log", "--static", "--color", "never", "--no-extensions"],
      cwd,
      cols: 80,
      rows: 24,
    });
    try {
      const output = await session.waitForText(/Author: History Tester/, { timeout: 15_000 });
      expect(output).toContain("Second history commit");
      expect(output).not.toContain("File  View  Navigate");
    } finally {
      session.close();
    }
  });

  test("uses an ASCII timeline by default and preserves the optional graph view", async () => {
    const cwd = createHistoryRepo();
    const session = await harness.launchHunk({
      args: ["log", "--ascii", "--no-extensions"],
      cwd,
      cols: 80,
      rows: 16,
      env: { TERM: "dumb", NO_COLOR: "" },
    });
    try {
      const history = await session.waitForText(/Second history commit/, { timeout: 15_000 });
      expect(history).toContain("o- Commits on Sep 6, 2026");
      expect(history).toContain("|");
      expectGroupedTimelineTestColumn(
        history,
        ["Second history commit", "First history commit"],
        3,
        {
          ascii: true,
        },
      );

      await session.press("f10");
      await session.press("right");
      await session.press("down");
      const graph = await harness.pressAndWaitForSnapshot(
        session,
        "enter",
        (text) => text.includes("*") && !text.includes("Commits on Sep 6, 2026"),
        5_000,
      );
      expect(graph).not.toContain("●");
      await session.press("q");
    } finally {
      session.close();
    }
  });

  test("refreshes and shows the new commit above the focused one", async () => {
    const cwd = createHistoryRepo();
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 90,
      // Leave room for three dated cards beside ordinary selection controls.
      rows: 20,
    });
    try {
      await session.waitForText(/Second history commit/, { timeout: 15_000 });
      writeFileSync(join(cwd, "history.ts"), "export const historyValue = 'third';\n");
      git(cwd, ["commit", "-qam", "Third history commit"]);
      const refreshed = await harness.pressAndWaitForText(
        session,
        ["ctrl", "r"],
        /History refreshed/,
        {
          timeout: 15_000,
        },
      );
      expect(refreshed).toMatch(
        /Third history commit[\s\S]*Second history commit[\s\S]*First history commit/,
      );
      await session.press("q");
    } finally {
      session.close();
    }
  });

  test("keeps automatic history refresh opt-in and reveals new commits when enabled", async () => {
    const cwd = createHistoryRepo();
    const session = await harness.launchHunk({
      // No safety check runs within this test, so only a file event can bring the commit.
      env: { HUNK_TEST_HISTORY_WATCH_POLL_MS: "60000" },
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 90,
      // Leave room for three dated cards beside ordinary selection controls.
      rows: 20,
    });
    try {
      const initial = await session.waitForText(/Second history commit/, { timeout: 15_000 });
      const initialLines = initial.split("\n");
      const initialRow = initialLines.findIndex((line) => line.includes("Second history commit"));
      const headSummary = initialLines[initialRow + 1]!.match(/\([^()]+\)/)?.[0];
      expect(headSummary).toBeDefined();
      await harness.pressAndWaitForText(session, "f10", /Auto-refresh history: off/, {
        timeout: 5_000,
      });
      await session.click("Auto-refresh history:");
      await session.press("f10");
      await session.waitForText(/Auto-refresh history: on/, { timeout: 5_000 });
      await sleep(500);

      writeFileSync(join(cwd, "history.ts"), "export const historyValue = 'third';\n");
      git(cwd, ["commit", "-qam", "Third history commit"]);
      await sleep(750);
      const blocked = await session.text({ immediate: true });
      expect(blocked).not.toContain("Third history commit");
      expect(blocked).toContain(headSummary!);
      expect(blocked).not.toContain("History refreshed.");
      await session.press("escape");
      const refreshed = await session.waitForText(/History refreshed\./, { timeout: 5_000 });
      expect(refreshed).toMatch(/Third history commit[\s\S]*Second history commit/);

      await session.press("f10");
      await session.click("Auto-refresh history:");
      await session.press("f10");
      await session.waitForText(/Auto-refresh history: off/, { timeout: 5_000 });
      await session.press("escape");
      writeFileSync(join(cwd, "history.ts"), "export const historyValue = 'fourth';\n");
      git(cwd, ["commit", "-qam", "Fourth history commit"]);
      await sleep(750);
      await session.press("home");
      const stillThird = await session.waitForText(/Third history commit/);
      expect(stillThird).not.toContain("Fourth history commit");
      await session.press("q");
    } finally {
      session.close();
    }
  });

  test("starts history auto-refresh from repository config and keeps F10 session-local", async () => {
    const cwd = createHistoryRepo();
    mkdirSync(join(cwd, ".hunk"), { recursive: true });
    writeFileSync(join(cwd, ".hunk", "config.toml"), "history_auto_refresh = true\n");
    const session = await harness.launchHunk({
      // No safety check runs within this test, so only a file event can bring the commit.
      env: { HUNK_TEST_HISTORY_WATCH_POLL_MS: "60000" },
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 90,
      // Leave room for three dated cards beside ordinary selection controls.
      rows: 20,
    });
    try {
      await session.waitForText(/Second history commit/, { timeout: 15_000 });
      await harness.pressAndWaitForText(session, "f10", /Auto-refresh history: on/, {
        timeout: 5_000,
      });
      await session.press("escape");
      await sleep(500);

      writeFileSync(join(cwd, "history.ts"), "export const historyValue = 'third';\n");
      git(cwd, ["commit", "-qam", "Third history commit"]);
      const refreshed = await session.waitForText(/History refreshed\./, { timeout: 5_000 });
      expect(refreshed).toMatch(/Third history commit[\s\S]*Second history commit/);

      await session.press("f10");
      await session.click("Auto-refresh history:");
      await session.press("f10");
      await session.waitForText(/Auto-refresh history: off/, { timeout: 5_000 });
      expect(readFileSync(join(cwd, ".hunk", "config.toml"), "utf8")).toBe(
        "history_auto_refresh = true\n",
      );
      await session.press("escape");
      await session.press("q");
    } finally {
      session.close();
    }
  });

  test("starts history in Graph view from repository config and keeps the View toggle session-local", async () => {
    const cwd = createHistoryRepo();
    const configPath = join(cwd, ".hunk", "config.toml");
    mkdirSync(join(cwd, ".hunk"), { recursive: true });
    writeFileSync(configPath, "history_graph = true\n");
    const session = await harness.launchHunk({
      args: ["log", "--ascii", "--no-extensions"],
      cwd,
      cols: 80,
      rows: 16,
      env: { TERM: "dumb", NO_COLOR: "" },
    });
    try {
      const first = await session.waitForText(/Second history commit/, { timeout: 15_000 });
      expect(first).toContain("*");
      expect(first).not.toContain("Commits on");

      await harness.pressAndWaitForText(session, "enter", /historyValue = 'second'/, {
        timeout: 15_000,
      });
      const returnedToGraph = await returnToHistory(session);
      expect(returnedToGraph).toContain("*");
      expect(returnedToGraph).not.toContain("Commits on");

      await session.press("f10");
      const checked = await harness.pressAndWaitForText(session, "right", /\[x\] Graph view/, {
        timeout: 5_000,
      });
      expect(checked).toContain("[x] Graph view");
      await session.press("down");
      const timeline = await harness.pressAndWaitForText(
        session,
        "enter",
        /o- Commits on Sep 6, 2026/,
        { timeout: 5_000 },
      );
      expect(timeline).toContain("o- Commits on Sep 6, 2026");

      await session.press("f10");
      const unchecked = await harness.pressAndWaitForText(session, "right", /\[ \] Graph view/, {
        timeout: 5_000,
      });
      expect(unchecked).toContain("[ ] Graph view");
      await session.press("escape");

      await harness.pressAndWaitForText(session, "enter", /historyValue = 'second'/, {
        timeout: 15_000,
      });
      const returnedToTimeline = await returnToHistory(session);
      expect(returnedToTimeline).toContain("o- Commits on Sep 6, 2026");

      await session.press("q");
      await session.waitIdle();
      expect(readFileSync(configPath, "utf8")).toBe("history_graph = true\n");
    } finally {
      session.close();
    }
  });

  (Bun.which("jj") ? test : test.skip)(
    "starts JJ history in Graph view from user config with hidden-ancestor markers",
    async () => {
      const { cwd, env } = createHk93PtyTestRepo();
      mkdirSync(join(env.XDG_CONFIG_HOME, "hunk"), { recursive: true });
      writeFileSync(join(env.XDG_CONFIG_HOME, "hunk", "config.toml"), "history_graph = true\n");
      const session = await harness.launchHunk({
        args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
        cwd,
        env,
        cols: 80,
        rows: 26,
      });
      try {
        const first = await session.waitForText(/~ older history hidden/, { timeout: 15_000 });
        for (const subject of [
          "Feature current work",
          "Mainline boundary",
          "Old-based branch",
          "Protected branch",
        ])
          expect(first).toContain(subject);
        expect(first).toMatch(/●\s+Feature current work/);
        expect(first).not.toContain("Commits on");
        // The waited-for text is the pinned notice; these are the `~` stubs drawn where history is cut.
        expect(first.split("\n").filter((line) => /^\s*(│\s+)?~\s*$/.test(line))).toHaveLength(2);

        await session.press("f10");
        const checked = await harness.pressAndWaitForText(session, "right", /\[x\] Graph view/, {
          timeout: 5_000,
        });
        expect(checked).toContain("[x] Graph view");
        await session.press("escape");
        await session.press("q");
      } finally {
        session.close();
      }
    },
  );

  test("defers refresh while the search prompt is active and keeps the query", async () => {
    const cwd = createHistoryRepo();
    const session = await harness.launchHunk({
      // No safety check runs within this test, so only a file event can bring the commit.
      env: { HUNK_TEST_HISTORY_WATCH_POLL_MS: "60000" },
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 90,
      // Leave room for three dated cards beside ordinary selection controls.
      rows: 20,
    });
    try {
      const initial = await session.waitForText(/Second history commit/, { timeout: 15_000 });
      const initialLines = initial.split("\n");
      const initialRow = initialLines.findIndex((line) => line.includes("Second history commit"));
      const headSummary = initialLines[initialRow + 1]!.match(/\([^()]+\)/)?.[0];
      expect(headSummary).toBeDefined();
      await session.press("f10");
      await session.click("Auto-refresh history:");
      await session.press("f10");
      await session.waitForText(/Auto-refresh history: on/, { timeout: 5_000 });
      await session.press("escape");

      session.writeRaw("/");
      await harness.waitForSnapshot(session, (text) => text.includes("/ search commits"), 5_000);
      await session.type("Sec");
      await harness.waitForSnapshot(session, (text) => text.includes("/ Sec"), 5_000);
      writeFileSync(join(cwd, "history.ts"), "export const historyValue = 'third';\n");
      git(cwd, ["commit", "-qam", "Search prompt refresh"]);
      await sleep(750);
      const prompt = await session.text({ immediate: true });
      expect(prompt).toContain("/ Sec");
      expect(prompt).not.toContain("Search prompt refresh");
      expect(prompt).toContain(headSummary!);
      expect(prompt).not.toContain("History refreshed.");

      await session.press("enter");
      const refreshed = await session.waitForText(/History refreshed\./, { timeout: 5_000 });
      expect(refreshed).toContain("/Sec");
      expect(refreshed).toMatch(/Search prompt refresh[\s\S]*Second history commit/);
      await session.press("q");
    } finally {
      session.close();
    }
  });

  test("keeps auto-refresh enabled across an embedded review", async () => {
    const cwd = createHistoryRepo();
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 90,
      // Leave room for three dated cards beside ordinary selection controls.
      rows: 20,
    });
    try {
      await session.waitForText(/Second history commit/, { timeout: 15_000 });
      await session.press("f10");
      await session.click("Auto-refresh history:");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("Enter Open") && !text.includes("Auto-refresh history:"),
      );
      await session.press("f10");
      await session.waitForText(/Auto-refresh history: on/, { timeout: 5_000 });
      await session.press("escape");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("Enter Open") && !text.includes("Auto-refresh history:"),
      );

      await session.press("enter");
      await session.waitForText(/historyValue = 'second'/, { timeout: 15_000 });
      writeFileSync(join(cwd, "history.ts"), "export const historyValue = 'third';\n");
      git(cwd, ["commit", "-qam", "Third history commit"]);
      const history = await returnToHistory(session);
      expect(history).toContain("Second history commit");
      const refreshed = await session.waitForText(/History refreshed\./, { timeout: 15_000 });
      expect(refreshed).toMatch(/Third history commit[\s\S]*Second history commit/);
      await session.press("f10");
      await session.waitForText(/Auto-refresh history: on/, { timeout: 5_000 });
      await session.press("q");
    } finally {
      session.close();
    }
  });

  test("opens a merge against the provider-selected parent", async () => {
    const cwd = createMergeHistoryRepo();
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 100,
      // Tall enough for the whole Commit menu; its last entry is the one clicked here.
      rows: 24,
    });
    try {
      await session.waitForText(/Merge side/, { timeout: 15_000 });
      await session.press("f10");
      await session.press("right");
      await session.press("down");
      const graph = await harness.pressAndWaitForText(session, "enter", /╯/, { timeout: 5_000 });
      expect(graph).not.toContain("Commits on");

      await session.press("f10");
      await session.press("right");
      await session.press("right");
      await harness.pressAndWaitForText(session, "right", /Compare with parent/, {
        timeout: 5_000,
      });
      await session.click("Compare with parent…");
      await session.waitForText(/Compare with parent/, { timeout: 5_000 });
      session.writeRaw("\x1b[<65;50;10M");
      await session.waitIdle();
      const review = await harness.pressAndWaitForText(session, "enter", /main\.ts/, {
        timeout: 15_000,
      });
      expect(review).not.toContain("side.ts");
      await returnToHistory(session);
      await session.press("q");
    } finally {
      session.close();
    }
  });
});

/** Quote generated fixture paths as literal shell arguments. */
function quoteTestShellArgument(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** Wait for the provider's explicit paging handshake, not a guessed execution delay. */
async function waitForTestFile(path: string) {
  const deadline = Date.now() + 5_000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error("History provider did not reach its refresh gate.");
    await sleep(20);
  }
}

const refreshRaceTest = process.platform === "win32" ? test.skip : test;
const groupedRefreshTest = Bun.which("jj") ? test : test.skip;
groupedRefreshTest(
  "keeps the nearest feasible reading row after JJ authored-day rewrites",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "hunk-log-day-refresh-"));
    tempDirs.push(cwd);
    const jj = (...args: string[]) => {
      const result = Bun.spawnSync(
        [
          "jj",
          "--config",
          'user.name="History Tester"',
          "--config",
          'user.email="history@example.com"',
          ...args,
        ],
        { cwd, stdout: "pipe", stderr: "pipe" },
      );
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    jj("git", "init", "--no-colocate", ".");
    jj("describe", "-m", "Dated entry 0");
    for (let index = 1; index < 50; index += 1) jj("new", "-m", `Dated entry ${index}`);
    jj("metaedit", "-r", "all() ~ root()", "--author-timestamp", "2026-01-01T12:00:00Z");
    const identities = jj(
      "log",
      "--no-graph",
      "-r",
      "all() ~ root()",
      "-T",
      'change_id ++ "\\n"',
    ).split("\n");
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--all", "--color", "never", "--no-extensions"],
      cwd,
      cols: 90,
      // Retain the prior body budget beneath query and selection chrome.
      rows: 30,
    });
    try {
      await session.waitForText(/Dated entry 49/, { timeout: 15_000 });
      for (let index = 0; index < 8; index += 1) await session.press("down");
      session.resize({ cols: 90, rows: 47 });
      await session.waitIdle();
      const selectedPhysicalRow = () =>
        session.getTerminalData().lines.findIndex((line) =>
          line.spans
            .map((span) => span.text)
            .join("")
            .includes("Dated entry 41"),
        );
      const selectedRow = selectedPhysicalRow();
      expect(selectedRow).toBeGreaterThan(10);
      const selectedBackground = rowCellBackgrounds(session, selectedRow);
      jj(
        "metaedit",
        "-r",
        identities.slice(7).join(" | "),
        "--author-timestamp",
        "2026-01-06T12:00:00Z",
      );
      for (let index = 3; index < 7; index += 1)
        jj(
          "metaedit",
          "-r",
          identities[index]!,
          "--author-timestamp",
          `2026-01-0${index - 1}T12:00:00Z`,
        );
      await session.press(["ctrl", "r"]);
      const after = await session.waitForText(/History refreshed\./, { timeout: 15_000 });
      // Two-row entries plus rewritten day headers make the old row unreachable; both nearest
      // positions are two rows away, and the earlier whole-entry top wins the documented tie.
      expect(selectedPhysicalRow()).toBe(selectedRow + 2);
      expect(after).toContain("Commits on Jan 6");
      expect(rowCellBackgrounds(session, selectedPhysicalRow())).toEqual(selectedBackground);
    } finally {
      session.close();
    }
  },
);

refreshRaceTest(
  "keeps a newer keyboard selection while manual refresh stages provider history",
  async () => {
    const cwd = createHistoryRepo();
    const bin = join(cwd, "test-bin");
    mkdirSync(bin);
    const enabled = join(cwd, "delay-history");
    const started = join(cwd, "history-read-started");
    const release = join(cwd, "release-history");
    const realGit = Bun.which("git");
    if (!realGit) throw new Error("Git test executable missing.");
    const wrapper = join(bin, "git");
    writeFileSync(
      wrapper,
      `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = log ] && [ -e ${quoteTestShellArgument(enabled)} ] && [ ! -e ${quoteTestShellArgument(started)} ]; then\n    : > ${quoteTestShellArgument(started)}\n    while [ ! -e ${quoteTestShellArgument(release)} ]; do sleep 0.01; done\n  fi\ndone\nexec ${quoteTestShellArgument(realGit)} "$@"\n`,
    );
    chmodSync(wrapper, 0o755);
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 90,
      rows: 18,
      env: { PATH: bin + ":" + process.env.PATH },
    });
    try {
      await session.waitForText(/Second history commit/, { timeout: 15_000 });
      writeFileSync(join(cwd, "history.ts"), "export const historyValue = 'third';\n");
      git(cwd, ["commit", "-qam", "Third history commit"]);
      writeFileSync(enabled, "");
      await session.press(["ctrl", "r"]);
      await waitForTestFile(started);
      await session.press("down");
      writeFileSync(release, "");
      await session.waitForText(/History refreshed\./, { timeout: 15_000 });
      const review = await harness.pressAndWaitForText(session, "enter", /rootOnly = true/, {
        timeout: 15_000,
      });
      expect(review).toContain("root-only.ts");
      expect(review).toContain("First history commit");
    } finally {
      writeFileSync(release, "");
      session.close();
    }
  },
);

/** Create JJ work on mainline and old bases with a configured protected boundary. */
function createHk93PtyTestRepo() {
  const cwd = mkdtempSync(join(tmpdir(), "hunk-hk93-pty-"));
  const configHome = mkdtempSync(join(tmpdir(), "hunk-hk93-pty-config-"));
  const env: NodeJS.ProcessEnv & { XDG_CONFIG_HOME: string } = {
    ...process.env,
    XDG_CONFIG_HOME: configHome,
  };
  delete env.JJ_CONFIG;
  tempDirs.push(cwd, configHome);
  const jj = (...args: string[]) => {
    const result = Bun.spawnSync(
      [
        "jj",
        "--config",
        'user.name="History Tester"',
        "--config",
        'user.email="history@example.com"',
        ...args,
      ],
      { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  jj("git", "init", "--no-colocate", ".");
  jj("config", "set", "--repo", 'revset-aliases."trunk()"', "none()");
  const add = (bookmark: string, subject: string, parent: string) => {
    jj("new", parent);
    writeFileSync(join(cwd, `${bookmark}.ts`), `export const ${bookmark} = true;\n`);
    jj("describe", "-m", subject);
    const id = jj("log", "--no-graph", "-r", "@", "-T", "commit_id");
    jj("bookmark", "create", bookmark, "-r", id);
    return id;
  };
  const old = add("old", "Hidden older history", "root()");
  const main = add("main", "Mainline boundary", old);
  add("side", "Old-based branch", old);
  const protectedId = add("protected", "Protected branch", main);
  add("feature", "Feature current work", main);
  jj("config", "set", "--repo", 'revset-aliases."trunk()"', "main");
  jj("config", "set", "--repo", 'revset-aliases."immutable_heads()"', `main | ${protectedId}`);
  return { cwd, jj, env };
}

describe("HK-93 focused working history", () => {
  (Bun.which("jj") ? test : test.skip)(
    "HK-93 terminal cuts remain local through graph, resize, selection and real-parent review",
    async () => {
      const { cwd, env } = createHk93PtyTestRepo();
      const session = await harness.launchHunk({
        args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
        cwd,
        env,
        cols: 80,
        // Retain the prior body budget beneath query and selection chrome.
        rows: 30,
      });
      try {
        const initial = await session.waitForText(/~ older history hidden/, { timeout: 15_000 });
        for (const subject of [
          "Feature current work",
          "Mainline boundary",
          "Old-based branch",
          "Protected branch",
        ])
          expect(initial).toContain(subject);
        expect(initial).not.toContain("Hidden older history");
        expect(initial.match(/~ older history hidden/g)).toHaveLength(1);
        expect(initial.split("\n").filter((line) => line.trim() === "~")).toHaveLength(2);
        const stubRow = session.getTerminalData().lines.findIndex(
          (line) =>
            line.spans
              .map((span) => span.text)
              .join("")
              .trim() === "~",
        );
        expect(stubRow).toBeGreaterThan(0);
        session.writeRaw(`\x1b[<0;3;${stubRow + 1}M\x1b[<0;3;${stubRow + 1}m`);
        const review = await harness.pressAndWaitForText(
          session,
          "enter",
          /export const feature = true/,
          { timeout: 15_000 },
        );
        expect(review).not.toContain("export const old = true");
        await harness.pressAndWaitForSnapshot(
          session,
          "q",
          (text) => text.includes("F10 Menu") && text.includes("~ older history hidden"),
          15_000,
        );
        session.writeRaw("v");
        await session.waitForText(/Review range: 1/, { timeout: 5_000 });
        session.writeRaw("j");
        const refusedRange = await session.waitForText(
          /Multi-commit selection is unavailable[\s\S]*interleave commits\./,
          { timeout: 5_000 },
        );
        expect(refusedRange).not.toContain("Review range:");
        await session.press("f10");
        await session.press("right");
        await session.press("down");
        await session.press("enter");
        const graph = await harness.waitForSnapshot(
          session,
          (text) => text.includes("●") && text.includes("~ older history hidden"),
          5_000,
        );
        expect(graph).not.toContain("Hidden older history");
        session.resize({ cols: 40, rows: 20 });
        await harness.waitForSnapshot(
          session,
          (text) => text.includes("~ older history hidden"),
          5_000,
        );
        await session.press("end");
        const bottom = await harness.waitForSnapshot(
          session,
          (text) =>
            text.includes("Mainline boundary") &&
            text.split("\n").some((line) => line.trim().includes("~") && !line.includes("hidden")),
          5_000,
        );
        expect(bottom).not.toContain("Hidden older history");
        session.resize({ cols: 120, rows: 26 });
        await harness.waitForSnapshot(
          session,
          (text) => text.includes("Mainline boundary") && text.includes("~ older history hidden"),
          5_000,
        );
        const mainReview = await harness.pressAndWaitForText(
          session,
          "enter",
          /export const main = true/,
          { timeout: 15_000 },
        );
        expect(mainReview).not.toContain("export const old = true");
      } finally {
        session.close();
      }
    },
  );

  (Bun.which("jj") ? test : test.skip)(
    "HK-93 fallback survives transient copy and refresh and wraps without displacing status",
    async () => {
      const { cwd, jj, env } = createHk93PtyTestRepo();
      jj("config", "set", "--repo", 'revset-aliases."trunk()"', "none()");
      const session = await harness.launchHunk({
        args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
        cwd,
        env,
        cols: 80,
        rows: 28,
      });
      try {
        const initial = await session.waitForText(
          /Mainline unavailable; showing visible history./,
          { timeout: 15_000 },
        );
        expect(initial).toContain("Hidden older history");
        expect(initial).not.toContain("~ older history hidden");
        const copied = await harness.pressAndWaitForText(session, "y", /Copied/, {
          timeout: 5_000,
        });
        expect(copied).toContain("Mainline unavailable; showing visible history.");
        session.resize({ cols: 40, rows: 24 });
        const narrow = await harness.waitForSnapshot(
          session,
          (text) =>
            text.includes("Mainline unavailable; showing visible") &&
            text.includes("history.") &&
            text.includes("No explicit selection"),
          5_000,
        );
        expect(narrow).not.toContain("~ older history hidden");
        jj("config", "set", "--repo", 'revset-aliases."trunk()"', "main");
        session.resize({ cols: 120, rows: 28 });
        await session.waitIdle();
        await harness.pressAndWaitForText(session, ["ctrl", "r"], /History refreshed/, {
          timeout: 10_000,
        });
        const bounded = await session.text({ immediate: true });
        expect(bounded).not.toContain("Mainline unavailable");
        expect(bounded).not.toContain("Hidden older history");
        jj("config", "set", "--repo", 'revset-aliases."trunk()"', "unknown_function()");
        expect(() =>
          jj("log", "--no-graph", "-r", "present(trunk())", "-T", "commit_id"),
        ).toThrow();
        await harness.pressAndWaitForText(session, ["ctrl", "r"], /Config error:/, {
          timeout: 5_000,
        });
        expect(await session.text({ immediate: true })).toContain("~ older history hidden");
      } finally {
        session.close();
      }
    },
  );

  (Bun.which("jj") ? test : test.skip)(
    "HK-93 empty filtered fallback explains ambiguity without inventing cutoff rows",
    async () => {
      const { cwd, jj, env } = createHk93PtyTestRepo();
      jj("config", "set", "--repo", 'revset-aliases."trunk()"', "main | feature");
      const session = await harness.launchHunk({
        args: [
          "log",
          "--vcs",
          "jj",
          "--grep",
          "no-such-subject",
          "--color",
          "never",
          "--no-extensions",
        ],
        cwd,
        env,
        cols: 80,
        rows: 20,
      });
      try {
        const empty = await session.waitForText(/Mainline ambiguous; showing visible history./, {
          timeout: 15_000,
        });
        expect(empty).toContain("No commits found.");
        expect(empty).not.toContain("~ older history hidden");
      } finally {
        session.close();
      }
    },
  );

  (Bun.which("jj") ? test : test.skip)(
    "HK-93 allows visual range along one parent chain and refuses extending onto an interleaved branch",
    async () => {
      const { cwd, jj, env } = createHk93PtyTestRepo();
      jj("new", "feature");
      writeFileSync(join(cwd, "followup.ts"), "export const followup = true;\n");
      jj("describe", "-m", "Feature follow-up");
      const session = await harness.launchHunk({
        args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
        cwd,
        env,
        cols: 80,
        rows: 30,
      });
      try {
        await session.waitForText(/Feature follow-up/, { timeout: 15_000 });
        session.writeRaw("v");
        await session.waitForText(/Review range: 1/, { timeout: 5_000 });
        session.writeRaw("j");
        await session.waitForText(/Review range: 2/, { timeout: 5_000 });
        session.writeRaw("j");
        const refused = await session.waitForText(
          /Multi-commit selection is unavailable[\s\S]*interleave commits\./,
          { timeout: 5_000 },
        );
        expect(refused).toContain("Review range: 2");
        const review = await harness.pressAndWaitForText(
          session,
          "enter",
          /export const followup = true/,
          { timeout: 15_000 },
        );
        expect(review).toContain("export const feature = true");
        expect(review).not.toContain("export const protected = true");
      } finally {
        session.close();
      }
    },
  );
});

(Bun.which("jj") ? test : test.skip)(
  "HK-93 oversized cutoff tails are reachable with keyboard and mouse without inventing commits",
  async () => {
    const { cwd, jj, env } = createHk93PtyTestRepo();
    jj("config", "set", "--repo", 'revset-aliases."immutable_heads()"', "none()");
    const parents: string[] = [];
    for (let index = 0; index < 22; index += 1) {
      jj("new", "root()", "-m", `Older parent ${index}`);
      parents.push(jj("log", "--no-graph", "-r", "@", "-T", "commit_id"));
    }
    jj("new", ...parents, "-m", "Tall mainline boundary");
    const main = jj("log", "--no-graph", "-r", "@", "-T", "commit_id");
    jj("new", ...parents, "-m", "Tall cutoff commit");
    jj("config", "set", "--repo", 'revset-aliases."trunk()"', main);
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
      cwd,
      env,
      cols: 80,
      // Three more rows than before: the JJ history screen now shows its revset, mode and a gap.
      rows: 27,
    });
    try {
      const initial = await session.waitForText(/Tall cutoff commit/, { timeout: 15_000 });
      expect(initial).toContain("~ older history hidden");
      const first = await harness.pressAndWaitForText(session, "y", /Copied/, { timeout: 5_000 });
      const identity = first.match(/Copied commit ([0-9a-f]{8})/)?.[1];
      expect(identity).toBeDefined();
      await session.press("pagedown");
      const tail = await harness.waitForSnapshot(
        session,
        (text) => !text.includes("Tall cutoff commit") && text.includes("~ older history hidden"),
        5_000,
      );
      expect(tail.split("\n").filter((line) => line.trim() === "~").length).toBeGreaterThan(15);
      await session.press("y");
      expect(await session.text({ immediate: true })).toContain(`Copied commit ${identity}`);
      await session.press("pageup");
      await harness.waitForSnapshot(session, (text) => text.includes("Tall cutoff commit"), 5_000);
      await session.press("pagedown");
      await harness.waitForSnapshot(
        session,
        (text) => !text.includes("Tall cutoff commit") && text.includes("~ older history hidden"),
        5_000,
      );
      await session.scrollUp(1);
      await session.scrollUp(1);
      await harness.waitForSnapshot(session, (text) => text.includes("Tall cutoff commit"), 5_000);
      await session.press("y");
      expect(await session.text({ immediate: true })).toContain(`Copied commit ${identity}`);
      await session.press("pagedown");
      await session.press("pagedown");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("Tall mainline boundary"),
        5_000,
      );
      await session.press("pagedown");
      const boundaryTail = await harness.waitForSnapshot(
        session,
        (text) =>
          !text.includes("Tall mainline boundary") && text.includes("~ older history hidden"),
        5_000,
      );
      expect(boundaryTail.split("\n").filter((line) => line.trim() === "~").length).toBeGreaterThan(
        15,
      );
    } finally {
      session.close();
    }
  },
);

describe("HK-92 workspace history", () => {
  test("compact workspace rows resize and refresh pointer-only moves", async () => {
    const { cwd, peer, currentId, ancestorId } = createWorkspaceHistoryTestRepo();
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--all", "--no-extensions"],
      cwd,
      cols: 70,
      rows: 20,
    });
    try {
      const initial = await session.waitForText(/@default, @peer/, { timeout: 15_000 });
      const lines = initial.split("\n");
      const currentLine = lines.findIndex((line) => line.includes("Workspace current"));
      expect(lines[currentLine + 1]).toContain("(@, current)");
      expect(lines[currentLine + 1]).toContain("@default, @peer");
      const ancestorLine = lines.findIndex((line) => line.includes("Workspace ancestor"));
      expect(ancestorLine - currentLine).toBe(2);
      session.resize({ cols: 45, rows: 20 });
      const narrow = await harness.waitForSnapshot(
        session,
        (text) =>
          text.includes("@default, @peer") &&
          text.split("\n").every((line) => measureTextWidth(line) <= 45),
      );
      const narrowLines = narrow.split("\n");
      expect(
        narrowLines.findIndex((line) => line.includes("Workspace ancestor")) -
          narrowLines.findIndex((line) => line.includes("Workspace current")),
      ).toBe(3);
      session.resize({ cols: 70, rows: 20 });
      await session.waitForText(/Workspace current/);
      await session.press("j");
      jj(peer, "edit", ancestorId);
      await harness.pressAndWaitForText(session, ["ctrl", "r"], /History refreshed/, {
        timeout: 10_000,
      });
      const moved = await session.text({ immediate: true });
      const movedLines = moved.split("\n");
      expect(
        movedLines[movedLines.findIndex((line) => line.includes("Workspace current")) + 1],
      ).toContain("@default");
      expect(
        movedLines[movedLines.findIndex((line) => line.includes("Workspace ancestor")) + 1],
      ).toContain("@peer");
      const review = await harness.pressAndWaitForText(session, "enter", /value = 'ancestor'/, {
        timeout: 15_000,
      });
      expect(review).not.toContain("value = 'current'");
      await harness.pressAndWaitForSnapshot(
        session,
        "q",
        (text) => text.includes("Jujutsu history") && text.includes("F10 Menu"),
        15_000,
      );
      await session.press("f10");
      await session.click("Auto-refresh history:");
      await session.press("f10");
      await session.waitForText(/Auto-refresh history: on/);
      await session.press("escape");
      jj(peer, "edit", currentId);
      await session.waitForText(/@default, @peer/, { timeout: 15_000 });
      // The retained ancestor selection is observable through its opened diff after each refresh.
      await harness.pressAndWaitForText(session, "enter", /value = 'ancestor'/, {
        timeout: 15_000,
      });
    } finally {
      session.close();
    }
  });

  for (const cols of [70, 45]) {
    test(`compact workspace label cells select, extend and double-open at${cols} columns`, async () => {
      const workspaceName = "peer-workspace-with-a-long-name";
      const { cwd, peer, ancestorId } = createWorkspaceHistoryTestRepo(workspaceName);
      jj(peer, "edit", ancestorId);
      jj(cwd, "bookmark", "forget", "ancestor");
      const session = await harness.launchHunk({
        args: ["log", "--vcs", "jj", "--no-extensions"],
        cwd,
        cols,
        rows: 20,
      });
      try {
        await session.waitForText(new RegExp(`@${workspaceName}`), { timeout: 15000 });
        const lines = session
          .getTerminalData()
          .lines.map((line) => line.spans.map((span) => span.text).join(""));
        const ancestorLine = lines.findIndex((line) => line.includes("Workspace ancestor"));
        const nameLine = lines.findIndex((line) => line.includes(`@${workspaceName}`));
        const currentNamesLine = lines.findIndex((line) => line.includes("@default"));
        expect(nameLine - ancestorLine).toBe(cols === 70 ? 1 : 2);
        const x = lines[nameLine]!.indexOf(`@${workspaceName}`);
        clickWorkspaceTestCell(session, x, nameLine);
        await session.waitIdle();
        expect(await session.text({ immediate: true })).toContain("Workspace current");
        expect(session.getRawOutput()).not.toContain("value = 'ancestor'");
        await sleep(450);
        clickWorkspaceTestCell(
          session,
          lines[currentNamesLine]!.indexOf("@default"),
          currentNamesLine,
        );
        await session.waitIdle();
        expect(await session.text({ immediate: true })).not.toContain("Copied");
        // The ref-only ancestor reaches under the first-row ID/copy area at either placement.
        clickWorkspaceTestCell(session, cols - 6, nameLine, true);
        await session.waitIdle();
        await session.waitForText(/Review range: 2/, { timeout: 5000 });
        await session.press("escape");
        await sleep(450);
        clickWorkspaceTestCell(session, cols - 6, nameLine);
        await sleep(80);
        expect(await session.text({ immediate: true })).toContain("Workspace current");
        clickWorkspaceTestCell(session, x, nameLine);
        await session.waitForText(/value = 'ancestor'/, { timeout: 15000 });
      } finally {
        session.close();
      }
    });
  }
});

describe("HK-92 workspace label clicks in the JJ view", () => {
  for (const cols of [70, 45, 30]) {
    test(`JJ view workspace names are a bare group that selects, extends and double-opens at ${cols} columns`, async () => {
      const workspaceName = "peer-workspace-with-a-long-name";
      const { cwd, peer, ancestorId } = createWorkspaceHistoryTestRepo(workspaceName);
      jj(peer, "edit", ancestorId);
      jj(cwd, "bookmark", "forget", "ancestor");
      const configHome = harness.createIsolatedConfigHome();
      mkdirSync(join(configHome, "hunk"), { recursive: true });
      writeFileSync(
        join(configHome, "hunk", "config.toml"),
        'history_view = "jj"\nprompt_save_view_preferences = false\n',
      );
      const session = await harness.launchHunk({
        args: ["log", "--vcs", "jj", "--no-extensions", "--color", "never"],
        cwd,
        cols,
        rows: 20,
        env: { XDG_CONFIG_HOME: configHome },
      });
      const screen = async () =>
        (await session.text({ immediate: true })).replace(/^\n/, "").split("\n");
      try {
        await session.waitForText(/@peer-wo/, { timeout: 15_000 });
        let lines = await screen();
        const y = lines.findIndex((line) => line.includes("@peer-wo"));
        expect(y).toBeGreaterThan(0);
        // A bare group: no parentheses around the names, which are not part of the summary.
        expect(lines[y]).not.toMatch(/\(\s*@peer/u);
        const x = lines[y]!.indexOf("@peer-wo");
        const home = lines.findIndex((line) => line.includes("@default"));
        // One click on a name selects the ancestor row without opening it: Enter opens that row.
        clickWorkspaceTestCell(session, x, y);
        await session.waitIdle();
        expect(await session.text({ immediate: true })).toContain("Workspace current");
        expect(session.getRawOutput()).not.toContain("history.ts (new)");
        await session.press("enter");
        await session.waitForText(/history\.ts \(new\)/, { timeout: 15_000 });
        await harness.pressAndWaitForSnapshot(
          session,
          "q",
          (text) => text.includes("Workspace current") && text.includes("F10 Menu"),
          15_000,
        );
        // A cut name's `…` selects and never opens (the unit test covers the comma between names).
        lines = await screen();
        const cut = lines.findIndex((line) => line.includes("…") && line.includes("@peer"));
        if (cols === 30) expect(cut, "the long name is cut at 30 columns").toBeGreaterThan(0);
        if (cut >= 0) {
          await sleep(450);
          const before = session.getRawOutput().length;
          clickWorkspaceTestCell(session, lines[cut]!.indexOf("…"), cut);
          await session.waitIdle();
          expect(session.getRawOutput().slice(before)).not.toContain("history.ts (new)");
        }
        // Shift-click on the other row's name extends the range to two rows.
        await sleep(450);
        clickWorkspaceTestCell(session, x, y);
        await sleep(450);
        clickWorkspaceTestCell(session, lines[home]!.indexOf("@default"), home, true);
        await session.waitForText(/Review range: 2/, { timeout: 5000 });
        await session.press("escape");
        await sleep(450);
        // A second click inside the double-click window opens the review.
        clickWorkspaceTestCell(session, x, y);
        clickWorkspaceTestCell(session, x, y);
        await session.waitForText(/history\.ts \(new\)/, { timeout: 15_000 });
      } finally {
        session.close();
      }
    });
  }
});

describe("hk-210 the keys under history", () => {
  /** Read the row of keys, the last line on screen. */
  const footer = (text: string) => text.trimEnd().split("\n").at(-1)!.trim();

  test("JJ history shows the keys that work, as many as fit", async () => {
    const { cwd } = createWorkspaceHistoryTestRepo();
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--all", "--no-extensions", "--color", "never"],
      cwd,
      cols: 80,
      rows: 24,
    });
    /** Wait until the row of keys is exactly this one. */
    const until = (keys: string) =>
      harness.waitForSnapshot(session, (text) => footer(text) === keys, 15_000);
    try {
      await until("m Select · i Edit summary · n New · S Squash · R Rebase · a Abandon · F10 Menu");
      await session.press("m");
      await until("m Unselect · M Clear · n New · S Squash · R Rebase · a Abandon · F10 Menu");
      session.resize({ cols: 140, rows: 24 });
      await until(
        "m Unselect · M Clear · n New · S Squash · R Rebase · a Abandon · u Undo · Enter Open · Ctrl+O Switch repository · F10 Menu",
      );
      session.writeRaw("M");
      await until(
        "m Select · i Edit summary · n New · S Squash · R Rebase · a Abandon · u Undo · Enter Open · Ctrl+O Switch repository · F10 Menu",
      );
    } finally {
      session.close();
    }
  });

  test("Git history shows no operation", async () => {
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "git", "--no-extensions", "--color", "never"],
      cwd: createHistoryRepo(),
      cols: 80,
      rows: 24,
    });
    try {
      await harness.waitForSnapshot(
        session,
        (text) => footer(text) === "m Select · Enter Open · Ctrl+O Switch repository · F10 Menu",
        15_000,
      );
    } finally {
      session.close();
    }
  });
});

describe("HK-92 workspace visibility", () => {
  test("View toggle retains orientation, review round-trip and saved startup preference", async () => {
    const { cwd } = createWorkspaceHistoryTestRepo();
    const configHome = mkdtempSync(join(tmpdir(), "hunk-workspace-visibility-"));
    tempDirs.push(configHome);
    const options = {
      args: ["log", "--vcs", "jj", "--all", "--no-extensions", "--color", "never"],
      cwd,
      cols: 70,
      rows: 24,
      env: { XDG_CONFIG_HOME: configHome },
    };
    const session = await harness.launchHunk(options);
    try {
      const initial = await session.waitForText(/@default, @peer/, { timeout: 15000 });
      const rowIndex = initial.split("\n").findIndex((line) => line.includes("Workspace current"));
      await session.press("f10");
      await session.press("right");
      await session.waitForText(/Show workspace names/);
      await session.click("Show workspace names");
      const hidden = await harness.waitForSnapshot(
        session,
        (text) => !text.includes("@default") && text.includes("(@, current)"),
      );
      expect(hidden.split("\n").findIndex((line) => line.includes("Workspace current"))).toBe(
        rowIndex,
      );
      expect(hidden.split("\n")[rowIndex + 1]).not.toContain("@peer");
      await harness.pressAndWaitForText(session, "enter", /value = 'current'/, { timeout: 15000 });
      await harness.pressAndWaitForSnapshot(
        session,
        "q",
        (text) => text.includes("Jujutsu history") && text.includes("F10 Menu"),
        15000,
      );
      expect(await session.text()).not.toContain("@default");
      await session.press("f10");
      await session.press("right");
      await session.click("Show decorations");
      await harness.waitForSnapshot(session, (text) => !text.includes("(@, current)"));
      await session.press("f10");
      await session.press("right");
      await session.click("Show decorations");
      const restoredMaster = await harness.waitForSnapshot(session, (text) =>
        text.includes("(@, current)"),
      );
      expect(restoredMaster).not.toContain("@default");
      const prompt = await harness.pressAndWaitForText(session, "q", /Save view preferences\?/);
      expect(prompt).toContain("history_workspace_names = false");
      await session.press("s");
      expect(readFileSync(join(configHome, "hunk", "config.toml"), "utf8")).toContain(
        "history_workspace_names = false",
      );
    } finally {
      session.close();
    }
    const reopened = await harness.launchHunk(options);
    try {
      const hidden = await reopened.waitForText(/Workspace current/, { timeout: 15000 });
      expect(hidden).not.toContain("@default");
      expect(hidden).toContain("(@, current)");
      await reopened.press("f10");
      await reopened.press("right");
      await reopened.click("Show workspace names");
      await reopened.waitForText(/@default, @peer/);
    } finally {
      reopened.close();
    }
  });
});

test("workspace toggle and quit in one input burst saves the current choice", async () => {
  const cwd = createHistoryRepo();
  const configHome = mkdtempSync(join(tmpdir(), "hunk-workspace-rapid-quit-"));
  tempDirs.push(configHome);
  const configDir = join(configHome, "hunk");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "config.toml"),
    'theme = "auto"\n\n[keybindings]\n"hunk.history.toggleWorkspaceNames" = "w"\n',
  );
  const session = await harness.launchHunk({
    args: ["log", "--no-extensions", "--color", "never"],
    cwd,
    cols: 100,
    rows: 24,
    env: { XDG_CONFIG_HOME: configHome },
  });
  try {
    await session.waitForText(/Second history commit/);
    session.writeRaw("wq");
    const prompt = await harness.waitForSnapshot(
      session,
      (text) =>
        text.includes("Save view preferences?") &&
        text.includes("+ history_workspace_names = false") &&
        text.includes("never ask"),
      5000,
    );
    expect(prompt).toContain("history_workspace_names = false");
    await session.press("s");
    expect(await session.waitForExit(5000)).toBe(true);
    const saved = readFileSync(join(configDir, "config.toml"), "utf8");
    expect(saved).toContain("history_workspace_names = false");
    expect(saved).toContain('theme = "auto"');
    expect(saved).not.toMatch(/line_numbers|wrap_lines|cursor_line|theme = "github/);
  } finally {
    session.close();
  }
});

test("unchanged default workspace visibility does not prompt on quit", async () => {
  const cwd = createHistoryRepo();
  const configHome = mkdtempSync(join(tmpdir(), "hunk-workspace-default-quit-"));
  tempDirs.push(configHome);
  const session = await harness.launchHunk({
    args: ["log", "--no-extensions", "--color", "never"],
    cwd,
    cols: 100,
    rows: 24,
    env: { XDG_CONFIG_HOME: configHome },
  });
  try {
    await session.waitForText(/Second history commit/);
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
    expect(session.getRawOutput()).not.toContain("Save view preferences?");
  } finally {
    session.close();
  }
});

test("compact workspace hiding collapses a spill row while preserving the bookmark and current title", async () => {
  const { cwd } = createWorkspaceHistoryTestRepo("peer-workspace-with-a-very-long-recorded-name");
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "jj", "--all", "--no-extensions"],
    cwd,
    cols: 70,
    rows: 24,
  });
  try {
    const initial = await session.waitForText(/@default, @peer-workspace/, { timeout: 15000 });
    const lines = initial.split("\n"),
      current = lines.findIndex((line) => line.includes("Workspace current")),
      ancestor = lines.findIndex((line) => line.includes("Workspace ancestor"));
    expect(ancestor - current).toBe(3);
    expect(lines[current + 1]).toContain("(@, current)");
    await session.press("f10");
    await session.press("right");
    await session.click("Show workspace names");
    const hidden = await harness.waitForSnapshot(
      session,
      (text) => !text.includes("@default") && text.includes("(@, current)"),
    );
    const hiddenLines = hidden.split("\n");
    expect(hiddenLines.findIndex((line) => line.includes("Workspace current"))).toBe(current);
    expect(hiddenLines.findIndex((line) => line.includes("Workspace ancestor")) - current).toBe(2);
    await session.press("f10");
    await session.press("right");
    await session.click("Show workspace names");
    const restored = await session.waitForText(/@default, @peer-workspace/);
    expect(
      restored.split("\n").findIndex((line) => line.includes("Workspace ancestor")) - current,
    ).toBe(3);
  } finally {
    session.close();
  }
});

describe("ordinary history selection", () => {
  test("keeps highlighted and explicit range review while x no longer marks revisions", async () => {
    const cwd = createHistoryRepo();
    writeFileSync(join(cwd, "history.ts"), "export const historyValue = 'third';\n");
    git(cwd, ["commit", "-qam", "Third history commit"]);
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 120,
      rows: 24,
    });
    try {
      await session.waitForText(/Third history commit/, { timeout: 15_000 });
      await session.press("x");
      await session.press("down");
      const review = await harness.pressAndWaitForText(
        session,
        "enter",
        /historyValue = 'second'/,
        { timeout: 15_000 },
      );
      expect(review).not.toContain("Third history commit");
      expect(review).not.toContain("root-only.ts");
      const history = await returnToHistory(session);
      expect(history).not.toContain("marked");
      expect(history).not.toContain("[ ]");
      await session.press("up");
      await session.press("v");
      await session.press("down");
      await session.press("down");
      const range = await harness.pressAndWaitForText(session, "enter", /historyValue = 'third'/, {
        timeout: 15_000,
      });
      expect(range).toContain("root-only.ts");
      expect(range).toContain("Second history commit");
      expect(range).toContain("First history commit");
      await returnToHistory(session);
      await session.press("escape");
      expect(await session.text()).not.toContain("Review range:");
    } finally {
      session.close();
    }
  });
  test("graph cells focus rows without selecting revisions; Ctrl targets do not select and Shift still forms a review range", async () => {
    const cwd = createHistoryRepo();
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 100,
      rows: 20,
    });
    try {
      let text = await session.waitForText(/First history commit/, { timeout: 15_000 });
      const lines = text.replace(/^\n/, "").split("\n");
      const row = lines.findIndex((line) => line.includes("First history commit"));
      session.writeRaw(`\x1b[<0;4;${row + 1}M\x1b[<0;4;${row + 1}m`);
      await session.waitIdle();
      text = await session.text();
      expect(text).not.toContain("marked");
      expect(text).not.toContain("[x]");
      expect(
        await session.text({
          only: { background: "#404040" },
          waitFor: (text) => text.includes("First history commit"),
        }),
      ).toContain("First history commit");
      await session.press("up");
      expect(
        await session.text({
          only: { background: "#404040" },
          waitFor: (text) => text.includes("Second history commit"),
        }),
      ).toContain("Second history commit");
      const idX = lines[row]!.search(/[0-9a-f]{8}\s+⧉/);
      session.writeRaw(`\x1b[<16;${idX + 1};${row + 1}M\x1b[<16;${idX + 1};${row + 1}m`);
      await session.waitIdle();
      expect(await session.text()).not.toContain("marked");
      session.writeRaw(`\x1b[<4;${idX + 1};${row + 1}M\x1b[<4;${idX + 1};${row + 1}m`);
      await session.waitForText(/Review range: 2/);
      const cleared = await harness.pressAndWaitForSnapshot(
        session,
        "escape",
        (text) => !text.includes("Review range:"),
      );
      expect(cleared).not.toContain("Review range:");
    } finally {
      session.close();
    }
  });
  for (const cols of [42, 60, 80, 120])
    for (const rows of [12, 20])
      test(`unsupported operation refuses without selection at ${cols} columns and ${rows} rows`, async () => {
        const cwd = createHistoryRepo();
        const session = await harness.launchHunk({
          args: ["log", "--color", "never", "--no-extensions"],
          cwd,
          cols,
          rows,
        });
        try {
          await session.waitForText(/Second history com/, { timeout: 15_000 });
          session.writeRaw("S");
          const text = await session.waitForText(/provider does not offer/, { timeout: 10_000 });
          expect(text).not.toContain("✓");
          expect(text).not.toContain("Choose squash sources");
          await session.press("escape");
          await harness.waitForSnapshot(
            session,
            (text) => !text.includes("Operation result") && text.includes("No explicit selection"),
            10_000,
          );
        } finally {
          session.close();
        }
      });
});

test("candidate diff command renders an actual changed file in a real terminal", async () => {
  const cwd = createHistoryRepo();
  writeFileSync(join(cwd, "history.ts"), "export const historyValue = 'candidate diff';\n");
  const session = await harness.launchHunk({
    args: ["diff", "--no-extensions"],
    cwd,
    cols: 100,
    rows: 20,
  });
  try {
    const text = await session.waitForText(/candidate diff/, { timeout: 15_000 });
    expect(text).toContain("history.ts");
    expect(text).toContain("historyValue");
  } finally {
    session.close();
  }
});

/** Build the HK-19 fixture: a merge of mainline work and an old-based sibling, trunk set to `main`. */
function createHk19PtyTestRepo() {
  const cwd = mkdtempSync(join(tmpdir(), "hunk-hk19-pty-"));
  const configHome = mkdtempSync(join(tmpdir(), "hunk-hk19-pty-config-"));
  const env = { ...process.env, XDG_CONFIG_HOME: configHome };
  tempDirs.push(cwd, configHome);
  const jj = (...args: string[]) => {
    const result = Bun.spawnSync(
      [
        "jj",
        "--config",
        'user.name="History Tester"',
        "--config",
        'user.email="history@example.com"',
        ...args,
      ],
      { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  jj("git", "init", "--no-colocate", ".");
  jj("config", "set", "--repo", 'revset-aliases."trunk()"', "none()");
  const add = (bookmark: string, subject: string, ...parents: string[]) => {
    jj("new", ...parents);
    writeFileSync(join(cwd, `${bookmark}.ts`), `export const ${bookmark} = true;\n`);
    jj("describe", "-m", subject);
    const id = jj("log", "--no-graph", "-r", "@", "-T", "commit_id");
    jj("bookmark", "create", bookmark, "-r", id);
    return id;
  };
  const oldA = add("old-a", "Hidden old A", "root()");
  const oldB = add("old-b", "Hidden old B", oldA);
  const main = add("main", "Mainline boundary", oldB);
  const feature = add("feature", "Feature current work", main);
  const sibling = add("sibling", "Old-based sibling", oldA);
  const other = add("other", "Protected branch", main);
  add("merge-work", "Merge current work", feature, sibling);
  jj("config", "set", "--repo", 'revset-aliases."trunk()"', "main");
  jj("config", "set", "--repo", 'revset-aliases."immutable_heads()"', `main | ${other}`);
  return { cwd, jj, env };
}

const HK19_LAUNCH_REVSET = "(((trunk()..visible_heads()) | trunk()) ~ root())";
const HK19_ARGS = ["log", "--vcs", "jj", "--color", "never", "--no-extensions", "-n", "100"];

/** Build a branch/merge fixture with a distinctive displayed author and exact startup alias. */
function createHk944PtyTestRepo() {
  const cwd = mkdtempSync(join(tmpdir(), "hunk-hk944-pty-"));
  const configHome = mkdtempSync(join(tmpdir(), "hunk-hk944-config-"));
  tempDirs.push(cwd, configHome);
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: configHome,
    XDG_CACHE_HOME: join(configHome, "cache"),
  };
  /** Keep fixture identity/configuration independent of the host's JJ settings. */
  const runJj = (...args: string[]) => {
    const result = Bun.spawnSync(
      [
        "jj",
        "--config",
        'user.name="Author Fixture"',
        "--config",
        'user.email="author-fixture@example.com"',
        ...args,
      ],
      { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  runJj("git", "init", "--no-colocate", ".");
  runJj("config", "set", "--repo", 'revset-aliases."trunk()"', "none()");
  writeFileSync(join(cwd, "base.ts"), "export const base = true;\n");
  runJj("describe", "-m", "Mainline base");
  runJj("bookmark", "create", "main");
  runJj("new", "main");
  writeFileSync(join(cwd, "left.ts"), "export const left = true;\n");
  runJj("describe", "-m", "Left branch");
  runJj("bookmark", "create", "left");
  runJj("new", "main");
  writeFileSync(join(cwd, "right.ts"), "export const right = true;\n");
  runJj("describe", "-m", "Right branch");
  runJj("bookmark", "create", "right");
  runJj("new", "left", "right");
  writeFileSync(join(cwd, "current.ts"), "export const current = true;\n");
  runJj("describe", "-m", "Current merge");
  runJj("config", "set", "--repo", 'revset-aliases."trunk()"', "main");
  runJj("config", "set", "--repo", 'revset-aliases."log_ours()"', "all()");
  mkdirSync(join(configHome, "hunk"), { recursive: true });
  return { cwd, env, configPath: join(configHome, "hunk", "config.toml") };
}

describe("HK-94.4 configured startup appearance", () => {
  for (const view of ["timeline", "graph", "jj"])
    for (const author of [true, false]) {
      (Bun.which("jj") ? test : test.skip)(
        `HK-94.4 starts ${view} with authors ${author ? "shown" : "hidden"}`,
        async () => {
          const { cwd, env, configPath } = createHk944PtyTestRepo();
          const config = `history_view = "${view}"\nhistory_show_author = ${author}\nhistory_revset = "log_ours()"\nprompt_save_view_preferences = false\n`;
          writeFileSync(configPath, config);
          const session = await harness.launchHunk({
            args: ["log", "--vcs", "jj", "--no-extensions"],
            cwd,
            env,
            cols: 80,
            rows: 24,
          });
          try {
            const first = await session.waitForText(/Current merge/, { timeout: 15_000 });
            expect(first.includes("author-fixture")).toBe(author);
            expect(first.includes("Commits on")).toBe(view === "timeline");
            expect(first).toContain("Right branch");
            expect(first).toContain("Left branch");
            if (view === "jj") expect(first).toContain("├─╮");
            if (view === "graph") expect(first).toContain("●─┬");
            await session.press("f10");
            await session.press("right");
            const menu = await session.waitForText(/Show author/, { timeout: 5000 });
            expect(menu).toContain(`[${author ? "x" : " "}] Show author`);
            expect(menu.includes("[x] Graph view (jj style)")).toBe(view === "jj");
            expect(/\[x\] Graph view\s+(?:Alt\+G\s+)?│/.test(menu)).toBe(view === "graph");
            await harness.pressAndWaitForSnapshot(
              session,
              "escape",
              (text) => !text.includes("Show author"),
            );
            await session.press("q");
            expect(await session.waitForExit(5000)).toBeTrue();
            expect(readFileSync(configPath, "utf8")).toBe(config);
          } finally {
            session.close();
          }
        },
      );
    }

  for (const view of ["timeline", "graph", "jj"])
    (Bun.which("jj") ? test : test.skip)(
      `HK-94.5 starts ${view} with dates and decorations as configured, each on its own`,
      async () => {
        const { cwd, env, configPath } = createHk944PtyTestRepo();
        const bookmark = Bun.spawnSync(["jj", "bookmark", "create", "shown-bookmark", "-r", "@"], {
          cwd,
          env: { ...process.env, ...env },
        });
        expect(bookmark.exitCode, bookmark.stderr.toString()).toBe(0);
        for (const [date, decorations] of [
          [false, true],
          [true, false],
        ] as const) {
          writeFileSync(
            configPath,
            `history_view = "${view}"\nhistory_show_date = ${date}\nhistory_show_decorations = ${decorations}\nprompt_save_view_preferences = false\n`,
          );
          const session = await harness.launchHunk({
            args: ["log", "--vcs", "jj", "--no-extensions"],
            cwd,
            env,
            cols: 100,
            rows: 24,
          });
          try {
            const first = await session.waitForText(/Current merge/, { timeout: 15_000 });
            expect(/just now|\d+ (?:second|minute)s? ago/.test(first), first).toBe(date);
            expect(first.includes("shown-bookmark"), first).toBe(decorations);
            expect(first.includes("Commits on")).toBe(view === "timeline");
            await session.press("f10");
            await session.press("right");
            const menu = await session.waitForText(/Show decorations/, { timeout: 5_000 });
            expect(menu).toContain(`[${date ? "x" : " "}] Show date`);
            expect(menu).toContain(`[${decorations ? "x" : " "}] Show decorations`);
          } finally {
            session.close();
          }
        }
      },
    );

  (Bun.which("jj") ? test : test.skip)(
    "HK-94.4 retains session author/native state through refresh, Apply, Reset and review return",
    async () => {
      const { cwd, env, configPath } = createHk944PtyTestRepo();
      const config =
        'history_view = "jj"\nhistory_show_author = false\nhistory_revset = "log_ours()"\nprompt_save_view_preferences = false\n';
      writeFileSync(configPath, config);
      const session = await harness.launchHunk({
        args: ["log", "--vcs", "jj", "--no-extensions"],
        cwd,
        env,
        cols: 120,
        rows: 30,
      });
      try {
        const first = await session.waitForText(/Current merge/, { timeout: 15_000 });
        expect(first).not.toContain("author-fixture");
        expect(first).toContain("├─╮");
        await session.press("f10");
        await session.press("right");
        await session.waitForText(/\[ \] Show author/, { timeout: 5000 });
        await harness.clickAndWaitForText(session, /Show author/, /author-fixture/);
        const refreshed = await harness.pressAndWaitForText(
          session,
          ["ctrl", "r"],
          /History refreshed/,
          {
            timeout: 15_000,
          },
        );
        expect(refreshed).toContain("author-fixture");
        expect(refreshed).toContain("├─╮");
        session.writeRaw("L");
        await session.waitForText(/Edit revset/, { timeout: 5000 });
        session.writeRaw("\x15@\x1bOQ");
        const applied = await harness.waitForSnapshot(
          session,
          (text) =>
            text.includes("Revset: @") &&
            text.includes("Current merge") &&
            !text.includes("Edit revset") &&
            !text.includes("[F2] Apply"),
          15_000,
        );
        expect(applied).toContain("author-fixture");
        expect(applied).not.toContain("Commits on");
        expect(applied).not.toContain("Right branch");
        session.writeRaw("L");
        await session.waitForText(/Edit revset/, { timeout: 5000 });
        session.sendKey("f3");
        const reset = await harness.waitForSnapshot(
          session,
          (text) =>
            text.includes("Revset: log_ours()") &&
            text.includes("Right branch") &&
            !text.includes("Edit revset") &&
            !text.includes("[F2] Apply"),
          15_000,
        );
        expect(reset).toContain("author-fixture");
        expect(reset).toContain("├─╮");
        await harness.pressAndWaitForText(session, "enter", /current.ts/, { timeout: 15_000 });
        const returned = await harness.pressAndWaitForSnapshot(
          session,
          "q",
          (text) =>
            text.includes("Jujutsu history") &&
            text.includes("Revset: log_ours()") &&
            text.includes("F10 Menu"),
          15_000,
        );
        expect(returned).toContain("author-fixture");
        expect(returned).toContain("├─╮");
        await session.press("q");
        expect(await session.waitForExit(5000)).toBeTrue();
        expect(readFileSync(configPath, "utf8")).toBe(config);
      } finally {
        session.close();
      }
      const relaunched = await harness.launchHunk({
        args: ["log", "--vcs", "jj", "--no-extensions"],
        cwd,
        env,
        cols: 80,
        rows: 24,
      });
      try {
        const first = await relaunched.waitForText(/Current merge/, { timeout: 15_000 });
        expect(first).not.toContain("author-fixture");
        expect(first).toContain("├─╮");
      } finally {
        relaunched.close();
      }
    },
  );

  (Bun.which("jj") ? test : test.skip)(
    "HK-94.4 mixed layers and invalid values retain the explicit fallback",
    async () => {
      const { cwd, env, configPath } = createHk944PtyTestRepo();
      const repoPath = join(cwd, ".hunk", "config.toml");
      mkdirSync(join(cwd, ".hunk"));
      writeFileSync(
        configPath,
        'history_view = "jj"\nhistory_show_author = false\nhistory_revset = "log_ours()"\n',
      );
      for (const [override, expected] of [
        ["history_graph = false\n", "timeline"],
        ['history_graph = false\nhistory_view = "jj"\n', "jj"],
        ['history_view = "invalid"\nhistory_show_author = "false"\n', "invalid"],
      ]) {
        writeFileSync(repoPath, override!);
        const session = await harness.launchHunk({
          args: ["log", "--vcs", "jj", "--no-extensions"],
          cwd,
          env,
          cols: 120,
          rows: 28,
        });
        try {
          const first = await session.waitForText(/Current merge/, { timeout: 15_000 });
          expect(first).not.toContain("author-fixture");
          expect(first.includes("Commits on")).toBe(expected === "timeline");
          if (expected !== "timeline") expect(first).toContain("├─╮");
          if (expected === "invalid") {
            expect(first).toContain('Ignored history_view: use "timeline", "graph" or "jj".');
            expect(first).toContain("Ignored history_show_author: use a boolean.");
          }
        } finally {
          session.close();
        }
      }
    },
  );

  (Bun.which("jj") ? test : test.skip)(
    "HK-94.4 valid empty native startup keeps menu agreement",
    async () => {
      const { cwd, env, configPath } = createHk944PtyTestRepo();
      writeFileSync(
        configPath,
        'history_view = "jj"\nhistory_show_author = false\nhistory_revset = "none()"\n',
      );
      const session = await harness.launchHunk({
        args: ["log", "--vcs", "jj", "--no-extensions"],
        cwd,
        env,
        cols: 80,
        rows: 24,
      });
      try {
        const empty = await session.waitForText(/No revisions match this revset./, {
          timeout: 15_000,
        });
        expect(empty).not.toContain("Current merge");
        expect(empty).not.toContain("Configured history_view could not load");
        await session.press("f10");
        await session.press("right");
        const menu = await session.waitForText(/Show author/, { timeout: 5000 });
        expect(menu).toContain("[x] Graph view (jj style)");
        expect(menu).toContain("[ ] Show author");
      } finally {
        session.close();
      }
    },
  );

  test("HK-94.4 unsupported Git uses noticed Hunk Graph and hides authors", async () => {
    const cwd = createHistoryRepo();
    mkdirSync(join(cwd, ".hunk"));
    writeFileSync(
      join(cwd, ".hunk", "config.toml"),
      'history_view = "jj"\nhistory_show_author = false\n',
    );
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "git", "--no-extensions"],
      cwd,
      cols: 120,
      rows: 20,
    });
    try {
      const frame = await session.waitForText(/Second history commit/, { timeout: 15_000 });
      expect(frame).toContain(
        'Configured history_view "jj" is unavailable for Git; using Graph view.',
      );
      expect(frame).toContain("●");
      expect(frame).not.toContain("Commits on");
      expect(frame).not.toMatch(/history ·/);
    } finally {
      session.close();
    }
  });

  (Bun.which("jj") ? test : test.skip)(
    "HK-94.4 static output ignores every valid startup appearance setting",
    () => {
      const { cwd, env, configPath } = createHk944PtyTestRepo();
      /** Run the same source/private executable as the PTY harness with non-TTY output. */
      const staticOutput = () => {
        const command = process.env.HUNK_TEST_EXECUTABLE
          ? [process.env.HUNK_TEST_EXECUTABLE]
          : [process.execPath, join(import.meta.dir, "../../packages/hunk/src/main.tsx")];
        const result = Bun.spawnSync(
          [...command, "log", "--static", "--vcs", "jj", "--color", "never", "--no-extensions"],
          { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
        );
        expect(result.exitCode).toBe(0);
        return { stdout: result.stdout.toString(), stderr: result.stderr.toString() };
      };
      const before = staticOutput();
      expect(before.stdout).toContain("author-fixture");
      for (const view of ["timeline", "graph", "jj"])
        for (const author of [true, false]) {
          writeFileSync(configPath, `history_view = "${view}"\nhistory_show_author = ${author}\n`);
          expect(staticOutput()).toEqual(before);
        }
    },
  );
});

describe("HK-94.3 configured startup revsets", () => {
  (Bun.which("jj") ? test : test.skip)(
    "opens exact current results and retains them through Apply, Reset, refresh and review return",
    async () => {
      const { cwd, env } = createHk19PtyTestRepo();
      const userPath = join(env.XDG_CONFIG_HOME, "hunk", "config.toml");
      const repoPath = join(cwd, ".hunk", "config.toml");
      mkdirSync(join(env.XDG_CONFIG_HOME, "hunk"), { recursive: true });
      mkdirSync(join(cwd, ".hunk"));
      writeFileSync(userPath, 'history_revset = "none()"\n');
      const config =
        'history_revset = "  @  "\nhistory_graph = true\nprompt_save_view_preferences = false\n';
      writeFileSync(repoPath, config);
      const session = await harness.launchHunk({ args: HK19_ARGS, cwd, env, cols: 100, rows: 32 });
      try {
        const exact = await session.waitForText(/Custom revset · Limit: 100/, { timeout: 15_000 });
        expect(exact).toContain("Jujutsu · 1 commits");
        expect(exact).toContain("Merge current work");
        expect(exact).not.toContain("Feature current work");
        expect(exact).not.toContain("Old-based sibling");
        expect(exact).toContain("range review unavailable");
        session.writeRaw("L");
        const editor = await session.waitForText(/Edit revset/, { timeout: 5_000 });
        expect(editor).toContain("No previous inputs yet.");
        session.writeRaw("\x15@-\x1bOQ");
        const applied = await harness.waitForSnapshot(
          session,
          (text) =>
            text.includes("Feature current work") &&
            text.includes("Jujutsu · 2 commits") &&
            !text.includes("Edit revset") &&
            !text.includes("[F2] Apply") &&
            !text.includes("Applying revset…"),
          15_000,
        );
        expect(applied).toContain("Old-based sibling");
        expect(applied).not.toContain("Merge current work");
        session.writeRaw("L");
        await session.waitForText(/Edit revset/, { timeout: 5_000 });
        session.sendKey("f3");
        const reset = await harness.waitForSnapshot(
          session,
          (text) =>
            text.includes("Jujutsu · 1 commits") &&
            !text.includes("Edit revset") &&
            !text.includes("[F2] Apply") &&
            !text.includes("Applying revset…"),
          15_000,
        );
        expect(reset).toContain("Custom revset · Limit: 100");
        expect(reset).toContain("range review unavailable");
        expect(reset).not.toContain("Feature current work");
        await harness.pressAndWaitForText(session, ["ctrl", "r"], /History refreshed/);
        expect(await session.text({ immediate: true })).not.toContain("Old-based sibling");
        await harness.pressAndWaitForText(session, "enter", /merge-work.ts/);
        const returned = await harness.pressAndWaitForSnapshot(
          session,
          "q",
          (text) =>
            text.includes("Custom revset · Limit: 100") && text.includes("Jujutsu · 1 commits"),
          15_000,
        );
        expect(returned).not.toContain("Feature current work");
        expect(readFileSync(repoPath, "utf8")).toBe(config);
        expect(readFileSync(userPath, "utf8")).toBe('history_revset = "none()"\n');
      } finally {
        session.close();
      }
    },
  );

  (Bun.which("jj") ? test : test.skip)("accepts an empty configured result", async () => {
    const { cwd, env } = createHk19PtyTestRepo();
    mkdirSync(join(env.XDG_CONFIG_HOME, "hunk"), { recursive: true });
    writeFileSync(join(env.XDG_CONFIG_HOME, "hunk", "config.toml"), 'history_revset = "none()"\n');
    const session = await harness.launchHunk({ args: HK19_ARGS, cwd, env, cols: 100, rows: 26 });
    try {
      const empty = await session.waitForText(/No commits found/, { timeout: 15_000 });
      expect(empty).toContain("Custom revset · Limit: 100");
      expect(empty).not.toContain("Merge current work");
    } finally {
      session.close();
    }
  });

  (Bun.which("jj") ? test : test.skip)(
    "lets an explicit CLI revision override the configured expression",
    async () => {
      const { cwd, env } = createHk19PtyTestRepo();
      mkdirSync(join(env.XDG_CONFIG_HOME, "hunk"), { recursive: true });
      writeFileSync(
        join(env.XDG_CONFIG_HOME, "hunk", "config.toml"),
        'history_revset = "none()"\n',
      );
      const session = await harness.launchHunk({
        args: [...HK19_ARGS, "@"],
        cwd,
        env,
        cols: 100,
        rows: 26,
      });
      try {
        const launch = await session.waitForText(/Launch policy · Limit: 100/, { timeout: 15_000 });
        expect(launch).toContain("Merge current work");
        expect(launch).toContain("Feature current work");
        expect(launch).not.toContain("Custom revset");
      } finally {
        session.close();
      }
    },
  );

  test("shows the unsupported-provider notice beside the default history", async () => {
    const cwd = createHistoryRepo();
    mkdirSync(join(cwd, ".hunk"));
    writeFileSync(join(cwd, ".hunk", "config.toml"), 'history_revset = "@"\n');
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 120,
      rows: 26,
    });
    try {
      const fallback = await session.waitForText(
        /Configured history_revset is unavailable for Git/,
        { timeout: 15_000 },
      );
      expect(fallback).toContain("Second history commit");
      expect(fallback).not.toContain("Custom revset");
    } finally {
      session.close();
    }
  });

  (Bun.which("jj") ? test : test.skip)(
    "reports a deferred JJ query failure before rendering history",
    async () => {
      const { cwd, env } = createHk19PtyTestRepo();
      mkdirSync(join(env.XDG_CONFIG_HOME, "hunk"), { recursive: true });
      writeFileSync(
        join(env.XDG_CONFIG_HOME, "hunk", "config.toml"),
        'history_revset = "not_a_revset_function()"\n',
      );
      const session = await harness.launchHunk({ args: HK19_ARGS, cwd, env, cols: 120, rows: 26 });
      try {
        const error = await session.waitForText(/Configured history_revset could not load:/, {
          timeout: 15_000,
        });
        expect(error).toContain("not_a_revset_function");
        expect(error).toContain("Correct history_revset in your Hunk config");
        expect(error).not.toContain("Merge current work");
        expect(error).not.toContain("Jujutsu ·");
      } finally {
        session.close();
      }
    },
  );
});

describe("HK-19.1 revset editor", () => {
  (Bun.which("jj") ? test : test.skip)(
    "custom revsets connect direct parents, terminate gaps, refresh and Reset in both views",
    async () => {
      const { cwd, env } = createHk19PtyTestRepo();
      const session = await harness.launchHunk({ args: HK19_ARGS, cwd, env, cols: 100, rows: 32 });
      /** Apply one literal query through the mounted native editor. */
      const apply = async (expression: string) => {
        session.writeRaw(`L\x15${expression}\x1bOQ`);
        return harness.waitForSnapshot(
          session,
          (text) =>
            text.includes(`Revset: ${expression}`) &&
            !text.includes("Edit revset") &&
            !text.includes("[F2] Apply"),
          15_000,
        );
      };
      /** Toggle the existing menu item rather than assuming a graph shortcut. */
      const toggleGraph = async () => {
        await session.press("f10");
        await session.press("right");
        await session.press("down");
        await session.press("enter");
      };
      /** Read the ancestry continuation immediately below a visible commit's title. */
      const continuation = (text: string, subject: string) => {
        const lines = text.split("\n");
        return lines[lines.findIndex((line) => line.includes(subject)) + 1]!;
      };
      try {
        await session.waitForText(/Launch policy · Limit: 100/, { timeout: 15_000 });
        const regular = await apply("feature | main | old-b");
        expect(regular).toContain("Commits on");
        expect(regular).toContain("~ omitted parent");
        expect(regular).not.toContain("older history hidden");
        expectGroupedTimelineTestColumn(
          regular,
          ["Feature current work", "Mainline boundary", "Hidden old B"],
          3,
          { cutoffs: true },
        );
        await toggleGraph();
        const connected = await harness.waitForSnapshot(
          session,
          (text) => text.includes("●") && !text.includes("Commits on"),
          5_000,
        );
        expect(continuation(connected, "Feature current work")).toContain("│");
        expect(continuation(connected, "Mainline boundary")).toContain("│");
        // A query skipping main cannot pretend feature's real parent is old-b.
        const gap = await apply("feature | old-b");
        expect(gap).not.toContain("Mainline boundary");
        const between = gap.split("Feature current work")[1]!.split("Hidden old B")[0]!;
        expect(between).toMatch(/\n\s*~\s*\n/);
        expect(gap).toContain("Custom revset: range review unavailable.");
        await session.press(["ctrl", "r"]);
        const refreshed = await harness.waitForSnapshot(
          session,
          (text) => text.includes("History refreshed."),
          15_000,
        );
        expect(refreshed).toContain("Hidden old B");
        expect(refreshed).not.toContain("Mainline boundary");
        session.writeRaw("v");
        await session.waitForText(/Multi-commit selection is unavailable/, { timeout: 5_000 });
        // Enter still reviews feature against its omitted real parent, main.
        await session.press("enter");
        const review = await session.waitForText(/export const feature = true/, {
          timeout: 15_000,
        });
        expect(review).not.toContain("export const main = true");
        await harness.pressAndWaitForSnapshot(
          session,
          "q",
          (text) => text.includes("Custom revset") && text.includes("F10 Menu"),
          15_000,
        );
        await toggleGraph();
        const groupedGap = await harness.waitForSnapshot(
          session,
          (text) => text.includes("Commits on"),
          5_000,
        );
        expect(groupedGap).toMatch(/\n\s*~\s*\n/);
        expectGroupedTimelineTestColumn(groupedGap, ["Feature current work", "Hidden old B"], 3, {
          cutoffs: true,
        });
        session.writeRaw("L");
        await session.waitForText(/Edit revset/, { timeout: 5_000 });
        session.sendKey("f3");
        const reset = await harness.waitForSnapshot(
          session,
          (text) =>
            text.includes("Launch policy · Limit: 100") &&
            text.includes("~ older history hidden") &&
            !text.includes("Custom revset") &&
            !text.includes("Edit revset") &&
            !text.includes("[F2] Apply"),
          15_000,
        );
        expect(reset).toContain("Feature current work");
        expect(reset).toContain("Jujutsu · 5 commits");
        expect(reset).toContain("~ older history hidden");
        expect(reset).not.toContain("Custom revset");
        expectGroupedTimelineTestColumn(reset, ["Feature current work", "Mainline boundary"], 3, {
          cutoffs: true,
        });
        await toggleGraph();
        const resetGraph = await harness.waitForSnapshot(
          session,
          (text) => text.includes("●") && !text.includes("Commits on"),
          5_000,
        );
        expect(resetGraph).toContain("~ older history hidden");
        expect(resetGraph).not.toContain("~ omitted parent");
      } finally {
        session.close();
      }
    },
  );

  (Bun.which("jj") ? test : test.skip)(
    "opening, Ctrl+U, text and Apply in one raw write replace the launch expression",
    async () => {
      const { cwd, env } = createHk19PtyTestRepo();
      const session = await harness.launchHunk({ args: HK19_ARGS, cwd, env, cols: 80, rows: 32 });
      try {
        await session.waitForText(/Launch policy · Limit: 100/, { timeout: 15_000 });
        session.writeRaw("L\x15@-\x1bOQ");
        const custom = await harness.waitForSnapshot(
          session,
          (text) => text.includes("Custom revset · Limit: 100") && !text.includes("Edit revset"),
          15_000,
        );
        expect(custom).toContain("Revset: @-");
        expect(custom).toContain("Old-based sibling");
        expect(custom).toContain("Feature current work");
        expect(custom).not.toContain("Merge current work");
        expect(custom).not.toContain("Revset not applied");
      } finally {
        session.close();
      }
    },
  );

  (Bun.which("jj") ? test : test.skip)(
    "L edits the active revset: apply, custom row, restriction, reset and a reused previous input",
    async () => {
      const { cwd, env } = createHk19PtyTestRepo();
      const session = await harness.launchHunk({ args: HK19_ARGS, cwd, env, cols: 80, rows: 32 });
      try {
        const launch = await session.waitForText(/Launch policy · Limit: 100/, { timeout: 15_000 });
        expect(launch).toContain(`Revset: ${HK19_LAUNCH_REVSET}`);
        expect(launch).toContain("Merge current work");
        expect(launch).toContain("L edit revset");
        expect(launch).not.toContain("Custom revset");

        session.writeRaw("L");
        const editor = await session.waitForText(/Edit revset/, { timeout: 5_000 });
        expect(editor).toContain("No previous inputs yet.");
        expect(editor).toContain("[F2] Apply  [F3] Reset  [Esc] Cancel");
        session.sendKey(["ctrl", "u"]);
        await session.type("@-");
        await session.waitForText(/Revset: @-/, { timeout: 5_000 });
        session.sendKey("f2");
        const custom = await harness.waitForSnapshot(
          session,
          (text) =>
            text.includes("Old-based sibling") &&
            text.includes("Selected newest; previous not loaded.") &&
            text.includes("Custom revset · Limit: 100") &&
            !text.includes("Edit revset"),
          15_000,
        );
        expect(custom).toContain("Revset: @-");
        expect(custom).toContain("Feature current work");
        expect(custom).not.toContain("Merge current work");
        expect(custom).toContain("Custom revset: range review unavailable. ~ omitted parent");
        expect(custom).toContain("Selected newest; previous not loaded.");

        // Reset restores launch policy and all five rows while retaining reading context.
        session.writeRaw("L");
        await session.waitForText(/Edit revset/, { timeout: 5_000 });
        session.sendKey("f3");
        const reset = await harness.waitForSnapshot(
          session,
          (text) =>
            text.includes("Launch policy · Limit: 100") &&
            text.includes("Jujutsu · 5 commits") &&
            text.includes("Old-based sibling") &&
            !text.includes("Custom revset") &&
            !text.includes("Edit revset"),
          15_000,
        );
        expect(reset).toContain(`Revset: ${HK19_LAUNCH_REVSET}`);
        expect(reset).not.toContain("range review unavailable");
        expect(reset).toMatch(
          /Merge current work[\s\S]*Protected branch[\s\S]*Old-based sibling[\s\S]*Feature current work[\s\S]*Mainline boundary/,
        );

        // The earlier input is offered again; Enter inserts it without applying.
        session.writeRaw("L");
        const reopened = await session.waitForText(/Previous inputs/, { timeout: 5_000 });
        expect(reopened).toContain("@-");
        session.sendKey("tab");
        await session.waitForText(/Enter insert/, { timeout: 5_000 });
        session.sendKey("enter");
        // The native field updates before React paints the draft's mode label.
        const inserted = await session.text({
          timeout: 5_000,
          waitFor: (frame) =>
            frame.includes("Revset: @-") && frame.includes("Custom revset · Limit: 100"),
        });
        expect(inserted).toContain("Edit revset");
        expect(inserted).toContain("Custom revset · Limit: 100");
        session.sendKey("f2");
        await harness.waitForSnapshot(
          session,
          (text) => text.includes("Old-based sibling") && !text.includes("Edit revset"),
          15_000,
        );
      } finally {
        session.close();
      }
    },
  );

  (Bun.which("jj") ? test : test.skip)(
    "a failing revset names JJ's reason without its diagram and keeps the draft and the accepted view",
    async () => {
      const { cwd, env } = createHk19PtyTestRepo();
      const session = await harness.launchHunk({ args: HK19_ARGS, cwd, env, cols: 80, rows: 32 });
      try {
        await session.waitForText(/Launch policy · Limit: 100/, { timeout: 15_000 });
        session.writeRaw("L");
        await session.waitForText(/Edit revset/, { timeout: 5_000 });
        session.sendKey("end");
        await session.type(" & missing_function()");
        session.sendKey("f2");
        const failed = await session.waitForText(/Revset not applied:/, { timeout: 15_000 });
        expect(failed).toContain("Function `missing_function` doesn't exist");
        expect(failed).toMatch(/Caused by:\s+--> 1:\d+/);
        expect(failed).not.toContain("Failed to parse revset");
        expect(failed).not.toMatch(/^\s*\d*\s*\|/m);
        expect(failed).toContain("Edit revset");
        expect(failed).toContain("Custom revset · Limit: 100");
        session.sendKey("escape");
        const closed = await harness.waitForSnapshot(
          session,
          (text) => !text.includes("Edit revset"),
          5_000,
        );
        // The failure changed nothing behind the editor.
        expect(closed).toContain("Launch policy · Limit: 100");
        expect(closed).toContain("Merge current work");
      } finally {
        session.close();
      }
    },
  );

  (Bun.which("jj") ? test : test.skip)(
    "under 15 rows launch policy adds nothing, the compact editor fits, and a custom revset adds one row",
    async () => {
      const { cwd, env } = createHk19PtyTestRepo();
      const session = await harness.launchHunk({ args: HK19_ARGS, cwd, env, cols: 40, rows: 12 });
      try {
        const launch = await session.waitForText(/Merge current/, { timeout: 15_000 });
        expect(launch).not.toContain("Revset:");
        expect(launch).not.toContain("Launch policy");
        expect(launch).not.toContain("Limit:");
        session.writeRaw("L");
        const editor = await session.waitForText(/Edit revset/, { timeout: 5_000 });
        expect(editor).toContain("Launch policy · Limit: 100");
        expect(editor).toContain("[F2] Apply  [F3] Reset");
        expect(editor).toContain("[Esc] Cancel");
        session.sendKey(["ctrl", "u"]);
        await session.type("@-");
        session.sendKey("f2");
        const custom = await harness.waitForSnapshot(
          session,
          (text) => text.includes("Custom revset: @-") && !text.includes("Edit revset"),
          15_000,
        );
        expect(custom).not.toContain("graph links");
        expect(custom).not.toContain("Limit:");
      } finally {
        session.close();
      }
    },
  );

  (Bun.which("jj") ? test : test.skip)(
    "keys written together each see the previous key's result: text and F2 in one write apply the text",
    async () => {
      const { cwd, env } = createHk19PtyTestRepo();
      const session = await harness.launchHunk({ args: HK19_ARGS, cwd, env, cols: 80, rows: 32 });
      try {
        await session.waitForText(/Launch policy · Limit: 100/, { timeout: 15_000 });
        session.writeRaw("L");
        await session.waitForText(/Edit revset/, { timeout: 5_000 });
        session.sendKey(["ctrl", "u"]);
        await session.type("@");
        await session.waitForText(/Revset: @\s/, { timeout: 5_000 });
        // One write: the next character and F2 reach the app in the same chunk.
        session.writeRaw("-\x1bOQ");
        const custom = await harness.waitForSnapshot(
          session,
          (text) => text.includes("Custom revset · Limit: 100") && !text.includes("Edit revset"),
          15_000,
        );
        expect(custom).toContain("Revset: @-");
        expect(custom).toContain("Old-based sibling");
        expect(custom).not.toContain("Merge current work");
      } finally {
        session.close();
      }
    },
  );

  for (const [cols, rows] of [
    [40, 8],
    [40, 10],
    [80, 9],
  ] as const) {
    (Bun.which("jj") ? test : test.skip)(
      `the editor stays inside its frame at ${cols}x${rows}: nothing on the border or the status row`,
      async () => {
        const { cwd, env } = createHk19PtyTestRepo();
        const session = await harness.launchHunk({ args: HK19_ARGS, cwd, env, cols, rows });
        try {
          await session.waitForText(/Merge current/, { timeout: 15_000 });
          session.writeRaw("L");
          const screen = await session.waitForText(/Edit revset/, { timeout: 5_000 });
          const lines = screen.split("\n");
          const top = lines.findIndex((line) => line.includes("┌"));
          const bottom = lines.findIndex((line) => line.includes("└"));
          expect(top).toBeGreaterThanOrEqual(0);
          expect(bottom).toBeGreaterThan(top);
          // Only the frame's own border glyphs sit on its border rows; history may show around them.
          expect(lines[top]!.replace(/.*┌─+┐/, "")).not.toMatch(/\[F\d\]|\[Esc\]/);
          expect(lines[top]).toMatch(/┌─+┐/);
          expect(lines[bottom]).toMatch(/└─+┘/);
          // The three actions stay, and the status row below the frame holds no editor text.
          for (const action of ["[F2] Apply", "[F3] Reset", "[Esc] Cancel"])
            expect(screen).toContain(action);
          const status = lines.at(-1) ?? "";
          expect(status).not.toMatch(/\[F\d\]|\[Esc\]|Enter (apply|insert)/);
          expect(bottom).toBeLessThan(lines.length - 1);
        } finally {
          session.close();
        }
      },
    );
  }

  (Bun.which("jj") ? test : test.skip)(
    "resizing with the editor open keeps the draft through compact and too-small screens",
    async () => {
      const { cwd, env } = createHk19PtyTestRepo();
      const session = await harness.launchHunk({ args: HK19_ARGS, cwd, env, cols: 80, rows: 32 });
      try {
        await session.waitForText(/Launch policy · Limit: 100/, { timeout: 15_000 });
        session.writeRaw("L");
        await session.waitForText(/Edit revset/, { timeout: 5_000 });
        session.sendKey(["ctrl", "u"]);
        await session.type("@-");
        await session.waitForText(/Revset: @-/, { timeout: 5_000 });
        session.resize({ cols: 40, rows: 12 });
        const compact = await session.waitForText(/\[Esc\] Cancel/, { timeout: 5_000 });
        expect(compact).toContain("Revset: @-");
        session.resize({ cols: 24, rows: 8 });
        await session.waitForText(/Terminal too small/, { timeout: 5_000 });
        session.resize({ cols: 80, rows: 32 });
        const back = await session.waitForText(/Revset: @-/, { timeout: 5_000 });
        expect(back).toContain("Edit revset");
        session.sendKey("f2");
        await harness.waitForSnapshot(
          session,
          (text) => text.includes("Old-based sibling") && !text.includes("Edit revset"),
          15_000,
        );
      } finally {
        session.close();
      }
    },
  );

  (Bun.which("jj") ? test : test.skip)(
    "Escape closes the editor before it clears an active selection, and a custom revset refuses a range",
    async () => {
      const { cwd, jj, env } = createHk19PtyTestRepo();
      jj("new", "merge-work");
      writeFileSync(join(cwd, "followup.ts"), "export const followup = true;\n");
      jj("describe", "-m", "Merge follow-up");
      const session = await harness.launchHunk({ args: HK19_ARGS, cwd, env, cols: 120, rows: 32 });
      try {
        await session.waitForText(/Launch policy · Limit: 100/, { timeout: 15_000 });
        session.writeRaw("v\x1b[B");
        await session.waitForText(/Review range: 2/, { timeout: 5_000 });
        session.writeRaw("L");
        await session.waitForText(/Edit revset/, { timeout: 5_000 });
        session.sendKey("escape");
        const closed = await harness.waitForSnapshot(
          session,
          (text) => !text.includes("Edit revset"),
          5_000,
        );
        expect(closed).toContain("Review range: 2");

        session.writeRaw("L");
        await session.waitForText(/Edit revset/, { timeout: 5_000 });
        session.sendKey(["ctrl", "u"]);
        await session.type("all()");
        session.sendKey("f2");
        await harness.waitForSnapshot(
          session,
          (text) => text.includes("Custom revset · Limit: 100") && !text.includes("Edit revset"),
          15_000,
        );
        session.writeRaw("v");
        const refused = await session.waitForText(/Multi-commit selection is unavailable/, {
          timeout: 5_000,
        });
        expect(refused).not.toContain("Review range:");
      } finally {
        session.close();
      }
    },
  );
});

describe("HK-19.1 Ctrl+C with the editor open", () => {
  /** Whether the app has left its alternate screen, which is how a quit shows in the raw output. */
  const hasQuit = (session: Session) => session.getRawOutput().includes("\x1b[?1049l");
  const waitForQuit = async (session: Session, milliseconds: number) => {
    const startedAt = Date.now();
    while (!hasQuit(session) && Date.now() - startedAt < milliseconds) await Bun.sleep(25);
    return hasQuit(session);
  };

  (Bun.which("jj") ? test : test.skip)(
    "Ctrl+C closes an idle editor and Hunk stays; with no editor it quits",
    async () => {
      const { cwd, env } = createHk19PtyTestRepo();
      const session = await harness.launchHunk({ args: HK19_ARGS, cwd, env, cols: 80, rows: 32 });
      try {
        await session.waitForText(/Launch policy · Limit: 100/, { timeout: 15_000 });
        session.writeRaw("L");
        await session.waitForText(/Edit revset/, { timeout: 5_000 });
        session.writeRaw("\x03");
        const closed = await harness.waitForSnapshot(
          session,
          (text) => !text.includes("Edit revset"),
          5_000,
        );
        expect(closed).toContain("Launch policy · Limit: 100");
        expect(await waitForQuit(session, 1_000)).toBeFalse();
        // The editor opens again, so the session is alive and has not been told to quit.
        session.writeRaw("L");
        await session.waitForText(/Edit revset/, { timeout: 5_000 });
        session.sendKey("escape");
        await harness.waitForSnapshot(session, (text) => !text.includes("Edit revset"), 5_000);
        // With the editor closed Ctrl+C quits as it always did.
        session.writeRaw("\x03");
        expect(await waitForQuit(session, 3_000)).toBeTrue();
      } finally {
        session.close();
      }
    },
  );

  (Bun.which("jj") ? test : test.skip)(
    "Ctrl+C while applying cancels the request and keeps the draft; a second closes the editor",
    async () => {
      const { cwd, env } = createHk19PtyTestRepo();
      const realJj = Bun.which("jj");
      if (!realJj) throw new Error("jj is required for this fixture.");
      const bin = mkdtempSync(join(tmpdir(), "hunk-hk19-slow-jj-"));
      tempDirs.push(bin);
      const started = join(bin, "started");
      const release = join(bin, "release");
      const wrapper = join(bin, "jj");
      writeFileSync(
        wrapper,
        `#!/bin/sh\ncase " $* " in *"all()"*) : > ${quoteTestShellArgument(started)}; while [ ! -e ${quoteTestShellArgument(release)} ]; do sleep 0.05; done ;; esac\nexec ${quoteTestShellArgument(realJj)} "$@"\n`,
      );
      chmodSync(wrapper, 0o755);
      const session = await harness.launchHunk({
        args: HK19_ARGS,
        cwd,
        env: { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` },
        cols: 80,
        rows: 32,
      });
      try {
        await session.waitForText(/Launch policy · Limit: 100/, { timeout: 15_000 });
        session.writeRaw("L");
        await session.waitForText(/Edit revset/, { timeout: 5_000 });
        session.sendKey(["ctrl", "u"]);
        await session.type("all()");
        session.sendKey("f2");
        await session.waitForText(/Applying revset…/, { timeout: 10_000 });
        await waitForTestFile(started);
        session.writeRaw("\x03");
        const back = await harness.waitForSnapshot(
          session,
          (text) => text.includes("Edit revset") && !text.includes("Applying revset…"),
          5_000,
        );
        expect(back).toContain("Revset: all()");
        expect(await waitForQuit(session, 1_000)).toBeFalse();
        session.writeRaw("\x03");
        const closed = await harness.waitForSnapshot(
          session,
          (text) => !text.includes("Edit revset"),
          5_000,
        );
        expect(closed).toContain("Launch policy · Limit: 100");
        expect(await waitForQuit(session, 1_000)).toBeFalse();
        writeFileSync(release, "");
      } finally {
        writeFileSync(release, "");
        session.close();
      }
    },
  );
});

describe("HK-19.1 on Git history", () => {
  test("shows nothing new and L does nothing", async () => {
    const cwd = createHistoryRepo();
    const session = await harness.launchHunk({
      args: ["log", "--color", "never", "--no-extensions"],
      cwd,
      cols: 100,
      rows: 24,
    });
    try {
      const before = await session.waitForText(/Git · 2 commits/, { timeout: 15_000 });
      for (const text of ["Revset:", "Launch policy", "Limit:", "edit revset"])
        expect(before).not.toContain(text);
      session.writeRaw("L");
      await sleep(400);
      const after = await session.text({ immediate: true });
      expect(after).not.toContain("Edit revset");
      expect(after).not.toContain("Revset:");
      expect(after).toContain("Git · 2 commits");
      await session.press("f10");
      await session.press("right");
      expect(await session.text({ immediate: true })).not.toContain("Edit revset");
    } finally {
      session.close();
    }
  });
});

/** Build a linear Git history of `count` commits, `Wheel 001` oldest, in one fast import. */
function createWheelHistoryTestRepo(count: number) {
  const cwd = mkdtempSync(join(tmpdir(), "hunk-log-wheel-pty-"));
  tempDirs.push(cwd);
  git(cwd, ["init", "-q"]);
  const lines: string[] = [];
  for (let index = 1; index <= count; index += 1) {
    const subject = `Wheel ${String(index).padStart(3, "0")}`;
    const content = `${index}\n`;
    lines.push(
      "commit refs/heads/main",
      `committer Wheel Tester <wheel@example.com> ${1_780_000_000 + index * 60} +0000`,
      `data ${Buffer.byteLength(subject)}`,
      subject,
      `M 644 inline notes.txt`,
      `data ${Buffer.byteLength(content)}`,
      content.trimEnd(),
      "",
    );
  }
  const result = Bun.spawnSync(["git", "fast-import", "--quiet"], {
    cwd,
    stdin: Buffer.from(`${lines.join("\n")}\n`),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode) throw new Error(result.stderr.toString());
  git(cwd, ["checkout", "-q", "main"]);
  return cwd;
}

test("HK-92.2 End after a copy notice lands the oldest commit where a plain End does", async () => {
  const endRow = async (copyFirst: boolean) => {
    const session = await harness.launchHunk({
      args: ["log", "--no-extensions", "--color", "never"],
      cwd: createWheelHistoryTestRepo(40),
      cols: 70,
      rows: 24,
    });
    try {
      await session.waitForText(/Wheel 040/, { timeout: 20_000 });
      if (copyFirst) {
        const lines = session
          .getTerminalData()
          .lines.map((line) => line.spans.map((span) => span.text).join(""));
        const y = lines.findIndex((line) => line.includes("Wheel 040"));
        const x = lines[y]!.indexOf("⧉");
        session.writeRaw(`\x1b[<0;${x + 1};${y + 1}M\x1b[<0;${x + 1};${y + 1}m`);
        await session.waitForText(/Copied [0-9a-f]{8}/, { timeout: 5_000 });
      }
      await harness.pressAndWaitForSnapshot(session, "end", (text) => text.includes("Wheel 001"));
      await session.waitIdle({ timeout: 500 });
      const settled = await session.text({ immediate: true });
      return settled.split("\n").findIndex((line) => line.includes("Wheel 001"));
    } finally {
      session.close();
    }
  };
  expect(await endRow(true)).toBe(await endRow(false));
});

test("HK-92.2 growing the terminal at the end of history doesn't jump", async () => {
  const cwd = createWheelHistoryTestRepo(40);
  const session = await harness.launchHunk({
    args: ["log", "--no-extensions", "--color", "never"],
    cwd,
    cols: 70,
    rows: 24,
  });
  const rowOf = (text: string) => text.split("\n").findIndex((line) => line.includes("Wheel 001"));
  try {
    await session.waitForText(/Wheel 040/, { timeout: 20_000 });
    const atEnd = await harness.pressAndWaitForSnapshot(session, "end", (text) =>
      text.includes("Wheel 001"),
    );
    session.resize({ cols: 70, rows: 40 });
    // The status line on the last of 40 rows marks the first frame drawn at the new size.
    const grown = await harness.waitForSnapshot(
      session,
      (text) => text.split("\n").findIndex((line) => /F10 Menu/iu.test(line)) >= 38,
    );
    // The end of history fills the grown body: the oldest commit sits on the last body rows.
    const statusRow = grown.split("\n").findIndex((line) => /F10 Menu/iu.test(line));
    expect(rowOf(grown)).toBeGreaterThan(rowOf(atEnd));
    expect(statusRow - rowOf(grown)).toBeLessThanOrEqual(3);
    await harness.pressAndWaitForText(session, "f10", /Refresh history/);
    await harness.pressAndWaitForSnapshot(
      session,
      "escape",
      (text) => !text.includes("Refresh history"),
    );
    await session.waitIdle({ timeout: 500 });
    expect(await session.text({ immediate: true })).toBe(grown);
  } finally {
    session.close();
  }
});

describe("hk-105 the wheel scrolls without moving the highlight", () => {
  const theme = "nord";
  /** Short IDs of rows painted with the highlight background. */
  const highlightedTest = async (session: Session, background: string) => {
    await session.waitIdle({ timeout: 300 });
    const painted = await session.text({ only: { background }, immediate: true });
    return [...painted.matchAll(/\b([0-9a-f]{8})\b/gu)].map((match) => match[1]!);
  };
  /** Each history row's short ID, top to bottom. */
  const rowsTest = (text: string) =>
    [...text.matchAll(/\b([0-9a-f]{8}) ⧉/gu)].map((match) => match[1]!);
  /** Send `count` wheel events at once over the history body and let the frame settle. */
  const wheelTest = async (session: Session, direction: "up" | "down", count: number) => {
    const code = direction === "down" ? 65 : 64;
    session.writeRaw(`\x1b[<${code};20;8M`.repeat(count));
    await session.waitIdle({ timeout: 500 });
  };

  test("the wheel scrolls without moving the highlight, stops at both ends and reads past the first page", async () => {
    const { resolveTheme } = await import("../../packages/hunk/src/ui/themes");
    const background = resolveTheme(theme, null).selectedHunk;
    const cwd = createWheelHistoryTestRepo(300);
    const session = await harness.launchHunk({
      args: ["log", "--color", "always", "--theme", theme, "--no-extensions"],
      cwd,
      cols: 90,
      rows: 20,
    });
    try {
      const first = await session.waitForText(/Wheel 300/, { timeout: 20_000 });
      const newest = (await highlightedTest(session, background))[0]!;
      expect(rowsTest(first)[0]).toBe(newest);
      // The number of commits is left out: the next page can load at any moment.
      const statusBar = (screen: string) =>
        screen
          .split("\n")
          .find((line) => line.includes("Git ·"))
          ?.replace(/\d+\+? commits/u, "");
      const status = statusBar(first);
      expect(status, first).toBeDefined();

      // One event moves the view three rows: the newest entry's title line leaves, its second
      // line now opens the view, and the next entry's title sits right below it.
      const titleLine = (screen: string, subject: string) =>
        screen.split("\n").findIndex((line) => line.includes(subject));
      const before = titleLine(first, "Wheel 299");
      await wheelTest(session, "down", 1);
      const once = await session.text();
      expect(titleLine(once, "Wheel 299")).toBe(before - 3);
      expect(titleLine(once, "Wheel 300")).toBe(-1);
      // The clipped newest entry paints its last row, its author line, above Wheel 299.
      const onceLines = once.split("\n");
      expect(onceLines[titleLine(once, "Wheel 299") - 1]).toMatch(/│  wheel · /u);
      expect(once).not.toContain("Commits on");
      await wheelTest(session, "down", 9);
      let text = await session.text();
      expect(rowsTest(text)).not.toContain(newest);
      expect(await highlightedTest(session, background)).toEqual([]);
      expect(text).not.toContain("not in view");
      expect(statusBar(text)).toBe(status);

      // Up to the top: more wheel-ups change nothing.
      await wheelTest(session, "up", 20);
      const top = await session.text();
      expect(rowsTest(top)[0]).toBe(newest);
      await wheelTest(session, "up", 3);
      expect(await session.text()).toBe(top);

      // Down past the first loaded page to the very end: more wheel-downs change nothing.
      let end = "";
      for (let burst = 0; burst < 20 && !end.includes("Wheel 001"); burst += 1) {
        await wheelTest(session, "down", 20);
        await session.waitIdle({ timeout: 500 });
        end = await session.text();
      }
      expect(end).toContain("Wheel 001");
      await wheelTest(session, "down", 3);
      expect(await session.text()).toBe(end);
      expect(await highlightedTest(session, background)).toEqual([]);

      // With the highlight off view, y copies it and Enter opens it.
      const fullNewest = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd })
        .stdout.toString()
        .trim();
      session.writeRaw("y");
      await session.waitForText(new RegExp(`Copied commit ${newest}`), { timeout: 5_000 });
      expect(session.getRawOutput()).toContain(Buffer.from(fullNewest).toString("base64"));
      await session.press("enter");
      // Wait past the "Opening commit · Wheel 300 / Preparing review…" frame, which still shows
      // history's chrome, for the opened commit's diff.
      await harness.waitForSnapshot(
        session,
        (text) =>
          text.includes("Wheel 300") && text.includes("notes.txt") && !text.includes("Git history"),
        15_000,
      );
      await returnToHistory(session);

      // One ↓ moves one step from where the highlight is and brings it into view.
      await wheelTest(session, "down", 10);
      await session.press("down");
      await harness.waitForSnapshot(session, (screen) => screen.includes("Wheel 299"), 10_000);
      const second = (await highlightedTest(session, background))[0]!;
      expect(rowsTest(await session.text())).toContain(second);
      expect(second).not.toBe(newest);

      // After scrolling away, a click selects a visible row and ↓ moves on from it.
      await wheelTest(session, "down", 10);
      const scrolled = rowsTest(await session.text());
      const clicked = scrolled[2]!;
      await session.click(clicked);
      await session.waitForText(/notes\.txt/, { timeout: 15_000 });
      await returnToHistory(session);
      expect((await highlightedTest(session, background))[0]).toBe(clicked);
      await session.press("down");
      await session.waitIdle({ timeout: 500 });
      const next = (await highlightedTest(session, background))[0]!;
      expect(scrolled.indexOf(next)).toBe(3);
    } finally {
      session.close();
    }
  }, 120_000);
});
