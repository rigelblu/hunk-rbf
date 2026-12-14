import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

for (const cols of [40, 80, 120])
  nativeTest(
    `Commit-menu recovery executes directly and repeats quietly at ${cols} columns`,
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

nativeTest("Commit recovery remains direct with an empty filtered history", async () => {
  const { repo, session } = await launchRecoveryTest(80, false, true);
  await openRecoveryTestMenu(session);
  await session.click(/(?:^|[│ ])Undo +u +(?:│|$)/);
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

/** Repeat `key` as a held key does, until well after history shows `expected`. */
async function holdKeyTest(
  { repo, session }: Awaited<ReturnType<typeof launchRecoveryTest>>,
  key: string,
  expected: string,
) {
  const deadline = Date.now() + 15_000;
  // Read the screen, not the repository: waiting on jj here can exceed HELD_KEY_GAP_MS.
  const isShown = () =>
    session.getTerminalData().lines.some((line) =>
      line.spans
        .map((span) => span.text)
        .join("")
        .includes(expected),
    );
  let shownAt: number | null = null;
  // Keep holding after the first run is done, or its own running would hide later presses.
  while (shownAt === null || Date.now() - shownAt < 1_500) {
    if (shownAt === null && Date.now() > deadline)
      throw new Error(`Holding ${key} did not stop at ${expected}`);
    session.writeRaw(key);
    await Bun.sleep(30);
    if (shownAt === null && isShown()) shownAt = Date.now();
  }
  await Bun.sleep(500);
  await session.waitIdle();
  expect(repo.description()).toBe(expected);
}

nativeTest("holding u or r runs one Undo or Redo, and the same key then runs again", async () => {
  const launched = await launchRecoveryTest(80);
  const { repo, session } = launched;
  await holdKeyTest(launched, "u", "second");
  await session.press("u");
  await waitForRecoveryTestDescription(repo, "first");
  await session.waitForText("first", { timeout: 15_000 });
  await session.waitIdle();
  await holdKeyTest(launched, "r", "second");
  await session.press("r");
  await waitForRecoveryTestDescription(repo, "third");
  await session.waitForText("third", { timeout: 15_000 });
  await session.waitIdle();
  expect(await session.text()).not.toContain("Error:");
  await session.press("q");
});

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
      expect(await session.text()).not.toContain("Error: Nothing to redo");
      await session.press("q");
    },
  );

/** Launch the actual CLI after `setup` has shaped the repository, then wait for `ready` in history. */
async function launchSnapshotTest(
  setup: (repo: ReturnType<typeof createJjRecoveryTestRepo>) => void,
  ready: string,
) {
  const repo = createJjRecoveryTestRepo();
  repos.push(repo);
  setup(repo);
  const head = repo.operation();
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "jj", "--no-extensions", "--color", "never"],
    cwd: repo.dir,
    env: repo.env,
    cols: 120,
    rows: 24,
  });
  await session.waitForText(ready, { timeout: 15_000 });
  expect(repo.operation()).toBe(head);
  return { repo, session, head };
}

/** Assert the inline refusal appeared above Esc Close, then close it without leaving the review. */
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

nativeTest("ordinary undo still runs at once and redo brings it back", async () => {
  const { repo, session } = await launchSnapshotTest((r) => {
    r.run(["describe", "-m", "described"]);
  }, "described");
  await session.press("u");
  await waitForRecoveryTestDescription(repo, "third");
  await session.waitForText("third", { timeout: 15_000 });
  await session.waitIdle();
  const visible = await session.text();
  expect(visible).not.toContain("Error:");
  expect(visible).not.toContain("Esc Close");
  await session.press("r");
  await waitForRecoveryTestDescription(repo, "described");
  await session.press("q");
});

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
