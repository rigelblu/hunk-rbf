import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createJjRecoveryTestRepo } from "../helpers/jjRecoveryTestRepo";
import { createPtyHarness } from "./harness";
const harness = createPtyHarness();
const repos: ReturnType<typeof createJjRecoveryTestRepo>[] = [];
const nativeTest = Bun.which("jj") ? test : test.skip;
setDefaultTimeout(60_000);
afterEach(async () => {
  await harness.cleanup();
  for (const r of repos.splice(0)) r.dispose();
});
/** Launch the actual CLI/provider in an isolated native repository. */
async function launchRecoveryTest(cols = 80, dirty = false, empty = false) {
  const repo = createJjRecoveryTestRepo();
  repos.push(repo);
  if (dirty) {
    repo.run(["undo"]);
    writeFileSync(join(repo.dir, "note.txt"), "pending work\n");
  }
  const initialHead = repo.operation();
  const session = await harness.launchHunk({
    args: [
      "log",
      "--vcs",
      "jj",
      "--no-extensions",
      "--color",
      "never",
      ...(empty ? ["none()"] : []),
    ],
    cwd: repo.dir,
    env: repo.env,
    cols,
    rows: 30,
  });
  await session.waitForText(empty ? /No (?:commits|revisions)/ : dirty ? /second/ : /third/, {
    timeout: 15_000,
  });
  expect(repo.operation()).toBe(initialHead);
  return { repo, session };
}

/** Open the actual Commit menu and observe its recovery group before activation. */
async function openRecoveryTestMenu(
  session: Awaited<ReturnType<typeof launchRecoveryTest>>["session"],
) {
  await harness.pressAndWaitForText(session, "f10", /Refresh history.*Ctrl\+R/, {
    timeout: 5_000,
  });
  const menu = await harness.clickAndWaitForSnapshot(
    session,
    /(?:^| )Commit(?: |$)/,
    (text) =>
      /(?:^|[│ ])Undo +u +(?:│|$)/m.test(text) &&
      /(?:^|[│ ])Redo +r +(?:│|$)/m.test(text) &&
      text.includes("Squash revision"),
    { timeout: 5_000 },
  );
  expect(menu.indexOf("Undo")).toBeLessThan(menu.indexOf("Redo"));
  expect(menu.indexOf("Redo")).toBeLessThan(menu.indexOf("Squash revision"));
}
/** Observe the underlying native result for filtered-empty history without a UI-only success marker. */
async function waitForRecoveryTestDescription(
  repo: ReturnType<typeof createJjRecoveryTestRepo>,
  expected: string,
) {
  const deadline = Date.now() + 15_000;
  while (repo.description() !== expected) {
    if (Date.now() > deadline) throw new Error(`Recovery did not restore ${expected}`);
    await Bun.sleep(40);
  }
}

/** Match the question's key line for one direction. */
const recoveryKeys = (direction: "Undo" | "Redo") => new RegExp(`Enter ${direction} · Esc Cancel`);

/** Wait for the footer question, check that nothing has run, then answer it with Enter. */
async function confirmRecoveryTest(
  repo: ReturnType<typeof createJjRecoveryTestRepo>,
  session: Awaited<ReturnType<typeof launchRecoveryTest>>["session"],
  direction: "Undo" | "Redo",
) {
  const head = repo.operation();
  await session.waitForText(recoveryKeys(direction), { timeout: 15_000 });
  expect(repo.operation()).toBe(head);
  await session.press("enter");
}

/** Read the change id JJ shows for the working-copy revision. */
function currentChangeId(repo: ReturnType<typeof createJjRecoveryTestRepo>) {
  return repo.run([
    "--ignore-working-copy",
    "log",
    "-r",
    "@",
    "--no-graph",
    "-T",
    "change_id.shortest(8)",
  ]);
}

