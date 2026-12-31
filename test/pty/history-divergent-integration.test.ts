import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import stringWidth from "string-width";
import { createPtyHarness } from "./harness";

const harness = createPtyHarness();
const dirs: string[] = [];
const jjTest = Bun.which("jj") ? test : test.skip;
setDefaultTimeout(60_000);

/** Execute JJ only in the disposable fork fixture. */
function runDivergenceTestJj(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [
      "jj",
      "--config",
      'user.name="Divergence Tester"',
      "--config",
      'user.email="divergence@example.invalid"',
      ...args,
    ],
    { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

/** Create equal-summary divergent versions with different trees and native version identities. */
function createDivergenceTestRepo() {
  const cwd = mkdtempSync(join(tmpdir(), "hunk-divergence-pty-"));
  dirs.push(cwd);
  runDivergenceTestJj(cwd, "git", "init", "--no-colocate");
  const operation = runDivergenceTestJj(cwd, "op", "log", "--no-graph", "-n", "1", "-T", "id");
  runDivergenceTestJj(cwd, "describe", "-m", "Fork A");
  runDivergenceTestJj(cwd, "--at-op", operation, "describe", "-m", "Fork B");
  runDivergenceTestJj(cwd, "status");
  writeFileSync(join(cwd, "version.txt"), "one version has file content\n");
  runDivergenceTestJj(cwd, "status");
  const versions = runDivergenceTestJj(
    cwd,
    "log",
    "--no-graph",
    "-r",
    "divergent()",
    "-T",
    'commit_id ++ "\\n"',
  ).split("\n");
  expect(versions).toHaveLength(2);
  for (const id of versions)
    runDivergenceTestJj(cwd, "describe", "-r", `commit_id(${id})`, "-m", "Shared summary");
  runDivergenceTestJj(cwd, "config", "set", "--repo", "templates.log_node", JSON.stringify('"界"'));
  const commits = runDivergenceTestJj(
    cwd,
    "log",
    "--no-graph",
    "-r",
    "divergent()",
    "-T",
    'commit_id ++ " " ++ change_id.short(8) ++ "/" ++ change_offset ++ " " ++ empty ++ "\\n"',
  )
    .split("\n")
    .map((line) => {
      const [id, displayId, empty] = line.split(" ");
      return { id: id!, displayId: displayId!, empty: empty === "true" };
    });
  expect(commits).toHaveLength(2);
  expect(commits.filter((commit) => commit.empty)).toHaveLength(1);
  return { cwd, commits };
}

afterEach(async () => {
  await harness.cleanup();
  for (const cwd of dirs.splice(0)) rmSync(cwd, { recursive: true, force: true });
});

jjTest(
  "HK-43.2 native versions remain identifiable through selection, copy, graph switch, resize and one-version filtering",
  async () => {
    const { cwd, commits } = createDivergenceTestRepo();
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--all", "--no-extensions", "--color", "never"],
      cwd,
      cols: 80,
      rows: 24,
    });
    // Other views share one line with the ID; the JJ view puts "(divergent)" on the description line under it.
    const both = (text: string, jj = false) => {
      const lines = text.split("\n");
      return commits.every((commit) =>
        lines.some(
          (line, index) =>
            line.includes(commit.displayId) &&
            (jj
              ? Boolean(lines[index + 1]?.includes("(divergent)"))
              : line.includes("(divergent)")),
        ),
      );
    };
    /** Require the app's new layout, rather than the terminal's immediately resized old frame. */
    const bothAtWidth = (text: string, cols: number) =>
      both(text) &&
      commits.every((commit) =>
        text.split("\n").some((line) => {
          const offset = line.indexOf(commit.displayId);
          if (offset < 0) return false;
          const remaining =
            cols - stringWidth(line.slice(0, offset)) - stringWidth(commit.displayId);
          return remaining >= 1 && remaining <= 4;
        }),
      );
    try {
      await harness.waitForSnapshot(session, (text) => bothAtWidth(text, 80), 15_000);
      const chosen = commits.find((commit) => commit.empty)!;
      await session.click(chosen.displayId);
      const review = await session.waitForText(/No files match the current filter/, {
        timeout: 10_000,
      });
      expect(review).toContain(`show ${chosen.id.slice(0, 6)}`);
      await session.press("q");
      await harness.waitForSnapshot(session, both, 10_000);
      await session.press("m");
      await session.waitForText(/1 selected/, { timeout: 5_000 });
      for (const cols of [60, 80, 120]) {
        session.resize({ cols, rows: 24 });
        const screen = await harness.waitForSnapshot(
          session,
          (text) => bothAtWidth(text, cols) && text.includes("✓ (empty) (divergent)"),
          5_000,
        );
        expect(screen).toContain("Shared summary");
      }
      const beforeCopy = session.getRawOutput().length;
      await harness.pressAndWaitForText(session, "y", /Copied/, { timeout: 5_000 });
      expect(session.getRawOutput().slice(beforeCopy)).toContain(
        Buffer.from(chosen.id).toString("base64"),
      );
      await session.press("escape");
      session.sendKey(["ctrl", "g"]);
      await session.click("View");
      const view = await session.waitForText(/\[x\] Graph view \(jj style\)/, { timeout: 15_000 });
      expect(view).toContain("[x] Graph view (jj style)");
      await session.press("escape");
      await session.press("home");
      await harness.waitForSnapshot(session, (text) => both(text, true), 15_000);
      session.resize({ cols: 60, rows: 16 });
      // JJ view: the label opens the metadata line and the markers sit on the description line.
      // The resized old 120-column frame also holds those strings, so require the app's own
      // 60-column layout: its row of keys has no room for Rebase, which the old frame shows.
      await harness.waitForSnapshot(
        session,
        (text) =>
          both(text, true) &&
          text
            .split("\n")
            .some((line) => line.trimStart().startsWith("m ") && !line.includes("R Rebase")) &&
          text.split("\n").some((line) => line.includes("✓ ") && line.includes(chosen.displayId)),
        5_000,
      );
      session.writeRaw("M");
      await harness.waitForSnapshot(
        session,
        (text) => both(text, true) && !text.includes("✓ "),
        5_000,
      );
      session.writeRaw(`L\x15commit_id(${chosen.id})\x1bOQ`);
      const filtered = await harness.waitForSnapshot(
        session,
        (text) =>
          !text.includes("Edit revset") &&
          text.includes(chosen.displayId) &&
          text.includes("(empty) (divergent)") &&
          !text.includes(commits.find((commit) => commit.id !== chosen.id)!.displayId),
        15_000,
      );
      expect(filtered).toContain("Shared summary");
      await session.press("q");
    } finally {
      session.close();
    }
  },
);
