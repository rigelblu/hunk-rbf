import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import type { Session } from "tuistory";
import { StyleFlags } from "ghostty-opentui";
import {
  createHistoryReadFailureRepoTest,
  writeHistoryReadFailureJjTest,
} from "../helpers/historyReadFailureJj";
import {
  createTestTerminalResponder,
  TEST_TERMINAL_PALETTE_A,
} from "../helpers/terminalResponderTest";
import { ensureMinimumContrast } from "../../packages/hunk/src/ui/lib/color";
import { resolveOperationRolePalette } from "../../packages/hunk/src/ui/log/colorPolicy";
import { resolveTheme } from "../../packages/hunk/src/ui/themes";
import { supportsDescribeProfile } from "../../packages/hunk-jj/src/mutationDescribeProfile";
import { createPtyHarness } from "./harness";

const harness = createPtyHarness();
const roots: string[] = [];
const jjTest = Bun.which("jj") ? test : test.skip;
/** Hunk offers Describe (`i`, `D`) only on the jj version and platform its profile admits, and refuses it elsewhere. */
const describeOffered =
  Bun.which("jj") !== null &&
  supportsDescribeProfile(
    /\b(\d+\.\d+\.\d+)/u.exec(Bun.spawnSync(["jj", "--version"]).stdout.toString())?.[1] ?? "",
    process.platform,
  );