for (const cols of [40, 80, 120])
  nativeTest(
    `Commit-menu recovery asks first, then repeats quietly at ${cols} columns`,
    async () => {
      const { repo, session } = await launchRecoveryTest(cols);
      const frames: string[] = [];
      const stop = session.subscribe(() =>
        frames.push(
          session
            .getTerminalData()
            .lines.map((l) => l.spans.map((s) => s.text).join(""))
            .join("\n"),
        ),
      );
      for (const [index, [direction, expected]] of [
        ["Undo", "second"],
        ["Undo", "first"],
        ["Redo", "second"],
        ["Redo", "third"],
      ].entries()) {
        await openRecoveryTestMenu(session);
        if (cols === 80 && index === 0) await session.press("enter");
        else await session.click(new RegExp(`(?:^|[│ ])${direction} +[ur] +(?:│|$)`));
        await confirmRecoveryTest(repo, session, direction as "Undo" | "Redo");
        await session.waitForText(expected!, { timeout: 15_000 });
        await waitForRecoveryTestDescription(repo, expected!);
        await session.waitIdle();
        const visible = await session.text();
        expect(visible).not.toContain("completed.");
        expect(visible).not.toContain("History refreshed.");
        expect(visible).not.toContain("Details");
        expect(visible).not.toContain("Esc Dismiss");
      }
      stop();
      expect(frames.length).toBeGreaterThan(0);
      const history = frames.join("\n");
      for (const removed of [
        "Undo repository operation",
        "Redo repository operation",
        "Native target:",
        "Restore state ",
        "Preparing action…",
        "Running action…",
        "Undo completed.",
        "Redo completed.",
        "History refreshed.",
      ])
        expect(history).not.toContain(removed);
      await session.press("q");
    },
  );

nativeTest("dirty Redo refuses inline and preserves pending files and operation head", async () => {
  const { repo, session } = await launchRecoveryTest(80, true);
  const head = repo.operation();
  await openRecoveryTestMenu(session);
  await session.click(/(?:^|[│ ])Redo +r +(?:│|$)/);
  await session.waitForText("Error: Nothing to redo", { timeout: 15_000 });
  const visible = await session.text();
  expect(visible).toContain("Error: Nothing to redo");
  expect(visible).not.toContain("unrecorded changes");
  expect(visible).not.toContain("may make Redo unavailable");
  expect(visible).toContain("Esc Close");
  expect(visible).not.toContain("Details");
  expect(visible).not.toContain("Undo repository operation");
  expect(visible).not.toContain("Redo repository operation");
  expect(repo.operation()).toBe(head);
  expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("pending work\n");
  await session.press("escape");
  await session.waitIdle();
  expect(await session.text()).not.toContain("Error: Nothing to redo");
  await session.press("q");
});

nativeTest("Commit recovery asks first with an empty filtered history", async () => {
  const { repo, session } = await launchRecoveryTest(80, false, true);
  await openRecoveryTestMenu(session);
  await session.click(/(?:^|[│ ])Undo +u +(?:│|$)/);
  await confirmRecoveryTest(repo, session, "Undo");
  await waitForRecoveryTestDescription(repo, "second");
  await session.waitIdle();
  const visible = await session.text();
  expect(visible).toMatch(/No (?:commits|revisions)/);
  expect(visible).not.toContain("completed.");
  expect(visible).not.toContain("Undo repository operation");
  await session.press("q");
});

for (const cols of [40, 80, 120])
  nativeTest(
    `u/r keyboard recovery and Ctrl+R refresh retain quiet native results at ${cols} columns`,
    async () => {
      const { repo, session } = await launchRecoveryTest(cols);
      for (const [key, expected] of [
        ["u", "second"],
        ["u", "first"],
        ["r", "second"],
        // The operation before this Redo is an Undo, which JJ restores past.
        ["u", "first"],
        ["r", "second"],
        ["r", "third"],
      ] as const) {
        await session.press(key);
        await confirmRecoveryTest(repo, session, key === "u" ? "Undo" : "Redo");
        await waitForRecoveryTestDescription(repo, expected);
        await session.waitForText(expected, { timeout: 15_000 });
        await session.waitIdle();
        const visible = await session.text();
        expect(visible).not.toContain("completed.");
        expect(visible).not.toContain("History refreshed.");
        expect(visible).not.toContain("Details");
        expect(visible).not.toContain("repository operation");
      }
      const head = repo.operation();
      await session.press(["ctrl", "r"]);
      await session.waitForText("History refreshed.", { timeout: 15_000 });
      expect(repo.operation()).toBe(head);
      expect(repo.description()).toBe("third");
      await session.press("escape");
      await openRecoveryTestMenu(session);
      expect(await session.text()).toMatch(/Undo +u/);
      expect(await session.text()).toMatch(/Redo +r/);
      await session.press("escape");
      await session.press("f10");
      expect(await session.text()).toMatch(/Refresh history +Ctrl\+R/);
      await session.press("escape");
      await session.press("q");
    },
  );

