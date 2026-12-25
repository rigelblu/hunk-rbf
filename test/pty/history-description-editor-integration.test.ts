/** Verify full editor ownership and return through the real history, provider and native PTY. */
import {
  appendFileSync,
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createJjRecoveryTestRepo } from "../helpers/jjRecoveryTestRepo";
import { createPtyHarness } from "./harness";

const harness = createPtyHarness();
const repos: ReturnType<typeof createJjRecoveryTestRepo>[] = [];
const nativeTest = Bun.which("jj") && process.platform === "darwin" ? test : test.skip;
setDefaultTimeout(60_000);
afterEach(async () => {
  await harness.cleanup();
  for (const repo of repos.splice(0)) repo.dispose();
});

/** Open a controllable native editor; its single-key protocol is only a test fixture, not usability evidence. */
async function openEditorTest(cols = 80, hunkConfig?: string, editorCommand?: string[]) {
  const repo = createJjRecoveryTestRepo();
  repos.push(repo);
  repo.run(["new", "-m", "ancestor context"]);
  repo.run(["new", "-m", "third\n\nstored body"]);
  const script = join(repo.root, "editor.ts");
  const launches = join(repo.root, "editor-starts");
  const initialBuffer = join(repo.root, "initial-buffer");
  writeFileSync(
    script,
    `
    import { appendFileSync } from "node:fs";
    const file = process.argv.at(-1)!;
    appendFileSync(${JSON.stringify(launches)}, "start\\n");
    await Bun.write(${JSON.stringify(initialBuffer)}, await Bun.file(file).text());
    process.stdin.setRawMode(true);
    const generation = (await Bun.file(${JSON.stringify(launches)}).text()).trim().split("\\n").length;
    process.stdout.write("\\nNATIVE_EDITOR_READY_" + generation + "\\n");
    process.stdout.on("resize", () => process.stdout.write("\\nNATIVE_SIZE=" + process.stdout.columns + "\\n"));
    process.stdin.on("data", async (bytes) => {
      if (bytes.toString().includes("s")) { await Bun.write(file, "full edited title\\n\\nfull edited body\\n"); process.exit(0); }
      if (bytes.toString().includes("n")) process.exit(0);
      if (bytes.toString().includes("f")) process.exit(7);
    });
    process.stdin.resume();
  `,
  );
  const env: Record<string, string | undefined> = { ...repo.env };
  if (hunkConfig) {
    const configHome = join(repo.root, "hunk-config");
    mkdirSync(join(configHome, "hunk"), { recursive: true });
    writeFileSync(join(configHome, "hunk", "config.toml"), hunkConfig);
    env.XDG_CONFIG_HOME = configHome;
  }
  appendFileSync(
    join(repo.root, "config.toml"),
    `\n[ui]\neditor=${JSON.stringify(editorCommand ?? [process.execPath, script])}\n`,
  );
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "jj", "--no-extensions", "--color", "never"],
    cwd: repo.dir,
    env,
    cols,
    rows: 24,
  });
  await session.waitForText("third", { timeout: 20_000 });
  return { repo, session, launches, initialBuffer };
}

/** Observe reclaimed normal history rather than a completion notice or an old native editor frame. */
async function waitForEditorReturnTest(
  session: Awaited<ReturnType<typeof openEditorTest>>["session"],
) {
  await session.waitForText(/m (?:Select|Unselect)/, { timeout: 20_000 });
  await session.waitIdle();
  const frame = await session.text();
  expect(frame).not.toContain("Description saved.");
  expect(frame).not.toContain("Description unchanged.");
  expect(frame).not.toContain("Esc Dismiss");
  expect(frame).not.toContain("History refreshed.");
  expect(frame).not.toContain("NATIVE_EDITOR_READY");
}

for (const cols of [80, 120])
  nativeTest(
    `E hands off once and returns directly to history after native save at ${cols}`,
    async () => {
      const { repo, session } = await openEditorTest(cols);
      await session.press(["shift", "e"]);
      await session.waitForText("NATIVE_EDITOR_READY", { timeout: 20_000 });
      await session.press("s");
      await waitForEditorReturnTest(session);
      expect(repo.description()).toBe("full edited title");
      const frame = await session.text();
      expect(frame).toContain("ancestor context");
      expect(frame).not.toContain("Press any key");
      expect(frame).not.toContain("Apply");
      await session.press("q");
    },
  );

