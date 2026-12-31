/** Exercise the real history summary field, configured provider and native description readback in a PTY. */
import { isEditingSummary } from "./summaryEditor";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Session } from "tuistory";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createJjRecoveryTestRepo } from "../helpers/jjRecoveryTestRepo";
import { createPtyHarness } from "./harness";
const harness = createPtyHarness();
const repos: ReturnType<typeof createJjRecoveryTestRepo>[] = [];
const nativeTest = Bun.which("jj") && process.platform === "darwin" ? test : test.skip;
setDefaultTimeout(90_000);
afterEach(async () => {
  await harness.cleanup();
  for (const repo of repos.splice(0)) repo.dispose();
});
/** Read exact raw text as the external oracle without advancing the native operation. */
function rawTestDescription(repo: ReturnType<typeof createJjRecoveryTestRepo>, revision = "@") {
  const result = Bun.spawnSync(
    [
      "jj",
      "--no-pager",
      "--ignore-working-copy",
      "--at-op",
      "@",
      "log",
      "--no-graph",
      "-r",
      revision,
      "-T",
      "description",
    ],
    { cwd: repo.dir, env: repo.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" },
  );
  expect(result.exitCode).toBe(0);
  return result.stdout.toString();
}
/** Wait for the exact native description without using a routine UI success notice. */
async function waitForRawTestDescription(
  repo: ReturnType<typeof createJjRecoveryTestRepo>,
  expected: string,
) {
  const deadline = Date.now() + 20_000;
  let actual = rawTestDescription(repo);
  while (actual !== expected) {
    if (Date.now() >= deadline) {
      throw new Error(
        `Native recovery did not restore ${JSON.stringify(expected)}; got ${JSON.stringify(actual)}`,
      );
    }
    await Bun.sleep(40);
    actual = rawTestDescription(repo);
  }
}

/** Save the actual terminal frame only into this run's explicitly supplied external capture directory. */
async function saveSummaryTestFrame(session: Session, name: string) {
  const dir = process.env.HK43_CAPTURE_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name + ".txt"), await session.text());
  const data = session.getTerminalData();
  writeFileSync(join(dir, name + ".json"), JSON.stringify(data));
  const { renderTerminalToImage } = await import("ghostty-opentui/image");
  writeFileSync(join(dir, name + ".png"), await renderTerminalToImage(data));
}

/** Wait until a discarded summary is gone: history takes no key while it still closes. */
async function waitForClosedSummaryTest(session: Session) {
  await harness.waitForSnapshot(
    session,
    (text) => !isEditingSummary(text) && !text.includes("Keep editing"),
    20_000,
  );
}

/** Hold Enter as terminals send it, as plain presses, until the screen gets there and a second more. */
async function holdEnterTest(session: Session, isReached: (text: string) => boolean) {
  const deadline = Date.now() + 30_000;
  for (let left = 20; left > 0; ) {
    if (Date.now() > deadline) throw new Error("The screen never got there while Enter was held.");
    session.writeRaw("\r");
    await Bun.sleep(50);
    if (left < 20 || isReached(await session.text({ immediate: true }))) left -= 1;
  }
}

/** Launch an isolated real history with body text and surrounding revisions. */
async function openSummaryTest(cols: number, rawDescription = "third\r\n\r\nbody to retain\r\n") {
  const repo = createJjRecoveryTestRepo();
  repos.push(repo);
  repo.run(["new", "-m", "ancestor context"]);
  repo.run(["new", "-m", rawDescription]);
  const original = rawTestDescription(repo);
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "jj", "--no-extensions", "--color", "never"],
    cwd: repo.dir,
    env: repo.env,
    cols,
    rows: 24,
  });
  await session.waitForText(rawDescription ? rawDescription.slice(0, 5) : "no description", {
    timeout: 20_000,
  });
  return { repo, session, original };
}