/** Repeat `key` as a held key does, for `holdMs` after the question shows. */
async function holdKeyTest(
  session: Awaited<ReturnType<typeof launchRecoveryTest>>["session"],
  key: string,
  direction: "Undo" | "Redo",
  holdMs = 3_000,
) {
  const deadline = Date.now() + 15_000;
  const isAsking = () =>
    session
      .getTerminalData()
      .lines.some((line) =>
        recoveryKeys(direction).test(line.spans.map((span) => span.text).join("")),
      );
  let askedAt: number | null = null;
  // Keep holding long after the question is up, as a long press does.
  while (askedAt === null || Date.now() - askedAt < holdMs) {
    if (askedAt === null && Date.now() > deadline)
      throw new Error(`Holding ${key} did not open the ${direction} question`);
    session.writeRaw(key);
    await Bun.sleep(30);
    if (askedAt === null && isAsking()) askedAt = Date.now();
  }
  await session.waitIdle();
}

nativeTest(
  "holding u or r opens one question and runs nothing, then Enter runs exactly one",
  async () => {
    const { repo, session } = await launchRecoveryTest(80);
    const head = repo.operation();
    await holdKeyTest(session, "u", "Undo");
    expect(repo.operation()).toBe(head);
    expect(repo.description()).toBe("third");
    await session.press("enter");
    await waitForRecoveryTestDescription(repo, "second");
    await session.waitForText("second", { timeout: 15_000 });
    await session.waitIdle();
    const afterUndo = repo.operation();
    // Redo now has something to bring back; holding `r` asks once and changes nothing.
    await holdKeyTest(session, "r", "Redo");
    expect(repo.operation()).toBe(afterUndo);
    expect(repo.description()).toBe("second");
    await session.press("enter");
    await waitForRecoveryTestDescription(repo, "third");
    await session.waitForText("third", { timeout: 15_000 });
    await session.waitIdle();
    expect(await session.text()).not.toContain("Error:");
    await session.press("q");
  },
);

for (const cols of [40, 80, 120])
  nativeTest(
    `r refuses pending files with only the native-style reason at ${cols} columns`,
    async () => {
      const { repo, session } = await launchRecoveryTest(cols, true);
      const head = repo.operation();
      await session.press("r");
      await session.waitForText("Error: Nothing to redo", { timeout: 15_000 });
      const visible = await session.text();
      expect(visible).toContain("Esc Close");
      expect(visible).not.toContain("unrecorded changes");
      expect(visible).not.toContain("Handle those files");
      expect(visible).not.toContain("may make Redo unavailable");
      expect(repo.operation()).toBe(head);
      expect(repo.description()).toBe("second");
      expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("pending work\n");
      await session.press("escape");
      await harness.waitForSnapshot(
        session,
        (text) => !text.includes("Error: Nothing to redo"),
        15_000,
      );
      await session.press("q");
    },
  );

/** Launch the actual CLI after `setup` has shaped the repository, then wait for `ready` in history. */
async function launchSnapshotTest(
  setup: (repo: ReturnType<typeof createJjRecoveryTestRepo>) => void,
  ready: string,
  cols = 120,
  rows = 24,
) {
  const repo = createJjRecoveryTestRepo();
  repos.push(repo);
  setup(repo);
  const head = repo.operation();
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "jj", "--no-extensions", "--color", "never"],
    cwd: repo.dir,
    env: repo.env,
    cols,
    rows,
  });
  await session.waitForText(ready, { timeout: 15_000 });
  expect(repo.operation()).toBe(head);
  return { repo, session, head };
}