nativeTest(
  "editor failure returns without generic native acknowledgement and closes without another write",
  async () => {
    const { repo, session } = await openEditorTest();
    const before = repo.operation();
    await session.press(["shift", "e"]);
    await session.waitForText("NATIVE_EDITOR_READY", { timeout: 20_000 });
    await session.press("f");
    await session.waitForText("Editor failed. Description unchanged.", { timeout: 20_000 });
    expect(await session.text()).not.toContain("Press any key");
    expect(repo.operation()).toBe(before);
    await session.press("escape");
    await session.press("q");
  },
);

nativeTest(
  "remapped full edit owns q, paste and resize in a light terminal and starts only once",
  async () => {
    const { repo, session, launches } = await openEditorTest(
      80,
      'theme="github-light-default"\n[keybindings]\n"hunk.history.editDescription"="ctrl+e"\n',
    );
    await session.press(["ctrl", "e"]);
    await session.waitForText("NATIVE_EDITOR_READY", { timeout: 20_000 });
    await session.press("q");
    session.writeRaw("\x1b[200~E q 界\x1b[201~");
    session.resize({ cols: 120, rows: 24 });
    await session.waitForText("NATIVE_SIZE=120", { timeout: 20_000 });
    await session.press("n");
    await waitForEditorReturnTest(session);
    expect(readFileSync(launches, "utf8")).toBe("start\n");
    expect(repo.description()).toBe("third");
    await session.press("q");
  },
);

nativeTest(
  "the actual E command edits the highlighted revision while preserving a different marked revision",
  async () => {
    const { repo, session } = await openEditorTest();
    await session.press("m");
    await session.press("down");
    await session.press(["shift", "e"]);
    await session.waitForText("NATIVE_EDITOR_READY", { timeout: 20_000 });
    await session.press("s");
    await waitForEditorReturnTest(session);
    expect(repo.description()).toBe("third");
    expect(
      repo.run([
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        "@-",
        "-T",
        "description.first_line()",
      ]),
    ).toBe("full edited title");
    await session.press("q");
  },
);

for (const marked of [false, true])
  nativeTest(
    `actual E refuses a review range with marked=${marked} and preserves native history`,
    async () => {
      const { repo, session, launches } = await openEditorTest();
      const before = repo.operation();
      if (marked) await session.press("m");
      await session.press("v");
      await session.press("down");
      await session.waitForText("Review range: 2", { timeout: 20_000 });
      await session.press(["shift", "e"]);
      await session.waitForText("Leave the review range to edit a description.", {
        timeout: 20_000,
      });
      expect(existsSync(launches)).toBe(false);
      expect(repo.operation()).toBe(before);
      if (marked) expect(await session.text()).toContain("Selected");
      await session.press("escape");
      await session.press("q");
    },
  );

nativeTest(
  "actual E edits one highlighted revision with plural ordinary marks intact",
  async () => {
    const { repo, session } = await openEditorTest();
    await session.press("m");
    await session.press("down");
    await session.press("m");
    await session.press(["shift", "e"]);
    await session.waitForText("NATIVE_EDITOR_READY", { timeout: 20_000 });
    await session.press("s");
    await waitForEditorReturnTest(session);
    expect(repo.description()).toBe("third");
    expect(
      repo.run([
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        "@-",
        "-T",
        "description.first_line()",
      ]),
    ).toBe("full edited title");
    const frame = await session.text();
    expect(frame.split("\n").filter((line) => line.includes("Selected"))).toHaveLength(2);
    await session.press("q");
  },
);

nativeTest(
  "short Commit menu keeps Abandon reachable by wheel and primary click after adding full edit",
  async () => {
    const { repo, session } = await openEditorTest(32);
    const before = repo.operation();
    session.resize({ cols: 32, rows: 11 });
    await session.press("f10");
    await session.click("Commit");
    for (let i = 0; i < 10 && !(await session.text()).includes("Abandon revision…"); i++) {
      session.writeRaw("\x1b[<65;4;4M");
      await session.text();
    }
    await session.click("Abandon revision…");
    await session.waitForText("Resize", { timeout: 20_000 });
    expect(repo.operation()).toBe(before);
    await session.press("escape");
    await session.press("q");
  },
);

for (const [program, args] of [
  ["nvim", ["--clean", "-n", "-i", "NONE"]],
  ["vim", ["-Nu", "NONE", "-n", "-i", "NONE"]],
] as const) {
  const realEditorTest =
    process.platform === "darwin" && Bun.which("jj") && Bun.which(program) ? test : test.skip;
  realEditorTest(
    `actual ${program} configured by JJ edits the full message and returns with no extra Hunk step`,
    async () => {
      const { repo, session } = await openEditorTest(80, undefined, [Bun.which(program)!, ...args]);
      await session.press(["shift", "e"]);
      await session.waitForText("stored body", { timeout: 20_000 });
      session.writeRaw(
        `\x1bggdGiActual ${program} title\r\rActual ${program} body café 界\r\x1b:wq\r`,
      );
      await waitForEditorReturnTest(session);
      expect(
        repo.run(["--ignore-working-copy", "log", "--no-graph", "-r", "@", "-T", "description"]),
      ).toBe(`Actual ${program} title\n\nActual ${program} body café 界`);
      expect(await session.text()).not.toContain("Press any key");
      await session.press("q");
    },
  );
}

