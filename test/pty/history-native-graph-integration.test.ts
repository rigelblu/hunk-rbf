import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, mkdirSync, chmodSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import type { Session } from "tuistory";
import { createPtyHarness } from "./harness";

const harness = createPtyHarness();
const directories: string[] = [];
const jjTest = Bun.which("jj") ? test : test.skip;
const gitTest = Bun.which("git") ? test : test.skip;
setDefaultTimeout(45_000);

/** Create an isolated merge fixture with a distinctive wide configured JJ node glyph. */
function createNativeGraphTestRepo(userConfig = "") {
  const cwd = mkdtempSync(join(tmpdir(), "hunk-native-graph-pty-"));
  const config = mkdtempSync(join(tmpdir(), "hunk-native-config-"));
  directories.push(cwd, config);
  const env = { ...process.env, XDG_CONFIG_HOME: config };
  const jj = (...args: string[]) => {
    const p = Bun.spawnSync(
      [
        "jj",
        "--config",
        'user.name="Native Tester"',
        "--config",
        'user.email="native@example.invalid"',
        ...args,
      ],
      { cwd, env, stdout: "pipe", stderr: "pipe" },
    );
    if (p.exitCode !== 0) throw Error(p.stderr.toString());
    return p.stdout.toString();
  };
  jj("git", "init", "--no-colocate", ".");
  writeFileSync(join(cwd, "base.ts"), "export const base = 1;\n");
  jj("commit", "-m", "Native base");
  jj("bookmark", "create", "main", "-r", "@-");
  for (const name of ["left", "right"]) {
    jj("new", "main", "-m", `Native ${name}`);
    writeFileSync(join(cwd, `${name}.ts`), `export const ${name} = 1;\n`);
    jj("bookmark", "create", name, "-r", "@");
  }
  jj("new", "left", "right");
  writeFileSync(join(cwd, "merge.ts"), "export const merge = true;\n");
  jj("describe", "-m", "Native merge focus");
  jj("config", "set", "--repo", 'revset-aliases."trunk()"', "main");
  jj("config", "set", "--repo", "templates.log_node", JSON.stringify('"界"'));
  if (userConfig) {
    mkdirSync(join(config, "hunk"));
    writeFileSync(join(config, "hunk", "config.toml"), userConfig);
  }
  return { cwd, env, jj };
}

/** Open View through its real mouse hit target and wait for the graph choices. */
async function openNativeTestView(session: Session) {
  await session.click("View");
  return session.waitForText(/Graph view \(jj style\)/, { timeout: 5000 });
}

/** Close View and wait for the menu to leave, so the next key is never read as part of one chord. */
function closeNativeTestView(session: Session) {
  return harness.pressAndWaitForSnapshot(
    session,
    "escape",
    (text) => !text.includes("Graph view (jj style)"),
  );
}

/** Observe accepted native rows, with the dropdown closed, rather than a transient loading notice. */
async function waitNativeTestStyle(session: Session, native: boolean) {
  return harness.waitForSnapshot(
    session,
    (text) =>
      text.includes("Native merge focus") &&
      text.includes("界") === native &&
      !text.includes("Graph view (jj style)"),
    15000,
  );
}

/** Observe Hunk's lane graph: the day-grouped timeline gone, the fixture rows still drawn. */
function waitHunkGraphTest(session: Session) {
  return harness.waitForSnapshot(
    session,
    (text) =>
      text.includes("Native merge focus") &&
      !text.includes("Commits on") &&
      !text.includes("界") &&
      !text.includes("Graph view (jj style)"),
    15000,
  );
}

/** Launch history on the merge fixture at the size the native-graph cases read. */
function launchNativeGraphTest(f: ReturnType<typeof createNativeGraphTestRepo>) {
  return harness.launchHunk({
    args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions", "--max-count", "100"],
    ...f,
    cols: 120,
    rows: 24,
  });
}