/** Assert the inline refusal shows with Esc Close, then close it and stay in history. */
async function expectUndoRefusedTest(
  session: Awaited<ReturnType<typeof launchSnapshotTest>>["session"],
  message: string,
  alsoShown: RegExp[] = [],
) {
  await session.waitForText(message, { timeout: 15_000 });
  const visible = await session.text();
  expect(visible).toContain(message);
  for (const pattern of alsoShown) expect(visible).toMatch(pattern);
  expect(visible).toContain("Esc Close");
  expect(visible).not.toContain("Details");
  await session.press("escape");
  await session.waitIdle();
  expect(await session.text()).not.toContain(message);
}

nativeTest("u after a recorded snapshot refuses and keeps the edits", async () => {
  const { repo, session, head } = await launchSnapshotTest((r) => {
    r.run(["describe", "-m", "described"]);
    writeFileSync(join(r.dir, "note.txt"), "edited by an agent\n");
    r.run(["st"]);
  }, "described");
  await session.press("u");
  await expectUndoRefusedTest(session, "Error: Nothing to undo");
  expect(repo.operation()).toBe(head);
  expect(repo.description()).toBe("described");
  expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("edited by an agent\n");
  await session.press("q");
});

nativeTest("ordinary undo asks first, runs on Enter, and redo brings it back", async () => {
  const { repo, session } = await launchSnapshotTest((r) => {
    r.run(["describe", "-m", "described"]);
  }, "described");
  await session.press("u");
  await confirmRecoveryTest(repo, session, "Undo");
  await waitForRecoveryTestDescription(repo, "third");
  await session.waitForText("third", { timeout: 15_000 });
  await session.waitIdle();
  const visible = await session.text();
  expect(visible).not.toContain("Error:");
  expect(visible).not.toContain("Esc Close");
  await session.press("r");
  await confirmRecoveryTest(repo, session, "Redo");
  await waitForRecoveryTestDescription(repo, "described");
  await session.press("q");
});

nativeTest(
  "Enter on Undo's question during an auto-refresh check waits for the check, then runs once",
  async () => {
    const repo = createJjRecoveryTestRepo();
    repos.push(repo);
    // Park every `jj` Hunk starts while the hold file exists, so a check is in flight at Enter.
    const bin = join(repo.root, "held-jj-bin");
    const hold = join(repo.root, "hold-jj");
    const seen = join(repo.root, "held-calls");
    const calls = join(repo.root, "jj-calls");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "jj"),
      `#!/bin/sh\nif [ -f ${JSON.stringify(hold)} ]; then\n  printf '%s\\n' "$*" >> ${JSON.stringify(seen)}\n  while [ -f ${JSON.stringify(hold)} ]; do sleep 0.02; done\nfi\necho start >> ${JSON.stringify(calls)}\n${JSON.stringify(Bun.which("jj")!)} "$@"\ncode=$?\necho end >> ${JSON.stringify(calls)}\nexit $code\n`,
    );
    chmodSync(join(bin, "jj"), 0o755);
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--no-extensions", "--color", "never"],
      cwd: repo.dir,
      env: {
        ...repo.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        XDG_CONFIG_HOME: harness.createConfigHome("history_auto_refresh = true\n"),
      },
      cols: 80,
      rows: 30,
    });
    try {
      await session.waitForText(/third/, { timeout: 15_000 });
      // Automatic refresh starts with a refresh of its own. While the question holds that one back,
      // no further check starts, so let it finish: every call ended, and no new one for a while.
      let settled = "";
      for (let quiet = 0, i = 0; quiet < 10 && i < 300; i++) {
        await Bun.sleep(50);
        const log = readFileSync(calls, "utf8");
        const isIdle = log.split("start").length === log.split("end").length;
        quiet = isIdle && log === settled ? quiet + 1 : 0;
        settled = log;
      }
      await session.press("u");
      await session.waitForText(recoveryKeys("Undo"), { timeout: 15_000 });
      const head = repo.operation();
      writeFileSync(hold, "");
      // Any event in the operation-heads folder wakes the watch; this file is not a head.
      const poke = join(repo.dir, ".jj", "repo", "op_heads", "hunk-test-poke");
      writeFileSync(poke, "");
      rmSync(poke);
      for (let i = 0; i < 300 && !existsSync(seen); i++) await Bun.sleep(50);
      expect(readFileSync(seen, "utf8")).toContain("log --no-graph");
      await session.press("enter");
      await Bun.sleep(400);
      const waiting = await session.text();
      expect(waiting).not.toContain("Error:");
      expect(waiting).not.toContain("still running");
      expect(repo.operation()).toBe(head);
      rmSync(hold);
      await waitForRecoveryTestDescription(repo, "second");
      await session.waitForText(/second/, { timeout: 15_000 });
      expect(await session.text()).not.toContain("Error:");
      const latest = repo.run([
        "--ignore-working-copy",
        "op",
        "log",
        "--no-graph",
        "-n",
        "2",
        "-T",
        'id ++ "\\n"',
      ]);
      expect(latest.split("\n")[1]).toBe(head);
    } finally {
      if (existsSync(hold)) rmSync(hold);
      session.close();
    }
  },
);