for (const cols of [80, 120])
  nativeTest(
    `inline summary preserves the raw body and literal e/E; Save then native Undo/Redo at ${cols}`,
    async () => {
      const { repo, session, original } = await openSummaryTest(cols);
      await session.press("i");
      await session.waitForText("Enter Save", { timeout: 20_000 });
      const beforeTyping = await session.text();
      const cancelPosition = beforeTyping.split("\n").map((line) => line.indexOf("Esc Cancel"));
      expect(beforeTyping).not.toContain("Mainline unavailable");
      expect(beforeTyping).not.toContain("Ready to save");
      expect(beforeTyping).not.toContain("Description body kept");

      await session.press(["ctrl", "u"]);
      await session.type("corrected eEur");
      await session.text({
        timeout: 20_000,
        waitFor: (text) => text.includes("corrected eEur") && text.includes("Enter Save"),
      });
      expect(await session.text()).toContain("ancestor context");
      await saveSummaryTestFrame(session, `ready-${cols}`);

      const afterTyping = await session.text();
      expect(afterTyping.split("\n").map((line) => line.indexOf("Esc Cancel"))).toEqual(
        cancelPosition,
      );
      expect(afterTyping).not.toContain("Mainline unavailable");
      expect(afterTyping).not.toContain("Ready to save");
      expect(afterTyping).not.toContain("Description body kept");
      await session.press("enter");
      await session.waitForText("Summary saved.", { timeout: 20_000 });
      const expected = "corrected eEur" + original.slice(original.search(/[\r\n]/));
      expect(rawTestDescription(repo)).toBe(expected);
      for (const [direction, wanted] of [
        ["Undo", original],
        ["Redo", expected],
      ] as const) {
        await session.press("f10");
        await session.click(/(?:^| )Commit(?: |$)/);
        await session.click(new RegExp(`(?:^|[│ ])${direction} +[ur] +(?:│|$)`));
        await session.waitForText(new RegExp(`Enter ${direction}`), { timeout: 20_000 });
        await session.press("enter");
        await waitForRawTestDescription(repo, wanted);
        const restored = await harness.waitForSnapshot(
          session,
          (text) =>
            direction === "Undo"
              ? text.includes("third") && !text.includes("corrected eEur")
              : text.includes("corrected eEur"),
          20_000,
        );
        expect(rawTestDescription(repo)).toBe(wanted);
        expect(restored).not.toContain(`${direction} repository operation`);
        expect(restored).not.toContain(`${direction} completed.`);
        expect(restored).not.toContain("History refreshed.");
        expect(restored).not.toContain("Details");
      }
      await session.press("q");
    },
  );

nativeTest("Enter right after typing saves the text, and holding it opens no review", async () => {
  const { repo, session, original } = await openSummaryTest(80);
  await session.press("i");
  await session.waitForText("Enter Save", { timeout: 20_000 });
  await session.press(["ctrl", "u"]);
  await session.type("typed and sent");
  // A held key arrives as plain Enters in terminals that don't report repeats.
  session.writeRaw("\r");
  await session.waitForText("Saving summary…", { timeout: 5_000 });
  await saveSummaryTestFrame(session, "waiting-80");
  const expected = "typed and sent" + original.slice(original.search(/[\r\n]/));
  await holdEnterTest(session, (text) => !isEditingSummary(text));
  await waitForRawTestDescription(repo, expected);
  await session.waitForText("ancestor context");
  const settled = await session.text();
  expect(settled).toContain("Jujutsu history");
  expect(settled).toContain("typed and sent");
  // A new press opens the review as always.
  await Bun.sleep(700);
  await session.press("enter");
  await harness.waitForSnapshot(session, (text) => !text.includes("Jujutsu history"), 20_000);
  await session.press("q");
});

nativeTest("holding Enter on Edit summary… opens the editor and leaves it open", async () => {
  const { repo, session, original } = await openSummaryTest(80);
  await session.press("f10");
  await session.click(/(?:^| )Commit(?: |$)/);
  await session.waitForText("Edit summary…", { timeout: 10_000 });
  // Undo, Redo, Edit summary…
  await session.press("down");
  await session.press("down");
  session.writeRaw("\r");
  await Bun.sleep(400);
  await holdEnterTest(session, (text) => text.includes("Enter Save"));
  expect(await session.text()).toContain("Enter Save");
  expect(rawTestDescription(repo)).toBe(original);
  await session.press("escape");
  await harness.waitForSnapshot(session, (text) => !text.includes("Esc Cancel"), 10_000);
  await session.press("q");
});

