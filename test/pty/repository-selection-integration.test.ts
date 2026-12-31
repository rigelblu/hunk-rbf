import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  chmodSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import stringWidth from "string-width";
import { createPtyHarness, findTestTerminalRow, moveMouse } from "./harness";

const harness = createPtyHarness();
const fixtures: string[] = [];
setDefaultTimeout(45_000);
afterEach(async () => {
  await harness.cleanup();
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true });
});
/** Create independently identifiable native checkouts under one launch folder. */
function createSelectionTestFixture(names: string[], prefix = "hunk-picker-pty-") {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  fixtures.push(parent);
  for (const name of names) {
    const repo = join(parent, name);
    mkdirSync(repo);
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
      if (result.exitCode) throw new Error(result.stderr.toString());
    };
    git("init");
    writeFileSync(join(repo, `${name}.txt`), `${name} before\n`);
    git("add", ".");
    git(
      "-c",
      "user.name=Picker Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      `${name} history proof`,
    );
    writeFileSync(join(repo, `${name}.txt`), `${name} selected content\n`);
  }
  return parent;
}
/** Wait for the fixture's complete PID payload, since file creation precedes its write. */
async function waitForTestProcessId(path: string) {
  const deadline = Date.now() + 4000;
  let payload = "";
  while (Date.now() <= deadline) {
    try {
      payload = readFileSync(path, "utf8").trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const pid = Number(payload);
    if (/^\d+$/.test(payload) && Number.isSafeInteger(pid) && pid > 0) return pid;
    await Bun.sleep(10);
  }
  throw new Error(`Native child did not report a positive PID: ${JSON.stringify(payload)}`);
}

const flags = ["--no-extensions", "--theme", "github-dark-default"];

for (const command of ["log", "diff", "show"] as const) {
  test(`PTY ${command}: filter singleton stays a choice, then enters the requested selected session`, async () => {
    const cwd = createSelectionTestFixture(["alpha", "beta"]);
    const session = await harness.launchHunk({
      args: [command, ...flags],
      cwd,
      cols: 80,
      rows: 24,
    });
    try {
      await harness.waitForSnapshot(session, (text) => text.includes("2 repositories found"));
      await session.type("beta");
      const picker = await harness.waitForSnapshot(session, (text) =>
        text.includes("Filter: beta"),
      );
      expect(picker).toContain("Choose repository");
      expect(picker).toContain("beta");
      await session.press("enter");
      const selected = await harness.waitForSnapshot(
        session,
        (text) =>
          !text.includes("Choose repository") &&
          text.includes(command === "log" ? "beta history proof" : "beta.txt"),
      );
      expect(selected).not.toContain("alpha.txt");
      await session.press("q");
      expect(await session.waitForExit(5000)).toBe(true);
    } finally {
      session.close();
    }
  });
}

test("PTY complete native singleton opens without selection", async () => {
  const cwd = createSelectionTestFixture(["sole"]);
  const session = await harness.launchHunk({ args: ["diff", ...flags], cwd, cols: 80, rows: 24 });
  try {
    const text = await harness.waitForSnapshot(
      session,
      (text) => text.includes("sole.txt") && !text.includes("Choose repository"),
    );
    expect(text).toContain("sole");
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

test("PTY incomplete singleton requires explicit clickable Open", async () => {
  const cwd = createSelectionTestFixture(["sole"]);
  mkdirSync(join(cwd, "broken", ".git"), { recursive: true });
  const session = await harness.launchHunk({ args: ["diff", ...flags], cwd, cols: 80, rows: 24 });
  try {
    const picker = await harness.waitForSnapshot(session, (text) =>
      text.includes("Search incomplete:"),
    );
    expect(picker).toContain("Choose repository");
    await session.click("Enter Open");
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("sole.txt") && !text.includes("Choose repository"),
    );
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

for (const mouse of [false, true]) {
  test(`PTY ${mouse ? "clickable" : "keyboard"} cancellation restores terminal without opening a session`, async () => {
    const cwd = createSelectionTestFixture(["alpha", "beta"]);
    const session = await harness.launchHunk({ args: ["diff", ...flags], cwd, cols: 80, rows: 24 });
    try {
      await harness.waitForSnapshot(session, (text) => text.includes("2 repositories found"));
      if (mouse) await session.click("Esc Cancel");
      else await session.press("escape");
      expect(await session.waitForExit(5000)).toBe(true);
    } finally {
      session.close();
    }
  });
}

test("PTY selected bootstrap failure retires its attempt and returns to recovery selection", async () => {
  const cwd = createSelectionTestFixture(["only"]);
  const session = await harness.launchHunk({
    args: ["show", "missing-revision", ...flags],
    cwd,
    cols: 80,
    rows: 24,
  });
  try {
    await harness.waitForSnapshot(
      session,
      (text) =>
        text.includes("Choose repository") &&
        text.includes("Ctrl+R Retry") &&
        text.includes("Repository changed") &&
        !text.includes("Enter Open"),
    );
    await session.press("escape");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

const unixTest = process.platform === "win32" ? test.skip : test;
unixTest("PTY Ctrl-C reaps an active native validator before returning exit 130", async () => {
  const cwd = createSelectionTestFixture(["slow"]);
  const tools = join(cwd, "tools");
  mkdirSync(tools);
  const git = Bun.which("git")!;
  const pidFile = join(cwd, "validator.pid");
  const wrapper = join(tools, "git");
  writeFileSync(
    wrapper,
    `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nif (process.argv.includes("rev-parse")) { writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.stderr.write("native validation pending\\n"); await Bun.sleep(60000); } else { const child = Bun.spawn([${JSON.stringify(git)}, ...process.argv.slice(2)], { stdin: "ignore", stdout: "inherit", stderr: "inherit" }); process.exit(await child.exited); }\n`,
  );
  chmodSync(wrapper, 0o755);
  const session = await harness.launchHunk({
    args: ["diff", ...flags],
    cwd,
    cols: 80,
    rows: 24,
    env: { PATH: `${tools}${delimiter}${process.env.PATH}` },
  });
  try {
    await harness.waitForSnapshot(session, (text) => text.includes("Scanning repositories..."));
    const pid = await waitForTestProcessId(pidFile);
    await session.press(["ctrl", "c"]);
    expect(await session.waitForExit(5000)).toBe(true);
    expect(session.exitInfo?.exitCode).toBe(130);
    expect(() => process.kill(pid, 0), `native child PID ${pid} must be reaped`).toThrow();
  } finally {
    session.close();
  }
});

unixTest("PTY piped notes survive failed selected startup and a successful retry", async () => {
  const cwd = createSelectionTestFixture(["only"]);
  const notes = join(cwd, "notes.json");
  writeFileSync(notes, JSON.stringify({ summary: "retained input", files: [] }));
  const session = await harness.launchHunkWithFileBackedStdin({
    args: ["show", "ready-later", "--agent-context", "-", ...flags],
    cwd,
    stdinFile: notes,
    cols: 80,
    rows: 24,
  });
  try {
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("Repository changed") && text.includes("Ctrl+R Retry"),
    );
    const result = Bun.spawnSync(["git", "branch", "ready-later", "HEAD"], {
      cwd: join(cwd, "only"),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    await session.press(["ctrl", "r"]);
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("only.txt") && !text.includes("Choose repository"),
    );
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

for (const cols of [26, 80, 120]) {
  test(`PTY picker selection guidance and controls remain reachable at ${cols} columns`, async () => {
    const cwd = createSelectionTestFixture(["alpha", "beta"]);
    const session = await harness.launchHunk({ args: ["diff", ...flags], cwd, cols, rows: 24 });
    try {
      const frame = await harness.waitForSnapshot(session, (text) =>
        text.includes("2 repositories found"),
      );
      expect(frame).toContain("Up/Down Select");
      expect(frame).toContain("Esc Cancel");
      await session.press("down");
      await session.press("enter");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("beta.txt") && !text.includes("Choose repository"),
      );
      await session.press("q");
      expect(await session.waitForExit(5000)).toBe(true);
    } finally {
      session.close();
    }
  });
}

unixTest(
  "PTY Unicode/control path labels stay on-grid and open the intended raw path",
  async () => {
    const name = "日本語-e\u0301-\x1b[2J";
    const cwd = createSelectionTestFixture([name, "ordinary"]);
    const session = await harness.launchHunk({ args: ["diff", ...flags], cwd, cols: 80, rows: 24 });
    try {
      const text = await harness.waitForSnapshot(session, (text) =>
        text.includes("2 repositories found"),
      );
      expect(text).toContain("日本語");
      expect(text).toContain("Choose repository");
      await session.type("日本語");
      await session.press("enter");
      await harness.waitForSnapshot(
        session,
        (text) => !text.includes("Choose repository") && text.includes("日本語"),
      );
      await session.press("q");
      expect(await session.waitForExit(5000)).toBe(true);
    } finally {
      session.close();
    }
  },
);

test("PTY mouse wheel/select/double-click opens the same checkout as keyboard selection", async () => {
  const cwd = createSelectionTestFixture(
    Array.from({ length: 16 }, (_, index) => `repo${String(index).padStart(2, "0")}`),
  );
  const session = await harness.launchHunk({ args: ["diff", ...flags], cwd, cols: 120, rows: 32 });
  try {
    await harness.waitForSnapshot(session, (text) => text.includes("16 repositories found"));
    await session.scrollDown(1, 12, 12);
    await harness.waitForSnapshot(session, (text) => text.includes("> repo03"));
    await session.click("repo05", { first: true });
    await harness.waitForSnapshot(session, (text) => text.includes("> repo05"));
    await session.click("repo05", { first: true });
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("repo05.txt") && !text.includes("Choose repository"),
    );
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

for (const mouse of [false, true]) {
  unixTest(
    `PTY piped notes ${mouse ? "mouse" : "keyboard"} cancellation exits without consuming the supplied notes`,
    async () => {
      const cwd = createSelectionTestFixture(["alpha", "beta"]);
      const notes = join(cwd, "notes.json");
      writeFileSync(notes, "invalid JSON must stay unread before selection");
      const session = await harness.launchHunkWithFileBackedStdin({
        args: ["diff", "--agent-context", "-", ...flags],
        cwd,
        stdinFile: notes,
        cols: 80,
        rows: 24,
      });
      try {
        await harness.waitForSnapshot(session, (text) => text.includes("2 repositories found"));
        if (mouse) await session.click("Esc Cancel");
        else await session.press("escape");
        expect(await session.waitForExit(5000)).toBe(true);
        expect(session.exitInfo?.exitCode).toBe(0);
      } finally {
        session.close();
      }
    },
  );
}

unixTest("PTY direct repository bootstrap Ctrl-C returns 130 after reaping its child", async () => {
  const parent = createSelectionTestFixture(["slow"]);
  const cwd = join(parent, "slow");
  const tools = join(parent, "tools");
  mkdirSync(tools);
  const git = Bun.which("git")!;
  const pidFile = join(parent, "direct.pid");
  const wrapper = join(tools, "git");
  writeFileSync(
    wrapper,
    `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nif (process.argv.includes("rev-parse")) { writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.stderr.write("native validation pending\\n"); await Bun.sleep(60000); } else { const child = Bun.spawn([${JSON.stringify(git)}, ...process.argv.slice(2)], { stdin: "ignore", stdout: "inherit", stderr: "inherit" }); process.exit(await child.exited); }\n`,
  );
  chmodSync(wrapper, 0o755);
  const session = await harness.launchShellCommand({
    command: `printf 'bootstrap fixture ready\\n'\nexec ${harness.buildHunkCommand(["diff", ...flags])}`,
    cwd,
    env: { PATH: `${tools}${delimiter}${process.env.PATH}` },
  });
  try {
    const pid = await waitForTestProcessId(pidFile);
    await session.press(["ctrl", "c"]);
    expect(await session.waitForExit(5000)).toBe(true);
    expect(session.exitInfo?.exitCode).toBe(130);
    expect(() => process.kill(pid, 0), `native child PID ${pid} must be reaped`).toThrow();
  } finally {
    session.close();
  }
});

unixTest(
  "PTY piped chooser Ctrl-C exits 130 after finite asynchronous parent shutdown",
  async () => {
    const cwd = createSelectionTestFixture(["alpha", "beta"]);
    const notes = join(cwd, "notes.json");
    writeFileSync(notes, "unread notes");
    const marker = join(cwd, "shutdown.txt"),
      extension = join(cwd, "extension.ts");
    writeFileSync(
      extension,
      `import { writeFileSync } from "node:fs"; export default function(hunk) { hunk.on("shutdown", async () => { await Bun.sleep(25); writeFileSync(${JSON.stringify(marker)}, "shutdown complete"); }); }`,
    );
    const session = await harness.launchHunkWithFileBackedStdin({
      args: [
        "diff",
        "--agent-context",
        "-",
        "--extension",
        extension,
        "--theme",
        "github-dark-default",
      ],
      cwd,
      stdinFile: notes,
      cols: 80,
      rows: 24,
    });
    try {
      await harness.waitForSnapshot(session, (text) => text.includes("2 repositories found"));
      await session.press(["ctrl", "c"]);
      expect(await session.waitForExit(5000)).toBe(true);
      expect(session.exitInfo?.exitCode).toBe(130);
      expect(readFileSync(marker, "utf8")).toBe("shutdown complete");
    } finally {
      session.close();
    }
  },
);

test("PTY selected review refresh keeps original notes and CLI extension with a relative checkout pathspec", async () => {
  const cwd = createSelectionTestFixture(["alpha", "beta"]);
  mkdirSync(join(cwd, "alpha", ".hunk"));
  writeFileSync(join(cwd, "alpha", ".hunk", "config.toml"), "invalid unchosen configuration = [");
  writeFileSync(
    join(cwd, "notes.json"),
    JSON.stringify({ summary: "original launch notes", files: [] }),
  );
  writeFileSync(
    join(cwd, "extension.ts"),
    `import { writeFileSync } from "node:fs"; export default function(hunk) { hunk.events.on("refresh-selected", async (_payload, ctx) => { const result = await ctx.review.requestReload(); writeFileSync(${JSON.stringify(join(cwd, "reload-result.json"))}, JSON.stringify(result)); if (!result.ok) ctx.notify(result.detail, "error"); }); hunk.registerCommand({ id: "refresh-selected", title: "Refresh selected", key: "f9" }, () => { hunk.events.emit("refresh-selected", {}); }); }`,
  );
  const session = await harness.launchHunk({
    args: [
      "diff",
      "--agent-context",
      "./notes.json",
      "--extension",
      "./extension.ts",
      "--theme",
      "github-dark-default",
      "--",
      "beta.txt",
    ],
    cwd,
    cols: 120,
    rows: 30,
  });
  try {
    await harness.waitForSnapshot(session, (text) => text.includes("2 repositories found"));
    await session.type("beta");
    await session.press("enter");
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("beta selected content") && !text.includes("Choose repository"),
    );
    writeFileSync(join(cwd, "beta", "beta.txt"), "fresh selected content after notes refresh\n");
    await session.press("f9");
    let refreshed: string;
    try {
      refreshed = await harness.waitForSnapshot(session, (text) =>
        text.includes("fresh selected content after notes refresh"),
      );
    } catch (error) {
      const resultPath = join(cwd, "reload-result.json");
      if (existsSync(resultPath))
        console.error("Refresh result:", readFileSync(resultPath, "utf8"));
      throw error;
    }
    expect(JSON.parse(readFileSync(join(cwd, "reload-result.json"), "utf8"))).toEqual({ ok: true });
    expect(refreshed).not.toContain("outside the initial session");
    expect(refreshed).not.toContain("alpha.txt");
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

unixTest(
  "PTY a retargeted repository alias returns recovery without opening either checkout",
  async () => {
    const cwd = createSelectionTestFixture(["alpha", "beta"]);
    const alias = join(cwd, "0-linked-beta");
    symlinkSync(join(cwd, "beta"), alias, "dir");
    const session = await harness.launchHunk({ args: ["diff", ...flags], cwd, cols: 80, rows: 24 });
    try {
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("2 repositories found") && text.includes("> 0-linked-beta"),
      );
      unlinkSync(alias);
      symlinkSync(join(cwd, "alpha"), alias, "dir");
      await session.press("enter");
      const failed = await harness.waitForSnapshot(
        session,
        (text) => text.includes("Repository changed") && text.includes("Ctrl+R Retry"),
      );
      expect(failed).toContain("Choose repository");
      expect(failed).not.toContain("Enter Open");
      expect(failed).not.toContain("alpha selected content");
      expect(failed).not.toContain("beta selected content");
      await session.press("escape");
      expect(await session.waitForExit(5000)).toBe(true);
    } finally {
      session.close();
    }
  },
);

test("PTY an empty search can retry and auto-open a newly created sole checkout", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "hunk-empty-picker-")));
  fixtures.push(cwd);
  const session = await harness.launchHunk({ args: ["diff", ...flags], cwd, cols: 120, rows: 32 });
  try {
    const empty = await harness.waitForSnapshot(session, (text) =>
      text.includes("No repositories found."),
    );
    expect(empty).toContain("Ctrl+R Retry");
    expect(empty).not.toContain("Enter Open");
    const repo = join(cwd, "late");
    mkdirSync(repo);
    const result = Bun.spawnSync(["git", "init"], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(0);
    writeFileSync(join(repo, "newly-found.txt"), "newly discovered content\n");
    await session.press(["ctrl", "r"]);
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("newly-found.txt") && !text.includes("Choose repository"),
    );
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

for (const command of ["log", "diff", "show"] as const) {
  test(`PTY live switch from ${command} keeps view type and opens fresh alpha content`, async () => {
    const cwd = createSelectionTestFixture(["alpha", "beta"]);
    const session = await harness.launchHunk({
      args: [command, ...flags],
      cwd: join(cwd, "beta"),
      cols: 80,
      rows: 24,
    });
    try {
      await harness.waitForSnapshot(session, (text) =>
        text.includes(command === "log" ? "beta history proof" : "beta.txt"),
      );
      await session.press("f10");
      await harness.waitForSnapshot(session, (text) => text.includes("Switch repository…"));
      await session.press("enter");
      const chooser = await harness.waitForSnapshot(
        session,
        (text) => text.includes("2 repositories found") && text.includes("Search in:"),
      );
      expect(chooser).toContain("Already open");
      expect(chooser).toContain("Change folder");
      await session.type("alpha");
      await harness.waitForSnapshot(session, (text) => text.includes("Filter: alpha"));
      await session.press("enter");
      const target = await harness.waitForSnapshot(
        session,
        (text) =>
          !text.includes("repositories found") &&
          text.includes(command === "log" ? "alpha history proof" : "alpha selected content"),
      );
      expect(target).not.toContain("beta.txt");
      if (command !== "log") expect(target).toContain("alpha.txt");
      await session.press("q");
      expect(await session.waitForExit(5000)).toBe(true);
    } finally {
      session.close();
    }
  });
}

test("PTY live switch folder editor validates empty input and retains its valid scope after Cancel", async () => {
  const cwd = createSelectionTestFixture(["alpha", "beta"]);
  const session = await harness.launchHunk({
    args: ["diff", ...flags],
    cwd: join(cwd, "beta"),
    cols: 80,
    rows: 24,
  });
  try {
    await harness.waitForSnapshot(session, (text) => text.includes("beta.txt"));
    await session.press("f10");
    await harness.waitForSnapshot(session, (t) => t.includes("Switch repository…"));
    await session.press("enter");
    await harness.waitForSnapshot(session, (text) => text.includes("2 repositories found"));
    await session.press("f2");
    await harness.waitForSnapshot(session, (text) => text.includes("Change search folder"));
    await session.press(["ctrl", "u"]);
    await session.press("enter");
    await harness.waitForSnapshot(session, (text) => text.includes("Enter a directory path."));
    await session.type(join(cwd, "alpha"));
    await session.press("enter");
    const singleton = await harness.waitForSnapshot(
      session,
      (text) => text.includes("1 repository found") && text.includes("Search in:"),
    );
    // A live singleton stays a chooser until the user explicitly opens it.
    expect(singleton).toContain("Switch repository");
    await session.press("escape");
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("beta.txt") && !text.includes("Switch repository"),
    );
    await session.press("f10");
    await harness.waitForSnapshot(session, (t) => t.includes("Switch repository…"));
    await session.press("enter");
    const again = await harness.waitForSnapshot(session, (text) =>
      text.includes("1 repository found"),
    );
    expect(again).toContain("/alpha");
    await session.press("escape");
    await harness.waitForSnapshot(session, (text) => text.includes("beta.txt"));
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

for (const saved of [false, true]) {
  test(`PTY switching ${saved ? "closes saved notes directly" : "blocks an unfinished draft until editing ends"}`, async () => {
    const cwd = createSelectionTestFixture(["alpha", "beta"]);
    const session = await harness.launchHunk({
      args: ["diff", ...flags],
      cwd: join(cwd, "beta"),
      cols: 80,
      rows: 24,
    });
    try {
      await harness.waitForSnapshot(session, (text) => text.includes("beta.txt"));
      await session.press("c");
      await harness.waitForSnapshot(session, (text) => text.includes("Draft note"));
      await session.type("beta review note");
      if (!saved) {
        await session.press("f10");
        const disabled = await harness.waitForSnapshot(
          session,
          (text) => text.includes("Switch repository…") && text.includes("Ctrl+O"),
        );
        expect(disabled).not.toContain("Finish or cancel editing first.");
        await session.click("Switch repository…");
        const blocked = await session.text({ immediate: true });
        expect(blocked).toContain("Switch repository…");
        expect(blocked).not.toContain("Search in:");
        await session.press("escape");
        await harness.waitForSnapshot(
          session,
          (text) => text.includes("Draft note") && text.includes("beta review note"),
        );
        await session.press(["ctrl", "o"]);
        const retained = await harness.waitForSnapshot(
          session,
          (text) =>
            text.includes("Finish or cancel editing first.") && text.includes("beta review note"),
        );
        expect(retained).not.toContain("Search in:");
      }
      await session.press(["ctrl", "s"]);
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("Your note") && !text.includes("Draft note"),
      );
      await session.press(["ctrl", "o"]);
      await harness.waitForSnapshot(session, (text) => text.includes("2 repositories found"));
      await session.type("alpha");
      await session.press("enter");
      const fresh = await harness.waitForSnapshot(session, (text) =>
        text.includes("alpha selected content"),
      );
      expect(fresh).not.toContain("beta review note");
      expect(fresh).not.toContain("Draft note");
      await session.press("q");
      expect(await session.waitForExit(5000)).toBe(true);
    } finally {
      session.close();
    }
  });
}

test("PTY printable switch rebindings preserve physical draft typing", async () => {
  const cwd = createSelectionTestFixture(["alpha", "beta"]);
  const configHome = harness.createIsolatedConfigHome();
  mkdirSync(join(configHome, "hunk"), { recursive: true });
  writeFileSync(
    join(configHome, "hunk", "config.toml"),
    '[keybindings]\n"hunk.app.switchRepository" = "o"\n',
  );
  const session = await harness.launchHunk({
    args: ["diff", ...flags],
    cwd: join(cwd, "beta"),
    cols: 90,
    rows: 26,
    env: { XDG_CONFIG_HOME: configHome },
  });
  try {
    await harness.waitForSnapshot(session, (text) => text.includes("beta.txt"));
    await session.press("c");
    await harness.waitForSnapshot(session, (text) => text.includes("Draft note"));
    for (const character of ["h", "e", "l", "l", "o"] as const) await session.press(character);
    const frame = await harness.waitForSnapshot(session, (text) => text.includes("hello"));
    expect(frame).not.toContain("Finish or cancel editing first.");
    expect(frame).not.toContain("Search in:");
    await session.press(["ctrl", "s"]);
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("Your note") && !text.includes("Draft note"),
    );
    await session.press("o");
    await harness.waitForSnapshot(session, (text) => text.includes("2 repositories found"));
  } finally {
    session.close();
  }
});

test("PTY a switch rebind cannot steal the draft save key", async () => {
  const cwd = createSelectionTestFixture(["alpha", "beta"]);
  const configHome = harness.createIsolatedConfigHome();
  mkdirSync(join(configHome, "hunk"), { recursive: true });
  writeFileSync(
    join(configHome, "hunk", "config.toml"),
    '[keybindings]\n"hunk.app.switchRepository" = "ctrl+s"\n',
  );
  const session = await harness.launchHunk({
    args: ["diff", ...flags],
    cwd: join(cwd, "beta"),
    cols: 90,
    rows: 26,
    env: { XDG_CONFIG_HOME: configHome },
  });
  try {
    await harness.waitForSnapshot(session, (text) => text.includes("beta.txt"));
    await session.press("c");
    await harness.waitForSnapshot(session, (text) => text.includes("Draft note"));
    await session.type("Keep the editor save action");
    await session.press(["ctrl", "s"]);
    const saved = await harness.waitForSnapshot(
      session,
      (text) => text.includes("Your note") && !text.includes("Draft note"),
    );
    expect(saved).toContain("Keep the editor save action");
    expect(saved).not.toContain("Search in:");
    await session.press(["ctrl", "s"]);
    await harness.waitForSnapshot(session, (text) => text.includes("2 repositories found"));
  } finally {
    session.close();
  }
});

for (const kind of ["log", "diff"]) {
  test(`PTY ${kind} uses the remapped repository switch in File, help and keyboard`, async () => {
    const cwd = createSelectionTestFixture(["alpha", "beta"]);
    const configHome = harness.createIsolatedConfigHome();
    mkdirSync(join(configHome, "hunk"), { recursive: true });
    writeFileSync(
      join(configHome, "hunk", "config.toml"),
      '[keybindings]\n"hunk.app.switchRepository" = "ctrl+k"\n',
    );
    const session = await harness.launchHunk({
      args: [kind, ...flags],
      cwd: join(cwd, "beta"),
      cols: 100,
      rows: 70,
      env: { XDG_CONFIG_HOME: configHome },
    });
    try {
      await harness.waitForSnapshot(session, (text) =>
        text.includes(kind === "log" ? "beta history proof" : "beta.txt"),
      );
      await session.press("f10");
      const menu = await harness.waitForSnapshot(
        session,
        (text) => text.includes("Switch repository…") && text.includes("Ctrl+K"),
      );
      expect(menu).not.toContain("Ctrl+O");
      await harness.pressAndWaitForSnapshot(
        session,
        "escape",
        (text) => !text.includes("Switch repository…"),
      );
      await session.press("?");
      const help = await harness.waitForSnapshot(
        session,
        (text) =>
          text.toLowerCase().includes("controls help") &&
          text.includes("Ctrl+K") &&
          text.toLowerCase().includes("switch repository"),
      );
      expect(help).not.toContain("Ctrl+O");
      await harness.pressAndWaitForSnapshot(
        session,
        "escape",
        (text) => !text.toLowerCase().includes("controls help"),
      );
      await session.press(["ctrl", "o"]);
      expect(await session.text({ immediate: true })).not.toContain("Search in:");
      await session.press(["ctrl", "k"]);
      await harness.waitForSnapshot(session, (text) => text.includes("2 repositories found"));
      await session.type("alpha");
      await session.press("enter");
      await harness.waitForSnapshot(session, (text) =>
        text.includes(kind === "log" ? "alpha history proof" : "alpha selected content"),
      );
      await session.press("q");
      expect(await session.waitForExit(5000)).toBe(true);
    } finally {
      session.close();
    }
  });
}

test("PTY live chooser defaults to the first different checkout and supports mouse Open", async () => {
  const cwd = createSelectionTestFixture(["alpha", "beta"]);
  const session = await harness.launchHunk({
    args: ["diff", ...flags],
    cwd: join(cwd, "alpha"),
    cols: 80,
    rows: 24,
  });
  try {
    await harness.waitForSnapshot(session, (text) => text.includes("alpha.txt"));
    await harness.clickAndWaitForText(session, /File/, /Switch repository…/, { first: true });
    await session.click("Switch repository…");
    const chooser = await harness.waitForSnapshot(session, (text) =>
      text.includes("2 repositories found"),
    );
    expect(chooser).toMatch(/>\s+beta\s+/);
    expect(chooser).toContain("Already open");
    await session.click("Enter Open");
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("beta selected content") && !text.includes("Switch repository"),
    );
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

unixTest(
  "PTY choosing Current through a linked identity preserves the existing revision review and note",
  async () => {
    const cwd = createSelectionTestFixture(["alpha", "beta"]);
    symlinkSync(join(cwd, "beta"), join(cwd, "beta-link"), "dir");
    const session = await harness.launchHunk({
      args: ["show", "HEAD", ...flags],
      cwd: join(cwd, "beta"),
      cols: 80,
      rows: 24,
    });
    try {
      await harness.waitForSnapshot(session, (text) => text.includes("beta show HEAD"));
      await session.press("c");
      await harness.waitForSnapshot(session, (text) => text.includes("Draft note"));
      await session.type("keep current revision note");
      await session.press(["ctrl", "s"]);
      await session.press("f10");
      await harness.waitForSnapshot(session, (text) => text.includes("Switch repository…"));
      await session.press("enter");
      await harness.waitForSnapshot(session, (text) => text.includes("2 repositories found"));
      await session.type("beta");
      await session.press("enter");
      const same = await harness.waitForSnapshot(
        session,
        (text) =>
          text.includes("beta show HEAD") &&
          text.includes("keep current revision note") &&
          !text.includes("Opening beta"),
      );
      expect(same).toContain("keep current revision note");
      expect(same).not.toContain("beta selected content");
      await session.press("q");
      expect(await session.waitForExit(5000)).toBe(true);
    } finally {
      session.close();
    }
  },
);

test("PTY switching back opens a fresh beta diff without retaining discarded review notes", async () => {
  const cwd = createSelectionTestFixture(["alpha", "beta"]);
  const session = await harness.launchHunk({
    args: ["diff", ...flags],
    cwd: join(cwd, "beta"),
    cols: 120,
    rows: 32,
  });
  const choose = async (name: string) => {
    await session.press("f10");
    await harness.waitForSnapshot(session, (text) => text.includes("Switch repository…"));
    await session.press("enter");
    await harness.waitForSnapshot(session, (text) => text.includes("2 repositories found"));
    await session.type(name);
    await session.press("enter");
  };
  try {
    await harness.waitForSnapshot(session, (text) => text.includes("beta.txt"));
    await session.press("c");
    await harness.waitForSnapshot(session, (text) => text.includes("Draft note"));
    await session.type("discard this beta review");
    await session.press(["ctrl", "s"]);
    await choose("alpha");
    await harness.waitForSnapshot(session, (text) => text.includes("alpha selected content"));
    await choose("beta");
    const fresh = await harness.waitForSnapshot(
      session,
      (text) => text.includes("beta selected content") && !text.includes("Switch repository"),
    );
    expect(fresh).not.toContain("discard this beta review");
    expect(fresh).not.toContain("alpha.txt");
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

test("PTY cancelling the folder step restores the previous filter and selected checkout", async () => {
  const cwd = createSelectionTestFixture(["alpha", "beta"]);
  const session = await harness.launchHunk({
    args: ["diff", ...flags],
    cwd: join(cwd, "beta"),
    cols: 80,
    rows: 24,
  });
  try {
    await harness.waitForSnapshot(session, (text) => text.includes("beta.txt"));
    await session.press("f10");
    await harness.waitForSnapshot(session, (text) => text.includes("Switch repository…"));
    await session.press("enter");
    await harness.waitForSnapshot(session, (text) => text.includes("2 repositories found"));
    await session.type("alpha");
    await harness.waitForSnapshot(session, (text) => text.includes("Filter: alpha"));
    await session.press("f2");
    await harness.waitForSnapshot(session, (text) => text.includes("Change search folder"));
    await session.press("escape");
    const returned = await harness.waitForSnapshot(
      session,
      (text) => text.includes("Filter: alpha") && text.includes("2 repositories found"),
    );
    expect(returned).toMatch(/>\s+alpha\s+/);
    expect(returned).not.toContain("Already open");
    await session.press("escape");
    await harness.waitForSnapshot(session, (text) => text.includes("beta.txt"));
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

test("PTY invalid search folders retain the typed value and the previous scope", async () => {
  const cwd = createSelectionTestFixture(["alpha", "beta"]);
  const session = await harness.launchHunk({
    args: ["diff", ...flags],
    cwd: join(cwd, "beta"),
    cols: 80,
    rows: 24,
  });
  try {
    await harness.waitForSnapshot(session, (t) => t.includes("beta.txt"));
    await session.press("f10");
    await harness.waitForSnapshot(session, (t) => t.includes("Switch repository…"));
    await session.press("enter");
    await harness.waitForSnapshot(session, (t) => t.includes("2 repositories found"));
    await session.press("f2");
    await harness.waitForSnapshot(session, (t) => t.includes("Change search folder"));
    for (const [value, error] of [
      ["missing-folder", "That folder does not exist."],
      ["beta/beta.txt", "That path is not a directory."],
    ] as const) {
      await session.press(["ctrl", "u"]);
      await session.type(value);
      await session.press("enter");
      const invalid = await harness.waitForSnapshot(session, (t) => t.includes(error));
      expect(invalid).toContain(value);
      expect(invalid).toContain("Change search folder");
    }
    await session.press("escape");
    const unchanged = await harness.waitForSnapshot(session, (t) =>
      t.includes("2 repositories found"),
    );
    expect(unchanged).toContain("Search in:");
    await session.press("escape");
    await harness.waitForSnapshot(session, (t) => t.includes("beta.txt"));
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

unixTest(
  "PTY startup discovery scope survives switching through an external directory link",
  async () => {
    const cwd = createSelectionTestFixture(["alpha", "beta"]);
    const outside = createSelectionTestFixture(["core"]);
    symlinkSync(join(outside, "core"), join(cwd, "linked-core"), "dir");
    const session = await harness.launchHunk({
      args: ["diff", ...flags],
      cwd,
      // Keep the full-path identity assertion independent of the scratch path length.
      cols: Math.max(120, stringWidth(cwd) + 20),
      rows: 32,
    });
    try {
      await harness.waitForSnapshot(session, (t) => t.includes("3 repositories found"));
      await session.type("beta");
      await session.press("enter");
      await harness.waitForSnapshot(session, (t) => t.includes("beta selected content"));
      await session.press("f10");
      await harness.waitForSnapshot(session, (t) => t.includes("Switch repository…"));
      await session.press("enter");
      await harness.waitForSnapshot(session, (t) => t.includes("3 repositories found"));
      await session.type("linked-core");
      await session.press("enter");
      await harness.waitForSnapshot(
        session,
        (t) => t.includes("core selected content") && !t.includes("Switch repository"),
      );
      await session.press("f10");
      await harness.waitForSnapshot(session, (t) => t.includes("Switch repository…"));
      await session.press("enter");
      const retained = await harness.waitForSnapshot(session, (t) =>
        t.includes("3 repositories found"),
      );
      expect(retained).toContain(cwd);
      expect(retained).toContain("alpha");
      expect(retained).toContain("linked-core");
      expect(retained).toContain("Already open");
      await session.press("escape");
      await harness.waitForSnapshot(session, (t) => t.includes("core.txt"));
      await session.press("q");
      expect(await session.waitForExit(5000)).toBe(true);
    } finally {
      session.close();
    }
  },
);

test("PTY switch cancellation restores actual file-filter typing focus", async () => {
  const cwd = createSelectionTestFixture(["alpha", "beta"]);
  const session = await harness.launchHunk({
    args: ["diff", ...flags],
    cwd: join(cwd, "beta"),
    cols: 80,
    rows: 24,
  });
  try {
    await harness.waitForSnapshot(session, (t) => t.includes("beta.txt"));
    await session.press("tab");
    await session.type("bet");
    await harness.waitForSnapshot(session, (t) => t.includes("filter: bet"));
    await session.press("f10");
    await harness.waitForSnapshot(session, (t) => t.includes("Switch repository…"));
    await session.press("enter");
    await harness.waitForSnapshot(session, (t) => t.includes("2 repositories found"));
    await session.press("escape");
    await harness.waitForSnapshot(
      session,
      (t) => t.includes("filter: bet") && !t.includes("Switch repository"),
    );
    await session.type("a");
    const restored = await harness.waitForSnapshot(session, (t) => t.includes("filter: beta"));
    expect(restored).toContain("beta.txt");
    await session.press("escape");
    await session.press("escape");
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

test("PTY light-theme focused filter and long folder input retain contrast and visible labels", async () => {
  const cwd = createSelectionTestFixture(
    ["alpha", "beta"],
    "hunk-picker-" + "long-scope-".repeat(6),
  );
  const session = await harness.launchHunk({
    args: ["diff", "--no-extensions", "--theme", "github-light-default"],
    cwd: join(cwd, "beta"),
    cols: 80,
    rows: 24,
  });
  try {
    await harness.waitForSnapshot(session, (t) => t.includes("beta.txt"));
    await session.press("f10");
    await harness.waitForSnapshot(session, (t) => t.includes("Switch repository…"));
    await session.press("enter");
    await harness.waitForSnapshot(session, (t) => t.includes("2 repositories found"));
    await session.type("alpha");
    await harness.waitForSnapshot(session, (t) => t.includes("Filter: alpha"));
    const typed = session
      .getTerminalData()
      .lines.flatMap((line) => line.spans)
      .find((span) => span.text.startsWith("alpha") && span.text.trim() === "alpha");
    expect(typed).toBeDefined();
    expect(typed!.fg).not.toBe(typed!.bg);
    await session.press("f2");
    const folder = await harness.waitForSnapshot(session, (t) =>
      t.includes("Change search folder"),
    );
    expect(folder).toContain("Folder:");
    const value = session
      .getTerminalData()
      .lines.find((line) => line.spans.some((span) => span.text.includes("Folder:")))!
      .spans.filter((span) => span.text.includes("long-scope"));
    expect(value.length).toBeGreaterThan(0);
    expect(value.every((span) => span.fg !== span.bg)).toBe(true);
    await session.press("escape");
    await harness.waitForSnapshot(session, (t) => t.includes("2 repositories found"));
    await session.press("escape");
    await harness.waitForSnapshot(session, (t) => t.includes("beta.txt"));
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

test("PTY switching from a history-opened review quits the fresh target instead of returning to beta history", async () => {
  const cwd = createSelectionTestFixture(["alpha", "beta"]);
  const session = await harness.launchHunk({
    args: ["log", ...flags],
    cwd: join(cwd, "beta"),
    cols: 120,
    rows: 32,
  });
  try {
    await harness.waitForSnapshot(session, (t) => t.includes("beta history proof"));
    await session.press("enter");
    await harness.waitForSnapshot(
      session,
      (t) => t.includes("beta.txt") && !t.includes("Opening commit"),
    );
    await session.press("f10");
    await harness.waitForSnapshot(session, (t) => t.includes("Switch repository…"));
    await session.press("enter");
    await harness.waitForSnapshot(session, (t) => t.includes("2 repositories found"));
    await session.type("alpha");
    await session.press("enter");
    const target = await harness.waitForSnapshot(
      session,
      (t) => t.includes("alpha selected content") && !t.includes("Switch repository"),
    );
    expect(target).not.toContain("beta history proof");
    expect(target).not.toContain("beta.txt");
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
    expect(session.exitInfo?.exitCode).toBe(0);
  } finally {
    session.close();
  }
});

test("PTY submitting the same valid search folder clears the old filter while folder Esc preserves it", async () => {
  const cwd = createSelectionTestFixture(["alpha", "beta"]);
  const session = await harness.launchHunk({
    args: ["diff", ...flags],
    cwd: join(cwd, "beta"),
    cols: 80,
    rows: 24,
  });
  try {
    await harness.waitForSnapshot(session, (t) => t.includes("beta.txt"));
    await session.press("f10");
    await session.press("enter");
    await harness.waitForSnapshot(session, (t) => t.includes("2 repositories found"));
    await session.type("alpha");
    await harness.waitForSnapshot(session, (t) => t.includes("Filter: alpha"));
    await session.press("f2");
    await harness.waitForSnapshot(session, (t) => t.includes("Change search folder"));
    await session.press("enter");
    const fresh = await harness.waitForSnapshot(
      session,
      (t) => t.includes("2 repositories found") && t.includes("Already open"),
    );
    expect(fresh).not.toContain("Filter: alpha");
    expect(fresh).toContain("alpha");
    expect(fresh).toContain("beta");
    await session.type("alpha");
    await harness.waitForSnapshot(session, (t) => t.includes("Filter: alpha"));
    await session.press("f2");
    await harness.waitForSnapshot(session, (t) => t.includes("Change search folder"));
    await session.press("escape");
    const cancelled = await harness.waitForSnapshot(
      session,
      (t) => t.includes("2 repositories found") && t.includes("Filter: alpha"),
    );
    expect(cancelled).not.toContain("Already open");
    await session.press("escape");
    await harness.waitForSnapshot(session, (t) => t.includes("beta.txt"));
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

test("PTY switched review keeps a newly hovered note target after hunk navigation", async () => {
  const parent = createSelectionTestFixture(["alpha", "beta"]);
  const alpha = join(parent, "alpha");
  const sourceLines = Array.from(
    { length: 80 },
    (_, index) => `export const line${index + 1} = ${index + 1};`,
  );
  writeFileSync(join(alpha, "alpha.txt"), sourceLines.join("\n") + "\n");
  for (const args of [
    ["add", "."],
    [
      "-c",
      "user.name=Picker Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "alpha two hunk base",
    ],
  ]) {
    const result = Bun.spawnSync(["git", ...args], { cwd: alpha, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode) throw new Error(result.stderr.toString());
  }
  sourceLines[0] = "export const line1 = 1001;";
  sourceLines[59] = "export const line60 = 5901;";
  writeFileSync(join(alpha, "alpha.txt"), sourceLines.join("\n") + "\n");
  const session = await harness.launchHunk({
    args: ["diff", ...flags, "--mode", "unified"],
    cwd: join(parent, "beta"),
    cols: 120,
    rows: 14,
  });
  try {
    await harness.waitForSnapshot(session, (text) => text.includes("beta selected content"));
    await session.press("f10");
    await harness.waitForSnapshot(session, (text) => text.includes("Switch repository…"));
    await session.press("enter");
    await harness.waitForSnapshot(session, (text) => text.includes("2 repositories found"));
    await session.type("alpha");
    await session.press("enter");
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("line1 = 1001") && !text.includes("Switch repository"),
    );
    await session.press("]");
    await harness.waitForSnapshot(session, (text) => text.includes("line60 = 5901"));
    const row = findTestTerminalRow(session, "line60 = 5901");
    expect(row).toBeGreaterThanOrEqual(0);
    await moveMouse(session, 20, row);
    const hovered = await harness.waitForSnapshot(session, (text) =>
      text.split("\n").some((line) => line.includes("line60 = 5901") && line.includes("[+]")),
    );
    expect(hovered).toContain("alpha.txt");
    await harness.clickAndWaitForText(session, "[+]", /Draft note/);
    await session.type("alpha navigated note");
    const saved = await harness.pressAndWaitForText(session, ["ctrl", "s"], /Your note/);
    expect(saved).toContain("alpha navigated note");
    expect(saved).toContain("line60 = 5901");
    await session.press("q");
    expect(await session.waitForExit(5000)).toBe(true);
  } finally {
    session.close();
  }
});

for (const origin of ["startup selection", "live switch"] as const) {
  test(`PTY ${origin} opens a commit from the selected checkout history`, async () => {
    const cwd = createSelectionTestFixture(["alpha", "beta"]);
    const session = await harness.launchHunk({
      args: ["log", ...flags],
      cwd: origin === "live switch" ? join(cwd, "beta") : cwd,
      cols: 80,
      rows: 24,
    });
    try {
      if (origin === "live switch") {
        await harness.waitForSnapshot(session, (text) => text.includes("beta history proof"));
        await session.press("f10");
        await harness.waitForSnapshot(session, (text) => text.includes("Switch repository…"));
        await session.press("enter");
      }
      await harness.waitForSnapshot(session, (text) => text.includes("2 repositories found"));
      await session.type("alpha");
      await session.press("enter");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("alpha history proof") && !text.includes("repositories found"),
      );
      await session.press("enter");
      const review = await harness.waitForSnapshot(
        session,
        (text) =>
          text.includes("alpha.txt") ||
          text.includes("could not resolve Git ref") ||
          text.includes("must be run inside a Git repository"),
      );
      expect(review).not.toContain("could not resolve Git ref");
      expect(review).not.toContain("must be run inside a Git repository");
      expect(review).toContain("alpha.txt");
      expect(review).toContain("alpha before");
      expect(review).not.toContain("beta before");
      await session.press("q");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("alpha · Git history") && !text.includes("alpha.txt"),
      );
      await session.press("q");
      expect(await session.waitForExit(5000)).toBe(true);
    } finally {
      session.close();
    }
  });
}