nativeTest("unrecorded edits still refuse Undo and stay on disk", async () => {
  const { repo, session, head } = await launchSnapshotTest((r) => {
    r.run(["undo"]);
    writeFileSync(join(r.dir, "note.txt"), "pending work\n");
  }, "second");
  await session.press("u");
  await expectUndoRefusedTest(session, "Error: Nothing to undo");
  expect(repo.operation()).toBe(head);
  expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("pending work\n");
  await session.press("q");
});

nativeTest("another workspace's snapshot is still refused by jj itself", async () => {
  let agentDir = "";
  const { repo, session, head } = await launchSnapshotTest((r) => {
    agentDir = join(r.root, "agent");
    r.run(["workspace", "add", "--name", "agent", agentDir]);
    writeFileSync(join(agentDir, "note.txt"), "agent edit\n");
    r.run(["st"], agentDir);
  }, "third");
  await session.press("u");
  await expectUndoRefusedTest(
    session,
    "Undo is unavailable. JJ could not provide a verified next operation.",
    [/Refusing to undo operation/, /performed in\s+workspace\s+agent/],
  );
  expect(repo.operation()).toBe(head);
  expect(readFileSync(join(agentDir, "note.txt"), "utf8")).toBe("agent edit\n");
  await session.press("q");
});

nativeTest("second undo stops at the snapshot jj's undo stack reaches", async () => {
  const { repo, session } = await launchSnapshotTest((r) => {
    writeFileSync(join(r.dir, "note.txt"), "edited by an agent\n");
    r.run(["describe", "-m", "described"]);
  }, "described");
  await session.press("u");
  await confirmRecoveryTest(repo, session, "Undo");
  await waitForRecoveryTestDescription(repo, "third");
  // Wait for the refreshed history before the second key, or it lands mid-Undo and is dropped.
  await session.waitForText("third", { timeout: 15_000 });
  await session.waitIdle();
  expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("edited by an agent\n");
  const afterFirst = repo.operation();
  await session.press("u");
  await expectUndoRefusedTest(session, "Error: Nothing to undo");
  expect(repo.operation()).toBe(afterFirst);
  expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("edited by an agent\n");
  await session.press("q");
});

/** Describe the working copy with a name long enough to wrap, then once more so the question names it. */
function stageLongNameTest(repo: ReturnType<typeof createJjRecoveryTestRepo>) {
  repo.run(["describe", "-m", "sort dates newest first"]);
  repo.run(["describe", "-m", "sorted"]);
}

nativeTest(
  "asks first: the question names the operation, and Esc or a click on Esc Cancel change nothing",
  async () => {
    const { repo, session, head } = await launchSnapshotTest(stageLongNameTest, "sorted", 90, 30);
    const change = currentChangeId(repo);
    const question = `Undo describe commit ${change} "sort dates newest first"?`;
    await session.press("u");
    await session.waitForText(question, { timeout: 15_000 });
    expect(await session.text()).toMatch(recoveryKeys("Undo"));
    expect(repo.operation()).toBe(head);
    await session.press("escape");
    await session.waitIdle();
    expect(await session.text()).not.toContain(question);
    expect(repo.operation()).toBe(head);
    expect(repo.description()).toBe("sorted");
    await session.press("u");
    await session.waitForText(question, { timeout: 15_000 });
    await session.click(/Esc Cancel/);
    await session.waitIdle();
    expect(await session.text()).not.toContain(question);
    expect(repo.operation()).toBe(head);
    // A click on Enter Undo runs it once.
    await session.press("u");
    await session.waitForText(question, { timeout: 15_000 });
    await session.click(/Enter Undo/);
    await waitForRecoveryTestDescription(repo, "sort dates newest first");
    await session.waitIdle();
    expect(await session.text()).not.toContain(question);
    await session.press("q");
  },
);