nativeTest(
  "summary paste, Unicode caret, Clear/Recover and dirty resize guard leave native state unchanged",
  async () => {
    const { repo, session, original } = await openSummaryTest(80);
    const head = repo.operation();
    await session.press("i");
    await session.waitForText("Enter Save", { timeout: 20_000 });
    await session.press(["ctrl", "u"]);
    await session.type("界😀é");
    await session.text({
      timeout: 20_000,
      waitFor: (text) => text.includes("界😀é") && text.includes("Enter Save"),
    });
    session.writeRaw("\x1b[200~bad\nmultiline\x1b[201~");
    await session.waitForText("Only the first line", { timeout: 20_000 });
    expect(await session.text()).toContain("界😀é");
    await session.press("backspace");
    await session.press(["ctrl", "u"]);
    await session.press(["ctrl", "y"]);
    await session.text({
      timeout: 20_000,
      waitFor: (text) => text.includes("界😀") && text.includes("Enter Save"),
    });
    session.resize({ cols: 59, rows: 15 });
    await session.waitForText("Resize to at least", { timeout: 10_000 });
    await session.press("enter");
    expect(repo.operation()).toBe(head);
    session.resize({ cols: 80, rows: 24 });
    await session.waitForText("Enter Save");
    await session.press("escape");
    await session.waitForText("Keep editing");
    await session.press("enter");
    expect(await session.text()).toContain("界😀");
    await session.press("escape");
    await session.waitForText("Keep editing");
    await session.click(/d Discard/);
    await session.waitForText("third");
    expect(rawTestDescription(repo)).toBe(original);
    expect(repo.operation()).toBe(head);
    await session.press("q");
  },
);

nativeTest(
  "dirty File-menu Quit preserves Keep and executes the stored Quit after Discard",
  async () => {
    const { repo, session, original } = await openSummaryTest(80);
    await session.press("i");
    await session.waitForText("Enter Save", { timeout: 20_000 });
    await session.type(" unsaved");
    await session.text({
      timeout: 20_000,
      waitFor: (text) => text.includes("unsaved") && text.includes("Enter Save"),
    });
    await session.click("File", { first: true });
    await session.click("Quit");
    await session.waitForText("Keep editing");
    await saveSummaryTestFrame(session, "dirty-quit-guard-80");
    await session.press("enter");
    await session.waitForText("Enter Save");
    expect(await session.text()).toContain("unsaved");
    expect(await session.waitForExit(100)).toBe(false);
    await session.click("File", { first: true });
    await session.click("Quit");
    await session.waitForText("Keep editing");
    await session.click(/d Discard/);
    expect(await session.waitForExit(15_000)).toBe(true);
    expect(rawTestDescription(repo)).toBe(original);
  },
);

for (const region of ["subject", "revision-id"] as const)
  nativeTest(
    `dirty ${region} navigation guards the draft and then edits only the exact clicked target`,
    async () => {
      const { repo, session, original } = await openSummaryTest(80);
      const parentId = repo
        .run(["--ignore-working-copy", "log", "--no-graph", "-r", "@-", "-T", "change_id"])
        .slice(0, 8);
      await session.press("i");
      await session.waitForText("Enter Save", { timeout: 20_000 });
      await session.type(" kept draft");
      await session.text({
        timeout: 20_000,
        waitFor: (text) => text.includes("kept draft") && text.includes("Enter Save"),
      });
      const target = region === "subject" ? "ancestor context" : parentId;
      await session.click(target);
      await session.waitForText("Keep editing");
      await session.press("enter");
      await session.waitForText("Enter Save");
      expect(await session.text()).toContain("kept draft");
      await session.click(target);
      await session.waitForText("Keep editing");
      await session.click(/d Discard/);
      if (region === "revision-id") {
        await session.waitForText("No files match the current filter.", { timeout: 20_000 });
        await session.press("q");
        await session.waitForText("ancestor context");
      } else
        await harness.waitForSnapshot(
          session,
          (text) => !isEditingSummary(text) && !text.includes("Keep editing"),
          20_000,
        );
      await session.press("i");
      await session.waitForText("Enter Save", { timeout: 20_000 });
      await session.press(["ctrl", "u"]);
      await session.type("parent corrected");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("parent corrected") && text.includes("Enter Save"),
        20_000,
      );
      await session.press("enter");
      await session.waitForText("Summary saved.", { timeout: 20_000 });
      expect(rawTestDescription(repo, "@-")).toBe("parent corrected\n");
      expect(rawTestDescription(repo)).toBe(original);
      await session.press("q");
    },
  );