/** Runs a case about Describe only where Hunk offers Describe. */
const describeTest = describeOffered ? test : test.skip;
setDefaultTimeout(60_000);
afterEach(async () => {
  await harness.cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * A bookmark whose name is long enough that it and `@default, @peer` don't share a line at 120
 * columns. The timeline and the Hunk graph wrap the workspace names to the third line; the jj-style
 * graph keeps those and wraps the bookmark. In-sync `@git` copies are hidden, so the name alone carries that width.
 */
const WORKSPACE_ROW_BOOKMARK = "current-bookmark-long-enough-to-push-ws-names-to-the-third-line";

/** Create real sibling revisions and a separate working copy with deterministic test configuration. */
function createOperationPtyTestRepo(
  recoveryCount = 0,
  withEditor: boolean | "nvim" = false,
  workspaceRefs = false,
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-operation-pty-")));
  roots.push(root);
  const config = join(root, "jj.toml");
  writeFileSync(
    config,
    '[user]\nname = "Operation Tester"\nemail = "operation@example.com"\n[signing]\nbehavior = "drop"\n[revset-aliases]\n"immutable_heads()" = "none()"\n',
  );
  const editorPid = join(root, "editor-pid");
  const editor = join(root, "editor.cjs");
  if (withEditor) {
    writeFileSync(
      editor,
      `const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(editorPid)}, String(process.pid));
      const tty = fs.openSync('/dev/tty','r+'); fs.closeSync(tty);
      process.stdout.write('\\x1b[?1049h\\x1b[2J\\x1b[HHK27_EDITOR_READY '+process.stdout.columns+'x'+process.stdout.rows+'\\r\\n');
      process.stdin.setRawMode(true);
      process.on('SIGWINCH', () => process.stdout.write('HK27_EDITOR_RESIZE '+process.stdout.columns+'x'+process.stdout.rows+'\\r\\n'));
      // Read one byte so burst input also exercises the host's post-editor typeahead boundary.
      const key=Buffer.alloc(1); fs.read(0,key,0,1,null, () => {
      process.stdin.setRawMode(false); process.stdout.write('\\x1b[?1049l');
      if(key[0]===120 || key[0]===3) { process.stderr.write('HK27_EDITOR_ABORTED\\n'); process.exit(1); }
      if(key[0]===117) process.exit(0);
      fs.writeFileSync(process.argv.at(-1),'PTY chosen description\\n'); process.exit(0); });`,
    );
    writeFileSync(
      config,
      "[ui]\neditor = " +
        JSON.stringify(
          withEditor === "nvim"
            ? [Bun.which("nvim")!, "--clean", "-i", "NONE"]
            : [process.execPath, editor],
        ) +
        "\n",
      { flag: "a" },
    );
  }
  const env = { JJ_CONFIG: config, JJ_EDITOR: undefined, EDITOR: undefined, VISUAL: undefined };
  const cwd = join(root, "repo");
  const run = (dir: string, args: string[]) => {
    const result = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
      cwd: dir,
      env: { ...process.env, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  run(root, ["git", "init", cwd]);
  const jj = (...args: string[]) => run(cwd, args);
  const identity = (revset: string) =>
    jj(
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      revset,
      "-T",
      'commit_id ++ " " ++ change_id',
    )
      .trim()
      .split(" ") as [string, string];
  writeFileSync(join(cwd, "base.ts"), "export const base = true;\n");
  jj("describe", "-m", "C base");
  jj("status");
  const [base] = identity("@");
  jj("new", "-r", base, "-m", "A source");
  writeFileSync(join(cwd, "a.ts"), "export const source = true;\n");
  jj("status");
  const source = identity("@");
  jj("new", "-r", base, "-m", "B destination");
  writeFileSync(join(cwd, "b.ts"), "export const destination = true;\n");
  jj("status");
  const destination = identity("@");
  jj("new", "-r", base, "-m", "W current");
  if (workspaceRefs) {
    // The current revision carries a long bookmark and two workspace names (`@default`, `@peer`),
    // so its third line holds the names that don't fit above it.
    const current = identity("@")[0];
    jj("bookmark", "create", WORKSPACE_ROW_BOOKMARK, "-r", "@");
    jj("workspace", "add", "--name", "peer", join(root, "peer"), "-r", base);
    run(join(root, "peer"), ["edit", current]);
  }
  const recovery: string[] = [];
  for (let i = 0; i < recoveryCount; i++) {
    jj("new", "-m", `Recovery ${i}`);
    writeFileSync(join(cwd, `recovery-${i}.ts`), `export const value${i} = ${i};\n`);
    jj("status");
    recovery.push(identity("@")[0]);
  }
  return { cwd, env, jj, source, destination, recovery, editorPid };
}
/** Read terminal row coordinates from actual cells, stripping Tuistory's presentation newline. */
async function clickOperationTestCell(session: Session, subject: string, x: number, button = 0) {
  const text = (await session.text({ immediate: true })).replace(/^\n/, "");
  const y = text.split("\n").findIndex((line) => line.includes(subject));
  if (y < 0) throw new Error(`Missing ${subject}:\n${text}`);
  session.writeRaw(`\x1b[<${button};${x + 1};${y + 1}M\x1b[<${button};${x + 1};${y + 1}m`);
  await session.waitIdle();
}
/** Launch the production CLI and provider, without any operation test harness. */
async function launchOperationPtyTest(
  f: ReturnType<typeof createOperationPtyTestRepo>,
  cols = 80,
  rows = 24,
  all = true,
  maxCount?: number,
  revision?: string,
) {
  const session = await harness.launchHunk({
    args: [
      "log",
      ...(revision === undefined ? [] : [revision]),
      "--vcs",
      "jj",
      ...(all ? ["--all"] : []),
      ...(maxCount === undefined ? [] : ["--max-count", String(maxCount)]),
      "--color",
      "never",
      "--no-extensions",
    ],
    cwd: f.cwd,
    env: f.env,
    cols,
    rows,
  });
  await session.waitForText(
    f.recovery.length
      ? new RegExp(`Recovery ${f.recovery.length - 1}`)
      : new RegExp(`A source|${f.source[1].slice(0, 8)}`),
    { timeout: 15_000 },
  );
  return session;
}
/** Any Abandon question, for tests that ask about a revision they never name. */
const ABANDON_QUESTION = /Abandon [k-z]{8} ["(].*\?/;

/** The footer's question about one revision: its change id's first 8 letters, then its title. */
function abandonQuestion(changeId: string, title: string) {
  return `Abandon ${changeId.slice(0, 8)} ${title === "(no description set)" ? title : `"${title}"`}?`;
}

/** Choose a real source then enter its operation-local selection mode. */
async function beginOperationPtyTest(session: Session, kind: "squash" | "rebase") {
  await session.click("A source");
  session.writeRaw(kind === "squash" ? "S" : "R");
  await session.waitForText(kind === "squash" ? / From / : /o \[?Onto\]? · A/, {
    timeout: 10_000,
  });
}

/**
 * Press Enter in the inline summary editor until it closes. Enter right after typing can land
 * before the draft is ready, and a save takes a moment, so it presses again only after a few
 * seconds with the editor still open (a second Enter after the save would open the review).
 */
async function saveSummaryUntilClosed(session: Session) {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!(await session.text()).includes("Edit summary")) return;
    session.writeRaw("\r");
    for (let wait = 0; wait < 15; wait++) {
      await Bun.sleep(200);
      if (!(await session.text()).includes("Edit summary")) return;
    }
  }
  throw new Error("The summary editor never closed.");
}

/** Wait for native creation and its actual row instead of a routine success notice. */
async function waitForCreatedRevisionTest(
  session: Session,
  f: ReturnType<typeof createOperationPtyTestRepo>,
  previousOperation: string,
  query: string,
) {
  const deadline = Date.now() + 20000;
  while (
    f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id") ===
    previousOperation
  ) {
    if (Date.now() > deadline) throw new Error("Creation recorded no native operation");
    await Bun.sleep(50);
  }
  const id = f
    .jj("--ignore-working-copy", "log", "--no-graph", "-r", query, "-T", "change_id")
    .trim()
    .slice(0, 8);
  await session.waitForText(new RegExp(id), { timeout: 20000 });
  await session.waitForText(/m Select/);
  return id;
}

/** Use the actual enabled Commit menu alongside Abandon's default keyboard entry. */
async function beginAbandonPtyTest(session: Session) {
  await session.press("f10");
  await session.click(/\bCommit\b/);
  for (let step = 0; step < 20; step++) {
    const lines = session
      .getTerminalData()
      .lines.map((line) => line.spans.map((span) => span.text).join(""));
    if (lines.some((line) => line.includes("Abandon revision…"))) break;
    const y = lines.findIndex((line) =>
      /Undo|Redo|Squash revision|Rebase revision|Open selection|Copy commit/.test(line),
    );
    if (y < 0) throw new Error("No visible Commit menu row for mouse scrolling.");
    const x =
      lines[y]!.search(/Undo|Redo|Squash revision|Rebase revision|Open selection|Copy commit/) + 1;
    await session.scrollDown(1, x, y);
  }
  await session.click("Abandon revision…");
}

jjTest(
  "real stale Abandon shows JJ's native refusal and hint without repairing or dispatching",
  async () => {
    const f = createOperationPtyTestRepo();
    f.jj("--ignore-working-copy", "rebase", "-r", "@", "-d", f.source[0]);
    const native = Bun.spawnSync(
      ["jj", "--no-pager", "--color", "never", "--no-integrate-operation", "status"],
      { cwd: f.cwd, env: { ...process.env, ...f.env }, stdout: "pipe", stderr: "pipe" },
    );
    expect(native.exitCode).not.toBe(0);
    expect(native.stderr.toString()).toContain("The working copy is stale");
    const session = await launchOperationPtyTest(f);
    const operation = () =>
      f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id");
    try {
      await session.click("A source");
      const before = operation();
      session.writeRaw("a");
      const text = await session.waitForText(/Hint: Run `jj workspace update-stale`/);
      expect(text.split("Error: The working copy is stale.")).toHaveLength(2);
      expect(text).toContain("Esc Cancel");
      expect(text).not.toMatch(
        /Hunk will not change history|so they leave the files|Enter Abandon|Details|not updated since operation|https:\/\/docs\.jj-vcs\.dev/,
      );
      expect(operation()).toBe(before);
      await session.press("escape");
      await harness.waitForSnapshot(session, (frame) => !frame.includes("Cannot abandon"), 5000);
      expect(operation()).toBe(before);
    } finally {
      await session.close();
    }
  },
);

jjTest("real immutable Abandon explains refusal once and retains captured context", async () => {
  const f = createOperationPtyTestRepo();
  writeFileSync(
    f.env.JJ_CONFIG,
    readFileSync(f.env.JJ_CONFIG, "utf8").replace("none()", f.source[0]),
  );
  const session = await launchOperationPtyTest(f);
  const operation = () =>
    f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id");
  try {
    await session.click("A source");
    const before = operation();
    session.writeRaw("a");
    const text = await session.waitForText(/Cannot abandon immutable revision/);
    expect(text.split("Cannot abandon immutable revision")).toHaveLength(2);
    expect(text).toContain(`Abandon · ${f.source[1].slice(0, 8)} / ${f.source[0].slice(0, 8)}`);
    expect(text).toContain("Esc Cancel");
    expect(text).not.toMatch(
      /Enter Abandon|Details|JJ will not rewrite it|\n\s*Cannot abandon\s*\n/,
    );
    expect(
      session
        .getTerminalData()
        .lines.flatMap((line) => line.spans)
        .some((span) => span.flags & StyleFlags.STRIKETHROUGH),
    ).toBe(false);
    expect(operation()).toBe(before);
    await session.press("escape");
    await harness.waitForSnapshot(session, (frame) => !frame.includes("Cannot abandon"), 5000);
    expect(operation()).toBe(before);
  } finally {
    await session.close();
  }
});

for (const cols of [80, 120])
  jjTest(
    `real Abandon Esc Cancel is inert, Enter Abandon runs once and the result survives a refused attempt at ${cols}`,
    async () => {
      const f = createOperationPtyTestRepo();
      const session = await launchOperationPtyTest(f, cols, 30);
      const currentOperation = () =>
        f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id");
      try {
        await session.click("A source");
        const before = currentOperation();
        session.writeRaw("a");
        let text = await session.waitForText(abandonQuestion(f.source[1], "A source"));
        const preview = session.getTerminalData();
        const spans = preview.lines.flatMap((line) => line.spans);
        const struck = spans.filter((span) => span.flags & StyleFlags.STRIKETHROUGH);
        const struckText = struck.map((span) => span.text).join("");
        expect(struckText).toContain("A source");
        expect(struckText).toContain(f.source[1].slice(0, 8));
        expect(struckText).not.toMatch(/Abandon|Enter|Esc|⧉|[│○@]/u);
        expect(
          spans.some(
            (span) => span.text.includes("Abandon ·") && !(span.flags & StyleFlags.STRIKETHROUGH),
          ),
        ).toBe(true);
        expect(text).toContain("Enter Abandon");
        expect(text).toContain("Esc Cancel");
        expect(text).not.toContain("Abandon revision?");
        expect(text).not.toContain("Details");
        if (process.env.HK50_CAPTURE_DIR) {
          writeFileSync(
            join(process.env.HK50_CAPTURE_DIR, `native-abandon-confirmation-${cols}.txt`),
            text,
          );
          writeFileSync(
            join(process.env.HK50_CAPTURE_DIR, `native-abandon-preview-${cols}.json`),
            JSON.stringify(preview),
          );
        }
        // Browsing moves the target with the highlight (hk-118); a second `a` changes nothing.
        await session.press("up");
        session.writeRaw("a");
        text = await harness.waitForSnapshot(
          session,
          (screen) =>
            screen.includes(
              `Abandon · ${f.destination[1].slice(0, 8)} / ${f.destination[0].slice(0, 8)}`,
            ) && screen.includes("Enter Abandon"),
          15_000,
        );
        expect(text).not.toContain(`Abandon · ${f.source[1].slice(0, 8)}`);
        await session.press("escape");
        await harness.waitForSnapshot(
          session,
          (text) => !text.includes("Enter Abandon") && text.includes("Jujutsu history"),
          5000,
        );
        expect(
          session
            .getTerminalData()
            .lines.flatMap((line) => line.spans)
            .some((span) => span.flags & StyleFlags.STRIKETHROUGH),
        ).toBe(false);
        expect(currentOperation()).toBe(before);
        await session.click("A source");
        await beginAbandonPtyTest(session);
        await session.waitForText(abandonQuestion(f.source[1], "A source"), { timeout: 15_000 });
        await session.press("enter");
        text = await session.waitForText(/1 revision was abandoned\./, { timeout: 15_000 });
        const after = currentOperation();
        expect(after).not.toBe(before);
        expect(
          f
            .jj(
              "--ignore-working-copy",
              "log",
              "--no-graph",
              "-r",
              `all() & change_id(${f.source[1]})`,
              "-T",
              "commit_id",
            )
            .trim(),
        ).toBe("");
        if (process.env.HK50_CAPTURE_DIR)
          writeFileSync(
            join(process.env.HK50_CAPTURE_DIR, `native-abandon-result-${cols}.txt`),
            text,
          );
        await session.press("escape");
        await session.click("B destination");
        await session.press("m");
        await session.click("C base");
        await session.press("m");
        await beginAbandonPtyTest(session);
        text = await session.waitForText(/2 are marked/);
        expect(text).not.toContain("Apply");
        await session.press("escape");
        await session.press("f10");
        text = await session.waitForText(/Refresh history/);
        expect(text).not.toContain("Operation result");
        expect(text).not.toContain("2 are marked");
        expect(currentOperation()).toBe(after);
        await session.press("escape");
        await session.press("q");
      } finally {
        session.close();
      }
    },
  );

// Give the geometry cases time for fixture I/O and two bounded native preparations.
for (const cols of [80, 32])
  jjTest(
    `real Abandon identifies its offscreen captured source at ${cols} columns`,
    async () => {
      const f = createOperationPtyTestRepo(24);
      const session = await launchOperationPtyTest(f, cols, cols === 32 ? 12 : 24);
      const currentOperation = () =>
        f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id");
      try {
        await session.press("end");
        await session.waitForText(/A source/);
        await session.click("A source");
        await session.press("m");
        await session.press("home");
        await session.waitForText(/Recovery 23/);
        expect(await session.text({ immediate: true })).not.toContain("A source");
        const before = currentOperation();
        const heading = `Abandon · ${f.source[1].slice(0, 8)} / ${f.source[0].slice(0, 8)}`;
        await beginAbandonPtyTest(session);
        let text = await session.waitForText(/Enter Abandon/, { timeout: 35_000 });
        expect(text).toContain(heading);
        expect(text).toContain(abandonQuestion(f.source[1], "A source"));
        await session.press("end");
        await session.waitForText(/Abandon A so/);
        expect(await session.text({ immediate: true })).toContain(heading);
        await session.press("home");
        text = await session.waitForText(/Recovery 23/);
        expect(text).toContain(heading);
        expect(currentOperation()).toBe(before);
        if (process.env.HK50_CAPTURE_DIR)
          writeFileSync(
            join(process.env.HK50_CAPTURE_DIR, `native-abandon-offscreen-${cols}.txt`),
            text,
          );
        await session.press("escape");
        expect(currentOperation()).toBe(before);
        await beginAbandonPtyTest(session);
        await session.waitForText(/Enter Abandon/, { timeout: 35_000 });
        await session.press("enter");
        await session.waitForText(/1 revision was abandoned\./, { timeout: 15_000 });
        const visible = f
          .jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            "all()",
            "-T",
            'commit_id ++ "\\n"',
          )
          .trim()
          .split("\n");
        expect(visible).not.toContain(f.source[0]);
        expect(visible).toContain(f.recovery.at(-1)!);
      } finally {
        session.close();
      }
    },
    120_000,
  );

jjTest(
  "real captured Abandon interruption settles, shows the actual failure and keeps Hunk usable",
  async () => {
    const f = createOperationPtyTestRepo();
    const realJj = Bun.which("jj")!;
    const shimDir = join(f.cwd, "..", "abandon-shim");
    mkdirSync(shimDir);
    const started = join(shimDir, "started");
    const shim = join(shimDir, "jj");
    writeFileSync(
      shim,
      `#!${process.execPath}
import {writeFileSync} from "node:fs";
const args=process.argv.slice(2);
if(args.includes("abandon") && !args.includes("--no-integrate-operation")) {
  await new Promise((resolve, reject) => {
    process.stderr.write("ABANDON_CAPTURED_STARTED\\n", (error) => error ? reject(error) : resolve());
  });
  writeFileSync(${JSON.stringify(started)},"started");
  while (true) await Bun.sleep(1000);
}
const child=Bun.spawn([${JSON.stringify(realJj)},...args], {stdin:"inherit",stdout:"inherit",stderr:"inherit"});
process.exit(await child.exited);
`,
    );
    chmodSync(shim, 0o755);
    const gatedFixture = {
      ...f,
      env: { ...f.env, PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}` },
    };
    const session = await launchOperationPtyTest(gatedFixture);
    try {
      await session.click("A source");
      await beginAbandonPtyTest(session);
      await session.waitForText(abandonQuestion(f.source[1], "A source"), { timeout: 15_000 });
      await session.press("enter");
      const deadline = Date.now() + 10_000;
      while (!existsSync(started) && Date.now() < deadline) await Bun.sleep(20);
      expect(existsSync(started)).toBe(true);
      await session.press(["ctrl", "c"]);
      const text = await session.waitForText(/Abandon failed\./, { timeout: 15_000 });
      expect(text).toContain("Close");
      expect(text).toContain("ABANDON_CAPTURED_STARTED");
      expect(text).not.toContain("Error output");
      if (process.env.HK50_CAPTURE_DIR)
        writeFileSync(join(process.env.HK50_CAPTURE_DIR, "native-abandon-interrupted.txt"), text);
      expect(
        f.jj(
          "--ignore-working-copy",
          "log",
          "--no-graph",
          "-r",
          `all() & change_id(${f.source[1]})`,
          "-T",
          "description",
        ),
      ).toContain("A source");
      await session.press("escape");
      await harness.waitForSnapshot(
        session,
        (text) => !text.includes("Abandon failed.") && text.includes("Jujutsu history"),
        5000,
      );
      await session.click("File");
      expect(await session.waitForText(/Refresh history/)).not.toContain("Operation result");
      await session.press("escape");
      await session.press("q");
    } finally {
      session.close();
    }
  },
);

/**
 * Wait until Rebase is ready for the chosen placement on a settled screen, so Enter runs it.
 * A placement key re-prepares the preview; a frame caught mid-repaint can show the new caption
 * beside the old `Enter Rebase`, and an Enter sent then lands while preparing and is dropped.
 */
async function waitForReadyRebaseTest(
  session: Session,
  placement: "onto" | "before" | "after",
  timeoutMs = 20_000,
) {
  const ready = (text: string) =>
    text.includes(`<< ${placement} >>`) &&
    text.includes("Enter Rebase") &&
    !text.includes("Preparing");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await harness.waitForSnapshot(session, ready, Math.max(1, deadline - Date.now()));
    await session.waitIdle();
    await Bun.sleep(150);
    const settled = await session.text();
    if (ready(settled)) return settled;
  }
  throw new Error(`Rebase ${placement} never settled ready:\n${await session.text()}`);
}

/** Use JJ's real two editor stages and preserve its version-specific description headers. */
function createSplitOperationPtyTestRepo(
  mode: "partial" | "nothing" | "everything" | "fail" | "fail-desc" | "malformed-desc" = "partial",
) {
  const f = createOperationPtyTestRepo();
  f.jj("edit", f.source[0]);
  writeFileSync(join(f.cwd, "b.ts"), "export const second = true;\n");
  f.jj("status");
  f.source[0] = f
    .jj("--ignore-working-copy", "log", "--no-graph", "-r", "@", "-T", "commit_id")
    .trim();
  const parent = f
    .jj("--ignore-working-copy", "log", "--no-graph", "-r", "@-", "-T", "commit_id")
    .trim();
  f.jj("new", "-m", "Split descendant");
  writeFileSync(join(f.cwd, "child.ts"), "export const child = true;\n");
  f.jj("status");
  const descendantChange = f
    .jj("--ignore-working-copy", "log", "--no-graph", "-r", "@", "-T", "change_id")
    .trim();
  f.jj("new", "-r", parent, "-m", "Split observer");
  const root = join(f.cwd, "..");
  const editor = join(root, "split-editor.cjs");
  const stages = join(root, "split-editor-stages");
  writeFileSync(
    editor,
    `
    const fs = require('node:fs'), path = require('node:path');
    const stage = process.argv[2];
    fs.writeFileSync(${JSON.stringify(f.editorPid)}, String(process.pid));
    fs.appendFileSync(${JSON.stringify(stages)}, stage+'\\n');
    process.stdout.write('HK49_'+stage.toUpperCase()+'_READY '+process.stdout.columns+'x'+process.stdout.rows+'\\r\\n');
    process.stdin.setRawMode(true);
    const key = Buffer.alloc(1);
    fs.read(0,key,0,1,null, () => {
      process.stdin.setRawMode(false);
      if(key[0]===120 || key[0]===3 || ${JSON.stringify(mode)}==='fail' || (${JSON.stringify(mode)}==='fail-desc' && stage==='desc')) {
        process.stderr.write('HK49_EDITOR_FAILED\\n'); process.exit(7);
      }
      if(stage==='diff') {
        const left=process.argv.at(-2), right=process.argv.at(-1);
        const names=${JSON.stringify(mode)}==='nothing' ? ['a.ts','b.ts'] : ${JSON.stringify(mode)}==='partial' ? ['b.ts'] : [];
        for(const name of names) {
          const old=path.join(left,name), next=path.join(right,name);
          if(fs.existsSync(old)) fs.copyFileSync(old,next); else fs.rmSync(next,{force:true});
        }
      }
      if(stage==='desc' && ${JSON.stringify(mode)}==='malformed-desc') {
        fs.writeFileSync(process.argv.at(-1),'Description without the required JJ split headers\\n');
      }
      process.exit(0);
    });
  `,
  );
  writeFileSync(
    join(root, "jj.toml"),
    "\n[ui]\ndiff-editor = " +
      JSON.stringify([process.execPath, editor, "diff", "$left", "$right"]) +
      "\neditor = " +
      JSON.stringify([process.execPath, editor, "desc"]) +
      "\n",
    { flag: "a" },
  );
  return { ...f, parent, descendantChange, stages };
}

/** Reach Split through the production Commit menu, keeping it unbound by default. */
async function beginSplitOperationPtyTest(session: Session, sourceLabel = "A source") {
  await harness.waitForSnapshot(
    session,
    (text) => text.includes("Jujutsu history") && !text.includes("Enter Split"),
    15_000,
  );
  await session.click(sourceLabel);
  await session.press("f10");
  await session.click("Commit", { first: true });
  await session.waitForText(/Split revision…/, { timeout: 15_000 });
  await session.click("Split revision…");
  await session.waitForText(/Enter Split/, { timeout: 30_000 });
}

/** Fail an existing read boundary after one real native Split; release only restores reads. */
function gateSplitReadbackPtyTest(
  f: ReturnType<typeof createSplitOperationPtyTestRepo>,
  mode: "comparison" | "refresh" | "working-copy",
) {
  const realJj = Bun.which("jj")!;
  const shimDir = join(f.cwd, "..", "split-read-shim");
  mkdirSync(shimDir);
  const ran = join(shimDir, "ran");
  const release = join(shimDir, "release");
  const shim = join(shimDir, "jj");
  const diagnostics =
    mode === "comparison"
      ? Array.from(
          { length: 17 },
          (_, i) => `ACTUAL_SPLIT_READBACK_${String(i + 1).padStart(2, "0")}`,
        ).join("\n")
      : mode === "refresh"
        ? "ACTUAL_SPLIT_REFRESH_ERROR"
        : "ACTUAL_SPLIT_WORKING_COPY_ERROR";
  writeFileSync(
    shim,
    `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const failedRead = ${mode === "comparison" ? 'args.includes("op") && args.includes("log") && args.includes("-n") && args[args.indexOf("-n") + 1] === "200"' : mode === "refresh" ? 'args.includes("log") && !args.includes("op") && args.includes("--template")' : 'args.includes("status")'};
if(existsSync(${JSON.stringify(ran)}) && !existsSync(${JSON.stringify(release)}) && failedRead) {
  process.stderr.write(${JSON.stringify(diagnostics + "\n")}); process.exit(1);
}
const child = Bun.spawn([${JSON.stringify(realJj)}, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
const status = await child.exited;
if(args.includes("split")) writeFileSync(${JSON.stringify(ran)}, "native finished");
process.exit(status);
`,
  );
  chmodSync(shim, 0o755);
  return {
    ...f,
    release,
    env: { ...f.env, PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}` },
  };
}

describe("real Split operation PTY", () => {
  for (const selection of ["range-only", "selected-with-range", "multiple", "immutable"] as const)
    jjTest(`Split admits the exact singleton or refuses (${selection})`, async () => {
      const f = createSplitOperationPtyTestRepo();
      if (selection === "immutable") {
        f.jj("bookmark", "create", "protected", "-r", f.source[0]);
        writeFileSync(
          join(f.cwd, "..", "jj.toml"),
          readFileSync(join(f.cwd, "..", "jj.toml"), "utf8").replace(
            '"immutable_heads()" = "none()"',
            '"immutable_heads()" = "protected"',
          ),
        );
      }
      const withRange = selection === "range-only" || selection === "selected-with-range";
      if (withRange) f.jj("edit", `change_id(${f.descendantChange})`);
      const session = await launchOperationPtyTest(f, 120, 36, !withRange);
      try {
        await session.click("A source");
        if (selection === "selected-with-range" || selection === "multiple") {
          session.writeRaw("m");
          await session.waitForText(/Selected/);
          await session.click("Split descendant");
        }
        if (selection === "multiple") session.writeRaw("m");
        if (withRange) {
          session.writeRaw("v");
          await session.waitForText(/1 in review range|Review range: 1/);
        }
        await session.waitIdle();
        const before = f.jj(
          "--ignore-working-copy",
          "op",
          "log",
          "--no-graph",
          "-n",
          "1",
          "-T",
          "id",
        );
        await session.press("f10");
        await session.click("Commit", { first: true });
        await session.click("Split revision…");
        if (selection === "selected-with-range") {
          const text = await session.waitForText(/Enter Split/, { timeout: 30_000 });
          expect(text).toMatch(new RegExp(`${f.source[1].slice(0, 8)}\\b`));
          await session.press("escape");
          await session.waitForText(/Jujutsu history/);
        } else {
          await session.waitForText(
            selection === "range-only"
              ? /review range/
              : selection === "multiple"
                ? /2 are selected|one revision/
                : /immutable/,
          );
        }
        expect(existsSync(f.stages)).toBe(false);
        expect(
          f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
        ).toBe(before);
      } finally {
        session.close();
      }
    });

  for (const variant of ["working-copy", "undescribed", "empty-source"] as const)
    jjTest(`Split reports actual parts for ${variant}`, async () => {
      const f = createSplitOperationPtyTestRepo();
      const source = `change_id(${f.source[1]})`;
      if (variant === "working-copy") {
        f.jj("edit", source);
        writeFileSync(join(f.cwd, "a.ts"), "export const source = 'pending';\n");
      } else if (variant === "undescribed") f.jj("describe", "-r", source, "-m", "");
      else f.jj("restore", "--from", f.parent, "--into", source);
      const session = await launchOperationPtyTest(f, 120, 36);
      try {
        await beginSplitOperationPtyTest(
          session,
          variant === "undescribed" ? "(no description set)" : "A source",
        );
        await session.click("Enter Split");
        if (variant !== "empty-source") {
          await session.waitForText(/HK49_DIFF_READY/, { timeout: 15000 });
          session.writeRaw("e");
        }
        await session.waitForText(/HK49_DESC_READY/, { timeout: 15000 });
        session.writeRaw("e");
        const text = await session.waitForText(/1 revision was split./, { timeout: 20000 });
        expect(text).not.toMatch(/First part:|Second part:|Details|Inspect/);
        const second = `children(${source})`;
        if (variant === "working-copy") {
          expect(f.jj("--ignore-working-copy", "file", "show", "a.ts", "-r", source)).toBe(
            "export const source = 'pending';\n",
          );
          expect(f.jj("--ignore-working-copy", "file", "show", "b.ts", "-r", second)).toBe(
            "export const second = true;\n",
          );
        } else if (variant === "undescribed") {
          expect(
            f.jj("--ignore-working-copy", "log", "--no-graph", "-r", source, "-T", "description"),
          ).toBe("");
        } else {
          expect(readFileSync(f.stages, "utf8")).toBe("desc\n");
          expect(
            f.jj("--ignore-working-copy", "log", "--no-graph", "-r", source, "-T", "empty").trim(),
          ).toBe("true");
          expect(
            f.jj("--ignore-working-copy", "log", "--no-graph", "-r", second, "-T", "empty").trim(),
          ).toBe("true");
        }
      } finally {
        session.close();
      }
    });

  for (const mode of ["fail-desc", "malformed-desc"] as const)
    jjTest(`Split ${mode} preserves the original recorded revision`, async () => {
      const f = createSplitOperationPtyTestRepo(mode);
      const session = await launchOperationPtyTest(f, 120, 32);
      try {
        await beginSplitOperationPtyTest(session);
        await session.click("Enter Split");
        await session.waitForText(/HK49_DIFF_READY/, { timeout: 15000 });
        session.writeRaw("e");
        await session.waitForText(/HK49_DESC_READY/, { timeout: 15000 });
        session.writeRaw("e");
        await session.waitForText(/Press any key to return to Hunk/, { timeout: 15000 });
        session.writeRaw(" ");
        await session.waitForText(/Split failed./, { timeout: 15000 });
        expect(readFileSync(f.stages, "utf8")).toBe("diff\ndesc\n");
        expect(
          f
            .jj(
              "--ignore-working-copy",
              "log",
              "--no-graph",
              "-r",
              `change_id(${f.source[1]})`,
              "-T",
              "commit_id",
            )
            .trim(),
        ).toBe(f.source[0]);
      } finally {
        session.close();
      }
    });

  jjTest("Split delegates actual Ctrl+C to its editor and keeps Hunk alive", async () => {
    const f = createSplitOperationPtyTestRepo();
    const session = await launchOperationPtyTest(f, 120, 36);
    try {
      await beginSplitOperationPtyTest(session);
      const before = f.jj(
        "--ignore-working-copy",
        "op",
        "log",
        "--no-graph",
        "-n",
        "1",
        "-T",
        "id",
      );
      await session.click("Enter Split");
      await session.waitForText(/HK49_DIFF_READY/, { timeout: 15_000 });
      await session.press(["ctrl", "c"]);
      await session.waitForText(/Press any key to return to Hunk/, { timeout: 15_000 });
      session.writeRaw(" ");
      await session.waitForText(/Split failed./, { timeout: 15_000 });
      expect(session.isDead).toBe(false);
      expect(readFileSync(f.stages, "utf8")).toBe("diff\n");
      expect(f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id")).toBe(
        before,
      );
    } finally {
      session.close();
    }
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const)
    jjTest(
      `Split host ${signal} settles the owned editor and preserves actual history`,
      async () => {
        const f = createSplitOperationPtyTestRepo();
        const session = await launchOperationPtyTest(f, 120, 32);
        try {
          await beginSplitOperationPtyTest(session);
          await session.click("Enter Split");
          await session.waitForText(/HK49_DIFF_READY/, { timeout: 15000 });
          const before = f.jj(
            "--ignore-working-copy",
            "op",
            "log",
            "--no-graph",
            "-n",
            "1",
            "-T",
            "id",
          );
          const pid = Number(readFileSync(f.editorPid, "utf8"));
          if (signal === "SIGTERM") {
            session.killProcess();
            expect(await session.waitForExit(10000)).toBe(true);
          } else {
            const jjPid = Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(pid)], {
              stdout: "pipe",
            })
              .stdout.toString()
              .trim();
            const hostPid = Number(
              Bun.spawnSync(["ps", "-o", "ppid=", "-p", jjPid], { stdout: "pipe" })
                .stdout.toString()
                .trim(),
            );
            if (hostPid <= 1) throw new Error("Missing owned Split host PID");
            process.kill(hostPid, "SIGINT");
            await session.waitForText(/Press any key to return to Hunk/, { timeout: 15000 });
            session.writeRaw(" ");
            const text = await session.waitForText(/The command was interrupted/, {
              timeout: 15000,
            });
            expect(text).toContain("Split failed.");
            expect(session.isDead).toBe(false);
          }
          expect(() => process.kill(pid, 0)).toThrow();
          expect(
            f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
          ).toBe(before);
        } finally {
          session.close();
        }
      },
    );

  for (const legacyBookmarkBehavior of [false, true])
    jjTest(
      `Split retains merge parents and bookmark policy (${legacyBookmarkBehavior})`,
      async () => {
        const f = createSplitOperationPtyTestRepo();
        writeFileSync(
          join(f.cwd, "..", "jj.toml"),
          `\n[split]\nlegacy-bookmark-behavior = ${legacyBookmarkBehavior}\n`,
          { flag: "a" },
        );
        f.jj("new", "-r", "root()", "-m", "Other merge parent");
        writeFileSync(join(f.cwd, "side.ts"), "export const side = true;\n");
        f.jj("status");
        const other = f
          .jj("--ignore-working-copy", "log", "--no-graph", "-r", "@", "-T", "commit_id")
          .trim();
        f.jj("rebase", "-r", f.source[0], "-d", f.parent, "-d", other);
        f.jj("bookmark", "create", "feature", "-r", `change_id(${f.source[1]})`);
        f.jj("new", "-r", f.parent, "-m", "Merge split observer");
        const session = await launchOperationPtyTest(f, 120, 40);
        try {
          await beginSplitOperationPtyTest(session);
          await session.click("Enter Split");
          await session.waitForText(/HK49_DIFF_READY/, { timeout: 15000 });
          session.writeRaw("e");
          await session.waitForText(/HK49_DESC_READY/, { timeout: 15000 });
          session.writeRaw("e");
          const result = await session.waitForText(/1 revision was split./, { timeout: 20000 });
          expect(result).not.toMatch(/bookmark feature (moved|stayed)|Details|Operation result/);
          const first = f
            .jj(
              "--ignore-working-copy",
              "log",
              "--no-graph",
              "-r",
              `change_id(${f.source[1]})`,
              "-T",
              "commit_id",
            )
            .trim();
          const parents = f
            .jj(
              "--ignore-working-copy",
              "log",
              "--no-graph",
              "-r",
              first,
              "-T",
              'parents.map(|p|p.commit_id()).join(" ")',
            )
            .trim()
            .split(" ");
          expect(parents.sort()).toEqual([f.parent, other].sort());
          const second = f
            .jj(
              "--ignore-working-copy",
              "log",
              "--no-graph",
              "-r",
              `children(${first})`,
              "-T",
              "commit_id",
            )
            .trim();
          const bookmark = f
            .jj("--ignore-working-copy", "log", "--no-graph", "-r", "feature", "-T", "commit_id")
            .trim();
          expect(bookmark).toBe(legacyBookmarkBehavior ? second : first);
          expect(f.jj("--ignore-working-copy", "file", "show", "side.ts", "-r", first)).toBe(
            "export const side = true;\n",
          );
          expect(f.jj("--ignore-working-copy", "file", "show", "b.ts", "-r", second)).toBe(
            "export const second = true;\n",
          );
        } finally {
          session.close();
        }
      },
    );

  for (const mode of ["nothing", "everything"] as const)
    jjTest(`Split retains completed empty parts when choosing ${mode}`, async () => {
      const f = createSplitOperationPtyTestRepo(mode);
      const session = await launchOperationPtyTest(f, 120, 32);
      try {
        await beginSplitOperationPtyTest(session);
        await session.click("Enter Split");
        await session.waitForText(/HK49_DIFF_READY/, { timeout: 15000 });
        session.writeRaw("e");
        await session.waitForText(/HK49_DESC_READY/, { timeout: 15000 });
        session.writeRaw("e");
        const text = await session.waitForText(/1 revision was split./, { timeout: 20000 });
        expect(text).toContain(
          mode === "nothing"
            ? "No content was selected for the first part."
            : "All content was selected for the first part.",
        );
        expect(text).toContain("Both revisions were kept.");
        const first = `change_id(${f.source[1]})`;
        const second = `children(${first})`;
        expect(
          f.jj("--ignore-working-copy", "log", "--no-graph", "-r", first, "-T", "empty").trim(),
        ).toBe(String(mode === "nothing"));
        expect(
          f.jj("--ignore-working-copy", "log", "--no-graph", "-r", second, "-T", "empty").trim(),
        ).toBe(String(mode === "everything"));
        expect(f.jj("--ignore-working-copy", "file", "show", "a.ts", "-r", second)).toBe(
          "export const source = true;\n",
        );
        expect(f.jj("--ignore-working-copy", "file", "show", "b.ts", "-r", second)).toBe(
          "export const second = true;\n",
        );
      } finally {
        session.close();
      }
    });

  jjTest(
    "Split final revalidation names new pending files and requires another deliberate Apply",
    async () => {
      const f = createSplitOperationPtyTestRepo();
      const session = await launchOperationPtyTest(f, 120, 36);
      try {
        await beginSplitOperationPtyTest(session);
        writeFileSync(join(f.cwd, "pending.ts"), "export const pending = true;\n");
        await session.click("Enter Split");
        let text = await session.waitForText(/History or your files changed/, { timeout: 15000 });
        expect(text).toContain("pending.ts");
        expect(existsSync(f.stages)).toBe(false);
        await session.press("escape");
        await harness.waitForSnapshot(
          session,
          (text) =>
            !text.includes("Confirm action") &&
            !text.includes("Enter Split") &&
            text.includes("Jujutsu history"),
          10000,
        );
        await beginSplitOperationPtyTest(session);
        await session.click("Enter Split");
        await session.waitForText(/HK49_DIFF_READY/, { timeout: 15000 });
        session.writeRaw("e");
        await session.waitForText(/HK49_DESC_READY/, { timeout: 15000 });
        session.writeRaw("e");
        text = await session.waitForText(/1 revision was split./, { timeout: 20000 });
        expect(f.jj("--ignore-working-copy", "file", "show", "pending.ts", "-r", "@")).toBe(
          "export const pending = true;\n",
        );
      } finally {
        session.close();
      }
    },
  );

  jjTest(
    "Split retains an outside-view result and clears unresolved intent without another write",
    async () => {
      const f = createSplitOperationPtyTestRepo();
      f.jj("edit", `change_id(${f.descendantChange})`);
      // Pin traversal to the descendant's ancestry, excluding unrelated visible heads.
      const session = await launchOperationPtyTest(f, 120, 40, false, 2, "@");
      try {
        await session.click("A source");
        session.writeRaw("m");
        await session.waitForText(/Selected/);
        await beginSplitOperationPtyTest(session, "Split descendant");
        await session.click("Enter Split");
        await session.waitForText(/HK49_DIFF_READY/, { timeout: 15_000 });
        session.writeRaw("e");
        await session.waitForText(/HK49_DESC_READY/, { timeout: 15_000 });
        session.writeRaw("e");
        let text = await session.waitForText(/1 revision was split./, { timeout: 20_000 });
        for (
          let i = 0;
          i < 10 && !text.includes("The first part is outside this history view.");
          i++
        ) {
          await session.press("pagedown");
          text = await session.text();
        }
        expect(text).toContain("The first part is outside this history view.");
        const before = f.jj(
          "--ignore-working-copy",
          "op",
          "log",
          "--no-graph",
          "-n",
          "1",
          "-T",
          "id",
        );
        await session.press("escape");
        await harness.waitForSnapshot(
          session,
          (frame) =>
            !frame.includes("Operation result") &&
            !frame.includes("Close") &&
            !frame.includes("Esc Dismiss") &&
            frame.includes("Jujutsu history"),
        );
        session.writeRaw("M");
        await session.waitForText(/No explicit selection/);
        await session.press(["ctrl", "r"]);
        await session.waitForText(/History refreshed/, { timeout: 15_000 });
        expect(
          f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
        ).toBe(before);
        expect(readFileSync(f.stages, "utf8")).toBe("diff\ndesc\n");
      } finally {
        session.close();
      }
    },
  );

  jjTest(
    "Split refuses an externally rewritten source until a fresh attempt after refresh",
    async () => {
      const f = createSplitOperationPtyTestRepo();
      const session = await launchOperationPtyTest(f, 120, 36);
      try {
        await beginSplitOperationPtyTest(session);
        f.jj(
          "describe",
          "-r",
          `change_id(${f.source[1]})`,
          "-m",
          "Changed source before execution",
        );
        const before = f.jj(
          "--ignore-working-copy",
          "op",
          "log",
          "--no-graph",
          "-n",
          "1",
          "-T",
          "id",
        );
        await session.click("Enter Split");
        await session.waitForText(/A chosen revision changed after history was loaded/, {
          timeout: 15_000,
        });
        expect(existsSync(f.stages)).toBe(false);
        expect(
          f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
        ).toBe(before);
        await session.press("escape");
        await harness.waitForSnapshot(
          session,
          (frame) =>
            !frame.includes("Enter Split") &&
            !frame.includes("Enter Split") &&
            frame.includes("Jujutsu history"),
        );
        expect(
          f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
        ).toBe(before);
        expect(existsSync(f.stages)).toBe(false);
        await session.press(["ctrl", "r"]);
        await session.waitForText(/Changed source before execution/, { timeout: 15_000 });
        await beginSplitOperationPtyTest(session, "Changed source before execution");
        await session.press("escape");
        await harness.waitForSnapshot(
          session,
          (frame) =>
            !frame.includes("Enter Split") &&
            !frame.includes("Enter Split") &&
            frame.includes("Jujutsu history"),
        );
        expect(
          f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
        ).toBe(before);
        expect(existsSync(f.stages)).toBe(false);
      } finally {
        session.close();
      }
    },
  );

  jjTest(
    "Split editor failure reports terminal-only output without inventing repository success",
    async () => {
      const f = createSplitOperationPtyTestRepo("fail");
      const session = await launchOperationPtyTest(f, 120, 32);
      try {
        await beginSplitOperationPtyTest(session);
        const before = f.jj(
          "--ignore-working-copy",
          "op",
          "log",
          "--no-graph",
          "-n",
          "1",
          "-T",
          "id",
        );
        await session.click("Enter Split");
        await session.waitForText(/HK49_DIFF_READY/, { timeout: 15000 });
        session.writeRaw("e");
        await session.waitForText(/HK49_EDITOR_FAILED/, { timeout: 15000 });
        expect((await session.text()).includes("1 revision was split.")).toBe(false);
        session.writeRaw(" ");
        let text = await session.waitForText(/Split failed./, { timeout: 20000 });
        expect(
          f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
        ).toBe(before);
        for (let i = 0; i < 10 && !text.includes("not captured"); i++) {
          await session.press("pagedown");
          text = await session.text();
        }
        expect(text).toContain("not captured");
        expect(readFileSync(f.stages, "utf8")).toBe("diff\n");
      } finally {
        session.close();
      }
    },
  );

  jjTest(
    "Split narrow unread diagnostics scroll with fixed controls and no inspection",
    async () => {
      const f = gateSplitReadbackPtyTest(createSplitOperationPtyTestRepo(), "comparison");
      const session = await launchOperationPtyTest(f, 80, 24);
      try {
        await beginSplitOperationPtyTest(session);
        await session.press("enter");
        await session.waitForText(/HK49_DIFF_READY/);
        session.writeRaw("e");
        await session.waitForText(/HK49_DESC_READY/);
        session.writeRaw("e");
        await session.waitForText(/verify the result/, { timeout: 20_000 });
        session.resize({ cols: 42, rows: 18 });
        // Wait for Hunk's resized geometry, not the already-visible wide-screen cue.
        let text = await session.waitForText(/PgUp\/PgDn · 1–4\/23/);
        expect(text).toContain("ACTUAL_SPLIT_READBACK_01");
        expect(text).not.toContain("ACTUAL_SPLIT_READBACK_17");
        expect(text).not.toMatch(/Details|Inspect|First part:|Operation result/);
        const actionsY = text.split("\n").findIndex((line) => line.includes("Esc Close"));
        expect(actionsY).toBeGreaterThan(0);
        await session.press("pagedown");
        await session.press("pagedown");
        await session.press("pagedown");
        await session.press("pagedown");
        text = await session.text();
        expect(text).toContain("ACTUAL_SPLIT_READBACK_17");
        expect(text.split("\n").findIndex((line) => line.includes("Esc Close"))).toBe(actionsY);
        await session.scrollUp(30, 4, actionsY - 2);
        text = await session.text();
        expect(text).toContain("ACTUAL_SPLIT_READBACK_01");
        await session.scrollDown(15, 4, actionsY - 2);
        text = await session.text();
        expect(text).toContain("ACTUAL_SPLIT_READBACK_17");
        await session.scrollDown(30, 4, actionsY - 2);
        text = await session.text();
        expect(text).toContain("Check history before starting another");
        expect(text.split("\n").findIndex((line) => line.includes("Esc Close"))).toBe(actionsY);
        const before = f.jj(
          "--ignore-working-copy",
          "op",
          "log",
          "--no-graph",
          "-n",
          "1",
          "-T",
          "id",
        );
        await session.click("Esc Close");
        expect(
          f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
        ).toBe(before);
        expect(readFileSync(f.stages, "utf8")).toBe("diff\ndesc\n");
      } finally {
        session.close();
      }
    },
  );

  jjTest(
    "Split native working-copy read failure stays exceptional with actual diagnostics",
    async () => {
      const f = gateSplitReadbackPtyTest(createSplitOperationPtyTestRepo(), "working-copy");
      const session = await launchOperationPtyTest(f, 120, 36);
      try {
        await beginSplitOperationPtyTest(session);
        await session.press("enter");
        await session.waitForText(/HK49_DIFF_READY/);
        session.writeRaw("e");
        await session.waitForText(/HK49_DESC_READY/);
        session.writeRaw("e");
        const text = await session.waitForText(/ACTUAL_SPLIT_WORKING_COPY_ERROR/, {
          timeout: 20_000,
        });
        expect(text).toContain("Hunk couldn’t check whether the working copy is current.");
        expect(text).toContain("Esc Close");
        expect(text).not.toContain("Esc Dismiss");
        const first = `change_id(${f.source[1]})`;
        expect(f.jj("--ignore-working-copy", "file", "list", "-r", first)).not.toContain("b.ts");
        expect(
          f.jj("--ignore-working-copy", "file", "show", "b.ts", "-r", `children(${first})`),
        ).toBe("export const second = true;\n");
        expect(readFileSync(f.stages, "utf8")).toBe("diff\ndesc\n");
      } finally {
        session.close();
      }
    },
  );

  for (const closeBeforeRetry of [false, true])
    jjTest(
      `Split native refresh recovery never replays editors (close ${closeBeforeRetry})`,
      async () => {
        const f = gateSplitReadbackPtyTest(createSplitOperationPtyTestRepo(), "refresh");
        const session = await launchOperationPtyTest(f, 120, 36);
        try {
          await beginSplitOperationPtyTest(session);
          await session.press("enter");
          await session.waitForText(/HK49_DIFF_READY/);
          session.writeRaw("e");
          await session.waitForText(/HK49_DESC_READY/);
          session.writeRaw("e");
          let text = await session.waitForText(/History couldn’t be refreshed/, {
            timeout: 20_000,
          });
          expect(text).toContain("ACTUAL_SPLIT_REFRESH_ERROR");
          expect(text).toContain("History out of date");
          expect(text).toContain("r Retry refresh");
          const before = f.jj(
            "--ignore-working-copy",
            "op",
            "log",
            "--no-graph",
            "-n",
            "1",
            "-T",
            "id",
          );
          if (closeBeforeRetry) {
            await session.click("Esc Close");
            text = await session.waitForText(/Refresh history before changing it again/);
            expect(text).toContain("ACTUAL_SPLIT_REFRESH_ERROR");
            expect(text).not.toMatch(/Retry refresh|Esc Close|1 revision was split/);
            await session.click("Commit", { first: true });
            await session.click("Split revision…");
            await session.waitForText(/before starting another action/);
            await session.click("File", { first: true });
            await session.click(/Refresh history\s+Ctrl\+R/);
            await session.waitForText(/ACTUAL_SPLIT_REFRESH_ERROR/);
          }
          writeFileSync(f.release, "read recovery only");
          if (closeBeforeRetry) await session.press(["ctrl", "r"]);
          else await session.click("r Retry refresh");
          await harness.waitForSnapshot(
            session,
            (frame) => !frame.includes("History out of date") && frame.includes("Jujutsu history"),
            15_000,
          );
          expect(
            f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
          ).toBe(before);
          expect(readFileSync(f.stages, "utf8")).toBe("diff\ndesc\n");
          const first = f
            .jj(
              "--ignore-working-copy",
              "log",
              "--no-graph",
              "-r",
              `change_id(${f.source[1]})`,
              "-T",
              "commit_id",
            )
            .trim();
          expect(f.jj("--ignore-working-copy", "file", "list", "-r", first)).not.toContain("b.ts");
          if (!closeBeforeRetry) await session.click("Esc Close");
          await session.press("enter");
          await session.waitForText(/export const source = true/, { timeout: 15_000 });
          expect(await session.text()).not.toContain("export const second = true");
        } finally {
          session.close();
        }
      },
    );

  for (const cols of [80, 120])
    jjTest(`Split uses both real editors and exact readback at ${cols} columns`, async () => {
      const f = createSplitOperationPtyTestRepo();
      const session = await launchOperationPtyTest(f, cols, 32);
      try {
        await beginSplitOperationPtyTest(session);
        const before = f.jj(
          "--ignore-working-copy",
          "op",
          "log",
          "--no-graph",
          "-n",
          "1",
          "-T",
          "id",
        );
        // Escape cancels without a native operation; Enter on readiness dispatches directly.
        await session.press("escape");
        await session.waitForText(/Jujutsu history/);
        expect(
          f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
        ).toBe(before);
        await beginSplitOperationPtyTest(session);
        if (cols === 80) await session.press("enter");
        else await session.click("Enter Split");
        await session.waitForText(new RegExp("HK49_DIFF_READY " + cols + "x32"), {
          timeout: 15000,
        });
        session.writeRaw("e");
        await session.waitForText(/HK49_DESC_READY/, { timeout: 15000 });
        session.writeRaw("e");
        let text = await session.waitForText(/1 revision was split./, { timeout: 20000 });
        expect(text).not.toMatch(/First part:|Second part:|Details|Inspect/);
        expect(text).not.toContain("combined description");
        expect(readFileSync(f.stages, "utf8")).toBe("diff\ndesc\n");
        const first = f
          .jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            `change_id(${f.source[1]})`,
            "-T",
            "commit_id",
          )
          .trim();
        const second = f
          .jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            `children(${first})`,
            "-T",
            "commit_id",
          )
          .trim();
        expect(first).toMatch(/^[a-f0-9]{40}$/);
        expect(second).toMatch(/^[a-f0-9]{40}$/);
        expect(
          f
            .jj(
              "--ignore-working-copy",
              "log",
              "--no-graph",
              "-r",
              first,
              "-T",
              'parents.map(|p|p.commit_id()).join(" ")',
            )
            .trim(),
        ).toBe(f.parent);
        expect(f.jj("--ignore-working-copy", "file", "list", "-r", first)).toContain("a.ts");
        expect(f.jj("--ignore-working-copy", "file", "list", "-r", first)).not.toContain("b.ts");
        expect(f.jj("--ignore-working-copy", "file", "show", "b.ts", "-r", second)).toBe(
          "export const second = true;\n",
        );
        expect(
          f
            .jj(
              "--ignore-working-copy",
              "log",
              "--no-graph",
              "-r",
              `change_id(${f.descendantChange})`,
              "-T",
              'parents.map(|p|p.commit_id()).join(" ")',
            )
            .trim(),
        ).toBe(second);
        expect(
          f.jj(
            "--ignore-working-copy",
            "file",
            "show",
            "child.ts",
            "-r",
            `change_id(${f.descendantChange})`,
          ),
        ).toBe("export const child = true;\n");
        await session.press("escape");
        // Review follows the exact first-part focus, independent of equal source descriptions.
        await harness.waitForSnapshot(
          session,
          (text) =>
            text.includes("Jujutsu history") &&
            !text.includes("Action result") &&
            !text.includes("Esc Dismiss") &&
            !text.includes("First part:"),
          10000,
        );
        await session.press("enter");
        await session
          .waitForText(/export const source = true/, { timeout: 15000 })
          .catch((error) => {
            throw new Error(`Split first-part review did not open: ${String(error)}`);
          });
        expect(await session.text()).not.toContain("export const second = true");
        await session.press("q");
        await session.waitForText(/Jujutsu history/);
        await session.press("f10");
        text = await session.waitForText(/Refresh history/);
        expect(text).not.toContain("Operation result");
        await session.press("escape");
        expect(readFileSync(f.stages, "utf8")).toBe("diff\ndesc\n");
      } finally {
        session.close();
      }
    });
});

describe("real operation selection PTY", () => {
  for (const placement of ["onto", "before"] as const)
    jjTest(
      `real Rebase ${placement} applies once and reports its exact native placement`,
      async () => {
        const f = createOperationPtyTestRepo();
        const session = await launchOperationPtyTest(f, 80, 18);
        try {
          await beginOperationPtyTest(session, "rebase");
          await session.click("B destination");
          if (placement === "before") session.writeRaw("B");
          let text = await waitForReadyRebaseTest(session, placement);
          expect(text).not.toContain("Confirm rebase");
          expect(text).not.toContain("Details");
          await session.press("enter");
          text = await session.waitForText(/Rebased\./, { timeout: 25_000 });
          expect(text).not.toContain("Confirm rebase");
          expect(text).not.toContain("Details");
          const child = placement === "onto" ? f.source[1] : f.destination[1];
          const parent = placement === "onto" ? f.destination[1] : f.source[1];
          expect(
            f
              .jj(
                "--ignore-working-copy",
                "log",
                "--no-graph",
                "-r",
                `parents(change_id(${child}))`,
                "-T",
                "change_id",
              )
              .trim(),
          ).toBe(parent);
          expect(
            f
              .jj(
                "--ignore-working-copy",
                "op",
                "log",
                "--no-graph",
                "-n",
                "4",
                "-T",
                'description ++ "\\n"',
              )
              .split("\n")
              .filter((line) => line.startsWith("rebase ")),
          ).toHaveLength(1);
          await session.press("escape");
          await harness.waitForSnapshot(
            session,
            (frame) => frame.includes("A source") && !frame.includes("Rebased."),
          );
          expect(session.isDead).toBe(false);
        } finally {
          session.close();
        }
      },
    );
  for (const cols of [80, 120])
    jjTest(
      `real Find keeps a narrowed query and prepares an off-view exact destination at ${cols} columns`,
      async () => {
        const f = createOperationPtyTestRepo();
        f.jj("bookmark", "create", "FeatureTarget", "-r", f.destination[0]);
        const session = await harness.launchHunk({
          args: [
            "log",
            `change_id(${f.source[1]})`,
            "--vcs",
            "jj",
            "--color",
            "never",
            "--no-extensions",
          ],
          cwd: f.cwd,
          env: f.env,
          cols,
          rows: 18,
        });
        try {
          await session.waitForText(/A source/);
          await beginOperationPtyTest(session, "rebase");
          session.writeRaw("A");
          await session.waitForText(/\[After\]/);
          const before = f.jj(
            "--ignore-working-copy",
            "op",
            "log",
            "--no-graph",
            "-n",
            "1",
            "-T",
            "id",
          );
          session.writeRaw("F");
          await session.waitForText(/Find rebase destination/);
          session.writeRaw('qR" /雪');
          await session.press("enter");
          await session.waitForText(/No bookmark, tag or revision matches/, { timeout: 20_000 });
          expect(session.isDead).toBe(false);
          await session.press("escape");
          await session.waitForText(/o \[?Onto\]? · A/);
          session.writeRaw("F");
          await session.waitForText(/Find rebase destination/);
          session.writeRaw("featuretarget");
          await session.press("enter");
          await session.waitForText(/FeatureTarget/, { timeout: 20_000 });
          await session.press("enter");
          const text = await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
          expect(text).toContain("not in view");
          expect(text).toContain("[After]");
          expect(text).toContain(`change_id(${f.source[1]})`);
          expect(text).toContain("Launch policy");
          expect(text).not.toContain("Confirm rebase");
          expect(text).not.toContain("Details");
          await session.press("escape");
          expect(session.isDead).toBe(false);
          expect(
            f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
          ).toBe(before);
        } finally {
          session.close();
        }
      },
    );

  jjTest(
    "real Squash keeps From/Into in graph, opens configured editor once and retains the edited result",
    async () => {
      const f = createOperationPtyTestRepo(0, true);
      const session = await launchOperationPtyTest(f, 120);
      try {
        const before = f.jj(
          "--ignore-working-copy",
          "op",
          "log",
          "--no-graph",
          "-n",
          "1",
          "-T",
          "id",
        );
        await beginOperationPtyTest(session, "squash");
        await session.press("enter");
        await session.waitForText(/ From /);
        await session.click("B destination");
        let text = await session.waitForText(/Enter Squash/, { timeout: 15_000 });
        expect(text).not.toContain("Into:");
        expect(text).toMatch(/ From +A source/);
        expect(text).toMatch(/ Into +B destination/);
        expect(text).not.toContain("Source is removed.");
        expect(text).not.toContain("Confirm squash");
        expect(text).not.toContain("Apply");
        await session.press("d");
        expect(await session.text()).not.toContain("Action details");
        await session.press("tab");
        expect(await session.text()).not.toContain("Details");
        await session.waitForText(/Enter Squash/);
        expect(
          f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
        ).toBe(before);
        await session.press("enter");
        await session.waitForText(/HK27_EDITOR_READY 120x24/, { timeout: 15_000 });
        session.resize({ cols: 80, rows: 24 });
        await session.waitForText(/HK27_EDITOR_RESIZE 80x24/);
        session.writeRaw("e\r\r");
        text = await session.waitForText(/1 revision was squashed\./, { timeout: 20_000 });
        expect(text).not.toContain("✓");
        expect(text).not.toContain("[from]");
        expect(text).not.toContain("[into]");
        expect(text).not.toContain(" From ");
        expect(text).not.toContain(" Into ");
        expect(text).not.toContain("Confirm squash");
        expect(session.isDead).toBe(false);
        expect(
          f.jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            `change_id(${f.destination[1]})`,
            "-T",
            "description",
          ),
        ).toBe("PTY chosen description\n");
        expect(
          f
            .jj(
              "--ignore-working-copy",
              "log",
              "--no-graph",
              "-r",
              `all() & change_id(${f.source[1]})`,
              "-T",
              "commit_id",
            )
            .trim(),
        ).toBe("");
        const files = f.jj(
          "--ignore-working-copy",
          "file",
          "list",
          "-r",
          `change_id(${f.destination[1]})`,
        );
        expect(files).toContain("a.ts");
        expect(files).toContain("b.ts");
        expect(await session.text()).toContain("Esc Dismiss");
        expect(await session.text()).not.toContain("jj op revert");
        await session.press("f10");
        expect(await session.waitForText(/Refresh history/)).not.toContain("Operation result");
        await session.press("escape");
        await session.waitForText(/Esc Dismiss/);
        await session.press("escape");
        expect(await session.text()).not.toContain("Esc Dismiss");
        await session.press("f10");
        expect(await session.waitForText(/Refresh history/)).not.toContain("Operation result");
      } finally {
        session.close();
      }
    },
  );
  jjTest(
    "real Squash with no description to combine returns to history without an editor",
    async () => {
      // An undescribed source leaves jj nothing to combine, so it opens no editor. The terminal is
      // still handed over, so its close must still bring Hunk back to history.
      const f = createOperationPtyTestRepo(0, true);
      f.jj("describe", "-r", f.source[1], "-m", "");
      const session = await harness.launchHunk({
        args: ["log", "--vcs", "jj", "--all", "--color", "never", "--no-extensions"],
        cwd: f.cwd,
        env: f.env,
        cols: 120,
        rows: 24,
      });
      try {
        await session.waitForText(/no description set/, { timeout: 15_000 });
        await session.click("(no description set)");
        session.writeRaw("S");
        await session.waitForText(/ From /, { timeout: 10_000 });
        await session.click("B destination");
        await session.waitForText(/Enter Squash/, { timeout: 15_000 });
        await session.press("enter");
        const text = await session.waitForText(/1 revision was squashed\./, { timeout: 20_000 });
        expect(text).not.toContain("HK27_EDITOR_READY");
        expect(existsSync(f.editorPid)).toBe(false);
        expect(session.isDead).toBe(false);
        expect(
          f.jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            `change_id(${f.destination[1]})`,
            "-T",
            "description",
          ),
        ).toBe("B destination\n");
        const files = f.jj(
          "--ignore-working-copy",
          "file",
          "list",
          "-r",
          `change_id(${f.destination[1]})`,
        );
        expect(files).toContain("a.ts");
        expect(files).toContain("b.ts");
        // Keys reach Hunk again: Esc dismisses the notice, and F10 opens the history menu.
        expect(await session.text()).toContain("Esc Dismiss");
        await session.press("escape");
        expect(await session.text()).not.toContain("Esc Dismiss");
        await session.press("f10");
        await session.waitForText(/Refresh history/);
      } finally {
        session.close();
      }
    },
  );
  for (const key of ["x", ["ctrl", "c"]] as const)
    jjTest(
      `real editor failure via ${JSON.stringify(key)} keeps output visible and preserves repository`,
      async () => {
        const f = createOperationPtyTestRepo(0, true);
        const session = await launchOperationPtyTest(f);
        try {
          const before = f.jj(
            "--ignore-working-copy",
            "op",
            "log",
            "--no-graph",
            "-n",
            "1",
            "-T",
            "id",
          );
          await beginOperationPtyTest(session, "squash");
          await session.press("enter");
          await session.waitForText(/ From /);
          await session.click("B destination");
          await session.waitForText(/Enter Squash/, { timeout: 15_000 });
          await session.press("enter");
          await session.waitForText(/HK27_EDITOR_READY/, { timeout: 15_000 });
          await session.press(typeof key === "string" ? key : [...key]);
          let text = await session.waitForText(/Press any key to return to Hunk/, {
            timeout: 15_000,
          });
          expect(text).toContain("HK27_EDITOR_ABORTED");
          expect(text).not.toContain("Enter Squash");
          expect(
            f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
          ).toBe(before);
          await session.press("space");
          text = await session.waitForText(/Error: JJ did not squash /, { timeout: 15_000 });
          expect(text).toContain("Error: JJ did not squash ");
          expect(text).not.toContain("Squashed ");
          expect(text).not.toMatch(/\brevisions? (?:was|were) squashed\./);
          expect(session.isDead).toBe(false);
          expect(text).not.toContain("Error output");
          expect(text).toContain("Esc Close");
          await session.press("o");
          await session.waitIdle();
          expect(await session.text({ immediate: true })).not.toContain("Squash error output");
          await session.press("escape");
          await harness.waitForSnapshot(
            session,
            (frame) => !frame.includes("JJ did not squash "),
            5000,
          );
        } finally {
          session.close();
        }
      },
    );
  for (const signal of ["SIGTERM", "SIGHUP"] as const)
    jjTest(`host ${signal} waits for the editor group without committing a squash`, async () => {
      const f = createOperationPtyTestRepo(0, true);
      const session = await launchOperationPtyTest(f);
      try {
        const before = f.jj(
          "--ignore-working-copy",
          "op",
          "log",
          "--no-graph",
          "-n",
          "1",
          "-T",
          "id",
        );
        await beginOperationPtyTest(session, "squash");
        await session.press("enter");
        await session.waitForText(/ From /);
        await session.click("B destination");
        await session.waitForText(/Enter Squash/, { timeout: 15_000 });
        await session.press("enter");
        await session.waitForText(/HK27_EDITOR_READY/, { timeout: 15_000 });
        const pid = Number(readFileSync(f.editorPid, "utf8"));
        if (signal === "SIGTERM") session.killProcess();
        else {
          const jjPid = Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(pid)], { stdout: "pipe" })
            .stdout.toString()
            .trim();
          const hostPid = Number(
            Bun.spawnSync(["ps", "-o", "ppid=", "-p", jjPid], { stdout: "pipe" })
              .stdout.toString()
              .trim(),
          );
          if (hostPid <= 1) throw new Error("Missing owned Hunk host PID.");
          process.kill(hostPid, signal);
        }
        expect(await session.waitForExit(10_000)).toBe(true);
        expect(() => process.kill(pid, 0)).toThrow();
        expect(
          f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
        ).toBe(before);
      } finally {
        session.close();
      }
    });
  (Bun.which("nvim") && Bun.which("jj") ? test : test.skip)(
    "real Neovim editor saves its own description and returns to history",
    async () => {
      const f = createOperationPtyTestRepo(0, "nvim");
      const session = await launchOperationPtyTest(f);
      try {
        await beginOperationPtyTest(session, "squash");
        await session.press("enter");
        await session.waitForText(/ From /);
        await session.click("B destination");
        await session.waitForText(/Enter Squash/, { timeout: 15_000 });
        await session.press("enter");
        await session.waitForText(/Enter a description for the combined commit/, {
          timeout: 15_000,
        });
        await session.press(["ctrl", "c"]);
        session.writeRaw("ggdGiNeovim chosen description\x1b:wq\r");
        await session.waitForText(/1 revision was squashed\./, { timeout: 20_000 });
        expect(
          f.jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            `change_id(${f.destination[1]})`,
            "-T",
            "description",
          ),
        ).toBe("Neovim chosen description\n");
        expect(session.isDead).toBe(false);
      } finally {
        session.close();
      }
    },
  );
  jjTest("real Rebase After shares inline preparation/dispatch/readback", async () => {
    const f = createOperationPtyTestRepo();
    const session = await launchOperationPtyTest(f, 80);
    try {
      await beginOperationPtyTest(session, "rebase");
      await session.click("B destination");
      session.writeRaw("A");
      await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
      expect(await session.text()).not.toContain("abandon if empty");
      expect(await session.text()).not.toContain("Let it leave history");
      const ready = await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
      expect(ready).not.toContain("Confirm rebase");
      expect(ready).not.toContain("Details");
      await session.press("enter");
      const result = await session.waitForText(/Rebased\./, { timeout: 25_000 });
      expect(result).not.toContain("✓");
      expect(result).not.toContain("Confirm rebase");
      expect(
        f.jj(
          "--ignore-working-copy",
          "log",
          "--no-graph",
          "-r",
          `parents(change_id(${f.source[1]}))`,
          "-T",
          "change_id",
        ),
      ).toContain(f.destination[1]);
    } finally {
      session.close();
    }
  });
  jjTest(
    "HK-92.2 a copy notice during a Rebase destination step leaves the list put when the dock changes",
    async () => {
      const f = createOperationPtyTestRepo(12);
      const session = await launchOperationPtyTest(f, 80, 18);
      const topId = (text: string) => text.match(/([a-z]{8}) ⧉/u)?.[1];
      try {
        await harness.pressAndWaitForSnapshot(session, "end", (text) => text.includes("C base"));
        await beginOperationPtyTest(session, "rebase");
        await session.waitForText(/This is the source/, { timeout: 10_000 });
        const before = await session.text({ immediate: true });
        // The copy notice has no body rows while the dock is up.
        await clickOperationTestCell(
          session,
          "B destination",
          before
            .split("\n")
            .find((line) => line.includes("B destination"))!
            .indexOf("⧉"),
        );
        await session.waitForText(/Copied/, { timeout: 5_000 });
        const copied = await session.text({ immediate: true });
        await session.press("up");
        const moved = await harness.waitForSnapshot(
          session,
          (text) => !text.includes("This is the source") && text.includes("Enter Rebase"),
          15_000,
        );
        expect(topId(moved), moved).toBe(topId(copied));
      } finally {
        session.close();
      }
    },
  );
  jjTest(
    "narrow/short resize keeps destination Cancel and blocks hidden inline Rebase",
    async () => {
      const f = createOperationPtyTestRepo();
      const session = await launchOperationPtyTest(f);
      try {
        await beginOperationPtyTest(session, "rebase");
        session.resize({ cols: 28, rows: 12 });
        let text = await session.waitForText(/Resize to continue\./);
        expect(text).toContain("Esc Cancel");
        session.resize({ cols: 80, rows: 24 });
        await session.click("B destination");
        await session.waitForText(/Enter Rebase/, { timeout: 20_000 });
        const operation = f.jj(
          "--ignore-working-copy",
          "op",
          "log",
          "--no-graph",
          "-n",
          "1",
          "-T",
          "id",
        );
        session.resize({ cols: 28, rows: 10 });
        await session.waitForText(/Resize to continue/);
        expect(await session.text()).toContain("Resize");
        await session.press("tab");
        await session.press("enter");
        await session.waitIdle();
        expect(
          f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
        ).toBe(operation);
      } finally {
        session.close();
      }
    },
  );
  jjTest(
    "explicit marks refresh retains missing intent and recovery copies original IDs",
    async () => {
      const f = createOperationPtyTestRepo(12);
      const session = await launchOperationPtyTest(f, 80, 18);
      try {
        await session.click("Recovery 11");
        session.writeRaw("m");
        for (let i = 0; i < 11; i++) {
          await session.press("down");
          session.writeRaw("m");
        }
        await session.waitIdle();
        f.jj("abandon", "-r", 'description(glob:"Recovery *")');
        await session.press(["ctrl", "r"]);
        let text = await session.waitForText(/12 selected · 12 unresolved/, { timeout: 15_000 });
        expect(text).toContain("12 selected");
        expect(text).toContain("r Review unresolved");
        await session.press("r");
        await session.waitForText(/Review marks/);
        await harness.pressAndWaitForSnapshot(session, "pagedown", (snapshot) =>
          snapshot.includes(`> ${f.recovery[8]!}`),
        );
        await harness.pressAndWaitForSnapshot(session, "y", (snapshot) =>
          snapshot.includes(`Copied commit ${f.recovery[8]!.slice(0, 8)}`),
        );
        expect(session.getRawOutput()).toContain(Buffer.from(f.recovery[8]!).toString("base64"));
        await session.press("r");
        text = await session.waitForText(/No explicit selection/);
        expect(text).not.toContain("unresolved");
        expect(text).not.toContain("Review marks");
      } finally {
        session.close();
      }
    },
  );
});