nativeTest(
  "Commit full edit protects the inline draft and discard opens only stored text",
  async () => {
    const { repo, session } = await openEditorTest();
    await session.press("e");
    await session.waitForText("Enter Save", { timeout: 20_000 });
    await session.type(" unsaved E");
    await session.press("f10");
    await session.click("Commit");
    await session.click("Edit full description…");
    await session.waitForText("Discard summary?", { timeout: 20_000 });
    await session.press("enter");
    await session.waitForText("Enter Save");
    expect(repo.description()).toBe("third");
    await session.press("f10");
    await session.click("Commit");
    await session.click("Edit full description…");
    await session.waitForText("Discard summary?");
    await session.press("d");
    await session.waitForText("NATIVE_EDITOR_READY", { timeout: 20_000 });
    await session.press("n");
    await waitForEditorReturnTest(session);
    expect(repo.description()).toBe("third");
    await session.press("q");
  },
);

/**
 * Report whether history shows `expected` as a title and, unless `expected` is `edited`, no longer
 * shows `edited`'s title.
 */
function showsDescriptionTest(text: string, expected: string, edited: string) {
  const title = (description: string) => description.split("\n")[0] || "(no description set)";
  return text.includes(title(expected)) && (expected === edited || !text.includes(title(edited)));
}

/** Exercise editor handoff and recovery defaults in the same retained native history session. */
nativeTest(
  "full editor save composes with quiet u/r recovery and another editor visit",
  async () => {
    const { repo, session, launches } = await openEditorTest(80);
    const description = () =>
      repo
        .run([
          "--ignore-working-copy",
          "--at-op",
          "@",
          "log",
          "-r",
          "@",
          "--no-graph",
          "-T",
          "description",
        ])
        .trim();
    const original = description();
    await session.press(["shift", "e"]);
    await session.waitForText("NATIVE_EDITOR_READY_1", { timeout: 20_000 });
    await session.press("s");
    await waitForEditorReturnTest(session);
    await session.waitIdle();
    const edited = description();
    expect(edited).toBe("full edited title\n\nfull edited body");
    for (const [key, expected] of [
      ["u", original],
      ["r", edited],
    ] as const) {
      await session.press(key);
      await session.waitForText(key === "u" ? /Enter Undo/ : /Enter Redo/, { timeout: 20_000 });
      await session.press("enter");
      const deadline = Date.now() + 15_000;
      while (description() !== expected) {
        if (Date.now() > deadline)
          throw new Error(
            `${key} did not restore the full native description: ${JSON.stringify({ expected, actual: description(), frame: await session.text() })}`,
          );
        await Bun.sleep(40);
      }
      // Native head readback can precede history refresh; observe the new row before another key.
      await harness.waitForSnapshot(
        session,
        (text) => showsDescriptionTest(text, expected, edited),
        Math.max(1, deadline - Date.now()),
      );
      await session.waitIdle();
      const frame = await session.text();
      expect(frame).not.toContain("Undo repository operation");
      expect(frame).not.toContain("Redo repository operation");
      expect(frame).not.toContain("Undo completed.");
      expect(frame).not.toContain("Redo completed.");
      expect(frame).not.toContain("Details");
    }
    await session.press(["shift", "e"]);
    await session.waitForText("NATIVE_EDITOR_READY_2", { timeout: 20_000 });
    const beforeNoop = repo.operation();
    await session.press("n");
    await waitForEditorReturnTest(session);
    expect(description()).toBe(edited);
    expect(repo.operation()).toBe(beforeNoop);
    expect(readFileSync(launches, "utf8")).toBe("start\nstart\n");
    await session.press("q");
  },
);