nativeTest(
  "60 by 16 keeps native pending proof internal and the focused author visible before Save",
  async () => {
    const { repo, session, original } = await openSummaryTest(80);
    await session.press("i");
    await session.waitForText("Enter Save", { timeout: 20_000 });
    writeFileSync(join(repo.dir, "note.txt"), "pending modified\n");
    writeFileSync(join(repo.dir, "pending-added.txt"), "pending added\n");
    await session.type(" changed");
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("changed") && text.includes("Enter Save"),
      20_000,
    );
    session.resize({ cols: 60, rows: 16 });
    const frame = await harness.waitForSnapshot(
      session,
      (text) => text.includes("Enter Save") && text.includes("File") && isEditingSummary(text),
      20_000,
    );
    await saveSummaryTestFrame(session, "effects-ready-60x16");
    expect(frame).not.toContain("pending-added.txt");
    expect(frame).not.toContain("snapshotted");
    expect(frame).toContain("third changed");
    expect(frame).toContain("recovery ·");
    expect(frame).toContain("Enter Save");
    await session.press("escape");
    await session.waitForText("Keep editing");
    await session.click(/d Discard/);
    expect(rawTestDescription(repo)).toBe(original);
    await session.press("q");
  },
);

nativeTest(
  "field mouse caret and selection stay local; the history wheel scrolls without leaving a dirty draft",
  async () => {
    const { repo, session, original } = await openSummaryTest(80);
    const head = repo.operation();
    await session.press("i");
    await session.waitForText("Enter Save", { timeout: 20_000 });
    await session.press(["ctrl", "u"]);
    await session.type("alpha beta");
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("alpha beta") && text.includes("Enter Save"),
      20_000,
    );
    const rows = session
      .getTerminalData()
      .lines.map((line) => line.spans.map((span) => span.text).join(""));
    const y = rows.findIndex((row) => row.includes("alpha beta"));
    const x = rows[y]!.indexOf("alpha beta");
    expect(x).toBeGreaterThan(0);
    await session.click("alpha beta");
    await session.type("X");
    await session.waitForText("Xalpha beta");
    // Tuistory drops Shift on arrow keys; send the terminal sequence directly.
    session.writeRaw("\x1b[1;2C");
    await session.type("Z");
    await session.waitForText("XZlpha beta");
    // The wheel only scrolls history: no prompt, and the draft stays open and unchanged.
    await session.scrollDown(1, x, y);
    // The typed edit is still being checked (`Preparing…`); `Enter Save` comes back after that.
    const wheeled = await harness.waitForSnapshot(
      session,
      (text) => text.includes("XZlpha beta") && text.includes("Enter Save"),
      20_000,
    );
    await session.waitIdle({ timeout: 1000 });
    expect(wheeled).not.toContain("Keep editing");
    expect(await session.text()).not.toContain("Keep editing");
    expect(rawTestDescription(repo)).toBe(original);
    expect(repo.operation()).toBe(head);
    // Leaving the draft by a row click still asks first, and Discard leaves it.
    await session.click("ancestor context");
    await session.waitForText("Keep editing");
    await session.click(/d Discard/);
    await harness.waitForSnapshot(
      session,
      (text) => !isEditingSummary(text) && !text.includes("Keep editing"),
      20_000,
    );
    expect(rawTestDescription(repo)).toBe(original);
    expect(repo.operation()).toBe(head);
    await session.press("q");
  },
);