for (const cols of [42, 80, 120])
  jjTest(
    `real Squash keeps inline roles and IDs with a minimal footer and cancel at ${cols} columns`,
    async () => {
      const f = createOperationPtyTestRepo();
      const session = await launchOperationPtyTest(f, cols);
      try {
        const before = await session.text();
        await beginOperationPtyTest(session, "squash");
        await session.press("enter");
        await session.waitForText(/ From /);
        await session.click("B destination");
        const ready = await session.waitForText(/Enter Squash/, { timeout: 15_000 });
        const destination = ready.split("\n").find((line) => line.includes(" Into "))!;
        expect(destination, ready).toBeDefined();
        expect(destination).toContain(f.destination[1].slice(0, 8));
        // A narrow dock can put the source below the viewport; preserve that scrolling policy.
        await session.press("down");
        const sourceFrame = await harness.waitForSnapshot(
          session,
          (text) => text.includes(" From ") && text.includes("This is the source."),
          10_000,
        );
        const source = sourceFrame.split("\n").find((line) => line.includes(" From "))!;
        expect(source, sourceFrame).toBeDefined();
        expect(source).toContain(f.source[1].slice(0, 8));
        expect(sourceFrame).not.toContain(" Into ");
        expect(source.indexOf(f.source[1].slice(0, 8))).toBe(
          before
            .split("\n")
            .find((line) => line.includes("A source"))!
            .indexOf(f.source[1].slice(0, 8)),
        );
        await session.press("up");
        await session.waitForText(/Enter Squash/);
        await session.press("d");
        expect(await session.text()).not.toContain("Action details");
        expect(await session.text()).not.toContain("Details");
        expect(await session.text()).not.toContain("From:");
        expect(await session.text()).not.toContain("Source is removed.");
        const returned = await session.waitForText(/Enter Squash/);
        expect(returned).toContain(" Into ");
        await session.press("escape");
        const cancelled = await harness.waitForSnapshot(
          session,
          (text) => !text.includes(" From ") && text.includes("No explicit selection"),
          10_000,
        );
        expect(cancelled).not.toContain(" From ");
        expect(cancelled).not.toContain(" Into ");
        expect(
          f.jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            f.source[0],
            "-T",
            "description",
          ),
        ).toContain("A source");
      } finally {
        session.close();
      }
    },
  );

