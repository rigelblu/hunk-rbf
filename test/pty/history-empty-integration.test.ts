import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPtyHarness } from "./harness";
import { resolveTheme } from "../../packages/hunk/src/ui/themes";
import { resolveHistoryTitlePalette } from "../../packages/hunk/src/ui/history/titlePalette";

const harness = createPtyHarness();
const tempDirs: string[] = [];
const jjTest = Bun.which("jj") ? test : test.skip;
setDefaultTimeout(45_000);
// These tests are about the label, so a busy machine must not make it come too late.
process.env.HUNK_TEST_EMPTINESS_LIMIT_MS = "10000";

/** Run a JJ command only in a disposable test repository. */
function runTestJj(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [
      "jj",
      "--config",
      'user.name="Empty History Tester"',
      "--config",
      'user.email="empty@example.invalid"',
      ...args,
    ],
    { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

/**
 * Create an undescribed empty ancestor, a changed revision, and a described empty revision under a
 * fresh undescribed `@`. Keep `Empty revision` off `@`, whose label depends on the files in its folder.
 */
function createEmptyHistoryTestRepo() {
  const cwd = mkdtempSync(join(tmpdir(), "hunk-empty-history-"));
  tempDirs.push(cwd);
  runTestJj(cwd, "git", "init", "--no-colocate");
  runTestJj(cwd, "new");
  writeFileSync(join(cwd, "base.txt"), "base\n");
  runTestJj(cwd, "commit", "-m", "Changed revision");
  runTestJj(cwd, "describe", "-m", "Empty revision");
  runTestJj(cwd, "new");
  return cwd;
}

/** Count screen lines that contain `text`. */
function countTestLines(screen: string, text: string) {
  return screen.split("\n").filter((line) => line.includes(text)).length;
}

afterEach(async () => {
  await harness.cleanup();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("PTY known-empty JJ history", () => {
  jjTest("renders yellow labels on selected and ordinary rows and honors color never", async () => {
    const cwd = createEmptyHistoryTestRepo();
    // A light theme raises yellow differently on the selected background; a dark one doesn't.
    const theme = resolveTheme("github-light", "light");
    const selected = resolveHistoryTitlePalette(theme, theme.selectedHunk);
    const ordinary = resolveHistoryTitlePalette(theme);
    expect(selected.undescribed).not.toBe(ordinary.undescribed);
    expect(selected.empty).not.toBe(ordinary.empty);
    for (const color of ["always", "never"]) {
      const session = await harness.launchHunk({
        args: [
          "log",
          "--vcs",
          "jj",
          "--all",
          "--no-extensions",
          "--theme",
          theme.id,
          "--color",
          color,
        ],
        cwd,
        cols: 80,
        rows: 24,
      });
      try {
        await harness.waitForSnapshot(
          session,
          (text) =>
            text.includes("(empty) Empty revision") &&
            text.includes("(empty) (no description set)"),
          15_000,
        );
        if (color === "always") {
          // `@` opens selected; prove the selected row is the undescribed one before reading it.
          const selectedRow = await session.text({ only: { background: theme.selectedHunk } });
          expect(selectedRow).toContain("(no description set)");
          expect(selectedRow).not.toContain("Empty revision");
          expect(await session.text({ only: { foreground: selected.undescribed } })).toContain(
            "(no description set)",
          );
          expect(await session.text({ only: { foreground: ordinary.empty } })).toContain("(empty)");
          await session.press("down");
          await session.waitIdle();
          const nextSelectedRow = await session.text({ only: { background: theme.selectedHunk } });
          expect(nextSelectedRow).toContain("Empty revision");
          expect(nextSelectedRow).not.toContain("(no description set)");
          const selectedEmpty = await session.text({ only: { foreground: selected.empty } });
          expect(selectedEmpty).toContain("(empty)");
          expect(selectedEmpty).not.toContain("Empty revision");
        } else {
          const screen = await session.text({ only: { foreground: "#ffffff" } });
          expect(screen).toContain("(empty) Empty revision");
          expect(screen).toContain("(no description set)");
        }
        await session.press("q");
      } finally {
        session.close();
      }
    }
  });
  jjTest(
    "keeps narrow labels visible with graph, ASCII and refs controls independent",
    async () => {
      const cwd = createEmptyHistoryTestRepo();
      const configHome = mkdtempSync(join(tmpdir(), "hunk-empty-controls-"));
      tempDirs.push(configHome);
      mkdirSync(join(configHome, "hunk"));
      writeFileSync(
        join(configHome, "hunk", "config.toml"),
        '[keybindings]\n"hunk.history.toggleDecorations" = "d"\n"hunk.history.toggleGraph" = "g"\n"hunk.history.toggleUnicode" = "u"\n',
      );
      const session = await harness.launchHunk({
        args: ["log", "--vcs", "jj", "--all", "--no-extensions"],
        cwd,
        cols: 40,
        // Keep all four revision rows (two lines each) on screen beside the selection controls.
        rows: 28,
        env: { XDG_CONFIG_HOME: configHome },
      });
      try {
        await session.waitForText(/\(empty\) Empty/, { timeout: 15_000 });
        const controls = [
          { key: "d", changed: (text: string) => !text.includes("(@)") },
          { key: "g", changed: (text: string) => text.includes("●") },
          { key: "u", changed: (text: string) => text.includes("*") },
          { key: "d", changed: (text: string) => text.includes("(@)") },
        ] as const;
        for (const control of controls) {
          const screen = await harness.pressAndWaitForSnapshot(
            session,
            control.key,
            (text) =>
              control.changed(text) &&
              text.includes("(empty) Empty") &&
              text.includes("Changed revision"),
            5_000,
          );
          expect(countTestLines(screen, "(empty)")).toBe(3);
          expect(
            screen.split("\n").find((line) => line.includes("Changed revision")),
          ).not.toContain("(empty)");
        }
        await session.press("q");
      } finally {
        session.close();
      }
    },
  );

  jjTest(
    "labels a working copy only while its folder has no edits, in any workspace or graph style",
    async () => {
      const cwd = createEmptyHistoryTestRepo();
      const session = await harness.launchHunk({
        args: ["log", "--vcs", "jj", "--all", "--no-extensions", "--color", "never"],
        cwd,
        cols: 80,
        rows: 32,
      });
      try {
        // Every undescribed row here is empty but for unrecorded edits: `@`, `agent@`, and the
        // undescribed ancestor, which always has its label.
        const assertLabels = (screen: string, undescribed: number, labelled: number) => {
          expect(countTestLines(screen, "(no description set)")).toBe(undescribed);
          expect(countTestLines(screen, "(empty) (no description set)")).toBe(labelled);
          expect(countTestLines(screen, "(empty) Empty revision")).toBe(1);
          expect(countTestLines(screen, "(empty)")).toBe(labelled + 1);
        };
        assertLabels(
          await harness.waitForSnapshot(
            session,
            (text) => text.includes("(empty) Empty revision"),
            15_000,
          ),
          2,
          2,
        );

        const peerRoot = mkdtempSync(join(tmpdir(), "hunk-empty-peer-"));
        tempDirs.push(peerRoot);
        const peer = join(peerRoot, "agent");
        // Name the parent: jj 0.48 puts a new workspace on the closest immutable revision instead of
        // beside `@`.
        runTestJj(cwd, "workspace", "add", "--name", "agent", "-r", "@-", peer);
        await harness.pressAndWaitForText(session, ["ctrl", "r"], /5 commits/, {
          timeout: 15_000,
        });
        // The refresh keeps the selected row in place; scroll up to the new `@agent` row above it.
        await session.press("home");
        assertLabels(
          await harness.waitForSnapshot(session, (text) => text.includes("@agent"), 15_000),
          3,
          3,
        );

        // Leave the edits unrecorded: any jj command there would record them and prove nothing.
        writeFileSync(join(peer, "agent-edit.txt"), "edit\n");
        const onlyAgentLost = await harness.pressAndWaitForSnapshot(
          session,
          ["ctrl", "r"],
          (text) => countTestLines(text, "(empty)") === 3,
          15_000,
        );
        assertLabels(onlyAgentLost, 3, 2);
        const lines = onlyAgentLost.split("\n");
        // This view puts a revision's title above the line that names its workspace.
        expect(lines[lines.findIndex((line) => line.includes("@agent")) - 1]).not.toContain(
          "(empty)",
        );
        expect(
          runTestJj(
            cwd,
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            "agent@",
            "-T",
            'if(empty, "true", "false")',
          ),
        ).toBe("true");

        writeFileSync(join(cwd, "default-edit.txt"), "edit\n");
        assertLabels(
          await harness.pressAndWaitForSnapshot(
            session,
            ["ctrl", "r"],
            (text) => countTestLines(text, "(empty)") === 2,
            15_000,
          ),
          3,
          1,
        );

        session.sendKey(["ctrl", "g"]);
        await session.click("View");
        await session.waitForText(/\[x\] Graph view \(jj style\)/, { timeout: 15_000 });
        await session.press("escape");
        await session.press("home");
        assertLabels(
          await harness.waitForSnapshot(
            session,
            // Only the jj-style graph joins the two working copies with `├─╯` and drops the
            // grouped timeline's "Commits on" header; a frame from before Ctrl+G has neither.
            (text) =>
              !text.includes("Graph view (jj style)") &&
              text.includes("├─╯") &&
              !text.includes("Commits on") &&
              text.includes("@agent") &&
              text.includes("(empty) Empty revision"),
            15_000,
          ),
          3,
          1,
        );
        await session.press("q");
      } finally {
        session.close();
      }
    },
  );

  jjTest("drops the label by itself when a file appears, and brings it back", async () => {
    const cwd = createEmptyHistoryTestRepo();
    const peerRoot = mkdtempSync(join(tmpdir(), "hunk-empty-peer-"));
    tempDirs.push(peerRoot);
    const peer = join(peerRoot, "agent");
    runTestJj(cwd, "workspace", "add", "--name", "agent", "-r", "@-", peer);
    const configHome = mkdtempSync(join(tmpdir(), "hunk-empty-watch-"));
    tempDirs.push(configHome);
    mkdirSync(join(configHome, "hunk"));
    writeFileSync(join(configHome, "hunk", "config.toml"), "history_auto_refresh = true\n");
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--all", "--no-extensions"],
      cwd,
      cols: 80,
      rows: 32,
      env: { XDG_CONFIG_HOME: configHome, HUNK_TEST_HISTORY_WATCH_POLL_MS: "500" },
    });
    try {
      const count = (wanted: number) =>
        harness.waitForSnapshot(
          session,
          (text) => text.includes("@agent") && countTestLines(text, "(empty)") === wanted,
          15_000,
        );
      await count(4);
      writeFileSync(join(peer, "agent-edit.txt"), "edit\n");
      await count(3);
      runTestJj(peer, "commit", "-m", "Agent work");
      // Four labels alone could still be the rows from before Hunk noticed the edit.
      const back = await harness.waitForSnapshot(
        session,
        (text) => text.includes("Agent work") && countTestLines(text, "(empty)") === 4,
        15_000,
      );
      expect(back.split("\n").find((line) => line.includes("Agent work"))).not.toContain("(empty)");
      await session.press("q");
    } finally {
      session.close();
    }
  });

  jjTest(
    "updates emptiness on manual and opted-in refresh after jj operations while preserving ID copying",
    async () => {
      const cwd = createEmptyHistoryTestRepo();
      const session = await harness.launchHunk({
        args: ["log", "--vcs", "jj", "--all", "--no-extensions"],
        cwd,
        cols: 80,
        rows: 24,
      });
      try {
        await session.waitForText(/\(empty\) Empty revision/, { timeout: 15_000 });
        const revisionId = runTestJj(
          cwd,
          "--ignore-working-copy",
          "log",
          "--no-graph",
          "-r",
          "@",
          "-T",
          "self.commit_id()",
        ).trim();
        const beforeCopy = session.getRawOutput().length;
        await harness.pressAndWaitForText(session, "y", /Copied commit [0-9a-f]{8}/, {
          timeout: 5_000,
        });
        expect(session.getRawOutput().slice(beforeCopy)).toContain(
          Buffer.from(revisionId).toString("base64"),
        );

        // The squash replaces the selected `@`, so the refresh notice varies; read the row itself.
        const lostLabel = (text: string) =>
          text.includes("Empty revision") && !text.includes("(empty) Empty revision");
        // `jj squash` records the write and moves it into `Empty revision`; `jj undo` empties it.
        writeFileSync(join(cwd, "squashed.txt"), "squashed\n");
        runTestJj(cwd, "squash");
        const changed = await harness.pressAndWaitForSnapshot(
          session,
          ["ctrl", "r"],
          lostLabel,
          15_000,
        );
        expect(changed).toContain("Changed revision");
        runTestJj(cwd, "undo");
        await harness.pressAndWaitForText(session, ["ctrl", "r"], /\(empty\) Empty revision/, {
          timeout: 15_000,
        });

        await harness.pressAndWaitForText(session, "f10", /Auto-refresh history: off/, {
          timeout: 5_000,
        });
        await session.click("Auto-refresh history: off");
        await session.press("f10");
        await session.waitForText(/Auto-refresh history: on/, { timeout: 5_000 });
        await session.press("escape");
        // A second file keeps this squash from recreating the commit the undo just removed.
        writeFileSync(join(cwd, "auto-squashed.txt"), "auto-squashed\n");
        runTestJj(cwd, "squash");
        await harness.waitForSnapshot(session, lostLabel, 15_000);
        runTestJj(cwd, "undo");
        await session.waitForText(/\(empty\) Empty revision/, { timeout: 15_000 });
        await session.press("q");
      } finally {
        session.close();
      }
    },
  );
});