nativeTest(
  "the wheel ends no summary edit: it scrolls history with a clean or dirty draft",
  async () => {
    const repo = createJjRecoveryTestRepo();
    repos.push(repo);
    for (let index = 0; index < 12; index += 1) repo.run(["new", "-m", `wheel filler ${index}`]);
    repo.run(["new", "-m", "wheel summary"]);
    const original = rawTestDescription(repo);
    const head = repo.operation();
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--no-extensions", "--color", "never"],
      cwd: repo.dir,
      env: repo.env,
      cols: 80,
      rows: 24,
    });
    try {
      await session.waitForText("wheel summary", { timeout: 20_000 });
      await session.press("i");
      await session.waitForText("Enter Save", { timeout: 20_000 });
      const rows = (await session.text()).replace(/^\n/u, "").split("\n");
      const y = rows.findIndex((row) => row.includes("wheel filler 8"));
      expect(y, rows.join("\n")).toBeGreaterThan(0);
      // Clean draft: the history scrolls and the editor stays open.
      const fillerLine = (text: string) =>
        text
          .replace(/^\n/u, "")
          .split("\n")
          .findIndex((row) => row.includes("wheel filler 8"));
      await session.scrollDown(1, 20, y);
      // One wheel event moves the view three rows.
      const clean = await harness.waitForSnapshot(
        session,
        (text) => fillerLine(text) === y - 3,
        10_000,
      );
      expect(isEditingSummary(clean)).toBe(true);
      expect(clean).not.toContain("Keep editing");
      // Dirty draft: still no prompt, and the draft is kept as typed.
      await session.type(" draft");
      await session.scrollUp(1, 20, y - 3);
      // Each edit is checked first (`Preparing…`), and `Enter Save` comes back only after that.
      const dirty = await harness.waitForSnapshot(
        session,
        (text) => fillerLine(text) === y && text.includes("Enter Save"),
        20_000,
      );
      expect(dirty).not.toContain("Keep editing");
      expect(dirty).toContain("wheel summary draft");
      expect(rawTestDescription(repo)).toBe(original);
      expect(repo.operation()).toBe(head);
    } finally {
      session.close();
    }
  },
);

nativeTest(
  "summary keyboard menus and repository-switch refusal preserve the draft until explicit Discard",
  async () => {
    const { repo, session, original } = await openSummaryTest(80);
    await session.press("i");
    await session.waitForText("Enter Save", { timeout: 20_000 });
    await session.type(" retained");
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("retained") && text.includes("Enter Save"),
      20_000,
    );
    await session.press(["ctrl", "o"]);
    await session.waitForText("Close summary editing before switching repository.");
    expect(await session.text()).toContain("retained");
    expect(await session.text()).not.toContain("Discard summary?");
    await session.press("f10");
    await session.waitForText("Auto-refresh history:");
    await session.press(["ctrl", "o"]);
    const refusedWithMenu = await session.text();
    expect(refusedWithMenu).toContain("retained");
    expect(refusedWithMenu).not.toContain("Discard summary?");
    expect(refusedWithMenu).not.toContain("Search in:");
    await session.press("f10");
    await session.waitForText("Auto-refresh history:");
    await session.press("right");
    await session.waitForText("Choose theme");
    await session.press("escape");
    expect(await session.text()).toContain("retained");
    await session.press("f10");
    await session.waitForText("Auto-refresh history:");
    await session.press("q");
    await session.waitForText("Keep editing");
    await session.press("enter");
    await session.waitForText("retained");
    expect(await session.waitForExit(100)).toBe(false);
    await session.press("f10");
    await session.waitForText("Auto-refresh history:");
    await session.press("q");
    await session.waitForText("Keep editing");
    await session.click(/d Discard/);
    expect(await session.waitForExit(15_000)).toBe(true);
    expect(rawTestDescription(repo)).toBe(original);
  },
);

