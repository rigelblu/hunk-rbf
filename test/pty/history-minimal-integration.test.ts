import { isEditingSummary } from "./summaryEditor";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPtyHarness } from "./harness";

const harness = createPtyHarness();
const roots: string[] = [];
const jjTest = Bun.which("jj") ? test : test.skip;
setDefaultTimeout(60_000);

afterEach(async () => {
  await harness.cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const RESTRICTION = "Custom revset: range review unavailable.";

/** Create a line of `count` JJ revisions, `Revision 01` newest, and a config home of its own. */
function createMinimalPtyTestRepo(count: number, config: string, bookmarkWidth = 0) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-minimal-pty-")));
  roots.push(root);
  const jjConfig = join(root, "jj.toml");
  writeFileSync(
    jjConfig,
    '[user]\nname = "Minimal Tester"\nemail = "minimal@example.com"\n[signing]\nbehavior = "drop"\n[revset-aliases]\n"immutable_heads()" = "none()"\n',
  );
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const env = { JJ_CONFIG: jjConfig };
  const jj = (...args: string[]) => {
    const proc = Bun.spawnSync(["jj", ...args], { cwd, env: { ...process.env, ...env } });
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  };
  jj("git", "init");
  for (let index = count; index >= 1; index -= 1) {
    writeFileSync(join(cwd, "notes.ts"), `export const note = ${index};\n`);
    jj("describe", "-m", `Revision ${String(index).padStart(2, "0")}`);
    if (bookmarkWidth) jj("bookmark", "create", "-r", "@", `b${index}-`.padEnd(bookmarkWidth, "x"));
    if (index > 1) jj("new");
  }
  const configHome = join(root, "config");
  mkdirSync(join(configHome, "hunk"), { recursive: true });
  writeFileSync(
    join(configHome, "hunk", "config.toml"),
    `history_view = "jj"\nhistory_revset = "all()"\nprompt_save_view_preferences = false\n${config}`,
  );
  return { cwd, env: { ...env, XDG_CONFIG_HOME: configHome } };
}

/** Open history and return helpers that read the screen as its physical rows. */
async function launchMinimalPtyTest(
  count: number,
  config: string,
  size: {
    cols: number;
    rows: number;
    noticeMs?: number;
    color?: "always" | "never";
    bookmarkWidth?: number;
  } = {
    cols: 110,
    rows: 30,
  },
) {
  const { cwd, env } = createMinimalPtyTestRepo(count, config, size.bookmarkWidth);
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "jj", "--color", size.color ?? "always", "--no-extensions"],
    cwd,
    env: { ...env, HUNK_TEST_HISTORY_NOTICE_MS: String(size.noticeMs ?? 50) },
    cols: size.cols,
    rows: size.rows,
  });
  /** Wait for a screen whose rows satisfy `ready`, then return them. */
  const until = async (ready: (rows: string[]) => boolean) => {
    const text = await harness.waitForSnapshot(
      session,
      (screen) => ready(screen.replace(/^\n/u, "").split("\n")),
      15_000,
    );
    return text.replace(/^\n/u, "").split("\n");
  };
  const first = await until(
    (rows) =>
      rows.some((row) => row.includes("Revision 01")) &&
      !rows.some((row) => row.includes(RESTRICTION)),
  );
  return { session, until, first };
}

/** Physical row of the newest revision's first line. */
const listTop = (rows: string[]) => rows.findIndex((row) => row.includes("Revision 01")) - 1;
const revisions = (rows: string[]) => rows.filter((row) => /Revision \d\d/u.test(row)).length;
const isMenuRow = (row: string | undefined) =>
  /File\s+View\s+Navigate\s+Commit\s+Help/u.test(row ?? "");

