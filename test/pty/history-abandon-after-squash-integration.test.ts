import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import type { Session } from "tuistory";
import { resolveTheme } from "../../packages/hunk/src/ui/themes";
import { createPtyHarness } from "./harness";

const harness = createPtyHarness();
const roots: string[] = [];
const jjTest = Bun.which("jj") ? test : test.skip;
setDefaultTimeout(120_000);
afterEach(async () => {
  await harness.cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const THEME = resolveTheme("nord", null);

/**
 * Build the shape of the 2026-11-11 stage: a chain Y ← X ← K ← Z ← L where L is another
 * workspace's working copy, a sibling V off Y, and the default working copy W on a side branch.
 * Rows read top to bottom W, L, Z, K, X, V, Y, base, so K sits two entries above V.
 */
function createAbandonAfterSquashTestRepo({ immutableTrunk = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-abandon-after-squash-")));
  roots.push(root);
  const config = join(root, "jj.toml");
  writeFileSync(
    config,
    '[user]\nname = "Operation Tester"\nemail = "operation@example.com"\n[signing]\nbehavior = "drop"\n[revset-aliases]\n"immutable_heads()" = "none()"\n',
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
  const jj = (...args: string[]) => run(cwd, args);
  const change = (revset: string) =>
    jj("--ignore-working-copy", "log", "--no-graph", "-r", revset, "-T", "change_id")
      .trim()
      .slice(0, 8);
  // Like the stage's revisions these carry no description, so Squash never opens an editor.
  const commit = (file: string, parent = "@") => {
    jj("new", "-r", parent);
    writeFileSync(join(cwd, file), `export const value = ${JSON.stringify(file)};\n`);
    jj("status");
    return change("@");
  };
  writeFileSync(join(cwd, "base.ts"), "export const base = true;\n");
  jj("describe", "-m", "C base");
  jj("status");
  const base = change("@");
  const y = commit("y.ts");
  const v = commit("v.ts", y);
  const x = commit("x.ts", y);
  const k = commit("k.ts", x);
  const z = commit("z.ts", k);
  const l = commit("l.ts", z);
  jj("workspace", "add", "--name", "other", join(root, "other"), "-r", base);
  run(join(root, "other"), ["edit", l]);
  const w = commit("w.ts", base);
  // Y and everything below it become immutable, as a trunk is.
  if (immutableTrunk)
    writeFileSync(
      config,
      `[user]\nname = "Operation Tester"\nemail = "operation@example.com"\n[signing]\nbehavior = "drop"\n[revset-aliases]\n"immutable_heads()" = "${y}"\n`,
    );
  /** Report whether a change id still names a visible revision. */
  const visible = (id: string) =>
    jj("--ignore-working-copy", "log", "--no-graph", "-r", `present(${id})`, "-T", "change_id")
      .trim()
      .startsWith(id);
  const lastOperation = () =>
    jj("--ignore-working-copy", "op", "log", "--no-graph", "-n", "1", "-T", "description").trim();
  return { root, cwd, env, ids: { base, y, v, x, k, z, l, w }, visible, lastOperation };
}

/** Change ids of the rows painted with the highlight background, top to bottom. */
async function highlightedTestIds(session: Session) {
  const painted = await session.text({ only: { background: THEME.selectedHunk } });
  return [...painted.matchAll(/\b([k-z]{8})\b/gu)].map((match) => match[1]!);
}

/** Change id of the row the Abandon label sits on. */
async function abandonLabelledTestId(session: Session) {
  return (await session.text()).match(/Abandon ([k-z]{8}) ⧉/u)?.[1];
}

/** Wait until the highlight background sits on `id`'s row. */
async function waitForTestHighlight(session: Session, id: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if ((await highlightedTestIds(session))[0] === id) return;
    await session.waitIdle({ timeout: 50 });
  }
  throw new Error(`The highlight never reached ${id}:\n${await session.text()}`);
}

/** Launch JJ history in the JJ view with colour on, so the highlight background can be read. */
async function launchAbandonTest(
  f: ReturnType<typeof createAbandonAfterSquashTestRepo>,
  env: Record<string, string | undefined> = {},
  rows = 40,
) {
  const configHome = harness.createIsolatedConfigHome();
  mkdirSync(join(configHome, "hunk"), { recursive: true });
  writeFileSync(
    join(configHome, "hunk", "config.toml"),
    `history_view = "jj"\nprompt_save_view_preferences = false\n`,
  );
  const session = await harness.launchHunk({
    args: [
      "log",
      "--vcs",
      "jj",
      "--all",
      "--color",
      "always",
      "--theme",
      THEME.id,
      "--no-extensions",
    ],
    cwd: f.cwd,
    env: { ...f.env, XDG_CONFIG_HOME: configHome, ...env },
    cols: 120,
    rows,
  });
  await session.waitForText(/C base|⧉/, { timeout: 15_000 });
  await waitForTestHighlight(session, f.ids.w);
  return session;
}

/**
 * Open the stage's history (JJ view), squash L into its parent Z with S, ↓, Enter, dismiss the
 * result, then highlight K and press `a` until Enter Abandon is offered.
 */
async function squashThenBeginAbandonTest() {
  const f = createAbandonAfterSquashTestRepo();
  const session = await launchAbandonTest(f);
  await session.press("down");
  await waitForTestHighlight(session, f.ids.l);
  session.writeRaw("S");
  await session.waitForText(/Pick another revision as the destination/, { timeout: 15_000 });
  await session.press("down");
  await session.waitForText(/Enter Squash/, { timeout: 15_000 });
  await session.press("enter");
  await session.waitForText(/1 revision was squashed\./, { timeout: 30_000 });
  expect(f.visible(f.ids.l)).toBe(false);
  await session.press("escape");
  await harness.waitForSnapshot(session, (text) => !/Esc Dismiss/u.test(text), 15_000);
  // The squash leaves the highlight on its destination; one row down is K.
  await waitForTestHighlight(session, f.ids.z);
  await session.press("down");
  await waitForTestHighlight(session, f.ids.k);
  session.writeRaw("a");
  await session.waitForText(/Enter Abandon/, { timeout: 30_000 });
  expect(await abandonLabelledTestId(session)).toBe(f.ids.k);
  return { f, session };
}

/**
 * Enter Abandon must act on the row the user sees highlighted. The dock may pin the highlight,
 * retarget to the new row, or leave the action when the highlight moves; it must never offer
 * Enter Abandon for a row other than the highlighted one, and Enter must never abandon a row the
 * highlight has left.
 */
async function expectAbandonFollowsHighlightTest(
  session: Session,
  f: ReturnType<typeof createAbandonAfterSquashTestRepo>,
) {
  await session.waitIdle({ timeout: 1000 });
  const text = await session.text();
  const highlighted = (await highlightedTestIds(session))[0];
  expect([f.ids.k, f.ids.x, f.ids.v], `one row stays highlighted\n${text}`).toContain(highlighted!);
  if (/Enter Abandon/u.test(text))
    expect(
      await abandonLabelledTestId(session),
      `Enter Abandon is offered for a row other than the highlighted ${highlighted}\n${text}`,
    ).toBe(highlighted);
  await session.press("enter");
  await session.waitIdle({ timeout: 3000 });
  await harness
    .waitForSnapshot(session, (screen) => !/Running action/u.test(screen), 20_000)
    .catch(() => {});
  for (const id of [f.ids.k, f.ids.x, f.ids.v])
    if (id !== highlighted)
      expect(
        f.visible(id),
        `Enter abandoned ${id} although the highlight was on ${highlighted} (last op: ${f.lastOperation()})`,
      ).toBe(true);
}

describe("Abandon acts on the highlighted revision after a Squash", () => {
  jjTest(
    "moving the highlight with keys after pressing a never abandons the row it left",
    async () => {
      const { f, session } = await squashThenBeginAbandonTest();
      try {
        // Two rows down from K is V, the revision the user meant to abandon.
        await session.press("down");
        await session.waitIdle({ timeout: 500 });
        await session.press("down");
        await expectAbandonFollowsHighlightTest(session, f);
      } finally {
        session.close();
      }
    },
  );

  jjTest(
    "clicking another row after pressing a never abandons the row the highlight left",
    async () => {
      const { f, session } = await squashThenBeginAbandonTest();
      try {
        await session.click(f.ids.v);
        await expectAbandonFollowsHighlightTest(session, f);
      } finally {
        session.close();
      }
    },
  );
});

/** Highlight `id` with ↓ from the top row, then press `a` until Enter Abandon is offered for it. */
async function beginAbandonOnTest(
  session: Session,
  f: ReturnType<typeof createAbandonAfterSquashTestRepo>,
  id: string,
) {
  const order = [f.ids.w, f.ids.l, f.ids.z, f.ids.k, f.ids.x, f.ids.v, f.ids.y];
  for (let index = 1; index <= order.indexOf(id); index++) {
    await session.press("down");
    await waitForTestHighlight(session, order[index]!);
  }
  session.writeRaw("a");
  await session.waitForText(/Enter Abandon/, { timeout: 30_000 });
}

/** Send one wheel-down notch over the row that shows `id`. */
async function wheelDownOverTest(session: Session, id: string) {
  const lines = (await session.text({ immediate: true })).replace(/^\n/u, "").split("\n");
  const y = lines.findIndex((line) => line.includes(`${id} ⧉`));
  if (y < 0) throw new Error(`Missing ${id}:\n${lines.join("\n")}`);
  session.writeRaw(`\x1b[<65;20;${y + 1}M`);
}

describe("Abandon's target follows the highlight", () => {
  jjTest("↓ moves the target, and Enter waits for the new row's preview", async () => {
    const f = createAbandonAfterSquashTestRepo();
    // Hold V's Abandon preview until the test releases it, so the pending state stays visible.
    const realJj = Bun.which("jj")!;
    const shimDir = join(f.root, "shim");
    mkdirSync(shimDir);
    const release = join(shimDir, "release");
    const shim = join(shimDir, "jj");
    writeFileSync(
      shim,
      `#!${process.execPath}
import { existsSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("abandon") && args.some((arg) => arg.includes(${JSON.stringify(f.ids.v)})))
  while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
const child = Bun.spawn([${JSON.stringify(realJj)}, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await child.exited);
`,
    );
    chmodSync(shim, 0o755);
    const session = await launchAbandonTest(f, {
      PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}`,
    });
    try {
      await beginAbandonOnTest(session, f, f.ids.z);
      expect(await abandonLabelledTestId(session)).toBe(f.ids.z);
      // ↓ three times moves the highlight Z → K → X → V.
      for (const id of [f.ids.k, f.ids.x, f.ids.v]) {
        await session.press("down");
        await waitForTestHighlight(session, id);
      }
      await harness.waitForSnapshot(
        session,
        (text) => text.includes(`Abandon ${f.ids.v} ⧉`) && text.includes(`Abandon · ${f.ids.v}`),
        10_000,
      );
      // V's preview is held: the label and heading have moved, but nothing can run yet.
      await Bun.sleep(600);
      const pending = await session.text();
      expect(pending, pending).not.toContain("Enter Abandon");
      expect(pending).not.toContain(`Abandon ${f.ids.z} ⧉`);
      await session.press("enter");
      await session.waitIdle({ timeout: 500 });
      expect(f.visible(f.ids.z)).toBe(true);
      expect(f.visible(f.ids.v)).toBe(true);
      expect(existsSync(release)).toBe(false);
      writeFileSync(release, "");
      await session.waitForText(/Enter Abandon/, { timeout: 30_000 });
      expect(await abandonLabelledTestId(session)).toBe(f.ids.v);
      await session.press("enter");
      await session.waitForText(/1 revision was abandoned\./, { timeout: 30_000 });
      expect(f.visible(f.ids.v)).toBe(false);
      expect(f.visible(f.ids.z)).toBe(true);
    } finally {
      session.close();
    }
  });

  jjTest(
    "the wheel scrolls during Abandon and moves neither the highlight nor the target",
    async () => {
      const f = createAbandonAfterSquashTestRepo();
      // A short terminal, so the JJ view's eight entries overflow and the wheel has rows to scroll.
      const session = await launchAbandonTest(f, {}, 18);
      try {
        await beginAbandonOnTest(session, f, f.ids.z);
        expect(await abandonLabelledTestId(session)).toBe(f.ids.z);
        const before = (await session.text()).replace(/^\n/u, "").split("\n");
        const zLine = before.findIndex((line) => line.includes(`${f.ids.z} ⧉`));
        await wheelDownOverTest(session, f.ids.z);
        const after = await harness.waitForSnapshot(
          session,
          (text) =>
            text
              .replace(/^\n/u, "")
              .split("\n")
              .findIndex((line) => line.includes(`${f.ids.z} ⧉`)) !== zLine,
          10_000,
        );
        expect(after).toContain(`Abandon · ${f.ids.z}`);
        expect(after).toContain("Enter Abandon");
        expect(await abandonLabelledTestId(session)).toBe(
          after.includes(`${f.ids.z} ⧉`) ? f.ids.z : undefined,
        );
        const highlighted = await highlightedTestIds(session);
        expect(highlighted.length ? highlighted[0] : f.ids.z).toBe(f.ids.z);
        await session.press("escape");
        await harness.waitForSnapshot(session, (text) => !/Esc Cancel/u.test(text), 15_000);
        for (const id of Object.values(f.ids)) expect(f.visible(id)).toBe(true);
      } finally {
        session.close();
      }
    },
  );

  jjTest("one marked revision stays the target while the highlight moves", async () => {
    const f = createAbandonAfterSquashTestRepo();
    const session = await launchAbandonTest(f);
    try {
      for (const id of [f.ids.l, f.ids.z, f.ids.k]) {
        await session.press("down");
        await waitForTestHighlight(session, id);
      }
      await session.press("m");
      await session.waitForText(/1 selected/, { timeout: 10_000 });
      await session.press("down");
      await waitForTestHighlight(session, f.ids.x);
      session.writeRaw("a");
      await session.waitForText(/Enter Abandon/, { timeout: 30_000 });
      expect(await abandonLabelledTestId(session)).toBe(f.ids.k);
      await session.press("down");
      await waitForTestHighlight(session, f.ids.v);
      await session.waitIdle({ timeout: 500 });
      const moved = await session.text();
      expect(moved, moved).toContain("Enter Abandon");
      expect(await abandonLabelledTestId(session)).toBe(f.ids.k);
      expect(moved).toContain(`Abandon · ${f.ids.k}`);
      await session.press("enter");
      await session.waitForText(/1 revision was abandoned\./, { timeout: 30_000 });
      expect(f.visible(f.ids.k)).toBe(false);
      expect(f.visible(f.ids.v)).toBe(true);
    } finally {
      session.close();
    }
  });

  jjTest("an immutable highlighted row refuses in place, and leaving it retargets", async () => {
    const f = createAbandonAfterSquashTestRepo({ immutableTrunk: true });
    const session = await launchAbandonTest(f);
    try {
      await beginAbandonOnTest(session, f, f.ids.v);
      await session.press("down");
      await waitForTestHighlight(session, f.ids.y);
      const refused = await harness.waitForSnapshot(
        session,
        (text) => text.includes("Cannot abandon immutable revision"),
        15_000,
      );
      expect(refused).not.toContain("Enter Abandon");
      expect(refused).not.toMatch(/Abandon [k-z]{8} ⧉/u);
      await session.press("enter");
      await session.waitIdle({ timeout: 1000 });
      expect(f.visible(f.ids.y)).toBe(true);
      await session.press("up");
      await waitForTestHighlight(session, f.ids.v);
      await session.waitForText(/Enter Abandon/, { timeout: 30_000 });
      expect(await abandonLabelledTestId(session)).toBe(f.ids.v);
      await session.press("escape");
      await harness.waitForSnapshot(session, (text) => !/Esc Cancel/u.test(text), 15_000);
      for (const id of Object.values(f.ids)) expect(f.visible(id)).toBe(true);
    } finally {
      session.close();
    }
  });

  jjTest("the root highlighted row refuses in place, and leaving it retargets", async () => {
    const f = createAbandonAfterSquashTestRepo();
    const session = await launchAbandonTest(f);
    try {
      // The launch revset leaves root out; all() shows it as the last row.
      session.writeRaw("L");
      await session.waitForText(/Edit revset/, { timeout: 5_000 });
      session.sendKey(["ctrl", "u"]);
      await session.type("all()");
      session.sendKey("f2");
      await harness.waitForSnapshot(
        session,
        (text) => text.includes("Custom revset") && !text.includes("Edit revset"),
        15_000,
      );
      await waitForTestHighlight(session, f.ids.w);
      const root = "zzzzzzzz";
      expect(await session.text()).toContain(`${root} ⧉`);
      await beginAbandonOnTest(session, f, f.ids.y);
      expect(await abandonLabelledTestId(session)).toBe(f.ids.y);
      await session.press("end");
      await waitForTestHighlight(session, root);
      const refused = await harness.waitForSnapshot(
        session,
        (text) => text.includes("Cannot abandon"),
        15_000,
      );
      expect(refused).not.toContain("Enter Abandon");
      expect(refused).not.toMatch(/Abandon [k-z]{8} ⧉/u);
      const before = f.lastOperation();
      await session.press("enter");
      await session.waitIdle({ timeout: 1000 });
      expect(f.lastOperation()).toBe(before);
      await session.press("up");
      await waitForTestHighlight(session, f.ids.base);
      await session.waitForText(/Enter Abandon/, { timeout: 30_000 });
      expect(await abandonLabelledTestId(session)).toBe(f.ids.base);
      await session.press("escape");
      await harness.waitForSnapshot(session, (text) => !/Esc Cancel/u.test(text), 15_000);
      for (const id of Object.values(f.ids)) expect(f.visible(id)).toBe(true);
    } finally {
      session.close();
    }
  });
});