nativeTest("native final-newline normalization stays concise inline until Close", async () => {
  const { repo, session, original } = await openSummaryTest(80, "");
  expect(original).toBe("");
  await session.press("i");
  await session.waitForText("Enter Save", { timeout: 20_000 });
  await session.type("summary without final newline");
  await harness.waitForSnapshot(
    session,
    (text) => text.includes("summary without") && text.includes("Enter Save"),
    20_000,
  );
  await session.press("enter");
  await session.waitForText("JJ added a final newline.", { timeout: 20_000 });
  const frame = await session.text();
  expect(frame).not.toContain("F2 Details");
  expect(frame).toContain("Esc Close");
  expect(frame).not.toContain("Esc Dismiss");
  expect(rawTestDescription(repo)).toBe("summary without final newline\n");
  await saveSummaryTestFrame(session, "native-normalization-80");
  expect(frame).not.toContain("Submitted description");
  expect(frame).not.toContain("Actual stored description");
  await session.press("escape");
  await harness.waitForSnapshot(session, (text) => !text.includes("Esc Close"), 20_000);
  await session.press("q");
});

nativeTest(
  "Commit menu summary entry and mouse Save use the highlighted exact raw description",
  async () => {
    const { repo, session, original } = await openSummaryTest(80);
    await session.click("Commit", { first: true });
    await session.click("Edit summary…");
    await session.waitForText("Enter Save", { timeout: 20_000 });
    await session.click("Ctrl+U Clear");
    await session.type("saved with mouse");
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("saved with mouse") && text.includes("Enter Save"),
      20_000,
    );
    await session.click("Enter Save");
    await session.waitForText("Summary saved.", { timeout: 20_000 });
    expect(rawTestDescription(repo)).toBe(
      "saved with mouse" + original.slice(original.search(/[\r\n]/)),
    );
    await session.press("q");
  },
);

for (const long of [false, true])
  nativeTest(
    `real stale body Retry keeps my summary and saves the fresh suffix${long ? " with 400 cells and 200 lines at 60 by 16" : ""}`,
    async () => {
      const summary = long ? "third " + "界".repeat(197) : "third";
      const body = long
        ? Array.from({ length: 200 }, (_, i) => `original body line ${i}`).join("\n")
        : "original body";
      const { repo, session } = await openSummaryTest(80, summary + "\n\n" + body + "\n");
      await session.press("i");
      await session.waitForText("Enter Save", { timeout: 20_000 });
      await session.type(" retained");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("retained") && text.includes("Enter Save"),
        20_000,
      );
      const currentBody = long
        ? Array.from({ length: 200 }, (_, i) => `NEW body line ${i}`).join("\n")
        : "NEW body";
      repo.run(["describe", "-m", "external summary\n\n" + currentBody + "\n"]);
      const externalHead = repo.operation();
      await session.press("enter");
      await session.waitForText("Revision changed.", { timeout: 20_000 });
      expect(repo.operation()).toBe(externalHead);
      await session.press("f3");
      await session.waitForText("Enter Save", { timeout: 20_000 });
      if (long) {
        session.resize({ cols: 60, rows: 16 });
        await harness.waitForSnapshot(
          session,
          (text) =>
            text.includes("File") &&
            isEditingSummary(text) &&
            text.includes("retained") &&
            text.includes("Enter Save") &&
            text.includes("Esc Cancel"),
          20_000,
        );
      }
      const retried = await session.text();
      expect(retried).not.toContain("Review current");
      expect(retried).not.toContain("Details");
      expect(retried).not.toContain("NEW body");
      expect(retried).not.toContain("Ready to save");
      await saveSummaryTestFrame(session, long ? "large-stale-retry-60x16" : "stale-retry-80");
      await session.waitForText("Enter Save", { timeout: 20_000 });
      expect(repo.operation()).toBe(externalHead);
      await session.press("enter");
      await session.waitForText("Summary saved.", { timeout: 20_000 });
      expect(rawTestDescription(repo)).toBe(summary + " retained\n\n" + currentBody + "\n");
      await session.press("q");
    },
  );

