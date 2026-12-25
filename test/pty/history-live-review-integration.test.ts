import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session } from "tuistory";
import { createPtyHarness } from "./harness";

const harness = createPtyHarness();
const roots: string[] = [];
const jjTest = Bun.which("jj") ? test : test.skip;
/** A review checks every 2 s; this is long enough for two checks to have run. */
const QUIET_MS = 4_500;
const LIVE = /● live *$/m;
const LIVE_MARK = /[●○] live/;
const UPDATED = /● live · updated \d\d:\d\d:\d\d *$/m;
setDefaultTimeout(60_000);
afterEach(async () => {
  await harness.cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Make a jj repository whose working copy, `my work`, holds one file, and its own Hunk config. */
function createLiveTestRepo({ user = "", project = "", immutable = "none()" } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-live-review-")));
  roots.push(root);
  const repo = join(root, "repo");
  const config = join(root, "jj.toml");
  writeFileSync(
    config,
    `[user]\nname = "Live Tester"\nemail = "live@example.com"\n[signing]\nbehavior = "drop"\n[revset-aliases]\n"immutable_heads()" = "${immutable}"\n`,
  );
  mkdirSync(join(root, "config", "hunk"), { recursive: true });
  writeFileSync(join(root, "config", "hunk", "config.toml"), user);
  const env = { JJ_CONFIG: config, XDG_CONFIG_HOME: join(root, "config") };
  const jj = (args: string[], cwd = repo) => {
    const result = Bun.spawnSync(["jj", "--no-pager", "--color", "never", ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdin: "ignore",
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  jj(["git", "init", repo], root);
  writeFileSync(join(repo, "base.txt"), "base\n");
  jj(["describe", "-m", "base"]);
  jj(["new", "-m", "my work"]);
  writeFileSync(join(repo, "mine.txt"), "first edit\n");
  if (project) {
    mkdirSync(join(repo, ".hunk"));
    writeFileSync(join(repo, ".hunk", "config.toml"), project);
  }
  jj(["status"]);
  return {
    root,
    repo,
    env,
    jj,
    write: (path: string, text: string) => writeFileSync(join(repo, path), text),
    change: (revset: string) =>
      jj(["--ignore-working-copy", "log", "--no-graph", "-r", revset, "-T", "change_id.short(8)"]),
    operations: () =>
      jj(["--ignore-working-copy", "op", "log", "--no-graph", "-T", 'id ++ "\\n"'])
        .split("\n")
        .filter(Boolean).length,
    open: (args: string[] = [], rows = 24) =>
      harness.launchHunk({
        args: ["log", "--vcs", "jj", "--no-extensions", "--color", "never", ...args],
        cwd: repo,
        env,
        cols: 110,
        rows,
      }),
  };
}

const USER_ON = "history_auto_refresh = true\n";

/** Wait for history, then open the highlighted revision's review. */
async function openReview(session: Session, title: string) {
  await session.waitForText("⧉", { timeout: 20_000 });
  await session.waitIdle({ timeout: 1_000 });
  await session.press("enter");
  return await session.waitForText(title, { timeout: 20_000 });
}

jjTest("the working copy's diff updates by itself, and records one snapshot per edit", async () => {
  const live = createLiveTestRepo({ user: USER_ON });
  const session = await live.open();
  const opened = await openReview(session, `repo show ${live.change("@")} (@)`);
  expect(opened).toContain("first edit");
  await session.waitForText(LIVE, { timeout: 10_000 });

  const before = live.operations();
  live.write("mine.txt", "first edit\nsecond edit\n");
  const updated = await session.waitForText(UPDATED, { timeout: 10_000 });
  expect(updated).toContain("second edit");
  await Bun.sleep(QUIET_MS);
  expect(live.operations()).toBe(before + 1);

  // The agent's next turn starts a new change: this review stays on the one it shows, now complete.
  live.jj(["describe", "-m", "my finished work"]);
  live.jj(["new", "-m", "the next turn"]);
  const complete = await session.waitForText("my finished work", { timeout: 10_000 });
  expect(complete).toContain(`repo show ${live.change("@-")} `);
  await harness.waitForSnapshot(session, (text) => !text.includes("(@)"), 10_000);
  const known = live.operations();
  live.write("next.txt", "next turn\n");
  await Bun.sleep(QUIET_MS);
  expect(live.operations()).toBe(known);
  expect(await session.text()).not.toContain("next turn");
});

for (const [name, user, project] of [
  ["auto-refresh off", "", ""],
  ["the review watch config key", "watch = true\n", ""],
  ["only the repository config", "", USER_ON],
] as const)
  jjTest(
    `with ${name}, nothing runs in the background and r shows the newest version`,
    async () => {
      const quiet = createLiveTestRepo({ user, project });
      const session = await quiet.open();
      await openReview(session, `repo show ${quiet.change("@")} (@)`);
      const before = quiet.operations();
      quiet.write("mine.txt", "first edit\nsecond edit\n");
      await Bun.sleep(QUIET_MS);
      const waiting = await session.text();
      expect(waiting).not.toContain("second edit");
      expect(waiting).not.toMatch(LIVE_MARK);
      expect(quiet.operations()).toBe(before);
      await session.type("r");
      await session.waitForText("second edit", { timeout: 10_000 });
    },
  );

jjTest("an update keeps the top line in place, and so does r", async () => {
  const live = createLiveTestRepo({ user: USER_ON });
  const numbered = (name: string, count: number) =>
    Array.from({ length: count }, (_, index) => `${name} ${index + 1}\n`).join("");
  live.write("mine.txt", numbered("mine", 60));
  live.write("a-early.txt", numbered("early", 5));
  const session = await live.open();
  await openReview(session, `repo show ${live.change("@")} (@)`);
  await session.waitForText("early 5", { timeout: 10_000 });
  for (let step = 0; step < 30; step += 1) await session.press("down");
  await session.waitIdle({ timeout: 1_000 });
  await session.scrollDown(6, 40, 12);
  await session.waitIdle({ timeout: 1_000 });
  const topLine = (text: string) => /mine \d+/.exec(text)?.[0];
  const top = topLine(await session.text());
  expect(top).not.toBe("mine 1");

  live.write("a-early.txt", numbered("early", 25));
  const updated = await session.waitForText(UPDATED, { timeout: 10_000 });
  expect(updated).toContain("2 files  +85");
  expect(topLine(updated)).toBe(top);

  // Lines that come above it in its own file don't push it down either.
  live.write("mine.txt", `inserted\ninserted\n${numbered("mine", 60)}`);
  const grown = await session.waitForText("+87", { timeout: 10_000 });
  expect(topLine(grown)).toBe(top);

  live.write("a-early.txt", numbered("early", 2));
  await session.type("r");
  const refreshed = await session.waitForText("+64", { timeout: 10_000 });
  expect(topLine(refreshed)).toBe(top);
});

jjTest("an update waits for a note, and the note is saved where it was written", async () => {
  const live = createLiveTestRepo({ user: USER_ON });
  const session = await live.open();
  await openReview(session, `repo show ${live.change("@")} (@)`);
  await session.waitForText(LIVE, { timeout: 10_000 });
  await session.type("c");
  await session.type("half a tho");
  await session.waitForText("half a tho", { timeout: 10_000 });
  live.write("mine.txt", "first edit\nsecond edit\n");
  const waiting = await session.waitForText("● live · update waiting", { timeout: 10_000 });
  expect(waiting).toContain("half a tho");
  expect(waiting).not.toContain("second edit");
  await session.type("ught");
  await session.press(["ctrl", "s"]);
  const landed = await session.waitForText(UPDATED, { timeout: 10_000 });
  expect(landed).toContain("half a thought");
  expect(landed).toContain("second edit");
});

jjTest("a vanished change says so, and an undo brings the review back to life", async () => {
  const live = createLiveTestRepo({ user: USER_ON });
  const change = live.change("@");
  const session = await live.open();
  await openReview(session, `repo show ${change} (@)`);
  await session.waitForText(LIVE, { timeout: 10_000 });
  live.jj(["abandon", change]);
  const gone = await session.waitForText(
    `○ live · can't update: Change ${change} no longer exists`,
    { timeout: 10_000 },
  );
  expect(gone).toContain("first edit");
  live.jj(["undo"]);
  await session.waitForText(LIVE, { timeout: 10_000 });
  live.write("mine.txt", "first edit\nsecond edit\n");
  expect(await session.waitForText(UPDATED, { timeout: 10_000 })).toContain("second edit");
});

jjTest(
  "an agent's working copy in another workspace updates live, and only while open",
  async () => {
    const live = createLiveTestRepo({ user: USER_ON });
    const agent = join(live.root, "agent");
    live.jj(["workspace", "add", "--name", "agent", "-r", "@-", agent]);
    live.jj(["describe", "-m", "the agent's work"], agent);
    const session = await live.open(["--all"]);
    await session.waitForText("the agent's work", { timeout: 20_000 });
    await session.waitIdle({ timeout: 1_000 });
    await session.click("the agent's work");
    await openReview(session, `repo show ${live.change("agent@")} (agent@)`);
    await session.waitForText(LIVE, { timeout: 10_000 });

    const before = live.operations();
    // Nobody watches the working copy here, so an edit in it stays unrecorded.
    live.write("mine.txt", "first edit\nnot recorded\n");
    writeFileSync(join(agent, "agent.txt"), "by the agent\n");
    expect(await session.waitForText(UPDATED, { timeout: 10_000 })).toContain("by the agent");
    await Bun.sleep(QUIET_MS);
    expect(live.operations()).toBe(before + 1);

    await session.type("q");
    await session.waitForText("Jujutsu history", { timeout: 10_000 });
    writeFileSync(join(agent, "agent.txt"), "by the agent\nand more\n");
    await Bun.sleep(QUIET_MS);
    expect(live.operations()).toBe(before + 1);

    // jj refuses to undo another workspace's snapshot from here, and Hunk leaves its files alone.
    await session.type("u");
    await session.waitForText(/Undo is unavailable|Nothing to undo/, { timeout: 10_000 });
    expect(live.operations()).toBe(before + 1);
    expect(readFileSync(join(agent, "agent.txt"), "utf8")).toBe("by the agent\nand more\n");
  },
);

jjTest("undo after a live snapshot leaves the edit on disk", async () => {
  const live = createLiveTestRepo({ user: USER_ON });
  live.jj(["describe", "-m", "described"]);
  const session = await live.open();
  await openReview(session, `repo show ${live.change("@")} (@)`);
  await session.waitForText(LIVE, { timeout: 10_000 });
  live.write("mine.txt", "first edit\nsecond edit\n");
  await session.waitForText(UPDATED, { timeout: 10_000 });
  await session.type("q");
  await session.waitForText("Jujutsu history", { timeout: 10_000 });
  await session.waitIdle({ timeout: 1_000 });
  const before = live.operations();
  await session.type("u");
  await session.waitForText("Nothing to undo", { timeout: 10_000 });
  expect(live.operations()).toBe(before);
  expect(readFileSync(join(live.repo, "mine.txt"), "utf8")).toBe("first edit\nsecond edit\n");
});

jjTest("an immutable revision opens on its one version, without a live row", async () => {
  const pinned = createLiveTestRepo({ user: USER_ON, immutable: "@-" });
  const commit = pinned.jj([
    "--ignore-working-copy",
    "log",
    "--no-graph",
    "-r",
    "@-",
    "-T",
    "commit_id",
  ]);
  const session = await pinned.open(["--all"]);
  await session.waitForText("base", { timeout: 20_000 });
  await session.waitIdle({ timeout: 1_000 });
  await session.press("down");
  expect(await openReview(session, `repo show ${commit}`)).not.toMatch(LIVE_MARK);
});

jjTest("two live windows on one working copy settle on the same version", async () => {
  const live = createLiveTestRepo({ user: USER_ON });
  const title = `repo show ${live.change("@")} (@)`;
  const sessions = [await live.open(), await live.open()];
  for (const session of sessions) {
    await openReview(session, title);
    await session.waitForText(LIVE, { timeout: 10_000 });
  }
  for (let edit = 1; edit <= 10; edit += 1) {
    live.write("mine.txt", `edit ${edit}\n`);
    await Bun.sleep(150);
  }
  for (const session of sessions) await session.waitForText("edit 10", { timeout: 10_000 });
  expect(live.jj(["log", "--no-graph", "-r", "divergent()", "-T", "change_id"])).toBe("");
});

test("a Git commit opens as it always did", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-live-git-")));
  roots.push(root);
  mkdirSync(join(root, "config", "hunk"), { recursive: true });
  writeFileSync(join(root, "config", "hunk", "config.toml"), USER_ON);
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=t@example.com", ...args], {
      cwd: root,
      stdin: "ignore",
    }).stdout.toString();
  git("init");
  writeFileSync(join(root, "a.txt"), "one\n");
  git("add", "a.txt");
  git("commit", "-m", "only commit");
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "git", "--no-extensions", "--color", "never"],
    cwd: root,
    env: { XDG_CONFIG_HOME: join(root, "config") },
    cols: 120,
    rows: 24,
  });
  await session.waitForText("only commit", { timeout: 20_000 });
  await session.waitIdle({ timeout: 1_000 });
  await session.press("enter");
  const opened = await session.waitForText(`show ${git("rev-parse", "HEAD").trim()}`, {
    timeout: 20_000,
  });
  expect(opened).not.toMatch(LIVE_MARK);
});