/** Create an isolated Git merge fixture, which has the timeline and Hunk's Graph view only. */
function createGitGraphTestRepo() {
  const cwd = mkdtempSync(join(tmpdir(), "hunk-git-graph-pty-"));
  const config = mkdtempSync(join(tmpdir(), "hunk-git-graph-config-"));
  directories.push(cwd, config);
  const env = { ...process.env, XDG_CONFIG_HOME: config };
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=Graph Tester",
        "-c",
        "user.email=graph@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, env, stdout: "pipe", stderr: "pipe" },
    );
    if (p.exitCode !== 0) throw Error(p.stderr.toString());
  };
  git("init", "-q", "-b", "main");
  writeFileSync(join(cwd, "base.ts"), "1\n");
  git("add", ".");
  git("commit", "-q", "-m", "Git base");
  git("checkout", "-q", "-b", "side");
  writeFileSync(join(cwd, "side.ts"), "1\n");
  git("add", ".");
  git("commit", "-q", "-m", "Git side");
  git("checkout", "-q", "main");
  writeFileSync(join(cwd, "main.ts"), "1\n");
  git("add", ".");
  git("commit", "-q", "-m", "Git main step");
  git("merge", "-q", "--no-ff", "-m", "Git merge focus", "side");
  return { cwd, env };
}

/** The two terminal encodings of Alt+G: Escape-prefixed and the Kitty keyboard protocol event. */
const altGEncodings = [
  ["Escape-prefixed", "\x1bg"],
  ["Kitty keyboard", "\x1b[103;3u"],
] as const;