nativeTest(
  "remapped summary key, Commit menu and Kitty text preserve field ownership and cursor recovery",
  async () => {
    const repo = createJjRecoveryTestRepo();
    repos.push(repo);
    const configHome = join(repo.root, "hunk-config");
    mkdirSync(join(configHome, "hunk"), { recursive: true });
    writeFileSync(
      join(configHome, "hunk", "config.toml"),
      '[keybindings]\n"hunk.history.editSummary" = "ctrl+e"\n',
    );
    const original = rawTestDescription(repo),
      head = repo.operation();
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--no-extensions", "--color", "never"],
      cwd: repo.dir,
      env: { ...repo.env, XDG_CONFIG_HOME: configHome },
      cols: 80,
      rows: 24,
    });
    await session.waitForText("third", { timeout: 20_000 });
    await session.press("i");
    expect(isEditingSummary(await session.text())).toBe(false);
    await session.click("Commit", { first: true });
    expect(await session.text()).toContain("Ctrl+E");
    await session.click("Edit summary…");
    await session.waitForText("Enter Save", { timeout: 20_000 });
    await session.type(" eEqrjk");
    session.writeRaw("\x1b[101;2u");
    await session.waitForText("eEqrjkE");
    await session.press("escape");
    await session.waitForText("Keep editing");
    await session.click(/d Discard/);
    await waitForClosedSummaryTest(session);
    await session.press(["ctrl", "e"]);
    await session.waitForText("Enter Save", { timeout: 20_000 });
    await session.press(["ctrl", "u"]);
    await session.type("alpha");
    await session.press(["ctrl", "u"]);
    await session.press(["ctrl", "u"]);
    await session.type("beta");
    await session.press("home");
    await session.click("Ctrl+Y Recover");
    await session.press(["ctrl", "y"]);
    await session.waitForText("alphaalphabeta");
    expect(rawTestDescription(repo)).toBe(original);
    expect(repo.operation()).toBe(head);
    await session.press("escape");
    await session.waitForText("Keep editing");
    await session.click(/d Discard/);
    await waitForClosedSummaryTest(session);
    await session.press("enter");
    await session.waitForText("note.txt", { timeout: 20_000 });
    await session.press("d");
    await session.press(["ctrl", "d"]);
    await session.press("q");
    await session.waitForText("third");
    await session.press("?");
    let help = "";
    for (let page = 0; page < 10; page++) {
      const visible = await session.text();
      help += visible + "\n";
      if (visible.toLowerCase().includes("edit summary")) break;
      await session.press("pagedown");
    }
    expect(help).toContain("Ctrl+E");
    expect(help.toLowerCase()).toContain("edit summary");
    await session.press("escape");
    await session.press("q");
  },
);

for (const revision of ["immutable", "immutable-working-copy", "none()"] as const)
  nativeTest(
    `summary invocation on ${revision} explains refusal without a writable blank`,
    async () => {
      const repo = createJjRecoveryTestRepo();
      repos.push(repo);
      let target = revision as string;
      const immutable = revision !== "none()";
      if (immutable) {
        target = repo.run([
          "--ignore-working-copy",
          "log",
          "--no-graph",
          "-r",
          "@",
          "-T",
          "commit_id",
        ]);
        // JJ stores per-repository config under XDG; the terminal fixture changes that directory.
        // Put this premise in the explicit fixture config shared by both native and Hunk reads.
        appendFileSync(
          repo.env.JJ_CONFIG!,
          `\n[revset-aliases]\n"immutable_heads()" = "${revision === "immutable-working-copy" ? "@" : target}"\n`,
        );
        if (revision === "immutable") repo.run(["new", "-m", "mutable child"]);
        expect(
          repo.run(["--ignore-working-copy", "log", "--no-graph", "-r", target, "-T", "immutable"]),
        ).toBe("true");
      }
      const session = await harness.launchHunk({
        args: ["log", target, "--vcs", "jj", "--no-extensions", "--color", "never"],
        cwd: repo.dir,
        env: repo.env,
        cols: 80,
        rows: 24,
      });
      await session.waitForText(immutable ? "third" : "No commits", {
        timeout: 20_000,
      });
      const before = repo.operation();
      await session.press("i");
      const frame = await harness.waitForSnapshot(
        session,
        (text) =>
          (immutable ? /This revision is immutable/i : /No revision|No highlighted revision/i).test(
            text,
          ),
        20_000,
      );
      expect(frame).toMatch(
        immutable ? /This revision is immutable/i : /No revision|No highlighted revision/i,
      );
      expect(frame).not.toContain("Enter Save");
      expect(repo.operation()).toBe(before);
      await session.press("escape");
      await session.press("q");
    },
  );