nativeTest(
  "live JJ switch keeps creation native editor and recovery in the selected checkout",
  async () => {
    const { repo: beta, session } = await openEditorTest();
    const alpha = createJjRecoveryTestRepo();
    repos.push(alpha);
    alpha.run(["describe", "-m", "alpha switch origin"]);
    symlinkSync(alpha.dir, join(beta.root, "alpha"), "dir");
    symlinkSync(beta.dir, join(beta.root, "beta"), "dir");
    const description = (repo: typeof alpha) =>
      repo.run([
        "--ignore-working-copy",
        "--at-op",
        "@",
        "log",
        "-r",
        "@",
        "--no-graph",
        "-T",
        "description",
      ]);
    let original = description(alpha);
    const edited = "full edited title\n\nfull edited body";
    const betaHead = beta.operation();
    const betaDescription = description(beta);

    await session.press(["ctrl", "o"]);
    await session.waitForText("Switch repository…", { timeout: 20_000 });
    await session.waitForText("2 repositories found", { timeout: 20_000 });
    await session.type("alpha");
    await session.waitForText("Filter: alpha", { timeout: 20_000 });
    await session.waitForText(/> alpha\s+JJ/, { timeout: 20_000 });
    await session.waitForText("Enter Open", { timeout: 20_000 });
    await session.press("enter");
    await session.waitForText("alpha switch origin", { timeout: 20_000 });
    const alphaParent = alpha.run([
      "--ignore-working-copy",
      "log",
      "-r",
      "@",
      "--no-graph",
      "-T",
      "commit_id",
    ]);
    const beforeCreate = alpha.operation();
    const betaFile = readFileSync(join(beta.dir, "note.txt"), "utf8");
    await session.press("n");
    const createDeadline = Date.now() + 20_000;
    while (alpha.operation() === beforeCreate) {
      if (Date.now() > createDeadline)
        throw new Error("Selected checkout creation recorded no native operation");
      await Bun.sleep(50);
    }
    expect(
      alpha.run(["--ignore-working-copy", "log", "-r", "@-", "--no-graph", "-T", "commit_id"]),
    ).toBe(alphaParent);
    const createdId = alpha
      .run(["--ignore-working-copy", "log", "-r", "@", "--no-graph", "-T", "change_id"])
      .slice(0, 8);
    await session.waitForText(createdId, { timeout: 20_000 });
    await session.waitForText(/m Select/, { timeout: 20_000 });
    await session.waitIdle();
    original = description(alpha);
    expect(original).toBe("");
    expect(beta.operation()).toBe(betaHead);
    expect(description(beta)).toBe(betaDescription);
    expect(readFileSync(join(beta.dir, "note.txt"), "utf8")).toBe(betaFile);
    await session.press(["shift", "e"]);
    await session.waitForText("NATIVE_EDITOR_READY_1", { timeout: 20_000 });
    await session.press("s");
    await waitForEditorReturnTest(session);
    expect(description(alpha)).toBe(edited);
    expect(beta.operation()).toBe(betaHead);
    expect(description(beta)).toBe(betaDescription);

    for (const [key, expected] of [
      ["u", original],
      ["r", edited],
    ] as const) {
      await session.press(key);
      await session.waitForText(key === "u" ? /Enter Undo/ : /Enter Redo/, { timeout: 20_000 });
      await session.press("enter");
      const recoveryDeadline = Date.now() + 20_000;
      while (description(alpha) !== expected) {
        if (Date.now() > recoveryDeadline)
          throw new Error("Selected checkout recovery did not restore its full description");
        await Bun.sleep(50);
      }
      await harness.waitForSnapshot(
        session,
        (text) => showsDescriptionTest(text, expected, edited),
        Math.max(1, recoveryDeadline - Date.now()),
      );
      await session.waitIdle();
      expect(description(alpha)).toBe(expected);
      const frame = await session.text();
      for (const notice of [
        "Undo repository operation",
        "Redo repository operation",
        "Undo completed.",
        "Redo completed.",
        "Details",
      ])
        expect(frame).not.toContain(notice);
    }
    await session.press(["shift", "e"]);
    await session.waitForText("NATIVE_EDITOR_READY_2", { timeout: 20_000 });
    const beforeNoop = alpha.operation();
    await session.press("n");
    await waitForEditorReturnTest(session);
    expect(description(alpha)).toBe(edited);
    expect(alpha.operation()).toBe(beforeNoop);
    expect(beta.operation()).toBe(betaHead);
    expect(description(beta)).toBe(betaDescription);

    await session.press(["ctrl", "o"]);
    await session.waitForText("Switch repository…", { timeout: 20_000 });
    await session.waitForText("2 repositories found", { timeout: 20_000 });
    await session.type("beta");
    await session.waitForText("Filter: beta", { timeout: 20_000 });
    await session.waitForText(/> beta\s+JJ/, { timeout: 20_000 });
    await session.waitForText("Enter Open", { timeout: 20_000 });
    await session.press("enter");
    await session.waitForText("third", { timeout: 20_000 });
    expect(readFileSync(join(beta.dir, "note.txt"), "utf8")).toBe(betaFile);
    expect(beta.operation()).toBe(betaHead);
    expect(description(beta)).toBe(betaDescription);
    await session.press("q");
  },
);