jjTest("delayed Squash feedback keeps a real pending preview non-executable", async () => {
  const f = createOperationPtyTestRepo(0, true);
  const realJj = Bun.which("jj")!;
  const shimDir = join(f.cwd, "..", "shim");
  mkdirSync(shimDir);
  const release = join(shimDir, "release");
  const shim = join(shimDir, "jj");
  writeFileSync(
    shim,
    `#!${process.execPath}
import { existsSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("squash")) while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
const child = Bun.spawn([${JSON.stringify(realJj)}, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);
`,
  );
  chmodSync(shim, 0o755);
  const gatedFixture = {
    ...f,
    env: { ...f.env, PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}` },
  };
  const session = await launchOperationPtyTest(gatedFixture);
  try {
    await beginOperationPtyTest(session, "squash");
    await session.press("enter");
    await session.waitForText(/ From /);
    await session.click("B destination");
    const checking = await session.waitForText(/Checking squash/, { timeout: 15_000 });
    expect(checking).toContain(" Into ");
    expect(checking).toContain("Esc Cancel");
    expect(checking).not.toContain("Enter Squash");
    await session.press("enter");
    expect(existsSync(f.editorPid)).toBe(false);
    writeFileSync(release, "release the preview\n");
    const ready = await session.waitForText(/Enter Squash/, { timeout: 15_000 });
    expect(ready).not.toContain("Checking squash");
    expect(existsSync(f.editorPid)).toBe(false);
    await session.press("escape");
    expect(
      f.jj("--ignore-working-copy", "log", "--no-graph", "-r", f.source[0], "-T", "description"),
    ).toContain("A source");
  } finally {
    writeFileSync(release, "release cleanup\n");
    session.close();
  }
});

jjTest(
  "ordinary selection survives real singleton Squash into a selected destination",
  async () => {
    const f = createOperationPtyTestRepo(0, true);
    const session = await launchOperationPtyTest(f);
    try {
      await session.click("A source");
      await session.press("m");
      await session.waitForText(/1 selected/);
      await session.click("B destination");
      await session.press("m");
      await session.waitForText(/2 selected/);
      session.writeRaw("S");
      let text = await session.waitForText(/Enter Squash/, { timeout: 15_000 });
      expect(text).toMatch(/From +A source/);
      expect(text).toMatch(/Into +B destination/);
      expect(text).not.toContain("Continue");
      expect(text).not.toContain("Inspect");
      await session.press("enter");
      await session.waitForText(/HK27_EDITOR_READY/);
      await session.press("enter");
      await session.waitForText(/Esc Dismiss/, { timeout: 15_000 });
      text = await session.waitForText(/1 selected/);
      expect(text).toMatch(/Selected +PTY chosen description/);
      expect(text).not.toContain("A source");
      expect(
        f.jj("log", "--no-graph", "-r", `change_id(${f.source[1]})`, "-T", "commit_id").trim(),
      ).toBe("");
      expect(f.jj("file", "show", "-r", `change_id(${f.destination[1]})`, "a.ts")).toContain(
        "source = true",
      );
    } finally {
      session.close();
    }
  },
);

for (const sourceCount of [1, 2])
  jjTest(
    `completed Squash counts ${sourceCount} sources without routine bookmark narration`,
    async () => {
      const f = createOperationPtyTestRepo(0, true);
      f.jj("bookmark", "create", "topic", "-r", f.source[0]);
      const bookmarkParent = f
        .jj("log", "--no-graph", "-r", `parents(commit_id(${f.source[0]}))`, "-T", "commit_id")
        .trim();
      const subjects = ["A source", "B destination"];
      if (sourceCount === 2) {
        const base = `parents(commit_id(${f.source[0]}))`;
        f.jj("new", "-r", base, "-m", "C plural source");
        writeFileSync(join(f.cwd, "c.ts"), "export const third = true;\n");
        f.jj("status");
        f.jj("new", "-r", base, "-m", "W plural current");
        subjects.push("C plural source");
      }
      let session: Session | undefined;
      let phase = "launch history";
      try {
        session = await harness.launchHunk({
          args: ["log", "--vcs", "jj", "--all", "--color", "never", "--no-extensions"],
          cwd: f.cwd,
          env: f.env,
          cols: 80,
          rows: 24,
        });
        phase = "read source history";
        await session.waitForText(/A source/, { timeout: 15_000 });
        for (const [index, subject] of subjects.entries()) {
          phase = `select ${subject}`;
          await session.click(subject);
          await session.press("m");
          await session.waitForText(new RegExp(`${index + 1} selected`));
        }
        phase = "prepare destination";
        session.writeRaw("S");
        await session.waitForText(/ From /);
        await session.click("B destination");
        await session.waitForText(/Enter Squash/, { timeout: 15_000 });
        phase = "open editor";
        await session.press("enter");
        await session.waitForText(/HK27_EDITOR_READY/, { timeout: 15_000 });
        phase = "read completed notice";
        session.writeRaw("e");
        const text = await session.waitForText(/Esc Dismiss/, { timeout: 20_000 });
        expect(text).toContain(
          sourceCount === 1 ? "1 revision was squashed." : "2 revisions were squashed.",
        );
        expect(text).not.toContain("Bookmark topic moved to the source's parent.");
        expect(text).not.toContain(
          "JJ leaves the source's bookmarks on the source's parents. Hunk moves none.",
        );
        expect(text).not.toContain("Esc Close");
        expect(f.jj("log", "--no-graph", "-r", "topic", "-T", "commit_id").trim()).toBe(
          bookmarkParent,
        );
        expect(text).not.toContain("Squashed ");
        expect(text).not.toContain("3 revisions were squashed.");
        expect(
          f.jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            `change_id(${f.destination[1]})`,
            "-T",
            "description",
          ),
        ).toBe("PTY chosen description\n");
      } catch (cause) {
        const frame = session ? await session.text({ immediate: true }) : "No session returned.";
        throw new Error(`Squash count check failed during ${phase}:\n${frame}`, { cause });
      } finally {
        session?.close();
      }
    },
  );

for (const [cols, rows] of [
  [80, 24],
  [42, 24],
  [28, 14],
])
  jjTest(
    `clean Squash notice leaves native history usable and retains full receipt at ${cols}x${rows}`,
    async () => {
      const f = createOperationPtyTestRepo(0, true);
      if (cols === 42) {
        // A source above B leaves a working-copy descendant that JJ routinely rewrites.
        f.jj("rebase", "--source", f.source[0], "--destination", f.destination[0]);
        f.source[0] = f
          .jj("--ignore-working-copy", "log", "--no-graph", "-r", f.source[1], "-T", "commit_id")
          .trim();
        f.jj("new", "-r", f.source[0], "-m", "W current");
      }
      const session =
        cols === 28
          ? await harness.launchHunk({
              args: ["log", "--vcs", "jj", "--all", "--color", "never", "--no-extensions"],
              cwd: f.cwd,
              env: f.env,
              cols,
              rows,
            })
          : await launchOperationPtyTest(f, cols, rows);
      try {
        if (cols === 28) {
          await session.waitForText(/No explicit selection/);
          await session.press("down");
          await session.press("down");
          await session.waitForText(/A source/);
        }
        await beginOperationPtyTest(session, "squash");
        if (cols === 42) await session.click("B destination");
        else await session.press("up");
        const ready = await session.waitForText(/Enter Squash/, { timeout: 15_000 });
        if (cols === 42) expect(ready).toContain("Into B destination");
        await session.press("enter");
        await session.waitForText(/HK27_EDITOR_READY/, { timeout: 15_000 });
        session.writeRaw("e");
        let text = await session.waitForText(/Esc Dismiss/, { timeout: 20_000 });
        const compact = text.replace(/\s+/g, " ");
        expect(compact).toContain("1 revision was squashed.");
        expect(text).not.toContain("other revision rebased.");
        expect(text).not.toContain("PgUp/PgDn Messages");
        expect(text).not.toContain("jj op revert");
        expect(text).not.toContain("Recorded as operation");
        expect(text).not.toContain(" From ");
        expect(text).not.toContain(" Into ");
        const actualDestination = f
          .jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            `change_id(${f.destination[1]})`,
            "-T",
            "commit_id",
          )
          .trim();
        expect(f.jj("file", "show", "-r", actualDestination, "a.ts")).toContain("source = true");
        expect(f.jj("file", "show", "-r", actualDestination, "b.ts")).toContain(
          "destination = true",
        );
        const op = f
          .jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id")
          .trim();
        // Review opens immediately; returning does not erase the persistent notice.
        await session.press("enter");
        await session.waitForText(/a.ts/, { timeout: 15_000 });
        await session.press("q");
        await session.waitForText(/Esc Dismiss/, { timeout: 15_000 });
        session.writeRaw("m");
        await session.waitForText(/1 selected/);
        session.writeRaw("M");
        await session.waitForText(/No explicit selection/);
        await session.press("up");
        await session.press("down");
        expect(await session.text()).toContain("Esc Dismiss");
        await session.press("f10");
        expect(await session.waitForText(/Refresh history/)).not.toContain("Operation result");
        await session.press("escape");
        await session.waitForText(/Esc Dismiss/);
        await session.press("escape");
        expect(await session.text()).not.toContain("Esc Dismiss");
        await session.press("f10");
        expect(await session.waitForText(/Refresh history/)).not.toContain("Operation result");
        await session.press("escape");
        expect(await session.text()).not.toContain("Esc Dismiss");
        expect(
          f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id").trim(),
        ).toBe(op);
      } finally {
        session.close();
      }
    },
  );

/** Require native launch context and visible history before accepting an upper-context position. */
function expectOperationPtyUpperContext(text: string, context: string) {
  const lines = text.split("\n");
  const policy = lines.findIndex((line) => line.includes("Launch policy"));
  const revset = lines.findIndex((line) => line.includes("Revset:"));
  const task = lines.findIndex((line) => line.includes(context));
  const body = lines.findIndex(
    (line) => line.includes("Commits on") || /[AB] (source|destination)/.test(line),
  );
  expect(revset, text).toBeGreaterThanOrEqual(0);
  expect(policy, text).toBeGreaterThanOrEqual(0);
  expect(task, text).toBeGreaterThan(policy);
  expect(body, text).toBeGreaterThanOrEqual(0);
  expect(task, text).toBeLessThan(body);
  return { lines, body };
}

jjTest(
  "native upper selection and Squash context survives destination browsing and cancel at42",
  async () => {
    const f = createOperationPtyTestRepo();
    const session = await launchOperationPtyTest(f, 42, 24);
    try {
      await session.click("A source");
      await session.press("m");
      expectOperationPtyUpperContext(await session.waitForText(/1 selected/), "1 selected");
      session.writeRaw("S");
      const initial = await session.waitForText(/ From /);
      expectOperationPtyUpperContext(initial, "Squash");
      expect(initial).not.toContain("Enter Squash");
      await session.click("B destination");
      const ready = await session.waitForText(/Enter Squash/, { timeout: 15_000 });
      expectOperationPtyUpperContext(ready, "Squash");
      expect(ready).toContain("1 revision will be squashed.");
      expect(ready).not.toContain("other revision will be rebased");
      expect(ready).toContain(f.destination[1].slice(0, 8));
      expect(ready).toContain("↑↓ Destination");
      expect(ready.split("\n").some((line) => line.includes("Enter Squash · Esc Cancel"))).toBe(
        true,
      );
      await session.click("A source");
      const refused = await session.waitForText(/This is the source/);
      const { lines, body } = expectOperationPtyUpperContext(refused, "Squash");
      expect(lines.findIndex((line) => line.includes("This is the source"))).toBeGreaterThan(body);
      expect(refused).not.toContain("Enter Squash");
      await session.click("B destination");
      await session.waitForText(/Enter Squash/, { timeout: 15_000 });
      await session.press("escape");
      const cancelled = await session.waitForText(/1 selected/);
      expectOperationPtyUpperContext(cancelled, "1 selected");
      expect(cancelled).not.toContain(" From ");
      expect(cancelled).not.toContain(" Into ");
      expect(cancelled).toContain(f.source[1].slice(0, 8));
    } finally {
      session.close();
    }
  },
);

/**
 * Start an editor Squash right after something makes the terminal answer a colour query late, and
 * return the bytes the editor read.
 */
async function editorSquashAfterColourQueryTest(trigger: "resize" | "theme notice") {
  const f = createOperationPtyTestRepo();
  const root = join(f.cwd, "..");
  const recorded = join(root, "editor-stdin");
  const editor = join(root, "recording-editor.cjs");
  writeFileSync(
    editor,
    `const fs = require('node:fs');
        const chunks = [];
        process.stdin.setRawMode(true);
        process.stdin.on('data', (bytes) => chunks.push(bytes));
        process.stdout.write('HK50_RECORDING_EDITOR\\r\\n');
        setTimeout(() => {
          fs.writeFileSync(${JSON.stringify(recorded)}, Buffer.concat(chunks));
          fs.writeFileSync(process.argv.at(-1), 'Recorded description\\n');
          process.exit(0);
        }, 2500);`,
  );
  writeFileSync(f.env.JJ_CONFIG, `[ui]\neditor = ${JSON.stringify([process.execPath, editor])}\n`, {
    flag: "a",
  });
  const terminal = createTestTerminalResponder(TEST_TERMINAL_PALETTE_A);
  let replyDelay = 0;
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "jj", "--all", "--color", "never", "--no-extensions"],
    cwd: f.cwd,
    env: f.env,
    cols: 120,
    rows: 24,
    testTerminalResponder: (data, target) => {
      if (replyDelay) setTimeout(() => terminal.respond(data, target), replyDelay);
      else terminal.respond(data, target);
    },
  });
  try {
    await session.waitForText(/A source/, { timeout: 15_000 });
    await beginOperationPtyTest(session, "squash");
    await session.press("enter");
    await session.waitForText(/ From /);
    await session.click("B destination");
    await session.waitForText(/Enter Squash/, { timeout: 15_000 });
    if (trigger === "resize") {
      // The watcher's own palette probe goes out 100 ms after SIGWINCH.
      replyDelay = 200;
      session.resize({ cols: 118, rows: 24 });
      await Bun.sleep(150);
    } else {
      // OpenTUI answers a theme notice with its own colour query at once.
      replyDelay = 150;
      session.writeRaw("\x1b[?997;2n");
    }
    session.writeRaw("\r");
    await session.waitForText(/HK50_RECORDING_EDITOR/, { timeout: 15_000 });
    await session.waitForText(/1 revision was squashed\./, { timeout: 20_000 });
    return readFileSync(recorded).toString("latin1");
  } finally {
    session.close();
  }
}

describe("terminal handoff isolation PTY", () => {
  jjTest(
    "a colour probe started just before an editor Squash sends no reply into the editor",
    async () => {
      const bytes = await editorSquashAfterColourQueryTest("resize");
      expect(JSON.stringify(bytes)).not.toContain("\\u001b]");
      expect(bytes).toBe("");
    },
  );

  jjTest(
    "a theme notice just before an editor Squash sends no colour reply into the editor",
    async () => {
      const bytes = await editorSquashAfterColourQueryTest("theme notice");
      expect(JSON.stringify(bytes)).not.toContain("\\u001b]");
      expect(bytes).toBe("");
    },
  );
});

/** Create a repo with one committed file, leaving `@` an empty working copy on top of it. */
function createAbandonNoticePtyTestRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-abandon-notice-")));
  roots.push(root);
  const config = join(root, "jj.toml");
  writeFileSync(
    config,
    '[user]\nname = "Notice Tester"\nemail = "notice@example.com"\n[signing]\nbehavior = "drop"\n',
  );
  const env = { JJ_CONFIG: config, JJ_EDITOR: undefined, EDITOR: undefined, VISUAL: undefined };
  const cwd = join(root, "repo");
  const run = (dir: string, args: string[]) => {
    const result = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
      cwd: dir,
      env: { ...process.env, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  run(root, ["git", "init", cwd]);
  /** Run jj in the repo; reads pass --ignore-working-copy so they never snapshot test edits. */
  const jj = (...args: string[]) => run(cwd, args);
  writeFileSync(join(cwd, "base.txt"), "base\n");
  jj("commit", "-m", "X base");
  const read = (...args: string[]) => jj("--ignore-working-copy", ...args);
  const changeId = (revset: string) =>
    read("log", "--no-graph", "-r", revset, "-T", "change_id.short(8)").trim();
  const operations = () =>
    read("op", "log", "--no-graph", "-T", 'description.first_line() ++ "\\n"').trim().split("\n");
  return { root, cwd, env, jj, read, changeId, operations, run };
}

/** Launch history at the given size over the notice fixture. */
async function launchAbandonNoticePtyTest(
  f: ReturnType<typeof createAbandonNoticePtyTestRepo>,
  cols = 80,
  rows = 24,
) {
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
    cwd: f.cwd,
    env: f.env,
    cols,
    rows,
  });
  await session.waitForText(/X base/, { timeout: 15_000 });
  return session;
}

/** Return the rows from the notice to the end of the dock, trailing spaces stripped. */
function abandonNoticePtyTestRows(text: string, name: string) {
  const lines = text.split("\n").map((line) => line.trimEnd());
  const start = lines.findIndex((line) => line.includes("1 revision was abandoned"));
  if (start < 0) throw new Error(`Missing notice:\n${text}`);
  const end = lines.findIndex((line, index) => index >= start && line.includes("Esc Dismiss"));
  const rows = lines.slice(start, end < 0 ? start + 1 : end + 1);
  if (process.env.HK50_CAPTURE_DIR)
    writeFileSync(join(process.env.HK50_CAPTURE_DIR, `${name}.txt`), `${rows.join("\n")}\n`);
  return rows;
}

describe("real Abandon clean notice after JJ records pending edits", () => {
  for (const cols of [80, 120] as const)
    jjTest(
      `clean Abandon of your edited working copy says the edits went with it at ${cols}`,
      async () => {
        const f = createAbandonNoticePtyTestRepo();
        const workingCopy = f.changeId("@");
        writeFileSync(join(f.cwd, "notes.txt"), "unsaved note\n");
        const before = f.operations();
        const session = await launchAbandonNoticePtyTest(f, cols, cols === 80 ? 24 : 30);
        try {
          session.writeRaw("a");
          const ready = await session.waitForText(
            abandonQuestion(workingCopy, "(no description set)"),
            {
              timeout: 15_000,
            },
          );
          expect(ready).toContain(`Abandon · ${workingCopy}`);
          await session.press("enter");
          const text = await session.waitForText(/1 revision was abandoned\b/, {
            timeout: 15_000,
          });
          expect(abandonNoticePtyTestRows(text, `fx2-notice-working-copy-${cols}`)).toEqual([
            " 1 revision was abandoned (including unsaved edits). · Esc Dismiss",
          ]);
          expect(existsSync(join(f.cwd, "notes.txt"))).toBe(false);
          const added = f.operations().slice(0, -before.length);
          expect(added).toHaveLength(2);
          expect(added.filter((op) => op.startsWith("snapshot working copy"))).toHaveLength(1);
          expect(added.filter((op) => op.startsWith("abandon commit"))).toHaveLength(1);
        } finally {
          session.close();
        }
      },
    );

  jjTest("clean Abandon of an unedited revision shows only the count", async () => {
    const f = createAbandonNoticePtyTestRepo();
    const session = await launchAbandonNoticePtyTest(f);
    try {
      session.writeRaw("a");
      await session.waitForText(ABANDON_QUESTION, { timeout: 15_000 });
      await session.press("enter");
      const text = await session.waitForText(/1 revision was abandoned\./, { timeout: 15_000 });
      expect(abandonNoticePtyTestRows(text, "fx2-notice-count-only-80")).toEqual([
        " 1 revision was abandoned. · Esc Dismiss",
      ]);
    } finally {
      session.close();
    }
  });

  jjTest("Abandon of another revision keeps your recorded edits", async () => {
    const f = createAbandonNoticePtyTestRepo();
    const target = f.changeId("@-");
    writeFileSync(join(f.cwd, "notes.txt"), "kept note\n");
    const session = await launchAbandonNoticePtyTest(f);
    try {
      await session.click("X base");
      session.writeRaw("a");
      const ready = await session.waitForText(abandonQuestion(target, "X base"), {
        timeout: 15_000,
      });
      expect(ready).toContain(`Abandon · ${target}`);
      await session.press("enter");
      const text = await session.waitForText(/1 revision was abandoned\./, { timeout: 15_000 });
      expect(abandonNoticePtyTestRows(text, "fx10-notice-other-revision-80")).toEqual([
        " 1 revision was abandoned. · Esc Dismiss",
      ]);
      expect(readFileSync(join(f.cwd, "notes.txt"), "utf8")).toBe("kept note\n");
      expect(f.read("diff", "-r", "@", "--name-only")).toContain("notes.txt");
    } finally {
      session.close();
    }
  });

  jjTest("abandoning another workspace's working copy never says your edits went", async () => {
    const f = createAbandonNoticePtyTestRepo();
    const second = join(f.root, "second");
    f.jj("workspace", "add", "--name", "second", second);
    const target = f.changeId("second@");
    writeFileSync(join(f.cwd, "notes.txt"), "kept note\n");
    const session = await launchAbandonNoticePtyTest(f);
    try {
      // Both working copies read "(no description set)"; pick the row by its change id.
      await clickOperationTestCell(session, target, 8);
      session.writeRaw("a");
      const ready = await session.waitForText(abandonQuestion(target, "(no description set)"), {
        timeout: 15_000,
      });
      expect(ready).toContain(`Abandon · ${target}`);
      await session.press("enter");
      const text = await session.waitForText(/1 revision was abandoned\./, { timeout: 15_000 });
      expect(abandonNoticePtyTestRows(text, "fx10-notice-other-workspace-80")).toEqual([
        " 1 revision was abandoned. · Esc Dismiss",
      ]);
      expect(readFileSync(join(f.cwd, "notes.txt"), "utf8")).toBe("kept note\n");
    } finally {
      session.close();
    }
  });

  jjTest("in a very small window Enter waits until the new file's name was on screen", async () => {
    const f = createAbandonNoticePtyTestRepo();
    const session = await launchAbandonNoticePtyTest(f, 32, 12);
    try {
      session.writeRaw("a");
      await session.waitForText(/Enter Abandon/, { timeout: 15_000 });
      writeFileSync(join(f.cwd, "important-notes.txt"), "never seen\n");
      const before = f.operations();
      await session.press("enter");
      const asked = await harness.waitForSnapshot(
        session,
        (text) =>
          text.includes("PgUp/PgDn") &&
          !text.includes("Enter Abandon") &&
          !text.includes("Running action…"),
        15_000,
      );
      expect(asked).toContain("PgUp/PgDn");
      await session.press("enter");
      let text = asked;
      while (!text.includes("important-notes.txt")) {
        await session.press("pagedown");
        text = await harness.waitForSnapshot(session, (next) => next !== text, 5_000);
      }
      expect(existsSync(join(f.cwd, "important-notes.txt"))).toBe(true);
      expect(f.operations()).toEqual(before);
    } finally {
      session.close();
    }
  });

  jjTest("a file saved after the question is named before a second Enter takes it", async () => {
    const f = createAbandonNoticePtyTestRepo();
    const session = await launchAbandonNoticePtyTest(f);
    try {
      session.writeRaw("a");
      const clean = await session.waitForText(ABANDON_QUESTION, { timeout: 15_000 });
      expect(clean).not.toContain("Unsaved edits");
      writeFileSync(join(f.cwd, "notes.txt"), "late note\n");
      const before = f.operations();
      await session.press("enter");
      const again = await session.waitForText("This changed. Check again, then press Enter.", {
        timeout: 15_000,
      });
      expect(again).toContain("Unsaved edits go with it: notes.txt");
      expect(again).toContain("Enter Abandon");
      expect(readFileSync(join(f.cwd, "notes.txt"), "utf8")).toBe("late note\n");
      expect(f.operations()).toEqual(before);
      // The same file saved once more is no news.
      writeFileSync(join(f.cwd, "notes.txt"), "late note, longer\n");
      // An Enter within a second counts as the rest of a held one.
      await Bun.sleep(1_100);
      await session.press("enter");
      const text = await session.waitForText(/1 revision was abandoned\b/, { timeout: 15_000 });
      expect(abandonNoticePtyTestRows(text, "fx11-notice-late-edit-80")).toEqual([
        " 1 revision was abandoned (including unsaved edits). · Esc Dismiss",
      ]);
      expect(existsSync(join(f.cwd, "notes.txt"))).toBe(false);
    } finally {
      session.close();
    }
  });
});

jjTest("refresh-only recovery after Abandon", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-refresh-recovery-")));
  roots.push(root);
  const repo = createHistoryReadFailureRepoTest(root);
  const wrapper = writeHistoryReadFailureJjTest(join(root, "bin"), Bun.which("jj")!);
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
    cwd: repo.cwd,
    env: { ...repo.env, PATH: wrapper.path },
    cols: 80,
    rows: 24,
  });
  const realAbandons = () =>
    wrapper
      .calls()
      .filter((args) => args.includes("abandon") && !args.includes("--no-integrate-operation"));
  try {
    await session.waitForText(/R1 older/, { timeout: 15_000 });
    await session.click("R1 older");
    session.writeRaw("a");
    await session.waitForText(ABANDON_QUESTION, { timeout: 15_000 });
    await session.press("enter");
    let text = await session.waitForText(/History couldn’t be refreshed\./, { timeout: 15_000 });
    if (process.env.HK50_CAPTURE_DIR)
      writeFileSync(join(process.env.HK50_CAPTURE_DIR, "fx15-refresh-failed-80.txt"), text);
    const lines = text.split("\n").map((line) => line.trimEnd());
    const outcome = lines.findIndex((line) =>
      line.includes("1 revision was abandoned. History couldn’t be refreshed."),
    );
    expect(outcome).toBeGreaterThanOrEqual(0);
    // The abandoned revision's two descendants (R2 and the working copy) were rebased.
    expect(lines[outcome + 1]).toBe(" 2 descendants rebased onto its parent.");
    expect(lines[outcome + 2]).toBe(" Error: controlled history read failure");
    expect(text).toContain("r Retry refresh · Esc Close");
    expect(text).not.toContain("Hunk couldn’t verify the result.");
    expect(text).not.toContain("Error output");
    expect(text).not.toContain("Details");
    expect(text).toContain("History out of date");
    expect(text).toContain("R1 older");
    expect(realAbandons()).toHaveLength(1);

    session.writeRaw("r");
    text = await harness.waitForSnapshot(
      session,
      // The rows are drawn first, and the footer closes a moment later.
      (text) =>
        !text.includes("History out of date") &&
        !text.includes("R1 older") &&
        !text.includes("History couldn’t be refreshed."),
      15_000,
    );
    expect(text).toContain("R2 newer");
    expect(realAbandons()).toHaveLength(1);
  } finally {
    session.close();
  }
});

jjTest(
  "a failed refresh after abandoning your edited working copy still says the edits went",
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-refresh-recovery-")));
    roots.push(root);
    const repo = createHistoryReadFailureRepoTest(root);
    const wrapper = writeHistoryReadFailureJjTest(join(root, "bin"), Bun.which("jj")!);
    writeFileSync(join(repo.cwd, "notes.txt"), "unsaved note\n");
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
      cwd: repo.cwd,
      env: { ...repo.env, PATH: wrapper.path },
      cols: 80,
      rows: 24,
    });
    try {
      await session.waitForText(/R2 newer/, { timeout: 15_000 });
      session.writeRaw("a");
      const ready = await session.waitForText(ABANDON_QUESTION, {
        timeout: 15_000,
      });
      expect(ready).toContain("(@)");
      await session.press("enter");
      // At 80 columns the named edits push "refreshed." onto its own row, so wait for the keys.
      const text = await session.waitForText(/r Retry refresh/, { timeout: 15_000 });
      if (process.env.HK50_CAPTURE_DIR)
        writeFileSync(
          join(process.env.HK50_CAPTURE_DIR, "er7-refresh-failed-working-copy-80.txt"),
          text,
        );
      const dock = text.split("\n").map((line) => line.trim());
      expect(dock.join(" ")).toContain(
        "1 revision was abandoned (including unsaved edits). History couldn’t be refreshed.",
      );
      expect(dock).toContain("Error: controlled history read failure");
      expect(existsSync(join(repo.cwd, "notes.txt"))).toBe(false);
    } finally {
      session.close();
    }
  },
);

jjTest(
  "filtered quiet creation retains actual outside-view orientation",
  async () => {
    const f = createOperationPtyTestRepo();
    const working = f.jj("log", "--no-graph", "-r", "@", "-T", "commit_id").trim();
    const query = [f.source[1].slice(0, 8), f.destination[1].slice(0, 8), working.slice(0, 8)].join(
      " | ",
    );
    const session = await harness.launchHunk({
      cwd: f.cwd,
      env: f.env,
      cols: 100,
      rows: 24,
      args: ["log", query, "--vcs", "jj", "--color", "never", "--no-extensions"],
    });
    try {
      await session.waitForText(/A source/);
      const initial = await session.text();
      const initialCount = initial.match(/Jujutsu · \d+ commits/)![0];
      const initialRevset = initial.split("\n").find((line) => line.includes("Revset:"))!;
      await session.click("A source");
      session.writeRaw("n");
      await session.waitForText(/outside this history view/, { timeout: 20000 });
      const created = f
        .jj("--ignore-working-copy", "log", "--no-graph", "-r", "@", "-T", "change_id")
        .trim();
      const text = await session.text();
      expect(text).toContain(created);
      expect(text).toContain(initialCount);
      expect(text).toContain(initialRevset);
      expect(text).toContain(query);
      expect(text).not.toMatch(/Create revision at|Created revision|Esc Close/);
      expect(f.jj("log", "--no-graph", "-r", "@-", "-T", "commit_id").trim()).toBe(f.source[0]);
    } finally {
      await session.close();
    }
  },
  60000,
);

jjTest(
  "actual creation conflict shows only its warning and Close",
  async () => {
    const f = createOperationPtyTestRepo();
    const working = f.jj("log", "--no-graph", "-r", "@", "-T", "commit_id").trim();
    f.jj("new", "root()", "-m", "X conflict");
    writeFileSync(join(f.cwd, "a.ts"), "export const source = false;\n");
    f.jj("bookmark", "create", "x");
    f.jj("edit", working);
    const session = await launchOperationPtyTest(f, 80);
    try {
      await session.click("A source");
      await session.press("m");
      await session.click("X conflict");
      await session.press("m");
      session.writeRaw("n");
      await session.waitForText(/JJ left conflicts in 1 revision/, { timeout: 20000 });
      const text = await session.text();
      expect(text).toContain("Esc Close");
      expect(text).not.toMatch(
        /Created revision|Started editing|Create revision at|\(no description\)\.|^\s*New revision\s*$/m,
      );
      expect(f.jj("log", "--no-graph", "-r", "@", "-T", "conflict").trim()).toBe("true");
    } finally {
      await session.close();
    }
  },
  60000,
);

describe("real revision creation PTY", () => {
  for (const cols of [80, 100, 120])
    jjTest(
      "creates on top directly in history at " + cols + " columns",
      async () => {
        const f = createOperationPtyTestRepo();
        const session = await launchOperationPtyTest(f, cols);
        try {
          await session.click("A source");
          const before = f.jj(
            "--ignore-working-copy",
            "op",
            "log",
            "--no-graph",
            "-n",
            "1",
            "-T",
            "id",
          );
          if (cols === 120) {
            await session.click("Commit", { first: true });
            await session.click("New revision");
          } else session.writeRaw(cols === 100 ? "\x0e" : "n");
          await waitForCreatedRevisionTest(session, f, before, "@");
          expect(f.jj("log", "--no-graph", "-r", "@-", "-T", "commit_id").trim()).toBe(f.source[0]);
          const createdId = f
            .jj("--ignore-working-copy", "log", "--no-graph", "-r", "@", "-T", "change_id")
            .trim()
            .slice(0, 8);
          expect(await session.text()).toContain(createdId);
          expect(await session.text()).not.toMatch(/Create revision at|Esc Dismiss|Esc Close/);
          expect(await session.text()).not.toContain("Started editing the new revision.");
          expect(
            f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
          ).not.toBe(before);
          expect(await session.text()).not.toMatch(/On top|Between|Parents \(1\)|Enter Create/);
          expect(await session.text()).not.toMatch(/Operation result|Confirm create|Esc Close/);
        } finally {
          await session.close();
        }
      },
      60000,
    );
  jjTest(
    "New between menu and Before clicks keep fixed sources and preserve working copy",
    async () => {
      const f = createOperationPtyTestRepo();
      const session = await launchOperationPtyTest(f, 80);
      const working = f.jj("log", "--no-graph", "-r", "@", "-T", "change_id").trim();
      try {
        await session.click("A source");
        await session.click("Commit", { first: true });
        await session.click("New between…");
        await session.waitForText(/\[After\]/);
        const entry = await session.text();
        expect(entry).toContain("Space Select Before · Esc Cancel");
        expect(entry).not.toMatch(
          /New between|current logical working copy|After \(1\)|Before \(0\)|Choose Before/,
        );
        await session.click("Select Before");
        await session.waitForText(/Choose another revision/);
        expect(await session.text()).not.toContain("[Before]");
        await session.click("B destination");
        expect(await session.text()).not.toContain("[Before]");
        await session.click("Select Before");
        await session.waitForText(/\[Before\]/);
        expect(await session.text()).toContain("[After]");
        expect(await session.text()).toContain("[Before]");
        session.resize({ cols: 24, rows: 10 });
        await session.waitForText(/Enlarge terminal/);
        await session.press("enter");
        expect(await session.text()).not.toMatch(/Confirm create|Enter Create/);
        session.resize({ cols: 80, rows: 24 });
        await session.waitForText(/\[Before\]/);
        await session.waitForText(/Enter Create/, { timeout: 20000 });
        expect(await session.text()).not.toMatch(
          /current logical working copy|existing revisions? will be rewritten/,
        );
        const operationBeforeCreate = f.jj(
          "--ignore-working-copy",
          "op",
          "log",
          "--no-graph",
          "-n",
          "1",
          "-T",
          "id",
        );
        await session.click("Create");
        const createdId = await waitForCreatedRevisionTest(
          session,
          f,
          operationBeforeCreate,
          f.destination[1] + "-",
        );
        const completed = await session.text();
        expect(completed).toContain(createdId);
        expect(completed).not.toMatch(/Create revision at|Esc Dismiss|Esc Close/);
        expect(completed).not.toMatch(
          /Created revision|Kept your current|existing revisions rewritten|\(no description\)\./,
        );
        expect(f.jj("log", "--no-graph", "-r", "@", "-T", "change_id").trim()).toBe(working);
        expect(
          f
            .jj(
              "log",
              "--no-graph",
              "-r",
              f.destination[1] + "-",
              "-T",
              'parents.map(|p|p.change_id()).join(",")',
            )
            .trim(),
        ).toContain(f.source[1]);
      } finally {
        await session.close();
      }
    },
    60000,
  );
  jjTest(
    "Alt+N and same-burst Space toggles never create from removed targets",
    async () => {
      const f = createOperationPtyTestRepo();
      const session = await launchOperationPtyTest(f, 80);
      try {
        await session.click("A source");
        session.writeRaw("\x1bn");
        await session.waitForText(/Space Select Before/);
        expect(await session.text()).toContain("Space Select Before");
        expect(await session.text()).not.toContain("Enter Create");
        await session.click("B destination");
        const before = f.jj(
          "--ignore-working-copy",
          "op",
          "log",
          "--no-graph",
          "-n",
          "1",
          "-T",
          "id",
        );
        session.writeRaw("  \r");
        // The burst ends on the screen it began on. So wait for a later key's answer, which only
        // comes once the burst has been read, and never while a creation runs.
        await session.click("A source");
        session.writeRaw(" ");
        await session.waitForText(/Choose another revision\./);
        expect(await session.text()).not.toContain("[Before]");
        expect(await session.text()).not.toMatch(
          /Enter Create|Created revision|Create revision at|Confirm create/,
        );
        expect(
          f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id"),
        ).toBe(before);
        await session.press("escape");
        expect(await session.text()).not.toContain("Select Before");
      } finally {
        await session.close();
      }
    },
    60000,
  );
});

jjTest(
  "New between binds Space before later navigation in one terminal input burst",
  async () => {
    const f = createOperationPtyTestRepo();
    const session = await launchOperationPtyTest(f, 80);
    try {
      await session.click("A source");
      session.writeRaw("\x1bn");
      await session.waitForText(/Space Select Before/);
      await session.click("B destination");
      const before = f.jj(
        "--ignore-working-copy",
        "op",
        "log",
        "--no-graph",
        "-n",
        "1",
        "-T",
        "id",
      );
      session.writeRaw(" \x1b[H ");
      await session.waitForText(/Space Remove Before/);
      expect((await session.text()).match(/\[Before\]/g)).toHaveLength(2);
      expect(await session.text()).toContain("[After]");
      expect(f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id")).toBe(
        before,
      );
      await session.press("escape");
    } finally {
      await session.close();
    }
  },
  60000,
);

jjTest(
  "typed n belongs to search and revset editors; Navigate keeps Next match",
  async () => {
    const f = createOperationPtyTestRepo();
    const session = await launchOperationPtyTest(f, 120);
    const operation = () =>
      f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id");
    try {
      const before = operation();
      await session.press("/");
      await session.waitForText(/search commits/);
      await session.type("n");
      expect(await session.text()).toContain("/ n");
      await session.press("enter");
      await session.click("Navigate", { first: true });
      await session.click("Next match");
      expect(operation()).toBe(before);
      session.writeRaw("L");
      await session.waitForText(/Edit revset/);
      await session.type("n");
      expect(await session.text()).toContain("Edit revset");
      expect(operation()).toBe(before);
      await session.press("escape");
      expect(await session.text()).not.toMatch(
        /Created revision|Create revision at|New between|Creating revision/,
      );
    } finally {
      await session.close();
    }
  },
  60000,
);

jjTest(
  "plural Squash captures provider order, excludes selected Into and preserves its selection",
  async () => {
    const f = createOperationPtyTestRepo(0, true);
    const base = `parents(commit_id(${f.source[0]}))`;
    f.jj("new", "-r", base, "-m", "C plural source");
    writeFileSync(join(f.cwd, "c.ts"), "export const third = true;\n");
    f.jj("status");
    const sourceC = f
      .jj(
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        "@",
        "-T",
        'commit_id ++ " " ++ change_id',
      )
      .trim()
      .split(" ");
    f.jj("new", "-r", base, "-m", "W plural current");
    const shimDir = join(f.cwd, "..", "plural-shim");
    mkdirSync(shimDir);
    const dispatches = join(shimDir, "dispatches.jsonl");
    const shim = join(shimDir, "jj");
    const realJj = Bun.which("jj")!;
    writeFileSync(
      shim,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("squash") && !args.includes("--no-integrate-operation")) appendFileSync(${JSON.stringify(dispatches)}, JSON.stringify(args) + "\\n");
const child = Bun.spawn([${JSON.stringify(realJj)}, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);
`,
    );
    chmodSync(shim, 0o755);
    const recordedFixture = {
      ...f,
      env: { ...f.env, PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}` },
    };
    const session = await launchOperationPtyTest(recordedFixture);
    try {
      // Mark oldest-first to challenge capture's independent provider traversal order.
      for (const [index, subject] of ["A source", "B destination", "C plural source"].entries()) {
        await session.click(subject);
        await session.press("m");
        await session.waitForText(new RegExp(`${index + 1} selected`));
      }
      session.writeRaw("S");
      await session.waitForText(/ From /);
      await session.click("B destination");
      const ready = await session.waitForText(/2 revisions will be squashed\./, {
        timeout: 15_000,
      });
      expect(ready).toContain("Enter Squash");
      expect(ready).toMatch(/Into +B destination/);
      expect(ready).not.toContain("Continue");
      expect(ready).not.toContain("Details");
      await session.press("enter");
      await session.waitForText(/HK27_EDITOR_READY/);
      await session.press("enter");
      const result = await session.waitForText(/2 revisions were squashed\./, { timeout: 20_000 });
      expect(result).toContain("Esc Dismiss");
      const selected = await session.waitForText(/1 selected/);
      expect(selected).toMatch(/Selected +PTY chosen description/);
      const commands: string[][] = readFileSync(dispatches, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(commands).toHaveLength(1);
      const args = commands[0]!;
      expect(args.filter((arg) => arg === "--into")).toHaveLength(1);
      expect(args.flatMap((arg, index) => (arg === "--from" ? [args[index + 1]] : []))).toEqual([
        `change_id(${sourceC[1]})`,
        `change_id(${f.source[1]})`,
      ]);
      expect(args.some((arg) => /--message|--editor/.test(arg))).toBe(false);
      expect(
        f
          .jj(
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            `change_id(${f.source[1]}) | change_id(${sourceC[1]})`,
            "-T",
            "commit_id",
          )
          .trim(),
      ).toBe("");
      expect(
        f.jj(
          "--ignore-working-copy",
          "file",
          "show",
          "-r",
          `change_id(${f.destination[1]})`,
          "c.ts",
        ),
      ).toContain("third = true");
    } finally {
      session.close();
    }
  },
  60_000,
);

jjTest(
  "25-source Squash keeps a quiet preview, exact scope and reachable actions at28",
  async () => {
    const f = createOperationPtyTestRepo(0, true);
    const base = `parents(commit_id(${f.source[0]}))`;
    for (let index = 1; index <= 25; index++) {
      f.jj("new", "-r", base, "-m", `Unselected gap ${index}`);
      writeFileSync(join(f.cwd, `gap-${index}.ts`), `export const gap${index} = true;\n`);
      f.jj("new", "-r", base, "-m", `Stress source ${index} 日本語 Δ`);
      writeFileSync(join(f.cwd, `source-${index}.ts`), `export const value${index} = true;\n`);
      f.jj("bookmark", "create", `topic-${index}-${"long".repeat(18)}`);
    }
    f.jj("new", "-r", base, "-m", "B stress destination");
    writeFileSync(join(f.cwd, "destination-stress.ts"), "export const destination = true;\n");
    f.jj("status");
    const [destinationId, destinationChange] = f
      .jj(
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        "@",
        "-T",
        'commit_id ++ " " ++ change_id',
      )
      .trim()
      .split(" ");
    f.jj("new", "-r", base, "-m", "W stress current");
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--all", "--color", "never", "--no-extensions"],
      cwd: f.cwd,
      env: f.env,
      cols: 80,
      rows: 24,
    });
    try {
      await session.waitForText(/B stress destination/);
      await session.press("home");
      await session.press("down");
      await session.press("down");
      for (let index = 0; index < 25; index++) {
        await session.press("m");
        await session.waitForText(new RegExp(`${index + 1} selected`));
        if (index < 24) {
          await session.press("down");
          await session.press("down");
        }
      }
      session.writeRaw("S");
      await session.waitForText(/ From /);
      await session.press("home");
      await session.press("down");
      await session.waitForText(/25 revisions will be squashed\./, { timeout: 20_000 });
      session.resize({ cols: 28, rows: 14 });
      const frame = await session.waitForText(/25 revisions will be\s+squashed\./);
      expect(frame).toContain("Enter Squash");
      expect(frame).toContain("Esc Cancel");
      const into = frame.split("\n").find((line) => line.includes(" Into "));
      expect(into, frame).toContain(destinationChange!.slice(0, 8));
      expect(frame).not.toContain("moves to the source's parent.");
      expect(frame).not.toContain("JJ leaves the source's bookmarks");
      expect(frame).not.toContain("PgUp/PgDn");
      await session.press("enter");
      await session.waitForText(/HK27_EDITOR_READY/, { timeout: 15_000 });
      await session.press("enter");
      const completed = await session.waitForText(/Esc Dismiss/, { timeout: 20_000 });
      expect(completed).toMatch(/25 revisions were\s+squashed\./);
      expect(completed).not.toContain("JJ leaves the source's bookmarks");
      await session.press("escape");
      await session.waitForText(/No explicit selection/);
      const files = f
        .jj("--ignore-working-copy", "file", "list", "-r", `change_id(${destinationChange})`)
        .trim()
        .split("\n");
      expect(files.filter((file) => file.startsWith("source-"))).toHaveLength(25);
      expect(files.some((file) => file.startsWith("gap-"))).toBe(false);
      expect(files).not.toContain("a.ts");
      // Explicit full-ID revsets can make a hidden commit resolvable; inspect the visible list instead.
      const visible = f
        .jj("--ignore-working-copy", "log", "--no-graph", "-r", "all()", "-T", 'commit_id ++ "\n"')
        .trim()
        .split("\n");
      expect(visible).not.toContain(destinationId);
    } finally {
      session.close();
    }
  },
  120_000,
);

for (const { cols, rows, native } of [
  { cols: 42, rows: 28, native: true },
  { cols: 80, rows: 18, native: false },
  { cols: 120, rows: 28, native: true },
])
  jjTest(`jjui Rebase presentation retains exact roles and Find at ${cols}x${rows}`, async () => {
    const f = createOperationPtyTestRepo();
    const session = await launchOperationPtyTest(f, cols, rows);
    const operation = () =>
      f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id");
    const before = operation();
    try {
      if (native) {
        await session.press("f10");
        await session.click("View");
        await session.click("Graph view (jj style)");
        await harness.waitForSnapshot(
          session,
          (text) => !text.includes("Commits on") && text.includes("A source"),
        );
      }
      await beginOperationPtyTest(session, "rebase");
      let text = await session.waitForText(/✓/);
      expect(text).toContain("Rebase · 1 revision");
      await session.click("B destination");
      text = await session.waitForText(/Enter Rebase/);
      const sourceRows = text.split("\n");
      const sourceTitle = sourceRows.findIndex((line) => line.includes("A source"));
      expect(sourceTitle, text).toBeGreaterThanOrEqual(native ? 1 : 0);
      const sourceLine = sourceRows[sourceTitle - (native ? 1 : 0)]!;
      expect(sourceLine).toContain(f.source[1].slice(0, 8));
      // Every view opens the source's first line with `<< move >>`.
      expect(sourceLine, text).toMatch(
        native
          ? /^[\s✓│○●◆@├─╮╯╰|~]*<< move >> [a-z]{8} ⧉/u
          : /^[\s✓│○●◆@├─╮╯╰|~]*<< move >> A source/u,
      );
      expect(
        sourceRows.filter((line) => line.includes(f.source[1].slice(0, 8)) && line.includes("✓")),
      ).toHaveLength(1);
      let lines = text.split("\n");
      expect(lines.findIndex((line) => line.includes("<< onto >>"))).toBeLessThan(
        lines.findIndex((line) => line.includes("B destination")),
      );
      const historyBeforeFind = lines
        .slice(
          0,
          lines.findIndex((line) => line.includes("o [Onto]")),
        )
        .join("\n")
        .trimEnd();
      session.writeRaw("F");
      text = await session.waitForText(/Find rebase destination/);
      expect(text).toContain("Bookmark, tag or revision ID:");
      expect(text.split("\n").slice(0, historyBeforeFind.split("\n").length).join("\n")).toBe(
        historyBeforeFind,
      );
      await session.press("escape");
      await session.waitForText(/o \[Onto\]/);
      session.writeRaw("B");
      // `Enter Rebase` is on screen before the key too, so wait for the new placement itself.
      text = await harness.waitForSnapshot(
        session,
        (text) => text.includes("<< before >>") && text.includes("Enter Rebase"),
        20_000,
      );
      lines = text.split("\n");
      expect(lines.findIndex((line) => line.includes("<< before >>"))).toBeGreaterThan(
        lines.findIndex((line) => line.includes("B destination")),
      );
      expect(text).toContain("B [Before]");
      expect(text).not.toContain("Confirm rebase");
      expect(text).not.toContain("Details");
      expect(text).toContain("<< before >>");
      expect(operation()).toBe(before);
      await session.press("escape");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("A source") && !text.includes("Rebase · 1 revision"),
      );
    } finally {
      session.close();
    }
  });

jjTest("tiny Rebase keeps visible mouse Cancel and refuses hidden Rebase", async () => {
  const f = createOperationPtyTestRepo();
  const session = await launchOperationPtyTest(f);
  const operation = () =>
    f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id");
  try {
    await beginOperationPtyTest(session, "rebase");
    await session.click("B destination");
    await session.waitForText(/Enter Rebase/);
    const before = operation();
    session.resize({ cols: 24, rows: 8 });
    let text = await session.waitForText(/Esc Cancel/);
    expect(text).toContain("Resize to continue.");
    expect(text).not.toContain("Enter Rebase");
    await session.press("enter");
    expect(operation()).toBe(before);
    await session.click("Cancel");
    await harness.waitForSnapshot(
      session,
      (text) => !text.includes("Rebase · 1 revision") && !text.includes("Resize to continue."),
    );
    expect(operation()).toBe(before);
  } finally {
    session.close();
  }
});

jjTest("inline Rebase ⧉ copies the full change ID without moving the destination", async () => {
  const f = createOperationPtyTestRepo();
  const session = await launchOperationPtyTest(f, 120, 28);
  try {
    await beginOperationPtyTest(session, "rebase");
    await session.click("B destination");
    let text = await session.waitForText(/Enter Rebase/);
    const captionLine = (frame: string) =>
      frame.split("\n").find((line) => line.includes("rebase revisions"));
    const caption = captionLine(text);
    expect(caption, text).toContain(`onto ${f.destination[1].slice(0, 8)}`);
    const lines = text.replace(/^\n/, "").split("\n");
    const y = lines.findIndex((line) => line.includes("A source"));
    const x = lines[y]!.indexOf("⧉");
    expect(x).toBeGreaterThan(0);
    await session.clickAt(x, y);
    const copied = `Rebase · 1 revision · Copied ${f.source[1].slice(0, 8)}`;
    await harness.waitForSnapshot(session, (frame) => frame.includes(copied));
    // Re-read a settled frame before checking that nothing else changed.
    await session.waitIdle();
    text = await session.text();
    expect(text).toContain(copied);
    expect(captionLine(text)).toBe(caption);
    expect(text).toContain("Enter Rebase");
    expect(text).not.toContain("Confirm rebase");
    expect(text).not.toContain("This is the source");
    expect(text.split("\n").find((line) => line.includes("A source"))).toContain(
      f.source[1].slice(0, 8),
    );
    // A `⧉` click copies the full change ID the notice names.
    expect(session.getRawOutput()).toContain(Buffer.from(f.source[1]).toString("base64"));
    expect(session.getRawOutput()).not.toContain(Buffer.from(f.source[0]).toString("base64"));
    await session.press("escape");
  } finally {
    session.close();
  }
});

/** Operation labels that sit at the start of a row's first line in every view. */
const HISTORY_ROW_LABEL =
  /(?:<< move >>|Selected|From|Into|Abandon|\[[^\]\s]+\])(?: (?:<< move >>|Selected|From|Into|Abandon|\[[^\]\s]+\]))* /gu;

/** A label opening a first line once the gutter and graph glyphs are stripped. */
const HISTORY_ROW_LABEL_START = new RegExp(`^${HISTORY_ROW_LABEL.source}`, "u");

/** Graph glyphs and spaces that stand between the gutter and a row's first words. */
const HISTORY_GRAPH_PREFIX = /^[\s│├┤╭╮╯╰─┬┴┼○◆●@~*|]*/u;

/**
 * Compare rows by their text lines: marks, the label opening line 1, and the clock-dependent age
 * are not layout. A label anywhere else stays in the line, so it fails the comparison.
 */
function normalizeHistoryRowLine(line: string, first: boolean) {
  const rest = line.slice(3);
  const prefix = rest.match(HISTORY_GRAPH_PREFIX)![0];
  return (first ? prefix + rest.slice(prefix.length).replace(HISTORY_ROW_LABEL_START, "") : rest)
    .replace(/\b(?:just now|\d+ (?:seconds?|minutes?|hours?) ago)\b/gu, "AGE")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Read each named revision's row as the lines under its ID: title, then metadata in timeline and
 * Hunk graph; metadata, then description in the JJ view.
 */
function readHistoryRows(
  text: string,
  view: string,
  ids: Record<string, string>,
  tall: readonly string[] = [],
) {
  const lines = text.replace(/^\n/u, "").split("\n");
  const rows: Record<string, { y: number; lines: string[]; text: string[]; labelled: boolean }> =
    {};
  for (const [name, id] of Object.entries(ids)) {
    // The copy icon tells the row's first line from a caption row that names the same ID.
    const y = lines.findIndex((line) => line.includes(id) && line.includes("⧉"));
    if (y < 0) continue;
    // The row that carries workspace names has a third line in every view.
    const height = tall.includes(name) ? 3 : 2;
    const own = lines
      .slice(y, y + height)
      .map((line, index) => normalizeHistoryRowLine(line, index === 0));
    rows[name] = {
      y,
      lines: own,
      // Graph glyphs follow the topology, which Rebase, Squash and Create change: the fields are
      // what a row keeps.
      text: own.map((line) => line.replace(/^[\s│├┤╭╮╯╰─┬┴┼○◆●@~*|]+/u, "")),
      labelled: HISTORY_ROW_LABEL_START.test(
        lines[y]!.slice(3).replace(/^[\s│├┤╭╮╯╰─┬┴┼○◆●@~*|]+/u, ""),
      ),
    };
  }
  return rows;
}

type HoldsView = "timeline" | "graph" | "jj";
type HoldsRows = ReturnType<typeof readHistoryRows>;

/**
 * Launch the production CLI in one history view with the shared four-revision fixture and return
 * the helpers every "history view holds" case uses to compare rows against ordinary history.
 */
async function startHoldsTest(
  view: HoldsView,
  options: { immutableSource?: boolean; color?: boolean } = {},
) {
  const f = createOperationPtyTestRepo(0, true, true);
  if (options.immutableSource)
    writeFileSync(
      f.env.JJ_CONFIG,
      readFileSync(f.env.JJ_CONFIG, "utf8").replace("none()", f.source[0]),
    );
  const configHome = harness.createIsolatedConfigHome();
  mkdirSync(join(configHome, "hunk"), { recursive: true });
  writeFileSync(
    join(configHome, "hunk", "config.toml"),
    `history_view = "${view}"\nprompt_save_view_preferences = false\n`,
  );
  const change = (revset: string) =>
    f
      .jj("--ignore-working-copy", "log", "--no-graph", "-r", revset, "-T", "change_id")
      .trim()
      .slice(0, 8);
  const ids = {
    source: f.source[1].slice(0, 8),
    destination: f.destination[1].slice(0, 8),
    current: change("@"),
    base: change('description(glob:"C base*")'),
  };
  /** Each row's description as the screen shows it; Describe changes the source's. */
  const subjects: Record<keyof typeof ids, string> = {
    source: "A source",
    destination: "B destination",
    current: "W current",
    base: "C base",
  };
  const session = await harness.launchHunk({
    args: [
      "log",
      "--vcs",
      "jj",
      "--all",
      ...(options.color ? ["--color", "always", "--theme", "nord"] : ["--color", "never"]),
      "--no-extensions",
    ],
    cwd: f.cwd,
    env: { ...f.env, XDG_CONFIG_HOME: configHome },
    cols: 120,
    rows: 40,
  });
  const quiet = (text: string) =>
    !/Enter (?:Rebase|Squash|Abandon|Save|Undo|Redo)|Esc (?:Cancel|Dismiss|Close)|Space (?:Select|Remove)|Scope:|will be/u.test(
      text,
    );
  const settle = () => harness.waitForSnapshot(session, quiet, 15_000);

  /** The screen each snapshot was read from, so a guard can look at the frame it compares. */
  const screens = new WeakMap<object, string[]>();
  const read = async () => {
    const text = await session.text();
    const rows = readHistoryRows(text, view, ids, ["current"]);
    screens.set(rows, text.replace(/^\n/u, "").split("\n"));
    return rows;
  };
  await session.waitForText(/A source/, { timeout: 15_000 });
  const ordinary = await read();
  expect(Object.keys(ordinary).sort()).toEqual(["base", "current", "destination", "source"]);
  // The fixture row really carries a long bookmark and both workspace names, on two lines. The JJ
  // view keeps the names on the ID line and moves the bookmark to the third; the other views keep
  // the bookmark on the metadata line and move the names.
  const current = ordinary.current!.lines;
  const [bookmarkLine, namesLine] = view === "jj" ? [2, 0] : [1, 2];
  expect(current[bookmarkLine], `${view}: the bookmark row`).toContain(WORKSPACE_ROW_BOOKMARK);
  expect(current[namesLine], `${view}: the workspace names`).toContain("@default, @peer");

  /**
   * Rows keep their text lines. They move only for operation chrome: a caption row adds one line
   * between the row above the destination and the destination, and a whole-entry scroll can hide
   * the top entries (hk-47's rule that keeps focus above the dock). Neither changes a row's own
   * layout, so the gap between visible neighbors grows only by a caption.
   *
   * `textOnly` compares the fields without graph glyphs (Rebase, Squash and Create reshape the
   * graph), `replace` names a description that Describe changed, and `unlabeled` requires that no
   * row still carries an operation label (the comparison itself strips labels).
   */
  const compare = (
    state: string,
    now: HoldsRows,
    against: HoldsRows,
    compareOptions: {
      /** The row a caption sits above: it and the rows below it move down one line, no others. */
      caption?: keyof typeof ids;
      mutated?: boolean;
      textOnly?: boolean;
      unlabeled?: boolean;
      /** Rows that may be gone (an abandoned one); any other missing row fails, scrolled or not. */
      allowMissing?: readonly (keyof typeof ids)[];
      /** Exactly this many whole rows are scrolled off the top by the open dock (none by default). */
      scrolled?: number;
      replace?: Partial<Record<keyof typeof ids, readonly [string, string]>>;
    } = {},
  ) => {
    const key = compareOptions.textOnly ? "text" : "lines";
    const order = Object.keys(against).sort((a, b) => against[a]!.y - against[b]!.y);
    const names = order.filter((name) => name in now);
    expect(names.length, state).toBeGreaterThan(0);
    for (const name of names) {
      let expected = against[name]![key];
      const replacement = compareOptions.replace?.[name as keyof typeof ids];
      if (replacement) {
        expect(
          expected.filter((line) => line.includes(replacement[0])),
          `${state}: ${name} has its description on one line`,
        ).toHaveLength(1);
        expected = expected.map((line) => line.replace(replacement[0], replacement[1]));
      }
      expect(now[name]![key], `${state}: ${name}`).toEqual(expected);
      if (compareOptions.unlabeled)
        expect(now[name]!.labelled, `${state}: ${name} label`).toBe(false);
    }
    if (compareOptions.mutated) {
      // A row can only be missing if the operation removed it, or the dock scrolled it off the
      // top (when the state says so) with nothing of it left half-drawn.
      const removed = (name: string) =>
        compareOptions.allowMissing?.includes(name as keyof typeof ids) ?? false;
      const missing = order.filter((name) => !(name in now) && !removed(name));
      const kept = order.filter((name) => !removed(name));
      expect(missing, `${state}: rows missing from the frame`).toEqual(
        kept.slice(0, compareOptions.scrolled ?? 0),
      );
      const screen = screens.get(now);
      if (screen && names.length)
        for (const name of missing)
          for (const line of screen.slice(0, now[names[0]!]!.y))
            expect(line, `${state}: ${name} lost its ID line`).not.toContain(
              subjects[name as keyof typeof subjects],
            );
      return;
    }
    // Only the whole entries the state names scroll off the top, and no others.
    expect(names, `${state}: rows missing from the frame`).toEqual(
      order.slice(compareOptions.scrolled ?? 0),
    );
    // A row that left the list must be scrolled out, not left half-drawn without its ID line: its
    // description may not show above the first row that still has its ID and `⧉`, in this frame.
    const screen = screens.get(now);
    if (screen)
      for (const name of order.filter((entry) => !(entry in now)))
        for (const line of screen.slice(0, now[names[0]!]!.y))
          expect(line, `${state}: ${name} lost its ID line`).not.toContain(
            subjects[name as keyof typeof subjects],
          );
    // Every row stays on its own screen line. Only a caption row, which pushes its destination row
    // and the rows below it down by one line, moves any; a scroll the state names moves them all.
    if (!compareOptions.scrolled) {
      // The top row sits above every caption in these fixtures, so it never moves.
      expect(
        now[names[0]!]!.y - against[names[0]!]!.y,
        `${state}: the top row moved from its screen line`,
      ).toBe(0);
      let below = false;
      for (const name of names) {
        below = below || name === compareOptions.caption;
        expect(
          now[name]!.y - against[name]!.y,
          `${state}: ${name} moved from its screen line`,
        ).toBe(below ? 1 : 0);
      }
    }
  };
  const holds = async (
    state: string,
    holdsOptions: Parameters<typeof compare>[3] & { against?: HoldsRows } = {},
  ) => compare(state, await read(), holdsOptions.against ?? ordinary, holdsOptions);
  /** A check after an operation ended: the rows are ordinary again, with no label left behind. */
  const holdsAfter = async (state: string, afterOptions: Parameters<typeof holds>[1] = {}) =>
    holds(state, { unlabeled: true, ...afterOptions });
  const select = async (subject: string) => {
    await session.click(subject);
    await harness.waitForSnapshot(session, quiet, 15_000);
  };
  /** The label opens the row's first line: before the change ID in the JJ view, before the subject elsewhere. */
  const expectLabelFirst = async (label: string, name: keyof typeof ids) => {
    const text = (await session.text()).replace(/^\n/u, "");
    const needle = view === "jj" ? `${label} ${ids[name]} ⧉` : `${label} ${subjects[name]}`;
    const line = text.split("\n").find((entry) => entry.includes(needle));
    expect(line, `${view}: ${label} opens ${name}'s first line\n${text}`).toBeDefined();
    // Only the gutter and graph may stand before the label.
    expect(line!.slice(0, line!.indexOf(label)), `${view}: ${label}`).not.toMatch(/[\p{L}\p{N}]/u);
  };
  return {
    f,
    session,
    ids,
    subjects,
    ordinary,
    read,
    settle,
    quiet,
    compare,
    holds,
    holdsAfter,
    select,
    expectLabelFirst,
  };
}

describe("history view holds its rows through operations", () => {
  for (const view of ["timeline", "graph", "jj"] as const)
    jjTest(
      `history view holds its row layout through every operation in ${view}`,
      async () => {
        const t = await startHoldsTest(view);
        const { session, settle, holds, holdsAfter, select, expectLabelFirst } = t;
        try {
          // Rebase: destination with its caption row, then Esc.
          await select("A source");
          session.writeRaw("R");
          await session.waitForText(
            /This is the source\. Pick another revision as the destination\./,
            { timeout: 10_000 },
          );
          await holds("Rebase destination (on source)", { caption: "source" });
          await session.click("B destination");
          await session.waitForText(/Enter Rebase/, { timeout: 15_000 });
          await holds("Rebase destination", { caption: "destination" });
          await expectLabelFirst("<< move >>", "source");
          await session.press("escape");
          await settle();
          await holdsAfter("after Rebase Esc", {});

          // Squash: sources, destination, then Esc.
          await select("A source");
          session.writeRaw("S");
          await session.waitForText(/ From /, { timeout: 10_000 });
          await holds("Squash sources");
          await session.press("enter");
          await session.waitForText(/ From /);
          await session.click("B destination");
          await session.waitForText(/Enter Squash/, { timeout: 15_000 });
          await holds("Squash destination");
          await expectLabelFirst("From", "source");
          await expectLabelFirst("Into", "destination");
          await session.press("escape");
          await settle();
          await holdsAfter("after Squash Esc", {});

          // Abandon preview, creation between and the inline summary editor, each cancelled.
          await select("A source");
          session.writeRaw("a");
          await session.waitForText(/Abandon \w{8} .+\?/, { timeout: 15_000 });
          await holds("Abandon preview");
          await expectLabelFirst("Abandon", "source");
          await session.press("escape");
          await settle();
          await holdsAfter("after Abandon Esc", {});

          await select("A source");
          session.writeRaw("\x1bn");
          await session.waitForText(/Space Select Before/, { timeout: 10_000 });
          await holds("Create between");
          await expectLabelFirst("[After]", "source");
          await session.click("B destination");
          await session.click("Select Before");
          await session.waitForText(/Enter Create/, { timeout: 20_000 });
          await holds("Create between with Before chosen");
          await expectLabelFirst("[After]", "source");
          await expectLabelFirst("[Before]", "destination");
          await session.press("escape");
          await settle();
          await holdsAfter("after Create Esc", {});

          if (describeOffered) {
            await select("A source");
            await session.press("i");
            await session.waitForText("Enter Save", { timeout: 20_000 });
            await holds("Describe inline");
            await session.press("escape");
            await settle();
            await holdsAfter("after Describe inline Esc", {});
          }

          // A persistent mark labels its row `Selected` at the start of the first line.
          await select("A source");
          await session.press("m");
          await session.waitForText(/1 selected/, { timeout: 10_000 });
          await expectLabelFirst("Selected", "source");
          await holds("Selected mark");
          session.writeRaw("M");
          await harness.waitForSnapshot(session, (text) => !text.includes("Selected"), 10_000);
          await holdsAfter("after clearing the mark", {});

          // Describe in the editor, aborted from the editor, leaves the view as it was.
          if (describeOffered) {
            await select("A source");
            session.writeRaw("D");
            await session.waitForText(/HK27_EDITOR_READY/, { timeout: 15_000 });
            session.writeRaw("x");
            await session.waitForText(/Editor failed\. Description unchanged\.[\s\S]*Esc Close/, {
              timeout: 15_000,
            });
            await holds("Describe editor failed result", { unlabeled: true });
            await session.press("escape");
            await settle();
            await holdsAfter("after aborted editor Describe", {});
          }

          // Abandon for real, then Undo and Redo: every row still present keeps its lines.
          await select("A source");
          session.writeRaw("a");
          await session.waitForText(/Abandon \w{8} .+\?/, { timeout: 15_000 });
          await session.press("enter");
          await session.waitForText(/1 revision was abandoned\./, { timeout: 20_000 });
          await holds("Abandon result", {
            mutated: true,
            allowMissing: ["source"],
          });
          await session.press("escape");
          await settle();
          await holdsAfter("after Abandon", {
            mutated: true,
            allowMissing: ["source"],
          });
          // Undo and Redo ask in the footer, and Enter runs them.
          for (const [key, name, gone] of [
            ["u", "Undo", false],
            ["r", "Redo", true],
          ] as const) {
            session.writeRaw(key);
            await session.waitForText(`Enter ${name}`, { timeout: 20_000 });
            await holds(`${name} question`, {
              mutated: true,
              allowMissing: gone ? [] : ["source"],
            });
            await session.press("enter");
            await harness.waitForSnapshot(
              session,
              (text) => !text.includes(`Enter ${name}`) && text.includes("A source") !== gone,
              20_000,
            );
            await settle();
            await holdsAfter(`after ${name}`, {
              mutated: true,
              allowMissing: gone ? ["source"] : [],
            });
          }
        } finally {
          session.close();
        }
      },
      180_000,
    );

  for (const view of ["timeline", "graph", "jj"] as const)
    describeTest(
      `history view holds its row layout in the result of applied operations in ${view}`,
      async () => {
        const t = await startHoldsTest(view);
        const { f, session, subjects, settle, read, compare, select } = t;
        try {
          const saveSummary = () => saveSummaryUntilClosed(session);
          /** Dismiss a result notice if one shows; a quiet return has nothing to dismiss. */
          const dismiss = async () => {
            if (/Esc (?:Dismiss|Close)/u.test(await session.text())) await session.press("escape");
            await settle();
          };
          const savedSummary = (text: string) =>
            text.includes(subjects.source) && !text.includes("Edit summary");
          const operationId = () =>
            f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id");
          /** A frame used as a baseline must not still carry a label on any row. */
          const expectUnlabeled = (state: string, frame: Awaited<ReturnType<typeof read>>) => {
            for (const [name, row] of Object.entries(frame))
              expect(row.labelled, `${state}: ${name} still carries a label`).toBe(false);
          };

          // Describe inline, saved: only the described row's description changes, in the result
          // notice and after it is dismissed, and no label stays behind.
          let before = await read();
          await select(subjects.source);
          await session.press("i");
          await session.waitForText("Enter Save", { timeout: 20_000 });
          await session.type(" edited");
          await session.waitForText("A source edited");
          await saveSummary();
          subjects.source = "A source edited";
          await session.waitForText(/Summary saved\./, { timeout: 30_000 });
          // Describe reorders the rows by time, which reshapes the graph, so fields are compared.
          const described = {
            mutated: true,
            textOnly: true,
            unlabeled: true,
            replace: { source: ["A source", "A source edited"] },
          } as const;
          compare("Describe inline saved result", await read(), before, described);
          await dismiss();
          compare("Describe inline saved after", await read(), before, described);

          // Describe in the editor, saved with a new description: a clean return is quiet.
          before = await read();
          await select(subjects.source);
          session.writeRaw("D");
          await session.waitForText(/HK27_EDITOR_READY/, { timeout: 15_000 });
          session.writeRaw("y");
          subjects.source = "PTY chosen description";
          await harness.waitForSnapshot(session, savedSummary, 30_000);
          const editorDescribed = {
            ...described,
            replace: { source: ["A source edited", "PTY chosen description"] },
          } as const;
          compare("after the editor Describe returns", await read(), before, editorDescribed);
          await dismiss();
          compare(
            "after the editor Describe returns and Esc",
            await read(),
            before,
            editorDescribed,
          );

          // Create between A source (After) and B destination (Before); the new revision is an
          // extra row, so the four named rows are compared by their fields, graph aside.
          before = await read();
          await select(subjects.source);
          const beforeCreate = operationId();
          session.writeRaw("\x1bn");
          await session.waitForText(/Space Select Before/, { timeout: 10_000 });
          await session.click(subjects.destination);
          await session.click("Select Before");
          await session.waitForText(/Enter Create/, { timeout: 20_000 });
          await session.press("enter");
          const createdId = await waitForCreatedRevisionTest(
            session,
            f,
            beforeCreate,
            `${f.destination[1]}-`,
          );
          await harness.waitForSnapshot(session, (text) => text.includes(createdId), 30_000);
          const created = { mutated: true, textOnly: true, unlabeled: true } as const;
          compare("after Create returns", await read(), before, created);
          await dismiss();
          compare("after Create returns and Esc", await read(), before, created);

          // Direct Create (`n`) on top of the highlighted row is quiet: the new revision is one
          // more row, and no row changes its fields or loses a label.
          before = await read();
          await select(subjects.source);
          const beforeDirect = operationId();
          session.writeRaw("n");
          const directId = await waitForCreatedRevisionTest(session, f, beforeDirect, "@");
          await harness.waitForSnapshot(session, (text) => text.includes(directId), 30_000);
          // The working copy `@` moves to the new revision, so the row that had it is left out.
          const { current: _movedWorkingCopy, ...stillThere } = before;
          compare("after direct Create returns", await read(), stillThere, created);
          await dismiss();
          compare("after direct Create returns and Esc", await read(), stillThere, created);

          // Rebase applied: the result state projects every row with no sources. The revisions are
          // the same before and after the result is dismissed, so the rows match line for line, and
          // the rows the Rebase didn't touch are exactly what they were before it.
          before = await read();
          expectUnlabeled("before Rebase", before);
          await select(subjects.source);
          session.writeRaw("R");
          await session.waitForText(/o \[Onto\]/, { timeout: 10_000 });
          await session.click(subjects.destination);
          await session.waitForText(/Enter Rebase/, { timeout: 15_000 });
          await session.press("enter");
          await session.waitForText(/Rebase · Result/, { timeout: 30_000 });
          const rebased = await read();
          await dismiss();
          const afterRebase = await read();
          const unlabeled = { unlabeled: true } as const;
          compare("Rebase applied result", rebased, afterRebase, unlabeled);
          compare("after Rebase returns and Esc", afterRebase, rebased, unlabeled);
          for (const [state, frame] of [
            ["Rebase applied result", rebased],
            ["after Rebase returns and Esc", afterRebase],
          ] as const) {
            // The rows the Rebase left alone are exactly what they were before it ...
            compare(
              state,
              frame,
              { current: before.current!, base: before.base! },
              {
                mutated: true,
                unlabeled: true,
              },
            );
            // ... and the moved source and its destination keep their fields on their own lines
            // (the graph glyphs around them change with the topology).
            compare(
              state,
              frame,
              { source: before.source!, destination: before.destination! },
              { mutated: true, textOnly: true, unlabeled: true },
            );
          }

          // Squash applied through the test editor: the uninvolved rows come back exactly as they
          // were before the operation, and the destination keeps its fields on their lines.
          before = await read();
          expectUnlabeled("before Squash", before);
          await select(subjects.source);
          session.writeRaw("S");
          await session.waitForText(/ From /, { timeout: 10_000 });
          await session.press("enter");
          await session.waitForText(/ From /);
          await session.click(subjects.destination);
          await session.waitForText(/Enter Squash/, { timeout: 15_000 });
          await session.press("enter");
          await session.waitForText(/HK27_EDITOR_READY/, { timeout: 15_000 });
          await session.press("enter");
          await session.waitForText(/was squashed\./, { timeout: 30_000 });
          const squashed = await read();
          await dismiss();
          const afterSquash = await read();
          const squashedDescription = f
            .jj(
              "--ignore-working-copy",
              "log",
              "--no-graph",
              "-r",
              `change_id(${f.destination[1]})`,
              "-T",
              'description.first_line() ++ "\\n"',
            )
            .trim();
          expect(squashedDescription).not.toBe("");
          for (const [state, frame] of [
            ["Squash applied result", squashed],
            ["after Squash returns and Esc", afterSquash],
          ] as const) {
            expect("source" in frame, `${state}: the squashed row is gone`).toBe(false);
            // Uninvolved rows: exactly the lines they had before.
            compare(
              state,
              frame,
              { current: before.current!, base: before.base! },
              {
                mutated: true,
                unlabeled: true,
              },
            );
            // The destination: same fields on the same lines, its description replaced.
            compare(
              state,
              frame,
              { destination: before.destination! },
              {
                mutated: true,
                textOnly: true,
                unlabeled: true,
                replace: { destination: [subjects.destination, squashedDescription] },
              },
            );
          }
        } finally {
          session.close();
        }
      },
      240_000,
    );

  for (const view of ["timeline", "graph", "jj"] as const)
    jjTest(
      `history view holds its row layout when an operation is refused as a no-op in ${view}`,
      async () => {
        const t = await startHoldsTest(view);
        const { f, session, subjects, settle, read, compare, select, ordinary } = t;
        try {
          const operation = () =>
            f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id");
          const before = operation();

          // Rebase onto the parent the revision already has: the ready step refuses, with the
          // caption on the destination and `<< move >>` on the source.
          await select(subjects.source);
          session.writeRaw("R");
          await session.waitForText(/o \[Onto\]/, { timeout: 10_000 });
          await session.click(subjects.base);
          await session.waitForText(/Nothing would change/, { timeout: 20_000 });
          expect(await session.text()).not.toContain("Enter Rebase");
          compare("Rebase no-op refusal", await read(), ordinary, { caption: "base" });
          await session.press("escape");
          await settle();
          compare("after the Rebase no-op", await read(), ordinary, {
            unlabeled: true,
          });
          expect(operation()).toBe(before);

          // Describe saved without a change returns the unchanged description, in the notice and after.
          if (describeOffered) {
            await Bun.sleep(450);
            await select(subjects.source);
            await session.press("i");
            await session.waitForText("Enter Save", { timeout: 20_000 });
            await saveSummaryUntilClosed(session);
            // The refusal itself must have been reached, not just a closed editor.
            await session.waitForText(/Summary unchanged\./, { timeout: 30_000 });
            compare("Describe saved unchanged result", await read(), ordinary, { unlabeled: true });
            await session.press("escape");
            await settle();
            compare("after Describe saved unchanged", await read(), ordinary, { unlabeled: true });
            expect(operation()).toBe(before);
          }
        } finally {
          session.close();
        }
      },
      120_000,
    );

  for (const view of ["timeline", "graph", "jj"] as const)
    jjTest(
      `history view holds its row layout when an immutable source is refused in ${view}`,
      async () => {
        const t = await startHoldsTest(view, { immutableSource: true });
        const { f, session, settle, read, compare, holdsAfter, select, ordinary } = t;
        try {
          const operation = () =>
            f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id");
          const before = operation();
          for (const [key, state] of [
            ["R", "Rebase"],
            ["a", "Abandon"],
          ] as const) {
            // Two clicks on one row within 400 ms are a double click, which opens the review.
            await Bun.sleep(450);
            await select("A source");
            session.writeRaw(key);
            await session.waitForText(/immutable/iu, { timeout: 15_000 });
            await compare(`${state} refused`, await read(), ordinary);
            expect(operation(), `${state} runs nothing`).toBe(before);
            await session.press("escape");
            await settle();
            await holdsAfter(`after ${state} refusal`);
          }
        } finally {
          session.close();
        }
      },
      120_000,
    );

  /**
   * A long comb on top of the shared fixture: trunk commits `T1..T18`, each with a leaf child `L1..L18`
   * listed just above its parent. With the highlight on a leaf at the bottom edge, its parent is the
   * next row down, so Rebase onto that parent changes nothing.
   */
  function createLongHistoryTestRepo(immutable = false) {
    const f = createOperationPtyTestRepo(0, true);
    let trunk = "@";
    for (let i = 1; i <= 18; i++) {
      f.jj("new", "-r", trunk, "-m", `T${String(i).padStart(2, "0")} chain`);
      writeFileSync(join(f.cwd, `trunk-${i}.ts`), `export const trunk${i} = ${i};\n`);
      f.jj("status");
      trunk = f
        .jj("--ignore-working-copy", "log", "--no-graph", "-r", "@", "-T", "commit_id")
        .trim();
      f.jj("new", "-r", trunk, "-m", `L${String(i).padStart(2, "0")} chain`);
      writeFileSync(join(f.cwd, `leaf-${i}.ts`), `export const leaf${i} = ${i};\n`);
      f.jj("status");
    }
    if (immutable)
      writeFileSync(
        f.env.JJ_CONFIG,
        readFileSync(f.env.JJ_CONFIG, "utf8").replace('"none()"', `'description(glob:"*chain*")'`),
      );
    return f;
  }

  /** The screen as text with the clock-dependent age normalized, so two frames compare exactly. */
  function normalizedFrame(text: string) {
    return text
      .replace(/^\n/u, "")
      .split("\n")
      .map((line) =>
        line.replace(/\b(?:just now|\d+ (?:seconds?|minutes?|hours?) ago)\b/gu, "AGE").trimEnd(),
      )
      .join("\n");
  }

  /** The change ID on the first history row the frame shows. */
  function topHistoryId(text: string) {
    return text.match(/([a-z]{8}) ⧉/u)?.[1];
  }

  describe("closing an operation restores the view it opened with", () => {
    for (const view of ["timeline", "graph", "jj"] as const) {
      /** Start the long history in one view, highlight the row at the bottom edge and return the frame. */
      const start = async (immutable = false, gate = false, rows = 24, noticeMs?: number) => {
        const f = createLongHistoryTestRepo(immutable);
        // A `jj describe` shim that waits for a release file, so a save can be held in flight.
        const release = join(f.cwd, "..", "describe-release");
        const env: Record<string, string | undefined> = { ...f.env };
        if (noticeMs) env.HUNK_TEST_HISTORY_NOTICE_MS = String(noticeMs);
        if (gate) {
          const shimDir = join(f.cwd, "..", "describe-shim");
          mkdirSync(shimDir);
          writeFileSync(
            join(shimDir, "jj"),
            `#!${process.execPath}
import { existsSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("describe") && !args.includes("--no-integrate-operation")) while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
const child = Bun.spawn([${JSON.stringify(Bun.which("jj")!)}, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);
`,
          );
          chmodSync(join(shimDir, "jj"), 0o755);
          env.PATH = `${shimDir}${delimiter}${process.env.PATH ?? ""}`;
        }
        const configHome = harness.createIsolatedConfigHome();
        mkdirSync(join(configHome, "hunk"), { recursive: true });
        writeFileSync(
          join(configHome, "hunk", "config.toml"),
          `history_view = "${view}"
prompt_save_view_preferences = false
`,
        );
        const session = await harness.launchHunk({
          args: ["log", "--vcs", "jj", "--all", "--color", "never", "--no-extensions"],
          cwd: f.cwd,
          env: { ...env, XDG_CONFIG_HOME: configHome },
          cols: 100,
          rows,
        });
        await session.waitForText(/L18 chain/, { timeout: 20_000 });
        const first = topHistoryId(await session.text());
        // Move down until the list first scrolls and the bottom row is a leaf: every further step
        // scrolls by one entry, so the highlight stays on the bottom line.
        let scrolled = false;
        for (let step = 0; step < 40; step++) {
          await session.press("down");
          await Bun.sleep(120);
          const text = await session.text();
          scrolled = scrolled || topHistoryId(text) !== first;
          const ids = text
            .split("\n")
            .flatMap((line, index, lines) =>
              /[a-z]{8} ⧉/u.test(line) ? [`${line} ${lines[index + 1] ?? ""}`] : [],
            );
          if (scrolled && /L\d\d chain/u.test(ids.at(-1) ?? "")) break;
        }
        await Bun.sleep(300);
        const settled = async () => {
          await harness.waitForSnapshot(
            session,
            (text) =>
              !/Enter (?:Rebase|Squash|Abandon|Save|Undo|Redo)|Esc (?:Cancel|Dismiss|Close)|Space (?:Select|Remove)|Scope:|will be|Edit summary|History refreshed/u.test(
                text,
              ),
            15_000,
          );
          return normalizedFrame(await session.text());
        };
        const pre = await settled();
        expect(
          topHistoryId(pre),
          `${view}: the list scrolled to put the highlight at the bottom`,
        ).not.toBe(first);
        return { f, session, pre, settled, first, release };
      };

      /** Open an operation, confirm the dock scrolled the list, close it and compare with the opening frame. */
      const roundTrip = async (
        t: Awaited<ReturnType<typeof start>>,
        name: string,
        open: () => Promise<void>,
        close: () => Promise<void>,
        options: { mustScroll?: boolean; mustStay?: boolean } = {},
      ) => {
        const before = topHistoryId(t.pre);
        await open();
        const docked = topHistoryId(await t.session.text());
        if (options.mustStay)
          expect(docked, `${view}: ${name} moved the list while docked`).toBe(before);
        else if (options.mustScroll !== false)
          expect(docked, `${view}: ${name} scrolled the list while docked`).not.toBe(before);
        await close();
        expect(await t.settled(), `${view}: after ${name}`).toBe(t.pre);
      };

      jjTest(
        `closing a cancelled operation puts the opening view back in ${view}`,
        async () => {
          const t = await start();
          const { session } = t;
          try {
            await roundTrip(
              t,
              "Rebase",
              async () => {
                session.writeRaw("R");
                await session.waitForText(/o \[Onto\]/, { timeout: 10_000 });
                await session.press("up");
                await session.waitForText(/Enter Rebase/, { timeout: 15_000 });
              },
              () => session.press("escape"),
            );
            await roundTrip(
              t,
              "Squash",
              async () => {
                session.writeRaw("S");
                await session.waitForText(/ From /, { timeout: 10_000 });
                await session.press("enter");
                await session.waitForText(/ From /);
                await session.press("up");
                await session.waitForText(/Enter Squash/, { timeout: 15_000 });
              },
              () => session.press("escape"),
            );
            await roundTrip(
              t,
              "Abandon",
              async () => {
                session.writeRaw("a");
                await session.waitForText(/Abandon \w{8} .+\?/, { timeout: 15_000 });
              },
              () => session.press("escape"),
            );
            await roundTrip(
              t,
              "Split",
              async () => {
                await session.press("f10");
                await session.click("Commit", { first: true });
                await session.click("Split revision…");
                await session.waitForText(/Enter Split/, { timeout: 30_000 });
              },
              () => session.press("escape"),
            );
            await roundTrip(
              t,
              "Create",
              async () => {
                session.writeRaw("\x1bn");
                await session.waitForText(/Space Select Before/, { timeout: 10_000 });
              },
              () => session.press("escape"),
              // Create's dock takes the status line's row, so the list keeps its height and stays put.
              { mustStay: true },
            );
            if (describeOffered) {
              await roundTrip(
                t,
                "Describe inline",
                async () => {
                  await session.press("i");
                  await session.waitForText("Enter Save", { timeout: 20_000 });
                },
                () => session.press("escape"),
              );
              await roundTrip(
                t,
                "Describe in the editor, aborted",
                async () => {
                  session.writeRaw("D");
                  await session.waitForText(/HK27_EDITOR_READY/, { timeout: 15_000 });
                  session.writeRaw("x");
                  await session.waitForText(
                    /Editor failed\. Description unchanged\.[\s\S]*Esc Close/,
                    {
                      timeout: 15_000,
                    },
                  );
                },
                () => session.press("escape"),
              );
            }
            await roundTrip(
              t,
              "Rebase onto its own parent",
              async () => {
                session.writeRaw("R");
                await session.waitForText(/o \[Onto\]/, { timeout: 10_000 });
                await session.press("down");
                await session.waitForText(/Nothing would change/, { timeout: 20_000 });
              },
              () => session.press("escape"),
            );
          } finally {
            session.close();
          }
        },
        240_000,
      );

      jjTest(
        `an early Esc restores the second operation's view, not the first's in ${view}`,
        async () => {
          const t = await start();
          const { session } = t;
          try {
            // First operation: open Abandon at the bottom edge and cancel it.
            await roundTrip(
              t,
              "Abandon",
              async () => {
                session.writeRaw("a");
                await session.waitForText(/Abandon \w{8} .+\?/, { timeout: 15_000 });
              },
              () => session.press("escape"),
            );
            // Scroll somewhere else: four rows further down.
            for (let step = 0; step < 4; step++) {
              await session.press("down");
              await Bun.sleep(150);
            }
            const second = await t.settled();
            expect(second, `${view}: the list moved on`).not.toBe(t.pre);
            // Second operation, cancelled as early as the keyboard allows.
            session.writeRaw("R");
            await session.press("escape");
            expect(await t.settled(), `${view}: the second operation's opening view`).toBe(second);
            session.writeRaw("S");
            await session.press("escape");
            expect(await t.settled(), `${view}: the third operation's opening view`).toBe(second);
          } finally {
            session.close();
          }
        },
        180_000,
      );

      /** Where each change ID stands on screen. */
      const positions = (text: string) => {
        const map = new Map<string, number>();
        for (const [y, line] of text.replace(/^\n/u, "").split("\n").entries()) {
          const id = line.match(/([a-z]{8}) ⧉/u)?.[1];
          if (id) map.set(id, y);
        }
        return map;
      };
      /** No row of `earlier` may have moved in `later`: a notice clearing never scrolls the list. */
      const expectNoJump = (name: string, earlier: string, later: string) => {
        const after = positions(later);
        for (const [id, y] of positions(earlier))
          expect(after.get(id), `${view}: ${name}: ${id} moved`).toBe(y);
      };

      describeTest(
        `a no-op ends at the opening view, and browsing afterwards is never undone in ${view}`,
        async () => {
          const t = await start();
          const { session } = t;
          try {
            await session.press("i");
            await session.waitForText("Enter Save", { timeout: 20_000 });
            await saveSummaryUntilClosed(session);
            await session.waitForText(/Summary unchanged\./, { timeout: 30_000 });
            // The visit ended here: the notice rows may push the bottom-edge highlight up once ...
            const justAfter = await session.text();
            // ... and the list does not move again when `History refreshed.` clears.
            await harness.waitForSnapshot(
              session,
              (text) => !text.includes("History refreshed."),
              20_000,
            );
            expectNoJump("the notice clearing", justAfter, await session.text());
            // The user browses; dismissing the notice afterwards must not undo it.
            for (let step = 0; step < 5; step++) {
              await session.press("down");
              await Bun.sleep(150);
            }
            const browsed = await session.text();
            expect(topHistoryId(browsed), `${view}: browsing moved the list`).not.toBe(
              topHistoryId(await t.pre),
            );
            await session.press("escape");
            await Bun.sleep(300);
            expectNoJump("dismissing the notice", browsed, await session.text());
            expect(topHistoryId(await session.text())).toBe(topHistoryId(browsed));
          } finally {
            session.close();
          }
        },
        180_000,
      );

      jjTest(
        `Esc with a refresh notice on screen is invisible to the list in ${view}`,
        async () => {
          // The notice outlives the whole Rebase round trip, so the comparison never races it.
          const t = await start(false, false, 24, 15_000);
          const { session } = t;
          const noticeGone = (text: string) => !text.includes("History refreshed.");
          try {
            /** One refresh notice, from appearing to clearing, with or without an operation in the middle. */
            const cycle = async (withOperation: boolean) => {
              session.sendKey(["ctrl", "r"]);
              await session.waitForText(/History refreshed\./, { timeout: 10_000 });
              const showingText = await session.text();
              const showing = positions(showingText);
              let afterEsc: Map<string, number> | null = null;
              if (withOperation) {
                session.writeRaw("R");
                await session.waitForText(/o \[Onto\]/, { timeout: 15_000 });
                // The Rebase dock scrolled the list, so the Esc below has something to put back.
                expect(
                  topHistoryId(await session.text()),
                  `${view}: the Rebase dock scrolled the list`,
                ).not.toBe(topHistoryId(showingText));
                await session.press("escape");
                await harness.waitForSnapshot(
                  session,
                  (text) => !text.includes("o [Onto]"),
                  10_000,
                );
                const afterText = await session.text();
                // The comparison is only meaningful while the notice is still up.
                expect(
                  noticeGone(afterText),
                  `${view}: the notice expired before Esc settled`,
                ).toBe(false);
                afterEsc = positions(afterText);
              }
              await harness.waitForSnapshot(session, noticeGone, 30_000);
              return { showing, afterEsc, cleared: positions(await session.text()) };
            };
            // Without an operation the notice scrolls the bottom-edge highlight and the list
            // backfills when it clears: the app's own behavior, steady from the second cycle.
            await cycle(false);
            const control = await cycle(false);
            const operated = await cycle(true);
            expect(operated.showing).toEqual(control.showing);
            // Esc puts the list exactly where it was while the notice shows ...
            expect(operated.afterEsc).toEqual(control.showing);
            // ... and clearing the notice then moves it exactly as it moves with no operation at all.
            expect(operated.cleared).toEqual(control.cleared);
          } finally {
            session.close();
          }
        },
        120_000,
      );

      /** The ID and screen line of every row whose subject matches `pattern`. */
      /** Read the change ID of the row `y` copied: the notice names its commit, which JJ maps back. */
      const copiedChangeId = (f: { jj: (...args: string[]) => string }, text: string) => {
        const commit = text.match(/Copied commit ([0-9a-f]{8})/u)?.[1];
        if (!commit) throw new Error(`No commit copy notice:\n${text}`);
        return f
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
      };
      const rowOf = (text: string, pattern: RegExp) => {
        const lines = text.replace(/^\n/u, "").split("\n");
        const y = lines.findIndex((line) => pattern.test(line));
        // The ID is on the subject's line (timeline, graph) or the line above it (JJ view).
        const id = lines
          .slice(Math.max(0, y - 1), y + 1)
          .join(" ")
          .match(/([a-z]{8}) ⧉/u)?.[1];
        return y >= 0 ? { y, id, subject: lines[y]!.match(pattern)![0] } : null;
      };

      describeTest(
        `hiding a running save takes the history back for good in ${view}`,
        async () => {
          // A save that ends unchanged, then one that saves a change: both run in the background
          // while the user browses, and neither settling nor dismissing its notice moves the
          // highlight off the row the user browsed to.
          for (const typed of ["", "x"]) {
            const t = await start(false, true);
            const { session } = t;
            try {
              await session.press("i");
              await session.waitForText("Enter Save", { timeout: 20_000 });
              if (typed) await session.type(typed);
              expect(
                topHistoryId(await session.text()),
                `${view}: the editor's dock scrolled the list`,
              ).not.toBe(topHistoryId(t.pre));
              // Enter can land before the draft is ready; press until the save is running.
              for (let attempt = 0; attempt < 8; attempt++) {
                if (/Hide/u.test(await session.text())) break;
                session.writeRaw("\r");
                await Bun.sleep(1000);
              }
              await session.waitForText(/Hide/u, { timeout: 10_000 });
              await session.press("escape");
              await harness.waitForSnapshot(session, (text) => !/Edit summary/u.test(text), 10_000);
              for (let step = 0; step < 4; step++) {
                await session.press("down");
                await Bun.sleep(150);
              }
              await Bun.sleep(300);
              // The highlight sits on the bottom line after the user's four steps down.
              const browsedText = await session.text();
              const browsedSubject = [...browsedText.matchAll(/\b([LT]\d\d) chain\b/gu)].at(
                -1,
              )![1]!;
              // Let the save finish: it ends in a notice, which the user dismisses.
              writeFileSync(t.release, "release");
              await session.waitForText(/Summary (?:unchanged|saved)\./, { timeout: 30_000 });
              if (/Esc Dismiss/u.test(await session.text())) await session.press("escape");
              await t.settled();
              // Copying names the selected row: it is still the one the user browsed to.
              await session.press("y");
              const copied = await session.waitForText(/Copied commit [0-9a-f]+/u, {
                timeout: 5000,
              });
              const copiedId = copiedChangeId(t.f, copied);
              expect(
                rowOf(copied, new RegExp(browsedSubject, "u"))?.id,
                `${view}: ${typed ? "changed" : "unchanged"} hidden save moved the highlight`,
              ).toBe(copiedId);
            } finally {
              session.close();
            }
          }
        },
        240_000,
      );

      describeTest(
        `a click that closes the inline editor lands the row under the pointer in ${view}`,
        async () => {
          const t = await start();
          const { session } = t;
          try {
            await session.press("i");
            await session.waitForText("Enter Save", { timeout: 20_000 });
            const docked = await session.text();
            expect(topHistoryId(docked), `${view}: the editor's dock scrolled the list`).not.toBe(
              topHistoryId(t.pre),
            );
            // Click the first subject in view; the editor closes and that row is selected where it was.
            const target = rowOf(docked, /\b[LT]\d\d chain\b/u)!;
            const subject = target.subject;
            await session.click(subject);
            await harness.waitForSnapshot(session, (text) => !/Edit summary/u.test(text), 10_000);
            await Bun.sleep(300);
            const landed = await session.text();
            expect(
              rowOf(landed, new RegExp(subject, "u"))?.y,
              `${view}: the clicked row moved`,
            ).toBe(target.y);
            // It is the selected row: copying names its ID.
            await session.press("y");
            const copied = await session.waitForText(/Copied commit [0-9a-f]+/u, { timeout: 5000 });
            expect(copiedChangeId(t.f, copied)).toBe(target.id!);
          } finally {
            session.close();
          }
        },
        120_000,
      );

      describeTest(
        `a no-op returns to the opening view, from the inline editor and from the external one in ${view}`,
        async () => {
          // The unit tests guard that the restore runs; here the real screen ends within the one
          // entry a notice may push the bottom-edge highlight up, with the same row selected.
          const t = await start();
          const { session } = t;
          const idsOf = (text: string) => [...text.matchAll(/([a-z]{8}) ⧉/gu)].map((m) => m[1]!);
          const preIds = idsOf(t.pre);
          /** How many entries the list is scrolled from the opening frame. */
          const shift = (text: string) => preIds.indexOf(idsOf(text)[0]!);
          try {
            await session.press("i");
            await session.waitForText("Enter Save", { timeout: 20_000 });
            expect(
              shift(await session.text()),
              `${view}: the dock scrolled the list`,
            ).toBeGreaterThan(0);
            await saveSummaryUntilClosed(session);
            await session.waitForText(/Summary unchanged\./, { timeout: 30_000 });
            await session.press("escape");
            await t.settled();
            expect(
              shift(await session.text()),
              `${view}: after Summary unchanged.`,
            ).toBeLessThanOrEqual(1);
            // The external editor leaves without a change: no notice, so the screen is the opening one.
            session.writeRaw("D");
            await session.waitForText(/HK27_EDITOR_READY/, { timeout: 15_000 });
            session.writeRaw("u");
            await harness.waitForSnapshot(
              session,
              (text) => !/HK27_EDITOR_READY/u.test(text) && /Jujutsu/u.test(text),
              20_000,
            );
            if (/Esc (?:Dismiss|Close)/u.test(await session.text())) await session.press("escape");
            await t.settled();
            expect(
              shift(await session.text()),
              `${view}: after the unchanged editor return`,
            ).toBeLessThanOrEqual(1);
          } finally {
            session.close();
          }
        },
        180_000,
      );

      jjTest(
        `moving the highlight while a refusal is docked is never undone by closing it in ${view}`,
        async () => {
          const t = await start(true);
          const { session } = t;
          try {
            session.writeRaw("R");
            await session.waitForText(/immutable/iu, { timeout: 15_000 });
            for (let step = 0; step < 2; step++) {
              await session.press("down");
              await Bun.sleep(200);
            }
            // The comb lists L18, T18, L17, T17, …: the highlight started on the bottom row of the
            // opening frame and moved two rows down.
            const order = Array.from({ length: 18 }, (_, i) => 18 - i).flatMap((n) => [
              `L${String(n).padStart(2, "0")}`,
              `T${String(n).padStart(2, "0")}`,
            ]);
            const opened = [...t.pre.matchAll(/\b([LT]\d\d) chain\b/gu)].at(-1)![1]!;
            const subject = order[order.indexOf(opened) + 2]!;
            await session.press("escape");
            await t.settled();
            await session.press("y");
            const copied = await session.waitForText(/Copied commit [0-9a-f]+/u, { timeout: 5000 });
            expect(
              rowOf(copied, new RegExp(subject, "u"))?.id,
              `${view}: Esc after browsing moved the highlight back`,
            ).toBe(copiedChangeId(t.f, copied));
          } finally {
            session.close();
          }
        },
        120_000,
      );

      jjTest(
        `closing a refused operation puts the opening view back in ${view}`,
        async () => {
          // Every commit is immutable, so the bottom-edge highlight is refused.
          const t = await start(true);
          const { session } = t;
          try {
            await roundTrip(
              t,
              "immutable Rebase",
              async () => {
                session.writeRaw("R");
                await session.waitForText(/immutable/iu, { timeout: 15_000 });
              },
              () => session.press("escape"),
            );
            await Bun.sleep(450);
            await roundTrip(
              t,
              "immutable Abandon",
              async () => {
                session.writeRaw("a");
                await session.waitForText(/Cannot abandon immutable revision/, { timeout: 15_000 });
              },
              () => session.press("escape"),
            );
          } finally {
            session.close();
          }
        },
        180_000,
      );
    }
  });
});

describe("Rebase reads like jjui", () => {
  for (const view of ["timeline", "graph", "jj"] as const)
    jjTest(
      `Rebase reads like jjui in ${view}: no > mark, only the caption IDs accented, << move >> first`,
      async () => {
        const t = await startHoldsTest(view, { color: true });
        const { session, ids, select, expectLabelFirst } = t;
        const graphOnly = /^[\s│○●◆@├─╮╯╰|~]*$/u;
        const rowIds = Object.values(ids);
        // The session runs `--theme nord`, so every expected color comes from that theme.
        const nord = resolveTheme("nord", null);
        const hex = (color: string | null | undefined) => color?.toLowerCase();
        const styled = () =>
          session.getTerminalData().lines.map((line) => ({
            text: line.spans.map((span) => span.text).join(""),
            spans: line.spans,
          }));
        /** History rows (those with a change ID and `⧉`) and caption rows carry no `>` gutter mark. */
        const expectNoGutterMark = (state: string) => {
          const lines = styled();
          const dock = lines.findIndex((line) => line.text.includes("Find rebase destination"));
          const history = dock < 0 ? lines : lines.slice(0, dock);
          const read = new Set<string>();
          for (const line of history) {
            const id = rowIds.find((entry) => line.text.includes(`${entry} ⧉`));
            if (id) read.add(id);
            if (id || line.text.includes("rebase revisions"))
              expect(line.text.slice(0, 3), `${view} ${state}: ${line.text}`).not.toContain(">");
          }
          expect(
            [...read].sort(),
            `${view} ${state}: every row read\n${lines.map((line) => line.text).join("\n")}`,
          ).toEqual([...rowIds].sort());
        };
        const expectNoRowMarkTags = (text: string, state: string) => {
          expect(text, `${view} ${state}`).not.toContain("[source]");
          expect(text, `${view} ${state}`).not.toContain("[destination]");
        };
        /** By style: the two IDs are nord's accent in bold, every caption word nord's text, not bold. */
        const expectCaption = (state: string, placement: string, expected: [string, string]) => {
          const line = styled().find((entry) => entry.text.includes(`<< ${placement} >>`));
          expect(line, `${view} ${state}`).toBeDefined();
          expect(line!.text.replace(/\s+/gu, " "), `${view} ${state}`).toContain(
            `<< ${placement} >> rebase revisions ${expected[0]} ${placement} ${expected[1]}`,
          );
          const spans = line!.spans.filter((span) => !graphOnly.test(span.text));
          const idSpans = spans.filter((span) => rowIds.includes(span.text.trim()));
          const words = spans.filter((span) => !rowIds.includes(span.text.trim()));
          expect(
            idSpans.map((span) => span.text.trim()),
            `${view} ${state}`,
          ).toEqual(expected);
          expect(words.length, `${view} ${state}`).toBeGreaterThan(0);
          for (const span of idSpans) {
            expect(span.flags & StyleFlags.BOLD, `${view} ${state}: ${span.text}`).toBe(
              StyleFlags.BOLD,
            );
            expect(hex(span.fg), `${view} ${state}: ${span.text}`).toBe(hex(nord.accent));
          }
          for (const span of words) {
            for (const id of rowIds) expect(span.text, `${view} ${state}`).not.toContain(id);
            expect(span.flags & StyleFlags.BOLD, `${view} ${state}: "${span.text}"`).toBe(0);
            expect(hex(span.fg), `${view} ${state}: "${span.text}"`).toBe(hex(nord.text));
          }
        };
        /** `<< move >>` opens the source's first line in bold, in the move color for its row. */
        const expectMoveFirst = async (state: string) => {
          await expectLabelFirst("<< move >>", "source");
          const line = styled().find((entry) => entry.text.includes("<< move >>"))!;
          // In the jj view the ID follows, and its unique letters can share the label's style.
          const span = line.spans.find((entry) => entry.text.trim().startsWith("<< move >>"));
          expect(span, `${view} ${state}`).toBeDefined();
          expect(span!.flags & StyleFlags.BOLD, `${view} ${state}`).toBe(StyleFlags.BOLD);
          expect(span!.bg, `${view} ${state}: row background`).toBeTruthy();
          // nord's accent raised to 4.5:1 against this row, through the shared role palette.
          const move = hex(ensureMinimumContrast(nord.accent, span!.bg!, 4.5));
          expect(hex(resolveOperationRolePalette(nord, "move", span!.bg!, true).fg)).toBe(move);
          expect(hex(span!.fg), `${view} ${state}: << move >> color`).toBe(move);
        };
        try {
          await select("A source");
          session.writeRaw("R");
          let text = await session.waitForText(
            /This is the source\. Pick another revision as the destination\./,
            { timeout: 10_000 },
          );
          expectNoRowMarkTags(text, "after R");
          expectNoGutterMark("after R");
          expectCaption("after R", "onto", [ids.source, ids.source]);
          await expectMoveFirst("after R");

          await session.click("B destination");
          text = await session.waitForText(/Enter Rebase/, { timeout: 15_000 });
          expectNoRowMarkTags(text, "ready");
          expectNoGutterMark("ready");
          expectCaption("ready", "onto", [ids.source, ids.destination]);
          await expectMoveFirst("ready");

          session.writeRaw("B");
          text = await session.waitForText(/<< before >>[\s\S]*Enter Rebase/, { timeout: 15_000 });
          expectNoGutterMark("Before");
          expectCaption("Before", "before", [ids.source, ids.destination]);

          session.writeRaw("F");
          text = await session.waitForText(/Find rebase destination/, { timeout: 10_000 });
          expectNoRowMarkTags(text, "Find");
          expectNoGutterMark("Find");
          await expectMoveFirst("Find");
          await session.press("escape");
          await harness.waitForSnapshot(
            session,
            (frame) => !frame.includes("Find rebase destination") && frame.includes("Enter Rebase"),
            10_000,
          );

          session.writeRaw("o");
          await waitForReadyRebaseTest(session, "onto", 15_000);
          await session.press("enter");
          await session.waitForText(/Rebased\./, { timeout: 25_000 });
          // Wait for the refreshed history: every row back on screen beside the result.
          text = await harness.waitForSnapshot(
            session,
            (frame) =>
              frame.includes("Rebased.") &&
              Object.values(t.subjects).every((subject) => frame.includes(subject)),
            15_000,
          );
          expectNoRowMarkTags(text, "inline result");
          await session.press("escape");
          await harness.waitForSnapshot(session, (frame) => !frame.includes("Rebased."), 10_000);
        } finally {
          session.close();
        }
      },
      120_000,
    );
});

describe("a Before rebase result keeps every row in view", () => {
  for (const view of ["timeline", "graph", "jj"] as const)
    jjTest(
      `a Before rebase result keeps every row in view with the source highlighted in ${view}`,
      async () => {
        const { session, ids, subjects, select } = await startHoldsTest(view, { color: true });
        /** The background behind a row's change ID, where every view draws its highlight. */
        const rowBackground = (id: string) => {
          const line = session.getTerminalData().lines.find((entry) =>
            entry.spans
              .map((span) => span.text)
              .join("")
              .includes(`${id} ⧉`),
          );
          // The ID is drawn in two parts: its unique letters, then the rest.
          const mark = line?.spans.findIndex((span) => span.text.includes("⧉")) ?? -1;
          return mark < 0 ? null : (line!.spans[mark]!.bg ?? null);
        };
        try {
          await select("A source");
          session.writeRaw("R");
          await session.waitForText(
            /This is the source\. Pick another revision as the destination\./,
            { timeout: 10_000 },
          );
          await session.click("B destination");
          await session.waitForText(/Enter Rebase/, { timeout: 15_000 });
          session.writeRaw("B");
          await waitForReadyRebaseTest(session, "before", 15_000);
          await session.press("enter");
          await session.waitForText(/Rebased\./, { timeout: 25_000 });
          // The rewritten destination sorts first after the refresh; the rows above the
          // highlighted source must still be drawn, not left scrolled off with blank rows below.
          const all = (frame: string) =>
            frame.includes("Rebased.") &&
            Object.values(subjects).every((subject) => frame.includes(subject));
          await harness.waitForSnapshot(session, all, 15_000);
          await new Promise((resolve) => setTimeout(resolve, 1_500));
          const settled = await session.text();
          expect(all(settled), `${view}: every row after the settle\n${settled}`).toBe(true);
          const source = rowBackground(ids.source);
          expect(source, `${view}: source row\n${settled}`).not.toBeNull();
          for (const name of ["current", "base"] as const)
            expect(rowBackground(ids[name]), `${view}: ${name} is not highlighted`).not.toBe(
              source,
            );
        } finally {
          session.close();
        }
      },
      90_000,
    );

  jjTest("a key pressed while history refreshes takes effect afterwards", async () => {
    const f = createOperationPtyTestRepo();
    const bin = join(f.cwd, "..", "slow-jj-bin");
    mkdirSync(bin);
    const hold = join(f.cwd, "..", "hold-refresh");
    const held = `${hold}.held`;
    writeFileSync(
      join(bin, "jj"),
      `#!/bin/sh\nif [ -f ${JSON.stringify(hold)} ]; then\n  touch ${JSON.stringify(held)}\n  while [ -f ${JSON.stringify(hold)} ]; do sleep 0.02; done\nfi\nexec ${JSON.stringify(Bun.which("jj")!)} "$@"\n`,
    );
    chmodSync(join(bin, "jj"), 0o755);
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--all", "--color", "never", "--no-extensions"],
      cwd: f.cwd,
      env: { ...f.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` },
      cols: 80,
      rows: 18,
    });
    /** Press a key while the refresh that Ctrl+R started can't end, then let it end. */
    const pressDuringRefresh = async (keys: string) => {
      rmSync(held, { force: true });
      writeFileSync(hold, "");
      await session.press(["ctrl", "r"]);
      for (let i = 0; i < 200 && !existsSync(held); i++) await Bun.sleep(25);
      expect(existsSync(held)).toBe(true);
      session.writeRaw(keys);
      await Bun.sleep(300);
      rmSync(hold);
    };
    try {
      await session.waitForText(/A source/, { timeout: 15_000 });
      await session.click("A source");
      for (const [key, opened] of [
        ["R", / o \[?Onto\]? · A/],
        ["S", / From /],
      ] as const) {
        await pressDuringRefresh(key);
        await session.waitForText(opened, { timeout: 10_000 });
        await session.press("escape");
        await session.waitForText(/F10 Menu/, { timeout: 10_000 });
      }
      // Esc takes the key back while it waits, and Rebase never opens.
      await pressDuringRefresh("R\x1b");
      for (let i = 0; i < 20; i++, await Bun.sleep(50))
        expect(await session.text()).not.toContain("Esc Cancel");
      expect(await session.text()).toMatch(/S Squash · Enter Open · F10 Menu/);
      // The graph key waits too. Only the timeline groups revisions under a day.
      expect(await session.text()).toContain("Commits on");
      await pressDuringRefresh("\x07");
      await harness.waitForSnapshot(session, (text) => !text.includes("Commits on"), 10_000);
    } finally {
      rmSync(hold, { force: true });
      session.close();
    }
  });

  describeTest("e, E and m pressed while history refreshes take effect afterwards", async () => {
    const f = createOperationPtyTestRepo(0, true);
    const bin = join(f.cwd, "..", "slow-jj-describe-bin");
    mkdirSync(bin);
    const hold = join(f.cwd, "..", "hold-describe-refresh");
    const held = `${hold}.held`;
    writeFileSync(
      join(bin, "jj"),
      `#!/bin/sh\nif [ -f ${JSON.stringify(hold)} ]; then\n  touch ${JSON.stringify(held)}\n  while [ -f ${JSON.stringify(hold)} ]; do sleep 0.02; done\nfi\nexec ${JSON.stringify(Bun.which("jj")!)} "$@"\n`,
    );
    chmodSync(join(bin, "jj"), 0o755);
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--all", "--color", "never", "--no-extensions"],
      cwd: f.cwd,
      env: { ...f.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` },
      cols: 80,
      rows: 18,
    });
    const pressDuringRefresh = async (keys: string) => {
      rmSync(held, { force: true });
      writeFileSync(hold, "");
      await session.press(["ctrl", "r"]);
      for (let i = 0; i < 200 && !existsSync(held); i++) await Bun.sleep(25);
      expect(existsSync(held)).toBe(true);
      session.writeRaw(keys);
      await Bun.sleep(300);
      rmSync(hold);
    };
    try {
      await session.waitForText(/A source/, { timeout: 15_000 });
      await session.click("A source");

      await pressDuringRefresh("m");
      await session.waitForText(/1 selected/, { timeout: 10_000 });
      await pressDuringRefresh("m");
      await session.waitForText(/No explicit selection/, { timeout: 10_000 });

      await pressDuringRefresh("iq\x1b");
      for (let i = 0; i < 15; i++, await Bun.sleep(40))
        expect(await session.text()).not.toContain("Edit summary");

      await pressDuringRefresh("i\x15Summary after refresh");
      await session.waitForText(/Summary after refresh/, { timeout: 10_000 });
      await session.waitForText(/Enter Save/, { timeout: 10_000 });
      await session.press("escape");
      await session.waitForText(/Discard the unsaved summary\?/, { timeout: 10_000 });
      await session.press("d");
      await session.waitForText(/F10 Menu/, { timeout: 10_000 });

      await pressDuringRefresh("D");
      await session.waitForText(/HK27_EDITOR_READY/, { timeout: 15_000 });
      session.writeRaw("s");
      await session.waitForText(/PTY chosen description/, { timeout: 15_000 });
    } finally {
      rmSync(hold, { force: true });
      session.close();
    }
  });

  jjTest(
    "real Rebase Enter during an auto-refresh signature check runs once after the check settles",
    async () => {
      const f = createOperationPtyTestRepo();
      // Put a `jj` on Hunk's PATH that parks every call while the hold file exists, so the
      // auto-refresh check can be kept in flight at the moment Enter lands.
      const realJj = Bun.which("jj")!;
      const bin = join(f.cwd, "..", "held-jj-bin");
      mkdirSync(bin);
      const hold = join(f.cwd, "..", "hold-jj");
      const seen = `${hold}.seen`;
      const calls = `${hold}.calls`;
      writeFileSync(
        join(bin, "jj"),
        `#!/bin/sh\necho >> ${JSON.stringify(calls)}\nif [ -f ${JSON.stringify(hold)} ]; then\n  printf '%s\\n' "$*" >> ${JSON.stringify(seen)}\n  while [ -f ${JSON.stringify(hold)} ]; do sleep 0.02; done\nfi\nexec ${JSON.stringify(realJj)} "$@"\n`,
      );
      chmodSync(join(bin, "jj"), 0o755);
      const operations = () =>
        f.jj("--ignore-working-copy", "op", "log", "--no-graph", "-T", 'description ++ "\\n"');
      const session = await harness.launchHunk({
        args: ["log", "--vcs", "jj", "--all", "--color", "never", "--no-extensions"],
        cwd: f.cwd,
        env: {
          ...f.env,
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
          XDG_CONFIG_HOME: harness.createConfigHome("history_auto_refresh = true\n"),
        },
        cols: 80,
        rows: 18,
      });
      try {
        await session.waitForText(/A source/, { timeout: 15_000 });
        // History refreshes once after it opens. An operation holds that refresh, and no check runs
        // while one is held, so let it finish first.
        for (let last = -1, size = 0; size !== last; await Bun.sleep(700)) {
          last = size;
          size = readFileSync(calls, "utf8").length;
        }
        await beginOperationPtyTest(session, "rebase");
        await session.click("B destination");
        await waitForReadyRebaseTest(session, "onto");
        const before = operations();
        writeFileSync(hold, "");
        // Any operation-heads event wakes the watch; this file is not an operation head.
        const poke = join(f.cwd, ".jj", "repo", "op_heads", "hunk-test-poke");
        writeFileSync(poke, "");
        rmSync(poke);
        const seenCalls = () => (existsSync(seen) ? readFileSync(seen, "utf8") : "");
        for (let i = 0; i < 300 && !seenCalls().includes("log --no-graph"); i++)
          await Bun.sleep(50);
        expect(seenCalls()).toContain("log --no-graph");
        await session.press("enter");
        await Bun.sleep(400);
        let text = await session.text();
        // Waiting, not refused: nothing has run and nothing claims a result yet.
        expect(text).not.toContain("Error:");
        expect(text).not.toContain("still running");
        expect(operations()).toBe(before);
        rmSync(hold);
        text = await session.waitForText(/Rebased\./, { timeout: 25_000 });
        expect(text).not.toContain("Error:");
        expect(text).not.toContain("could not be read");
        expect(text).not.toContain("may be out of date");
        // Exactly one new operation, and it is the Rebase.
        const after = operations();
        expect(after.endsWith(before)).toBe(true);
        expect(
          after
            .slice(0, after.length - before.length)
            .trim()
            .split("\n"),
        ).toEqual([expect.stringMatching(/^rebase /)]);
      } finally {
        if (existsSync(hold)) rmSync(hold);
        session.close();
      }
    },
  );
});

/* ------------------------------------------------------------------------ */
/* hk-105: the wheel only scrolls history                                    */
/* ------------------------------------------------------------------------ */

const WHEEL_THEME = resolveTheme("nord", null);
const WHEEL_TEST_ORDER = [
  "w",
  "src",
  "n5",
  "n4",
  "n3",
  "n2",
  "n1",
  "tgt",
  "o4",
  "o3",
  "o2",
  "o1",
  "base",
];

/**
 * Build siblings of one base so the timeline lists them newest first:
 * W, src, n5…n1, tgt, o4…o1, base. Thirteen two-row entries overflow a 24-row terminal, so the
 * view can scroll the rows above tgt away and scroll tgt itself out of sight.
 */
function createWheelTestRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-wheel-pty-")));
  roots.push(root);
  const config = join(root, "jj.toml");
  writeFileSync(
    config,
    '[user]\nname = "Wheel Tester"\nemail = "wheel@example.com"\n[signing]\nbehavior = "drop"\n[revset-aliases]\n"immutable_heads()" = "none()"\n',
  );
  const profile = join(root, "profile");
  mkdirSync(join(profile, "hunk"), { recursive: true });
  writeFileSync(
    join(profile, "hunk", "config.toml"),
    'history_view = "timeline"\nhistory_auto_refresh = false\nprompt_save_view_preferences = false\n',
  );
  const env = {
    JJ_CONFIG: config,
    JJ_EDITOR: undefined,
    EDITOR: undefined,
    VISUAL: undefined,
    XDG_CONFIG_HOME: profile,
  };
  const cwd = join(root, "repo");
  const run = (dir: string, args: string[]) => {
    const result = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
      cwd: dir,
      env: { ...process.env, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  run(root, ["git", "init", cwd]);
  const jj = (...args: string[]) => run(cwd, args);
  const identity = () =>
    jj(
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      "@",
      "-T",
      'commit_id ++ " " ++ change_id',
    )
      .trim()
      .split(" ") as [string, string];
  writeFileSync(join(cwd, "base.ts"), "export const base = true;\n");
  jj("describe", "-m", "base — shared parent");
  jj("status");
  const base = identity();
  const ids: Record<string, [string, string]> = { base };
  const add = (name: string, subject: string) => {
    jj("new", "-r", base[0], "-m", subject);
    writeFileSync(join(cwd, `${name}.ts`), `export const ${name} = true;\n`);
    jj("status");
    ids[name] = identity();
  };
  for (const index of [1, 2, 3, 4]) add(`o${index}`, `o${index} — older filler`);
  add("tgt", "tgt — chosen destination");
  for (const index of [1, 2, 3, 4, 5]) add(`n${index}`, `n${index} — newer filler`);
  add("src", "src — revision to move");
  add("w", "W — working copy");
  /** Short change ID, as history paints it. */
  const short = (name: string) => ids[name]![1].slice(0, 8);
  const operation = () =>
    jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "id");
  const parents = (name: string) =>
    jj(
      "--ignore-working-copy",
      "log",
      "--no-graph",
      "-r",
      `parents(change_id(${ids[name]![1]}))`,
      "-T",
      'change_id ++ "\\n"',
    )
      .split(/\s+/)
      .filter(Boolean);
  return { cwd, env, jj, ids, short, operation, parents };
}

/** Launch the wheel fixture's timeline with colour on, so the highlight's cells can be read. */
async function launchWheelTest(f: ReturnType<typeof createWheelTestRepo>, cols = 80, rows = 24) {
  const session = await harness.launchHunk({
    args: [
      "log",
      "--vcs",
      "jj",
      "--all",
      "--color",
      "always",
      "--theme",
      "nord",
      "--no-extensions",
    ],
    cwd: f.cwd,
    env: f.env,
    cols,
    rows,
  });
  await session.waitForText(/W — working copy/, { timeout: 15_000 });
  return session;
}

/** Screen lines of a settled frame, without Tuistory's leading newline. */
async function wheelTestLines(session: Session) {
  return (await session.text()).replace(/^\n/u, "").split("\n");
}

/** Short change IDs of rows painted with the highlight background, top to bottom. */
async function wheelTestHighlighted(session: Session) {
  await session.waitIdle({ timeout: 300 });
  const painted = await session.text({
    only: { background: WHEEL_THEME.selectedHunk },
    immediate: true,
  });
  return [...painted.matchAll(/\b([k-z]{8})\b/gu)].map((match) => match[1]!);
}

/** Short change IDs of history rows on screen, top to bottom (each row's ID line carries `⧉`). */
function wheelTestRows(lines: readonly string[]) {
  return lines.flatMap((line) => {
    if (/not in view/u.test(line)) return [];
    const id = line.match(/\b([k-z]{8}) ⧉/u)?.[1];
    return id ? [id] : [];
  });
}

/** Send `count` SGR wheel events over a history row, waiting for each frame to settle. */
async function wheelTest(session: Session, direction: "up" | "down", count: number) {
  for (let turn = 0; turn < count; turn += 1) {
    const lines = await wheelTestLines(session);
    const y = lines.findIndex((line) => /\b[k-z]{8} ⧉/u.test(line) && !/not in view/u.test(line));
    if (y < 0) throw new Error(`No history row under the wheel:\n${lines.join("\n")}`);
    session.writeRaw(`\x1b[<${direction === "down" ? 65 : 64};12;${y + 1}M`);
    await session.waitIdle({ timeout: 300 });
  }
}

/** Wait until the highlight background sits on `id`'s row. */
async function waitForWheelTestHighlight(session: Session, id: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if ((await wheelTestHighlighted(session))[0] === id) return;
    await session.waitIdle({ timeout: 50 });
  }
  throw new Error(`The highlight never reached ${id}:\n${await session.text()}`);
}