afterEach(async () => {
  await harness.cleanup();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("native JJ graph terminal interactions", () => {
  jjTest("checks only the visible graph style across menu and shortcut transitions", async () => {
    const f = createNativeGraphTestRepo();
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
      ...f,
      cols: 120,
      rows: 24,
    });
    /** Read both graph checks from the accepted View menu rather than a cached preference. */
    const expectGraphMenu = async (hunk: boolean, native: boolean) => {
      const menu = await openNativeTestView(session);
      expect(menu).toMatch(new RegExp(`\\[${hunk ? "x" : " "}\\] Graph view(?! \\(jj style\\))`));
      expect(menu).toContain(`[${native ? "x" : " "}] Graph view (jj style)`);
    };
    try {
      await session.waitForText(/Native merge focus/, { timeout: 15000 });
      await expectGraphMenu(false, false);
      await session.click("Graph view (jj style)");
      await waitNativeTestStyle(session, true);
      await expectGraphMenu(false, true);
      await session.click(/Graph view(?! \(jj style\))/);
      const hunk = await waitNativeTestStyle(session, false);
      expect(hunk).not.toContain("Commits on");
      await expectGraphMenu(true, false);
      await session.click(/Graph view(?! \(jj style\))/);
      await harness.waitForSnapshot(session, (text) => text.includes("Commits on"), 5000);
      await expectGraphMenu(false, false);
      await session.press("escape");
      session.sendKey(["ctrl", "g"]);
      await waitNativeTestStyle(session, true);
      await expectGraphMenu(false, true);
      await session.press("escape");
      session.sendKey(["ctrl", "g"]);
      await waitNativeTestStyle(session, false);
      await expectGraphMenu(true, false);
    } finally {
      session.close();
    }
  });

  jjTest(
    "mouse/shortcut transitions preserve native preference, selected revision and review routing",
    async () => {
      const f = createNativeGraphTestRepo();
      const session = await harness.launchHunk({
        args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions", "--max-count", "100"],
        ...f,
        cols: 120,
        rows: 24,
      });
      try {
        await session.waitForText(/Native merge focus/, { timeout: 15000 });
        const initial = await openNativeTestView(session);
        expect(initial).toContain("[ ] Graph view (jj style)");
        expect(initial.search(/Graph view(?! \(jj style\))/)).toBeLessThan(
          initial.indexOf("Graph view (jj style)"),
        );
        expect(initial).toMatch(/Graph view \(jj style\).*Ctrl\+G/);
        await session.click("Graph view (jj style)");
        await waitNativeTestStyle(session, true);
        const enabled = await openNativeTestView(session);
        expect(enabled).toMatch(/\[ \] Graph view(?! \(jj style\))/);
        expect(enabled).toContain("[x] Graph view (jj style)");
        expect(enabled).toContain("Unicode lines (JJ config)");
        await session.click(/Graph view(?! \(jj style\))/);
        await waitNativeTestStyle(session, false);
        const hunk = await openNativeTestView(session);
        expect(hunk).toMatch(/\[x\] Graph view(?! \(jj style\))/);
        expect(hunk).toContain("[ ] Graph view (jj style)");
        await session.click(/Graph view(?! \(jj style\))/);
        await harness.waitForSnapshot(session, (text) => text.includes("Commits on"), 5000);
        const grouped = await openNativeTestView(session);
        expect(grouped).toMatch(/\[ \] Graph view(?! \(jj style\))/);
        expect(grouped).toContain("[ ] Graph view (jj style)");
        await session.click("Graph view (jj style)");
        await waitNativeTestStyle(session, true);
        session.sendKey(["ctrl", "g"]);
        await waitNativeTestStyle(session, false);
        session.sendKey(["ctrl", "g"]);
        await waitNativeTestStyle(session, true);
        await session.press("y");
        const copied = await session.waitForText(/Copied commit [0-9a-f]{8}/, { timeout: 5000 });
        const commit = copied.match(/Copied commit ([0-9a-f]{8})/)![1]!;
        // `y` names the commit it copied; the row shows the change ID JJ maps it to.
        const identity = f
          .jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            commit,
            "-T",
            "change_id.short(8)",
          )
          .trim();
        session.resize({ cols: 80, rows: 5 });
        await harness.waitForSnapshot(
          session,
          // Five rows hold the menu, the status line, a spacer and a bottom notice, so history keeps
          // one line: the selected row's ID line (the JJ view's primary content), not its description.
          (text) =>
            text.includes(identity!) &&
            !text.includes("Native merge focus") &&
            !text.includes("Copied"),
        );
        await harness.pressAndWaitForSnapshot(
          session,
          "pagedown",
          // The merge connector now shares the description line, which scrolls into view with it.
          (text) => text.includes("├─╮") && !text.includes(identity!),
        );
        session.resize({ cols: 120, rows: 24 });
        await waitNativeTestStyle(session, true);
        // Five rows leave no notice line; copy after restoring space to observe the selected ID.
        await harness.pressAndWaitForSnapshot(session, "y", (text) =>
          text.includes(`Copied commit ${commit}`),
        );
        await session.press("enter");
        await session.waitForText(/merge.ts/, { timeout: 15000 });
        await session.press("q");
        await waitNativeTestStyle(session, true);
        const returned = await openNativeTestView(session);
        expect(returned).toContain("[x] Graph view (jj style)");
        await session.press("escape");
      } finally {
        session.close();
      }
    },
  );

  jjTest("remapped key/help use one command and text editors own their keys", async () => {
    const f = createNativeGraphTestRepo(
      '[keybindings]\n"hunk.history.toggleNativeGraph" = "ctrl+n"\n',
    );
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions", "--max-count", "100"],
      ...f,
      cols: 120,
      rows: 24,
    });
    try {
      await session.waitForText(/Native merge focus/, { timeout: 15000 });
      const menu = await openNativeTestView(session);
      expect(menu).toMatch(/Graph view \(jj style\).*Ctrl\+N/);
      await closeNativeTestView(session);
      session.sendKey(["ctrl", "g"]);
      await waitNativeTestStyle(session, false);
      session.sendKey(["ctrl", "n"]);
      await waitNativeTestStyle(session, true);
      session.writeRaw("L");
      await session.waitForText(/Edit revset/, { timeout: 5000 });
      session.sendKey(["ctrl", "n"]);
      await session.press("escape");
      await waitNativeTestStyle(session, true);
      await session.press("/");
      await session.waitForText(/search commits/i, { timeout: 5000 });
      session.sendKey(["ctrl", "n"]);
      await session.press("escape");
      await waitNativeTestStyle(session, true);
      session.writeRaw("L\x15@ | main\x1bOQ");
      const custom = await harness.waitForSnapshot(
        session,
        (text) =>
          text.includes("Revset: @ | main") &&
          text.includes("Custom revset: range review unavailable.") &&
          !text.includes("Edit revset") &&
          !text.includes("[F2] Apply"),
        15000,
      );
      expect(custom).toContain("界");
      expect(custom).not.toContain("graph links and range");
      await session.press(["ctrl", "r"]);
      await session.waitForText(/History refreshed./, { timeout: 15000 });
      expect(await session.text()).toContain("界");
    } finally {
      session.close();
    }
  });
});