describe("hk-185 minimal history", () => {
  jjTest(
    "opens from config with the list on the first row, and Alt+M brings the rest back",
    async () => {
      const { session, until, first } = await launchMinimalPtyTest(30, "history_minimal = true\n");
      try {
        expect(listTop(first)).toBe(0);
        expect(first.join("\n")).not.toMatch(/Revset:|Limit:|commits ·|~ omitted parent/u);
        expect(first.at(-1)).toContain("F10 Menu");
        await session.press(["alt", "m"]);
        const full = await until((rows) => isMenuRow(rows[0]));
        expect(full[1]).toContain("Revset: all()");
        expect(full[2]).toContain("Custom revset · Limit: none");
        expect(full[3]).toMatch(/Jujutsu · \d+\+? commits · No explicit selection/u);
        // Range review is refused with a custom revset, so the header doesn't offer it.
        expect(full[3]).not.toContain("Review range");
        // Five more rows are at least two more revisions, and the list starts five rows higher.
        expect(listTop(full)).toBe(5);
        expect(revisions(first) - revisions(full)).toBeGreaterThanOrEqual(2);
        await session.press(["alt", "m"]);
        expect(await until((rows) => listTop(rows) === 0)).toEqual(first);
      } finally {
        session.close();
      }
    },
  );

  jjTest("marks and operations say so below the list, and its top stays put", async () => {
    const { session, until, first } = await launchMinimalPtyTest(4, "history_minimal = true\n");
    try {
      await session.press("m");
      const marked = await until((rows) => rows.some((row) => row.trim() === "1 selected"));
      expect(listTop(marked)).toBe(0);
      expect(marked.at(-2)!.trim()).toBe("1 selected");
      await session.press(["shift", "m"]);
      const isPlain = (rows: string[]) =>
        !rows.some((row) => /1 selected|^\s*(?:Squash|Rebase|Abandon)\b/u.test(row));
      expect(await until(isPlain)).toEqual(first);
      await session.press("down");
      for (const [key, line] of [
        [["shift", "s"], /^\s*Squash/u],
        [["shift", "r"], /^\s*Rebase · 1 revision/u],
        [["a"], /^\s*Abandon · /u],
      ] as const) {
        await session.press([...key]);
        expect(
          listTop(await until((rows) => rows.some((row) => line.test(row)))),
          String(line),
        ).toBe(0);
        // The view keeps its layout while a step is open.
        await session.press(["alt", "m"]);
        await session.press("esc");
        expect(listTop(await until(isPlain)), String(line)).toBe(0);
      }
      // A click lands on the revision it shows.
      await session.click(/Revision 03/u);
      await session.press("enter");
      await session.waitForText(/export const note = 3/u, { timeout: 15_000 });
    } finally {
      session.close();
    }
  });

  jjTest(
    "the graph starts in the first column, and without color its mark cells stay",
    async () => {
      for (const [color, column] of [
        ["always", 0],
        ["never", 2],
      ] as const) {
        const { session, until, first } = await launchMinimalPtyTest(
          4,
          "history_minimal = true\n",
          {
            cols: 80,
            rows: 20,
            color,
          },
        );
        try {
          expect(first[0]!.indexOf("@"), color).toBe(column);
          expect(first[1]!.indexOf("│"), color).toBe(column);
          await session.press(["shift", "r"]);
          await session.press("down");
          // The caption and the rows below it stay in the graph's own columns.
          // Rebase opens with the caption on top, outside the graph: wait until Down has moved it.
          const rows = await until((screen) =>
            screen.some((row) => row.includes("│") && row.includes("<< onto >>")),
          );
          expect(rows.find((row) => row.includes("<< onto >>"))!.indexOf("│"), color).toBe(column);
          expect(rows.find((row) => row.includes("<< move >>"))!.indexOf("@"), color).toBe(column);
          expect(rows[0]!.includes("✓"), color).toBe(color === "never");
        } finally {
          session.close();
        }
      }
    },
  );

  jjTest("marking the last revision on screen keeps it in view", async () => {
    const { session, until, first } = await launchMinimalPtyTest(30, "history_minimal = true\n", {
      cols: 80,
      rows: 21,
    });
    try {
      // Ten two-row revisions fill the 20 rows above the keys.
      expect(revisions(first)).toBe(10);
      for (let press = 0; press < 9; press += 1) await session.press("down");
      await session.press("m");
      const marked = await until((rows) => rows.some((row) => row.trim() === "1 selected"));
      const last = marked.findIndex((row) => row.includes("Revision 10"));
      expect(marked[last - 1]).toContain("✓ ");
      expect(last).toBeLessThan(marked.length - 2);
    } finally {
      session.close();
    }
  });

  jjTest("Rebase knows a destination the wheel left on screen is in view", async () => {
    // These bookmarks fit on a revision's first line only at the width minimal gives its rows.
    const { session, until } = await launchMinimalPtyTest(30, "history_minimal = true\n", {
      cols: 80,
      rows: 30,
      bookmarkWidth: 37,
    });
    try {
      await session.press(["shift", "r"]);
      await until((rows) => rows.some((row) => /^\s*Rebase · 1 revision/u.test(row)));
      for (let press = 0; press < 10; press += 1) await session.press("down");
      await until((rows) => rows.some((row) => row.includes("Enter Rebase")));
      const before = await until((rows) => rows.some((row) => row.includes("Revision 11")));
      await session.scrollDown(1);
      const after = await until((rows) => rows[0] !== before[0]);
      expect(after.some((row) => row.includes("Revision 11"))).toBe(true);
      expect(after.join("\n")).not.toContain("not in view");
    } finally {
      session.close();
    }
  });

  jjTest("a short window still fits a step's dock beside the revision it's about", async () => {
    const { session, until } = await launchMinimalPtyTest(8, "history_minimal = true\n", {
      cols: 60,
      rows: 14,
    });
    try {
      await session.press("down");
      await session.press("a");
      const rows = await until(
        (screen) =>
          screen.some((row) => /^\s*Abandon · /u.test(row)) &&
          screen.some((row) => row.includes("Enter Abandon")),
      );
      expect(rows).toHaveLength(14);
      expect(rows.join("\n")).toContain("Revision 02");
      expect(rows.join("\n")).toMatch(/Esc Cancel/u);
    } finally {
      session.close();
    }
  });

  jjTest("a step's panel is sized from the rows minimal really draws", async () => {
    const { session, until } = await launchMinimalPtyTest(4, "history_minimal = true\n", {
      cols: 40,
      rows: 9,
    });
    try {
      await session.press("i");
      // Counting header rows that aren't there would cut this reason's last line off.
      const rows = await until((screen) => screen.join("\n").includes("Save unavailable."));
      expect(rows).toHaveLength(9);
      expect(isEditingSummary(rows.join("\n"))).toBe(true);
    } finally {
      session.close();
    }
  });

  jjTest("F10 draws the menus over the list, by key and by mouse, and nothing moves", async () => {
    const { session, until, first } = await launchMinimalPtyTest(4, "history_minimal = true\n");
    try {
      await session.press("f10");
      const file = await until((rows) => rows.join("\n").includes("Refresh history"));
      expect(isMenuRow(file[0])).toBe(true);
      await session.press("right");
      const view = await until((rows) => rows.join("\n").includes("Graph view (jj style)"));
      expect(view.join("\n")).toMatch(/\[x\] Minimal\s+Alt\+M/u);
      await session.click("Commit", { first: true });
      // Only that menu names it: the key row below the list says `Squash` too.
      await until((rows) => rows.join("\n").includes("Abandon revision…"));
      await session.press("esc");
      expect(await until((rows) => !isMenuRow(rows[0]))).toEqual(first);
    } finally {
      session.close();
    }
  });

  jjTest(
    "menu_bar = false hides only the menu row, and M in a review changes it for history",
    async () => {
      const { session, until, first } = await launchMinimalPtyTest(4, "menu_bar = false\n");
      try {
        expect(first[0]).toContain("Revset: all()");
        expect(listTop(first)).toBe(4);
        await session.press("enter");
        await session.waitForText(/export const note = 1/u, { timeout: 15_000 });
        await session.press(["shift", "m"]);
        await session.waitForText(/File\s+View\s+Navigate/u);
        await session.press("q");
        const back = await until((rows) => rows.join("\n").includes("Revset: all()"));
        expect(isMenuRow(back[0])).toBe(true);
      } finally {
        session.close();
      }
    },
  );

  jjTest("the range-review message doesn't start over after a review", async () => {
    const { cwd, env } = createMinimalPtyTestRepo(3, "");
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
      cwd,
      env: { ...env, HUNK_TEST_HISTORY_NOTICE_MS: "4000" },
      cols: 110,
      rows: 24,
    });
    /** Open the newest revision for `ms`, and return the first history screen after it. */
    const visitReview = async (ms: number) => {
      await session.press("enter");
      await session.waitForText(/export const note = 1/u, { timeout: 15_000 });
      await Bun.sleep(ms);
      await session.press("q");
      return session.waitForText(/Revset: all\(\)/u, { timeout: 15_000 });
    };
    try {
      await session.waitForText(RESTRICTION, { timeout: 15_000 });
      // Opened before the message left: its time runs on during the review.
      expect(await visitReview(4_500)).not.toContain(RESTRICTION);
      expect(await visitReview(0)).not.toContain(RESTRICTION);
    } finally {
      session.close();
    }
  });

  jjTest("the range-review message leaves by itself, and v still explains", async () => {
    const { cwd, env } = createMinimalPtyTestRepo(3, "");
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
      cwd,
      env,
      cols: 110,
      rows: 24,
    });
    try {
      await session.waitForText(RESTRICTION, { timeout: 15_000 });
      await harness.waitForSnapshot(session, (text) => !text.includes(RESTRICTION), 6_000);
      await session.press(["ctrl", "r"]);
      await session.waitForText(/History refreshed|up to date/iu, { timeout: 15_000 });
      expect(await session.text()).not.toContain(RESTRICTION);
      await session.press("v");
      await session.waitForText(/Multi-commit selection is unavailable/u);
      // A newly applied revset says it once more.
      await session.press(["shift", "l"]);
      await session.waitForText(/Enter Apply|Apply/u);
      await session.press(["ctrl", "u"]);
      await session.type("::@");
      await session.press("enter");
      await session.waitForText(/Revset: ::@/u, { timeout: 15_000 });
      await session.waitForText(RESTRICTION);
      await harness.waitForSnapshot(session, (text) => !text.includes(RESTRICTION), 6_000);
    } finally {
      session.close();
    }
  });
});