/** Move the highlight with ↓/↑ from W to `name`, by the fixture's row order. */
async function highlightWheelTest(
  session: Session,
  f: ReturnType<typeof createWheelTestRepo>,
  name: string,
) {
  const order = WHEEL_TEST_ORDER;
  const current = (await wheelTestHighlighted(session))[0];
  let from = order.findIndex((entry) => f.short(entry) === current);
  const to = order.indexOf(name);
  while (from !== to) {
    await session.press(from < to ? "down" : "up");
    from += from < to ? 1 : -1;
    await waitForWheelTestHighlight(session, f.short(order[from]!));
  }
}

/** Each on-screen history row's screen line, by short change ID. */
function wheelTestRowLines(lines: readonly string[]) {
  const rows: Record<string, number> = {};
  for (const [y, line] of lines.entries()) {
    if (/not in view/u.test(line)) continue;
    const id = line.match(/\b([k-z]{8}) ⧉/u)?.[1];
    if (id) rows[id] = y;
  }
  return rows;
}

/** The Rebase dock from its placement row down: placements, the ready action and Find. */
function wheelTestRebaseDock(lines: readonly string[]) {
  const y = lines.findIndex((line) => /^ o \[?Onto\]? · A/u.test(line));
  return y < 0 ? [] : lines.slice(y).filter((line) => line.trim());
}