describe("Alt+G graph view key", () => {
  for (const [encoding, altG] of altGEncodings) {
    jjTest(`Alt+G switches the timeline and Graph view (${encoding})`, async () => {
      const f = createNativeGraphTestRepo();
      const session = await launchNativeGraphTest(f);
      try {
        await session.waitForText(/Commits on/, { timeout: 15000 });
        const timelineMenu = await openNativeTestView(session);
        expect(timelineMenu).toMatch(/\[ \] Graph view +Alt\+G/);
        await closeNativeTestView(session);
        session.writeRaw(altG);
        expect(await waitHunkGraphTest(session)).toContain("●");
        expect(await openNativeTestView(session)).toMatch(/\[x\] Graph view +Alt\+G/);
        await closeNativeTestView(session);
        session.writeRaw(altG);
        await harness.waitForSnapshot(session, (text) => text.includes("Commits on"), 5000);
        const menu = await openNativeTestView(session);
        expect(menu).toMatch(/\[ \] Graph view +Alt\+G/);
        expect(menu).toContain("[ ] Graph view (jj style)");
        await session.press("escape");
      } finally {
        session.close();
      }
    });
  }

  jjTest("Alt+G keeps the highlighted revision across the switch", async () => {
    const f = createNativeGraphTestRepo();
    const session = await launchNativeGraphTest(f);
    /** Copy the highlighted commit and return the id the status line names. */
    const highlighted = async () => {
      await session.press("y");
      const copied = await session.waitForText(/Copied commit [0-9a-f]{8}/, { timeout: 5000 });
      return copied.match(/Copied commit ([0-9a-f]{8})/)![1]!;
    };
    try {
      await session.waitForText(/Commits on/, { timeout: 15000 });
      await session.press("down");
      const timeline = await highlighted();
      session.writeRaw("\x1bg");
      await waitHunkGraphTest(session);
      expect(await highlighted()).toBe(timeline);
      session.writeRaw("\x1bg");
      await harness.waitForSnapshot(session, (text) => text.includes("Commits on"), 5000);
      expect(await highlighted()).toBe(timeline);
    } finally {
      session.close();
    }
  });

  jjTest("Alt+G from jj style selects Graph view", async () => {
    const f = createNativeGraphTestRepo('history_view = "jj"\n');
    const session = await launchNativeGraphTest(f);
    try {
      await session.waitForText(/Native merge focus/, { timeout: 15000 });
      await waitNativeTestStyle(session, true);
      session.writeRaw("\x1bg");
      await waitNativeTestStyle(session, false);
      const menu = await openNativeTestView(session);
      expect(menu).toMatch(/\[x\] Graph view +Alt\+G/);
      expect(menu).toMatch(/\[ \] Graph view \(jj style\) +Ctrl\+G/);
      await session.press("escape");
    } finally {
      session.close();
    }
  });

  describe("Alt+G yields", () => {
    jjTest("to the revset editor", async () => {
      const f = createNativeGraphTestRepo();
      const session = await launchNativeGraphTest(f);
      try {
        await session.waitForText(/Commits on/, { timeout: 15000 });
        session.writeRaw("L");
        await session.waitForText(/Edit revset/, { timeout: 5000 });
        const before = await session.text();
        session.writeRaw("\x1bg");
        await Bun.sleep(500);
        expect(await session.text()).toBe(before);
        await session.press("escape");
        await harness.waitForSnapshot(
          session,
          (text) => text.includes("Commits on") && !text.includes("Edit revset"),
          5000,
        );
      } finally {
        session.close();
      }
    });

    jjTest("to an open Rebase destination step", async () => {
      const f = createNativeGraphTestRepo();
      const session = await launchNativeGraphTest(f);
      try {
        await session.waitForText(/Commits on/, { timeout: 15000 });
        session.writeRaw("R");
        const step = await session.waitForText(/Esc Cancel/, { timeout: 15000 });
        session.writeRaw("\x1bg");
        await Bun.sleep(500);
        const after = await session.text();
        expect(after).toContain("Commits on");
        expect(after).not.toContain("●");
        expect(after).toContain("Esc Cancel");
        expect(step).toContain("Commits on");
        await session.press("escape");
        await harness.waitForSnapshot(
          session,
          (text) => text.includes("Commits on") && !text.includes("Esc Cancel"),
          5000,
        );
      } finally {
        session.close();
      }
    });

    jjTest("to a user binding of alt+g", async () => {
      const f = createNativeGraphTestRepo('[keybindings]\n"hunk.history.refresh" = "alt+g"\n');
      const session = await launchNativeGraphTest(f);
      try {
        await session.waitForText(/Commits on/, { timeout: 15000 });
        session.writeRaw("\x1bg");
        await session.waitForText(/History refreshed\./, { timeout: 15000 });
        const menu = await openNativeTestView(session);
        expect(menu).toMatch(/\[ \] Graph view(?! \(jj style\))/);
        expect(menu).not.toContain("Alt+G");
        // The open menu covers the heading, so read the timeline only once it has closed.
        await closeNativeTestView(session);
        expect(await session.text()).toContain("Commits on");
      } finally {
        session.close();
      }
    });

    jjTest("to the user's own key for the command", async () => {
      const f = createNativeGraphTestRepo('[keybindings]\n"hunk.history.toggleGraph" = "ctrl+t"\n');
      const session = await launchNativeGraphTest(f);
      try {
        await session.waitForText(/Commits on/, { timeout: 15000 });
        const menu = await openNativeTestView(session);
        expect(menu).toMatch(/\[ \] Graph view +Ctrl\+T/);
        expect(menu).not.toContain("Alt+G");
        await closeNativeTestView(session);
        session.sendKey(["ctrl", "t"]);
        await waitHunkGraphTest(session);
        session.writeRaw("\x1bg");
        await Bun.sleep(500);
        expect(await session.text()).not.toContain("Commits on");
        expect(await session.text()).toContain("●");
      } finally {
        session.close();
      }
    });
  });

  gitTest("Alt+G round-trips the timeline and Graph view in Git history", async () => {
    const f = createGitGraphTestRepo();
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "git", "--color", "never", "--no-extensions", "--max-count", "100"],
      ...f,
      cols: 120,
      rows: 24,
    });
    try {
      await session.waitForText(/Commits on/, { timeout: 15000 });
      session.writeRaw("\x1bg");
      await harness.waitForSnapshot(
        session,
        (text) => !text.includes("Commits on") && text.includes("Git merge focus"),
        10000,
      );
      await session.click("View");
      const graph = await session.waitForText(/Graph view/, { timeout: 5000 });
      expect(graph).toMatch(/\[x\] Graph view +Alt\+G/);
      await session.press("escape");
      await harness.waitForSnapshot(session, (text) => !text.includes("Alt+G"), 5000);
      session.writeRaw("\x1bg");
      await harness.waitForSnapshot(session, (text) => text.includes("Commits on"), 10000);
    } finally {
      session.close();
    }
  });

  for (const [label, gap, presses] of [
    ["30 ms repeat, 10 presses", 30, 10],
    ["5 ms burst, 12 presses", 5, 12],
  ] as const)
    jjTest(`a held Alt+G settles on one layout with no switch pending (${label})`, async () => {
      const f = createNativeGraphTestRepo();
      const session = await launchNativeGraphTest(f);
      try {
        await session.waitForText(/Commits on/, { timeout: 15000 });
        for (let press = 0; press < presses; press += 1) {
          session.writeRaw("\x1bg");
          await Bun.sleep(gap);
        }
        await Bun.sleep(2000);
        await session.waitIdle();
        const screen = await session.text();
        expect(screen).not.toContain("Switching graph");
        const layout = screen.includes("Commits on") ? "timeline" : "graph";
        // The View menu's checkmark must agree with the layout on screen.
        const menu = await openNativeTestView(session);
        expect(menu).toMatch(
          new RegExp(`\\[${layout === "graph" ? "x" : " "}\\] Graph view(?! \\(jj style\\))`),
        );
        expect(menu).toContain("[ ] Graph view (jj style)");
        await closeNativeTestView(session);
      } finally {
        session.close();
      }
    });
});