for (const cols of [40, 50]) {
  nativeTest(
    `asks first: the question wraps without cutting a word at ${cols} columns`,
    async () => {
      const { repo, session } = await launchSnapshotTest(stageLongNameTest, "sorted", cols, 30);
      const change = currentChangeId(repo);
      await session.press("u");
      await session.waitForText(recoveryKeys("Undo"), { timeout: 15_000 });
      const lines = (await session.text()).split("\n").map((line) => line.trim());
      const at = lines.findIndex((line) => line.startsWith(`Undo describe commit ${change}`));
      expect(at).toBeGreaterThan(-1);
      const asked = lines.slice(
        at,
        lines.findIndex((line) => recoveryKeys("Undo").test(line)),
      );
      expect(asked.length).toBeGreaterThan(1);
      expect(asked.join(" ")).toBe(`Undo describe commit ${change} "sort dates newest first"?`);
      expect(lines[at + asked.length]).toMatch(recoveryKeys("Undo"));
      await session.press("escape");
      await session.press("q");
    },
  );
}

nativeTest(
  "asks first: below 32x12 only Resize to continue and Esc Cancel show, and Enter runs nothing",
  async () => {
    const { repo, session, head } = await launchSnapshotTest(stageLongNameTest, "sorted", 31, 12);
    await session.press("u");
    await session.waitForText("Resize to continue.", { timeout: 15_000 });
    const visible = await session.text();
    expect(visible).toContain("Esc Cancel");
    expect(visible).not.toContain("Enter Undo");
    await session.press("enter");
    await session.waitIdle();
    expect(repo.operation()).toBe(head);
    await session.press("escape");
    await session.waitIdle();
    expect(await session.text()).not.toContain("Resize to continue.");
    expect(repo.operation()).toBe(head);
    await session.press("q");
  },
);

nativeTest("asks first: u then Enter before the question shows runs nothing", async () => {
  const { repo, session } = await launchRecoveryTest(80);
  const head = repo.operation();
  session.writeRaw("u");
  session.writeRaw("\r");
  session.writeRaw("\r");
  await session.waitForText(recoveryKeys("Undo"), { timeout: 15_000 });
  await Bun.sleep(1_000);
  await session.waitIdle();
  expect(repo.operation()).toBe(head);
  expect(await session.text()).toMatch(recoveryKeys("Undo"));
  await session.press("escape");
  await session.press("q");
});

nativeTest(
  "asks first: an operation that lands while the question shows stops Enter, and the next u asks about it",
  async () => {
    const { repo, session } = await launchRecoveryTest(80);
    await session.press("u");
    await session.waitForText(recoveryKeys("Undo"), { timeout: 15_000 });
    // The first question names the operation that was latest when it opened.
    expect(await session.text()).toContain(`"second"?`);
    // Another tool records an operation while the question stands.
    repo.run(["describe", "-m", "landed"]);
    const landed = repo.operation();
    await session.press("enter");
    await session.waitForText("History or files changed. Undo did not run.", { timeout: 15_000 });
    expect(repo.operation()).toBe(landed);
    expect(repo.description()).toBe("landed");
    await session.press("escape");
    await session.waitIdle();
    await session.press("u");
    await session.waitForText(recoveryKeys("Undo"), { timeout: 15_000 });
    // The next question names the operation that landed, not the one it replaced.
    const next = await session.text();
    expect(next).toContain(`"third"?`);
    expect(next).not.toContain(`"second"?`);
    expect(repo.operation()).toBe(landed);
    await session.press("escape");
    await session.press("q");
  },
);