/** The Rebase dock's preview text: lines between history and the placement row, minus the pin. */
function wheelTestRebasePreview(lines: readonly string[]) {
  const y = lines.findIndex((line) => /^ o \[?Onto\]? · A/u.test(line));
  let top = y;
  while (top > 0 && !/[│○]/u.test(lines[top - 1]!)) top -= 1;
  const dock = lines.slice(top, y);
  const pin = dock.findIndex((line) => line.includes("Destination (not in view):"));
  // The pin is its ID line and the subject line under it.
  if (pin >= 0) dock.splice(pin, 2);
  return dock.filter((line) => line.trim());
}

/** Open Rebase on src and choose tgt with ↓ until Enter Rebase is offered. */
async function readyWheelTestRebase(session: Session, f: ReturnType<typeof createWheelTestRepo>) {
  await waitForWheelTestHighlight(session, f.short("w"));
  await highlightWheelTest(session, f, "src");
  session.writeRaw("R");
  await session.waitForText(/Pick another revision as the destination/, { timeout: 15_000 });
  await highlightWheelTest(session, f, "tgt");
  return session.waitForText(/Enter Rebase/, { timeout: 15_000 });
}

/** Read whether tgt is still the choice: its own row is highlighted, or the pin names it. */
async function expectWheelTestDestination(
  session: Session,
  f: ReturnType<typeof createWheelTestRepo>,
  name = "tgt",
) {
  const lines = await wheelTestLines(session);
  const highlighted = await wheelTestHighlighted(session);
  const pin = lines.find((line) => line.includes("Destination (not in view):"));
  if (wheelTestRows(lines).includes(f.short(name))) {
    expect(highlighted[0], lines.join("\n")).toBe(f.short(name));
    // A choice whose own line is on screen has no pin, even when its caption scrolled away.
    expect(pin, lines.join("\n")).toBeUndefined();
  } else {
    expect(highlighted, lines.join("\n")).toEqual([]);
    expect(pin, lines.join("\n")).toContain(`${f.short(name)} ⧉`);
  }
  return lines;
}