jjTest("Escape cancels a delayed native cursor without changing accepted menu state", async () => {
  const f = createNativeGraphTestRepo();
  const realJj = Bun.which("jj")!;
  const bin = mkdtempSync(join(tmpdir(), "hunk-native-delay-bin-"));
  directories.push(bin);
  const wrapper = join(bin, "jj");
  writeFileSync(
    wrapper,
    `#!${process.execPath}
const args=process.argv.slice(2);
if(args.includes("log")&&!args.includes("--no-graph"))await Bun.sleep(2000);
const child=Bun.spawn([${JSON.stringify(realJj)},...args],{stdin:"inherit",stdout:"inherit",stderr:"inherit"});
process.exit(await child.exited);
`,
  );
  chmodSync(wrapper, 0o755);
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
    cwd: f.cwd,
    env: { ...f.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
    cols: 120,
    rows: 24,
  });
  try {
    await session.waitForText(/Native merge focus/, { timeout: 15000 });
    session.sendKey(["ctrl", "g"]);
    await session.waitForText(/Switching graph/, { timeout: 5000 });
    await session.press("escape");
    await waitNativeTestStyle(session, false);
    const canceled = await openNativeTestView(session);
    expect(canceled).toContain("[ ] Graph view (jj style)");
    expect(canceled).toMatch(/\[ \] Graph view(?! \(jj style\))/);
    await session.press("escape");
    await waitNativeTestStyle(session, false);
    session.sendKey(["ctrl", "g"]);
    await waitNativeTestStyle(session, true);
  } finally {
    session.close();
  }
});
