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
import { expectGroupedTimelineTestColumn } from "../helpers/historyTimeline";
import {
  createHistoryReadFailureRepoTest,
  writeHistoryReadFailureJjTest,
} from "../helpers/historyReadFailureJj";
import {
  createTestTerminalResponder,
  TEST_TERMINAL_PALETTE_A,
} from "../helpers/terminalResponderTest";
import { createPtyHarness } from "./harness";

const harness = createPtyHarness();
const roots: string[] = [];
const jjTest = Bun.which("jj") ? test : test.skip;
setDefaultTimeout(60_000);
afterEach(async () => {
  await harness.cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Create real sibling revisions and a separate working copy with deterministic test configuration. */
function createOperationPtyTestRepo(recoveryCount = 0, withEditor: boolean | "nvim" = false) {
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
) {
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "jj", "--all", "--color", "never", "--no-extensions"],
    cwd: f.cwd,
    env: f.env,
    cols,
    rows,
  });
  await session.waitForText(
    f.recovery.length ? new RegExp(`Recovery ${f.recovery.length - 1}`) : /A source/,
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
  await session.waitForText(kind === "squash" ? / From / : /Choose rebase sources/, {
    timeout: 10_000,
  });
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
        await session.press("up");
        session.writeRaw("a");
        text = await session.waitForText(abandonQuestion(f.source[1], "A source"));
        expect(text).toContain(`Abandon · ${f.source[1].slice(0, 8)} / ${f.source[0].slice(0, 8)}`);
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

describe("real operation selection PTY", () => {
  for (const cols of [80, 120])
    jjTest(
      `Space/checkmark input and I inspection retain exact selection at ${cols} columns`,
      async () => {
        const f = createOperationPtyTestRepo();
        const session = await launchOperationPtyTest(f, cols);
        try {
          await beginOperationPtyTest(session, "rebase");
          expectGroupedTimelineTestColumn(await session.text(), ["A source", "C base"], 7);
          await session.press("space");
          let text = await session.waitForText(/0 selected/);
          expect(text).not.toContain("Enter Continue");
          await session.press("enter");
          expect(await session.text()).toContain("Choose rebase sources");
          await session.press("space");
          await session.waitForText(/1 selected/);
          await session.click("C base");
          await session.press("space");
          await session.waitForText(/2 selected/);
          await clickOperationTestCell(session, "B destination", 3, 2);
          expect(await session.text()).toContain("2 selected");
          await clickOperationTestCell(session, "B destination", 3);
          await session.waitForText(/3 selected/);
          await clickOperationTestCell(session, "B destination", 3);
          await session.waitForText(/2 selected/);
          text = await session.text();
          expect(text.split("\n").find((line) => line.includes("C base"))).toMatch(/>.*✓/);
          await session.click("B destination");
          session.writeRaw("I");
          await session.waitForText(/export const destination = true/, { timeout: 15_000 });
          expect(await session.text()).not.toContain("Choose rebase sources");
          await session.press("q");
          text = await session.waitForText(/Choose rebase sources/, { timeout: 15_000 });
          expect(text).toContain("2 selected");
          expect(text.split("\n").find((line) => line.includes("B destination"))).toMatch(/>/);
          await session.press("escape");
          text = await harness.waitForSnapshot(
            session,
            (text) => !text.includes("Choose rebase sources") && text.includes("Jujutsu history"),
            10_000,
          );
          expect(text).not.toContain("✓");
          expectGroupedTimelineTestColumn(text, ["A source", "C base"], 3);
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
  jjTest(
    "real Rebase After, Details and empty toggle share one preparation/Apply/readback flow",
    async () => {
      const f = createOperationPtyTestRepo();
      const session = await launchOperationPtyTest(f, 80);
      try {
        await beginOperationPtyTest(session, "rebase");
        await session.press("enter");
        await session.waitForText(/Choose rebase destination/);
        await session.click("B destination");
        session.writeRaw("A");
        await session.waitForText(/\[After\]/);
        await session.press("enter");
        await session.waitForText(/Confirm rebase/, { timeout: 15_000 });
        await session.waitForText(/abandon if empty: off/);
        expect(await session.text()).toContain("Scroll");
        await session.press("end");
        expect(await session.text()).toContain("Other tools can still");
        await session.press("home");
        session.writeRaw("s");
        await session.waitForText(/abandon if empty: on/, { timeout: 15_000 });
        await session.click("Details");
        await session.waitForText(/Action details/);
        await session.press("end");
        await session.waitIdle();
        expect(await session.text()).toContain("Provider preview");
        await session.press("enter");
        await session.waitForText(/Confirm rebase/);
        await session.click("Apply");
        const result = await harness.waitForSnapshot(
          session,
          (text) =>
            text.includes("Action result") &&
            text.includes("Moved ") &&
            text.includes("Details") &&
            !text.includes("Running action"),
          20_000,
        );
        expect(result).toContain("Action result");
        expect(result).not.toContain("✓");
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
    },
  );
  jjTest(
    "narrow/short resize keeps destination Cancel and blocks hidden confirmation Apply",
    async () => {
      const f = createOperationPtyTestRepo();
      const session = await launchOperationPtyTest(f);
      try {
        await beginOperationPtyTest(session, "rebase");
        await session.press("enter");
        session.resize({ cols: 28, rows: 12 });
        let text = await session.waitForText(/Esc Cancel/);
        expect(text).toContain("Source:");
        session.resize({ cols: 80, rows: 24 });
        await session.click("B destination");
        await session.press("enter");
        await session.waitForText(/Confirm rebase/, { timeout: 15_000 });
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
        await session.waitForText(/Terminal is too/);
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
    "explicit source-phase refresh retains missing intent and recovery copies original IDs",
    async () => {
      const f = createOperationPtyTestRepo(12);
      const session = await launchOperationPtyTest(f, 80, 18);
      try {
        await session.click("Recovery 11");
        session.writeRaw("R");
        await session.waitForText(/1 selected/);
        for (let i = 0; i < 11; i++) {
          await session.press("down");
          await session.press("space");
        }
        await session.waitForText(/12 selected/);
        f.jj("abandon", "-r", 'description(glob:"Recovery *")');
        await session.press(["ctrl", "r"]);
        let text = await session.waitForText(/Resolve your marks/, { timeout: 15_000 });
        expect(text).toContain("12 selected");
        expect(text).not.toContain("Enter Continue");
        await session.press("r");
        await session.waitForText(/Review marks/);
        await harness.pressAndWaitForSnapshot(session, "pagedown", (snapshot) =>
          snapshot.includes(`> ${f.recovery[8]!}`),
        );
        await harness.pressAndWaitForSnapshot(session, "y", (snapshot) =>
          snapshot.includes(`Copied ${f.recovery[8]!.slice(0, 8)}`),
        );
        expect(session.getRawOutput()).toContain(Buffer.from(f.recovery[8]!).toString("base64"));
        await session.press("end");
        await session.waitIdle();
        text = await session.text();
        expect(text).toContain("Recovery");
        await session.press("r");
        text = await session.waitForText(/0 selected/);
        expect(text).toContain("Choose rebase sources");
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

  jjTest("edits written after the ready line read as case 1", async () => {
    const f = createAbandonNoticePtyTestRepo();
    const session = await launchAbandonNoticePtyTest(f);
    try {
      session.writeRaw("a");
      await session.waitForText(ABANDON_QUESTION, { timeout: 15_000 });
      writeFileSync(join(f.cwd, "notes.txt"), "late note\n");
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
      (text) => !text.includes("History out of date") && !text.includes("R1 older"),
      15_000,
    );
    expect(text).toContain("R2 newer");
    expect(text).not.toContain("History couldn’t be refreshed.");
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