nativeTest(
  "large one-line paste, minimum dirty guard and internal pending proof retain one exact Save",
  async () => {
    const raw =
      "alpha\n\n" + Array.from({ length: 200 }, (_, i) => `body line ${i}`).join("\n") + "\n";
    const { repo, session, original } = await openSummaryTest(80, raw);
    const before = repo.operation();
    const targetId = repo
      .run(["--ignore-working-copy", "log", "--no-graph", "-r", "@", "-T", "change_id"])
      .slice(0, 8);
    await session.press("i");
    await session.waitForText("Enter Save", { timeout: 20_000 });
    await session.press(["ctrl", "u"]);
    await session.press(["ctrl", "u"]);
    await session.type("beta");
    await session.press("home");
    await session.click("Ctrl+Y Recover");
    await session.press(["ctrl", "y"]);
    await session.waitForText("alphaalphabeta");
    await session.press(["ctrl", "u"]);
    const summary = "x".repeat(380) + "界".repeat(10);
    session.writeRaw("\x1b[200~" + summary + "\x1b[201~");
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("界") && text.includes("Enter Save"),
      20_000,
    );
    session.resize({ cols: 120, rows: 28 });
    await harness.waitForSnapshot(
      session,
      (text) =>
        text.includes("Enter Save") &&
        (text
          .split("\n")
          .find((line) => line.includes(targetId))
          ?.indexOf(targetId) ?? -1) > 95,
      20_000,
    );
    session.resize({ cols: 60, rows: 16 });
    await harness.waitForSnapshot(
      session,
      (text) =>
        text.includes("File") &&
        text.includes("Enter Save") &&
        !text.includes("Resize to at least"),
      20_000,
    );
    await session.press("escape");
    await session.waitForText("Keep editing");
    await saveSummaryTestFrame(session, "dirty-large-60x16");
    expect(await session.text()).toContain("d Discard");
    await session.press("enter");
    await session.waitForText("Enter Save");
    session.resize({ cols: 59, rows: 15 });
    await session.waitForText("Resize to at least");
    await session.press("enter");
    expect(repo.operation()).toBe(before);
    session.resize({ cols: 60, rows: 16 });
    await harness.waitForSnapshot(
      session,
      (text) =>
        text.includes("File") &&
        text.includes("Enter Save") &&
        !text.includes("Resize to at least"),
      20_000,
    );
    for (let index = 0; index < 8; index++)
      writeFileSync(
        join(repo.dir, `pending-confirmation-${String(index).padStart(2, "0")}.txt`),
        "pending\n",
      );
    await session.type("X");
    await session.waitForText("界X");
    const pending = await harness.waitForSnapshot(
      session,
      (text) => text.includes("界X") && text.includes("Enter Save"),
      30_000,
    );
    expect(pending).not.toContain("pending files");
    expect(pending).not.toContain("Details");
    expect(pending).not.toContain("No commits");
    await saveSummaryTestFrame(session, "quiet-pending-60x16");
    await session.press("enter");
    await session.waitForText("Summary saved.", { timeout: 30_000 });
    expect(rawTestDescription(repo)).toBe(
      summary + "X" + original.slice(original.search(/[\r\n]/)),
    );
    await session.press("q");
  },
  120_000,
);

nativeTest(
  "unchanged summary returns the known no-op notice without moving native history",
  async () => {
    const { repo, session, original } = await openSummaryTest(80);
    const before = repo.operation();
    await session.press("i");
    await session.waitForText("Enter Save", { timeout: 20_000 });
    await session.press("enter");
    await session.waitForText("Summary unchanged.", { timeout: 20_000 });
    expect(rawTestDescription(repo)).toBe(original);
    expect(repo.operation()).toBe(before);
    expect(await session.text()).toContain("Esc Dismiss");
    await session.press("enter");
    await session.waitForText("No files match the current filter.", { timeout: 20_000 });
    await session.press("q");
    await session.waitForText("third");
    await session.press("q");
  },
);