describe("hk-105 the wheel only scrolls history", () => {
  jjTest("the wheel keeps destination, its preview and readiness", async () => {
    const f = createWheelTestRepo();
    // At 22 rows the end of history leaves tgt's title on screen with its caption scrolled away.
    const session = await launchWheelTest(f, 80, 22);
    try {
      await readyWheelTestRebase(session, f);
      const before = await expectWheelTestDestination(session, f);
      const dock = wheelTestRebaseDock(before);
      const preview = wheelTestRebasePreview(before);
      const caption = `<< onto >> rebase revisions ${f.short("src")} onto ${f.short("tgt")}`;
      const operation = f.operation();
      expect(dock.join("\n")).toContain("Enter Rebase");
      for (const direction of ["down", "up"] as const) {
        const start = wheelTestRows(await wheelTestLines(session));
        // Up turns re-read tgt's caption each time its row is on screen below another history line.
        let captioned = 0;
        for (let turn = 0; turn < 10; turn += 1) {
          await wheelTest(session, direction, 1);
          if (direction === "down") continue;
          const lines = await wheelTestLines(session);
          const y = wheelTestRowLines(lines)[f.short("tgt")];
          if (y === undefined || !/│/u.test(lines[y - 1]!)) continue;
          expect(lines[y - 1], lines.join("\n")).toContain(caption);
          captioned += 1;
        }
        if (direction === "up") expect(captioned, "tgt's caption came back").toBeGreaterThan(0);
        const after = await expectWheelTestDestination(session, f);
        // The view moved: a row that was on screen is gone.
        const now = wheelTestRows(after);
        expect(
          start.some((id) => !now.includes(id)),
          after.join("\n"),
        ).toBe(true);
        expect(wheelTestRebaseDock(after)).toEqual(dock);
        expect(wheelTestRebasePreview(after), after.join("\n")).toEqual(preview);
        expect(f.operation()).toBe(operation);
        if (direction === "down") {
          expect(wheelTestRows(after)).toContain(f.short("tgt"));
          expect(after.join("\n")).not.toContain("<< onto >>");
        }
      }
    } finally {
      session.close();
    }
  });

  jjTest(
    "the wheel pins destination without changing history's height, and Enter runs it",
    async () => {
      const f = createWheelTestRepo();
      const session = await launchWheelTest(f);
      try {
        await readyWheelTestRebase(session, f);
        const dockTop = (lines: readonly string[]) =>
          lines.findIndex((line) => /^ o \[?Onto\]? · A/u.test(line));
        await wheelTest(session, "up", 1);
        // From the first turn on, the placement row (the dock's fixed rows) holds one screen line.
        const reserved = dockTop(await wheelTestLines(session));
        let pinned: string[] | null = null;
        for (let turn = 0; turn < 10 && !pinned; turn += 1) {
          const lines = await wheelTestLines(session);
          expect(dockTop(lines), lines.join("\n")).toBe(reserved);
          if (lines.some((line) => line.includes("Destination (not in view):"))) pinned = lines;
          else await wheelTest(session, "up", 1);
        }
        expect(pinned, "tgt left the view").not.toBeNull();
        const pinY = pinned!.findIndex((line) => line.includes("Destination (not in view):"));
        expect(pinned![pinY]).toBe(` Destination (not in view): ${f.short("tgt")} ⧉`);
        expect(pinned![pinY + 1]!.trim()).toBe("tgt — chosen destination");
        expect(wheelTestRows(pinned!)).not.toContain(f.short("tgt"));
        // One more turn up and then back down until tgt shows again: the dock never moves.
        await wheelTest(session, "up", 1);
        expect(dockTop(await wheelTestLines(session))).toBe(reserved);
        for (let turn = 0; turn < 10; turn += 1) {
          await wheelTest(session, "down", 1);
          const lines = await wheelTestLines(session);
          expect(dockTop(lines), lines.join("\n")).toBe(reserved);
          if (!lines.some((line) => line.includes("not in view"))) break;
        }
        const back = await wheelTestLines(session);
        expect(back.join("\n")).not.toContain("not in view");
        expect(wheelTestRows(back)).toContain(f.short("tgt"));
        await wheelTest(session, "up", 4);
        await session.waitForText(/Destination \(not in view\)/);
        await session.press("enter");
        await session.waitForText(/Rebased\./u, { timeout: 30_000 });
        expect(f.parents("src")).toEqual([f.ids.tgt![1]]);
      } finally {
        session.close();
      }
    },
  );

  jjTest("arrows bring destination back from where it is", async () => {
    const f = createWheelTestRepo();
    const session = await launchWheelTest(f);
    try {
      await readyWheelTestRebase(session, f);
      await wheelTest(session, "up", 6);
      await session.waitForText(/Destination \(not in view\)/);
      await session.press("up");
      await waitForWheelTestHighlight(session, f.short("n1"));
      let lines = await harness.waitForSnapshot(
        session,
        (text) => text.includes("Enter Rebase") && !text.includes("not in view"),
        15_000,
      );
      expect(lines).toContain(
        `<< onto >> rebase revisions ${f.short("src")} onto ${f.short("n1")}`,
      );
      // Scroll n1 away again, then PageDown moves the destination a page from n1.
      for (let turn = 0; turn < 10; turn += 1) {
        if ((await session.text()).includes("not in view")) break;
        await wheelTest(session, "up", 1);
      }
      await session.waitForText(new RegExp(`Destination \\(not in view\\): ${f.short("n1")} ⧉`));
      await session.press("pagedown");
      lines = await harness.waitForSnapshot(
        session,
        (text) => text.includes("Enter Rebase") && !text.includes("not in view"),
        15_000,
      );
      const highlighted = (await wheelTestHighlighted(session))[0]!;
      const order = WHEEL_TEST_ORDER.map((name) => f.short(name));
      // A page from n1, never a page from where the view was scrolled to.
      expect(order.indexOf(highlighted)).toBeGreaterThan(order.indexOf(f.short("n1")));
      expect(order.indexOf(highlighted)).toBeLessThan(order.indexOf(f.short("base")));
      expect(wheelTestRows(lines.replace(/^\n/u, "").split("\n"))).toContain(highlighted);
    } finally {
      session.close();
    }
  });

  jjTest("the wheel keeps squash target and pins it", async () => {
    const f = createWheelTestRepo();
    const session = await launchWheelTest(f);
    try {
      await waitForWheelTestHighlight(session, f.short("w"));
      await highlightWheelTest(session, f, "src");
      session.writeRaw("S");
      await session.waitForText(/Pick another revision as the destination/, { timeout: 15_000 });
      await highlightWheelTest(session, f, "tgt");
      await session.waitForText(/Enter Squash/, { timeout: 15_000 });
      const operation = f.operation();
      const start = wheelTestRows(await wheelTestLines(session));
      let pinned: string[] | null = null;
      for (let turn = 0; turn < 10 && !pinned; turn += 1) {
        await wheelTest(session, "up", 1);
        const lines = await wheelTestLines(session);
        if (lines.some((line) => line.includes("Into (not in view):"))) pinned = lines;
        else expect((await wheelTestHighlighted(session))[0]).toBe(f.short("tgt"));
      }
      expect(pinned, "tgt left the view").not.toBeNull();
      const now = wheelTestRows(pinned!);
      expect(start.some((id) => !now.includes(id))).toBe(true);
      expect(now).not.toContain(f.short("tgt"));
      const pinY = pinned!.findIndex((line) => line.includes("Into (not in view):"));
      expect(pinned![pinY]).toBe(
        ` Into (not in view): ${f.short("tgt")} ⧉ · tgt — chosen destination`,
      );
      // The pin sits directly above Squash's own lines, which still offer Enter Squash.
      expect(pinned!.slice(pinY + 1).join("\n")).toContain("Enter Squash");
      expect(await wheelTestHighlighted(session)).toEqual([]);
      expect(f.operation()).toBe(operation);
      await session.press("up");
      await waitForWheelTestHighlight(session, f.short("n1"));
      const back = await harness.waitForSnapshot(
        session,
        (text) => text.includes("Enter Squash") && !text.includes("not in view"),
        15_000,
      );
      expect(back).toContain("Into n1 — newer filler");
      await session.press("escape");
    } finally {
      session.close();
    }
  });

  jjTest("the Squash Into pin's ⧉ copies the change ID it names", async () => {
    const f = createWheelTestRepo();
    const session = await launchWheelTest(f);
    try {
      await waitForWheelTestHighlight(session, f.short("w"));
      await highlightWheelTest(session, f, "src");
      session.writeRaw("S");
      await session.waitForText(/Pick another revision as the destination/, { timeout: 15_000 });
      await highlightWheelTest(session, f, "tgt");
      await session.waitForText(/Enter Squash/, { timeout: 15_000 });
      for (let turn = 0; turn < 10; turn += 1) {
        if ((await session.text()).includes("Into (not in view):")) break;
        await wheelTest(session, "up", 1);
      }
      await harness.waitForSnapshot(
        session,
        (frame) => frame.includes("Into (not in view):") && frame.includes("Enter Squash"),
        10_000,
      );
      const lines = await wheelTestLines(session);
      const y = lines.findIndex((line) => line.includes("Into (not in view):"));
      const changeId = Buffer.from(f.ids.tgt![1]).toString("base64");
      const commitId = Buffer.from(f.ids.tgt![0]).toString("base64");
      const before = session.getRawOutput().split(changeId).length - 1;
      await session.clickAt(lines[y]!.indexOf("⧉"), y);
      const deadline = Date.now() + 10_000;
      while (session.getRawOutput().split(changeId).length - 1 === before && Date.now() < deadline)
        await Bun.sleep(50);
      expect(session.getRawOutput().split(changeId).length - 1).toBe(before + 1);
      expect(session.getRawOutput()).not.toContain(commitId);
      expect(await session.text()).toContain("Enter Squash");
    } finally {
      session.close();
    }
  });

  jjTest("a row's ⧉ only copies during Abandon and Squash, leaving the target", async () => {
    const f = createWheelTestRepo();
    const session = await launchWheelTest(f);
    /** Click `name`'s row `⧉` and wait until its change ID reaches the clipboard. */
    const copyRow = async (name: string) => {
      const lines = await wheelTestLines(session);
      const y = lines.findIndex(
        (line) => line.includes(`${f.short(name)} ⧉`) && !/not in view/u.test(line),
      );
      expect(y, lines.join("\n")).toBeGreaterThanOrEqual(0);
      const copied = Buffer.from(f.ids[name]![1]).toString("base64");
      const before = session.getRawOutput().split(copied).length - 1;
      await session.clickAt(lines[y]!.indexOf(`${f.short(name)} ⧉`) + 9, y);
      const deadline = Date.now() + 10_000;
      while (session.getRawOutput().split(copied).length - 1 === before && Date.now() < deadline)
        await Bun.sleep(50);
      expect(session.getRawOutput().split(copied).length - 1).toBe(before + 1);
      await session.waitIdle({ timeout: 500 });
    };
    const visible = () =>
      f
        .jj("--ignore-working-copy", "log", "--no-graph", "-r", "all()", "-T", 'change_id ++ "\\n"')
        .split(/\s+/u)
        .filter(Boolean);
    try {
      // Squash from src into tgt: copying n1's ID leaves the Into target on tgt.
      await waitForWheelTestHighlight(session, f.short("w"));
      await highlightWheelTest(session, f, "src");
      session.writeRaw("S");
      await session.waitForText(/Pick another revision as the destination/, { timeout: 15_000 });
      await highlightWheelTest(session, f, "tgt");
      await session.waitForText(/Enter Squash/, { timeout: 15_000 });
      await copyRow("n1");
      expect((await wheelTestHighlighted(session))[0]).toBe(f.short("tgt"));
      expect(await session.text()).toContain("Enter Squash");
      await session.press("escape");
      await harness.waitForSnapshot(session, (text) => !text.includes("Esc Cancel"), 15_000);

      // Abandon on n5: copying n3's ID leaves the highlight, the target and Enter on n5.
      await highlightWheelTest(session, f, "n5");
      session.writeRaw("a");
      await session.waitForText(/Enter Abandon/, { timeout: 20_000 });
      await copyRow("n3");
      expect((await wheelTestHighlighted(session))[0]).toBe(f.short("n5"));
      const abandoning = await harness.waitForSnapshot(
        session,
        (text) => text.includes("Enter Abandon"),
        10_000,
      );
      expect(abandoning, abandoning).toMatch(new RegExp(`Abandon · ${f.short("n5")}`, "u"));
      await session.press("enter");
      await session.waitForText(/1 revision was abandoned\./, { timeout: 30_000 });
      expect(visible()).not.toContain(f.ids.n5![1]);
      expect(visible()).toContain(f.ids.n3![1]);
    } finally {
      session.close();
    }
  });

  jjTest(
    "in an 11-row terminal the wheel does nothing while choosing a Rebase destination",
    async () => {
      const f = createWheelTestRepo();
      // At 80x11 Rebase is ready, but the destination's pin would not fit beside it.
      const session = await launchWheelTest(f, 80, 11);
      try {
        await waitForWheelTestHighlight(session, f.short("w"));
        await highlightWheelTest(session, f, "src");
        session.writeRaw("R");
        await session.waitForText(/Esc Cancel/, { timeout: 15_000 });
        await highlightWheelTest(session, f, "n4");
        await session.waitForText(/Enter Rebase/, { timeout: 15_000 });
        const before = await session.text();
        await wheelTest(session, "down", 3);
        await wheelTest(session, "up", 1);
        expect(await session.text()).toBe(before);
        expect((await wheelTestHighlighted(session))[0]).toBe(f.short("n4"));
        await session.press("enter");
        await session.waitForText(/Rebased\./u, { timeout: 30_000 });
        expect(f.parents("src")).toEqual([f.ids.n4![1]]);
      } finally {
        session.close();
      }
    },
  );

  jjTest("captures the Squash Into pin at 73 columns", async () => {
    const f = createWheelTestRepo();
    const session = await launchWheelTest(f, 73, 24);
    try {
      await waitForWheelTestHighlight(session, f.short("w"));
      await highlightWheelTest(session, f, "src");
      session.writeRaw("S");
      await session.waitForText(/Pick another revision as the destination/, { timeout: 15_000 });
      await highlightWheelTest(session, f, "tgt");
      await session.waitForText(/Enter Squash/, { timeout: 15_000 });
      for (let turn = 0; turn < 10; turn += 1) {
        if ((await session.text()).includes("Into (not in view):")) break;
        await wheelTest(session, "up", 1);
      }
      const text = await harness.waitForSnapshot(
        session,
        (frame) => frame.includes("Into (not in view):") && frame.includes("Enter Squash"),
        10_000,
      );
      const pin = text.split("\n").find((line) => line.includes("Into (not in view):"))!;
      expect(pin).toBe(` Into (not in view): ${f.short("tgt")} ⧉ · tgt — chosen destination`);
    } finally {
      session.close();
    }
  });

  jjTest("a wheel-made pin's ⧉ copies the destination and keeps it chosen", async () => {
    const f = createWheelTestRepo();
    const session = await launchWheelTest(f);
    try {
      await readyWheelTestRebase(session, f);
      await wheelTest(session, "up", 6);
      const lines = await wheelTestLines(session);
      const y = lines.findIndex((line) => line.includes("Destination (not in view):"));
      expect(y, lines.join("\n")).toBeGreaterThan(0);
      // The pin's `⧉` copies the full change ID the notice names, never the commit ID.
      const copies = () =>
        session.getRawOutput().split(Buffer.from(f.ids.tgt![1]).toString("base64")).length - 1;
      const before = copies();
      await session.clickAt(lines[y]!.indexOf("⧉"), y);
      const copied = await harness.waitForSnapshot(
        session,
        (text) => text.includes(`Rebase · 1 revision · Copied ${f.short("tgt")}`),
        10_000,
      );
      expect(copies()).toBe(before + 1);
      expect(session.getRawOutput()).not.toContain(Buffer.from(f.ids.tgt![0]).toString("base64"));
      expect(copied).toContain(`Destination (not in view): ${f.short("tgt")} ⧉`);
      expect(copied).toContain("Enter Rebase");
      expect(await wheelTestHighlighted(session)).toEqual([]);
    } finally {
      session.close();
    }
  });

  jjTest("found destination in view has no pin until the wheel scrolls it away", async () => {
    const f = createWheelTestRepo();
    const session = await launchWheelTest(f);
    try {
      await readyWheelTestRebase(session, f);
      session.writeRaw("F");
      await session.waitForText(/Find rebase destination/);
      session.writeRaw(f.short("n3"));
      await session.press("enter");
      await session.waitForText(/Enter Choose/, { timeout: 20_000 });
      await session.press("enter");
      const chosen = await harness.waitForSnapshot(
        session,
        (text) => text.includes("Enter Rebase") && text.includes(`onto ${f.short("n3")}`),
        20_000,
      );
      expect(wheelTestRows(chosen.replace(/^\n/u, "").split("\n"))).toContain(f.short("n3"));
      expect(chosen).not.toContain("not in view");
      await wheelTest(session, "down", 6);
      await session.waitForText(new RegExp(`Destination \\(not in view\\): ${f.short("n3")} ⧉`));
    } finally {
      session.close();
    }
  });

  jjTest(
    "the wheel scrolls without moving the highlight: R, S, a and i act on it off view",
    async () => {
      const f = createWheelTestRepo();
      const session = await launchWheelTest(f);
      try {
        await waitForWheelTestHighlight(session, f.short("w"));
        await highlightWheelTest(session, f, "src");
        await wheelTest(session, "down", 4);
        const offView = wheelTestRowLines(await wheelTestLines(session));
        expect(Object.keys(offView)).not.toContain(f.short("src"));
        expect(await wheelTestHighlighted(session)).toEqual([]);
        const opens: [string, RegExp][] = [
          ["R", /Pick another revision as the destination/],
          ["S", /Pick another revision as the destination/],
          ["a", /Enter Abandon/],
          ["i", /Enter Save/],
        ];
        for (const [key, opened] of opens.filter(([key]) => key !== "i" || describeOffered)) {
          session.writeRaw(key);
          const text = await session.waitForText(opened, { timeout: 20_000 });
          // Each operation names src, the off-view highlight, never a row the view shows.
          if (key === "a") expect(text).toContain(`Abandon · ${f.short("src")}`);
          if (key === "R") expect(text).toContain("Rebase · 1 revision");
          if (key !== "a") {
            // Scroll src back into view to read the row the operation marks.
            await wheelTest(session, "up", 4);
            if (key === "i") await session.type("zz");
            const marked: Record<string, RegExp> = {
              R: /<< move >> src — revision to move/u,
              S: /From src — revision to move/u,
              i: /src — revision to movezz/u,
            };
            const screen = await session.waitForText(marked[key]!, { timeout: 10_000 });
            const named = screen.split("\n").filter((line) => marked[key]!.test(line));
            expect(named, screen).toEqual([expect.stringContaining(`${f.short("src")} ⧉`)]);
            if (key === "i") {
              await session.press("backspace");
              await session.press("backspace");
              await session.waitForText(/src — revision to move +[k-z]{8} ⧉/u);
            }
          }
          await session.press("escape");
          await harness.waitForSnapshot(
            session,
            (screen) => !/Esc Cancel|Enter Save/u.test(screen),
            15_000,
          );
          expect(wheelTestRowLines(await wheelTestLines(session))).toEqual(offView);
        }
        expect(f.parents("src")).toEqual([f.ids.base![1]]);
      } finally {
        session.close();
      }
    },
  );

  jjTest("the wheel scrolls history while Find is open and leaves its match chosen", async () => {
    const f = createWheelTestRepo();
    const session = await launchWheelTest(f);
    try {
      await readyWheelTestRebase(session, f);
      session.writeRaw("F");
      await session.waitForText(/Find rebase destination/);
      session.writeRaw(f.short("o2"));
      await session.press("enter");
      const found = await session.waitForText(/Enter Choose/, { timeout: 20_000 });
      const before = wheelTestRows(found.replace(/^\n/u, "").split("\n"));
      const panel = found.slice(found.indexOf("Find rebase destination"));
      await wheelTest(session, "up", 3);
      const after = await session.text();
      expect(wheelTestRows(after.replace(/^\n/u, "").split("\n"))).not.toEqual(before);
      expect(after.slice(after.indexOf("Find rebase destination"))).toBe(panel);
      expect((await wheelTestHighlighted(session))[0] ?? f.short("tgt")).toBe(f.short("tgt"));
      await session.press("enter");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("Enter Rebase") && text.includes(`${f.short("o2")} ⧉`),
        20_000,
      );
    } finally {
      session.close();
    }
  });

  jjTest("the wheel ends no operation, and Esc restores the opening view", async () => {
    const f = createWheelTestRepo();
    const session = await launchWheelTest(f);
    try {
      // Rebase's destination step: five turns, then Esc puts every row back on its line.
      await waitForWheelTestHighlight(session, f.short("w"));
      await highlightWheelTest(session, f, "src");
      const opening = wheelTestRowLines(await wheelTestLines(session));
      session.writeRaw("R");
      await session.waitForText(/Pick another revision as the destination/, { timeout: 15_000 });
      await wheelTest(session, "down", 5);
      expect(await session.text()).toContain("Esc Cancel");
      await session.press("escape");
      await harness.waitForSnapshot(session, (text) => !text.includes("Esc Cancel"), 15_000);
      expect(wheelTestRowLines(await wheelTestLines(session))).toEqual(opening);

      // R on a highlight scrolled off view keeps the view; Esc puts every row back.
      await highlightWheelTest(session, f, "w");
      await wheelTest(session, "down", 3);
      const offView = wheelTestRowLines(await wheelTestLines(session));
      expect(Object.keys(offView)).not.toContain(f.short("w"));
      session.writeRaw("R");
      await session.waitForText(/Pick another revision as the destination/, { timeout: 15_000 });
      const during = wheelTestRowLines(await wheelTestLines(session));
      for (const [id, y] of Object.entries(during)) expect(y).toBe(offView[id]!);
      await session.press("escape");
      await harness.waitForSnapshot(session, (text) => !text.includes("Esc Cancel"), 15_000);
      expect(wheelTestRowLines(await wheelTestLines(session))).toEqual(offView);

      // A docked result (Abandon refusing two marks) stays docked through the wheel; closing it
      // keeps the scrolled view and restores nothing.
      // ↓ moves one step from the off-view highlight (W) and brings it into view.
      await session.press("down");
      await waitForWheelTestHighlight(session, f.short("src"));
      await highlightWheelTest(session, f, "n5");
      session.writeRaw("m");
      await highlightWheelTest(session, f, "n4");
      session.writeRaw("m");
      await session.waitIdle({ timeout: 500 });
      const before = f.operation();
      session.writeRaw("a");
      const refusal = "This action takes one revision. 2 are marked.";
      const refused = await session.waitForText(
        /This action takes one revision\. 2 are marked\./u,
        {
          timeout: 20_000,
        },
      );
      expect(refused).not.toContain("Enter Abandon");
      const openingRows = wheelTestRowLines(refused.replace(/^\n/u, "").split("\n"));
      // One turn down stays clear of history's end, so a taller body needs no re-clamp.
      await wheelTest(session, "down", 1);
      const scrolled = await wheelTestLines(session);
      expect(scrolled.join("\n")).toContain(refusal);
      const scrolledRows = wheelTestRowLines(scrolled);
      expect(scrolledRows).not.toEqual(openingRows);
      await session.press("escape");
      await harness.waitForSnapshot(session, (text) => !text.includes(refusal), 15_000);
      const closed = wheelTestRowLines(await wheelTestLines(session));
      for (const [id, y] of Object.entries(closed))
        if (id in scrolledRows) expect(y).toBe(scrolledRows[id]!);
      expect(Object.keys(closed)[0]).toBe(Object.keys(scrolledRows)[0]);
      expect(Object.keys(closed).length).toBeGreaterThanOrEqual(Object.keys(scrolledRows).length);
      expect(f.operation()).toBe(before);

      // A finished Rebase result stays docked through the wheel too; closing it keeps the
      // scrolled view and restores nothing.
      await waitForWheelTestHighlight(session, f.short("n4"));
      session.writeRaw("m");
      await highlightWheelTest(session, f, "n5");
      session.writeRaw("m");
      await highlightWheelTest(session, f, "src");
      session.writeRaw("R");
      await session.waitForText(/Pick another revision as the destination/, { timeout: 15_000 });
      await highlightWheelTest(session, f, "tgt");
      await session.waitForText(/Enter Rebase/, { timeout: 15_000 });
      await session.press("enter");
      const rebased = await session.waitForText(/Rebased\./u, { timeout: 30_000 });
      expect(f.parents("src")).toEqual([f.ids.tgt![1]]);
      const resultRows = wheelTestRowLines(rebased.replace(/^\n/u, "").split("\n"));
      await wheelTest(session, "down", 1);
      const resultScrolled = await wheelTestLines(session);
      expect(resultScrolled.join("\n")).toContain("Rebased.");
      const resultScrolledRows = wheelTestRowLines(resultScrolled);
      expect(resultScrolledRows).not.toEqual(resultRows);
      const rebaseOperation = f.operation();
      await session.press("escape");
      await harness.waitForSnapshot(session, (text) => !text.includes("Rebased."), 15_000);
      const dismissed = wheelTestRowLines(await wheelTestLines(session));
      for (const [id, y] of Object.entries(dismissed))
        if (id in resultScrolledRows) expect(y).toBe(resultScrolledRows[id]!);
      expect(Object.keys(dismissed)[0]).toBe(Object.keys(resultScrolledRows)[0]);
      expect(f.operation()).toBe(rebaseOperation);
    } finally {
      session.close();
    }
  });
});
