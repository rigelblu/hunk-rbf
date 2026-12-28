import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPtyHarness } from "./harness";
import { resolveTheme } from "../../packages/hunk/src/ui/themes";

const harness = createPtyHarness();
const roots: string[] = [];
const jjTest = Bun.which("jj") ? test : test.skip;
setDefaultTimeout(120_000);

afterEach(async () => {
  await harness.cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Session = Awaited<ReturnType<typeof harness.launchHunk>>;
interface Cell {
  text: string;
  fg: string | null;
  bg: string | null;
}

/** Create a small history with old dates, so that no relative time changes between two runs. */
function createTransparentPtyTestRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-transparent-pty-")));
  roots.push(root);
  const jjConfig = join(root, "jj.toml");
  writeFileSync(
    jjConfig,
    '[user]\nname = "Surface Tester"\nemail = "surface@example.com"\n[signing]\nbehavior = "drop"\n[revset-aliases]\n"immutable_heads()" = "none()"\n[debug]\ncommit-timestamp = "2020-02-02T02:02:02+00:00"\noperation-timestamp = "2020-02-02T02:02:02+00:00"\n',
  );
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const jj = (...args: string[]) => {
    const proc = Bun.spawnSync(["jj", ...args], {
      cwd,
      env: { ...process.env, JJ_CONFIG: jjConfig },
    });
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  };
  jj("git", "init", "--no-colocate");
  for (const name of ["first", "second", "third", "fourth"]) {
    writeFileSync(join(cwd, "notes.ts"), `export const note = "${name}";\n`);
    jj("describe", "-m", `The ${name}`);
    jj("bookmark", "create", "-r", "@", `topic-${name}`);
    jj("new");
  }
  let launches = 0;
  return {
    cwd,
    launch: (config: string, { color = "always", cols = 100, rows = 34 } = {}) => {
      const configHome = join(root, `config-${(launches += 1)}`);
      mkdirSync(join(configHome, "hunk"), { recursive: true });
      writeFileSync(
        join(configHome, "hunk", "config.toml"),
        `prompt_save_view_preferences = false\n${config}`,
      );
      return harness.launchHunk({
        args: ["log", "--vcs", "jj", "--all", "--no-extensions", "--color", color],
        cwd,
        cols,
        rows,
        env: { JJ_CONFIG: jjConfig, XDG_CONFIG_HOME: configHome },
      });
    },
  };
}

/** Read the screen cell by cell; a cell without a background is the terminal's own. */
function readCells(session: Session): Cell[][] {
  const data = session.getTerminalData();
  return data.lines
    .slice(Math.max(0, data.lines.length - data.rows))
    .map((line) =>
      line.spans.flatMap((span) =>
        [...span.text].map((text) => ({ text, fg: span.fg ?? null, bg: span.bg ?? null })),
      ),
    );
}

const rowText = (cells: Cell[]) => cells.map((cell) => cell.text).join("");
const rowOf = (screen: Cell[][], needle: string) => {
  const row = screen.find((cells) => rowText(cells).includes(needle));
  if (!row) throw new Error(`${needle} is not on screen:\n${screen.map(rowText).join("\n")}`);
  return row;
};
const isSolid = (cells: Cell[]) => cells.every((cell) => cell.bg !== null);
const isClear = (cells: Cell[]) => cells.every((cell) => cell.bg === null);

/** Expect the same text and colors on both screens, with only `mayClear` backgrounds gone. */
function expectOnlySurfacesCleared(solid: Cell[][], clear: Cell[][], mayClear: Set<string>) {
  expect(clear.map(rowText)).toEqual(solid.map(rowText));
  const wrong: string[] = [];
  let cleared = 0;
  solid.forEach((cells, y) =>
    cells.forEach((cell, x) => {
      const other = clear[y]![x]!;
      // A blank cell has no color anyone can see.
      const sameText = cell.text === " " || cell.fg === other.fg;
      const sameFill = cell.bg === other.bg;
      const wasCleared = other.bg === null && cell.bg !== null && mayClear.has(cell.bg);
      if (wasCleared) cleared += 1;
      if (!sameText || !(sameFill || wasCleared))
        wrong.push(`${y}:${x} ${JSON.stringify(cell)} -> ${JSON.stringify(other)}`);
    }),
  );
  expect(wrong).toEqual([]);
  // Most of the screen is ordinary rows and blank space, so a setting that did nothing fails.
  expect(cleared).toBeGreaterThan((solid.length * solid[0]!.length) / 2);
}

/** Wait until the screen stops changing, then read it. */
async function settledCells(session: Session) {
  let last = "";
  for (;;) {
    await session.waitIdle();
    const cells = readCells(session);
    const now = JSON.stringify(cells);
    if (now === last) return cells;
    last = now;
    await Bun.sleep(150);
  }
}

describe("history on the terminal's own background", () => {
  const cases = [
    { theme: "github-dark-default", view: "timeline", color: "always" },
    { theme: "github-light-default", view: "jj", color: "always" },
    { theme: "rose-pine-dawn", view: "graph", color: "always" },
    { theme: "rose-pine-dawn", view: "jj", color: "always" },
    { theme: "github-light-default", view: "jj", color: "never" },
  ];
  for (const { theme: id, view, color } of cases) {
    jjTest(`changes backgrounds only: ${id}, ${view}, color ${color}`, async () => {
      const { launch } = createTransparentPtyTestRepo();
      const theme = resolveTheme(id, null);
      const mayClear = new Set(
        color === "never" ? ["#000000", "#ffffff"] : [theme.background, theme.panelAlt],
      );
      const config = `theme = "${id}"\nhistory_view = "${view}"\n`;
      const screens = [];
      for (const setting of ["", "transparent_background = true\n"]) {
        const session = await launch(config + setting, { color });
        await session.waitForText(/The first/, { timeout: 15_000 });
        const plain = await settledCells(session);
        // One revision marked, then a range beside it, so that every band is on screen.
        await session.press("down");
        await session.press("m");
        await session.press("down");
        const marked = await settledCells(session);
        await session.press("v");
        await session.press("down");
        const range = await settledCells(session);
        await session.press("/");
        await session.type("The f");
        const search = await settledCells(session);
        screens.push([plain, marked, range, search]);
        session.close();
      }
      const [solid, clear] = screens as [Cell[][][], Cell[][][]];
      solid.forEach((screen, step) => {
        expect(screen.every(isSolid)).toBe(true);
        expectOnlySurfacesCleared(screen, clear[step]!, mayClear);
        // The menu row and the key row belong to the screen's own surface.
        expect(isClear(rowOf(clear[step]!, "Navigate"))).toBe(true);
        expect(isClear(rowOf(clear[step]!, step < 3 ? "F10 Menu" : "/ The f").slice(0, 2))).toBe(
          true,
        );
        // The highlight is always there, and from the second screen on a marked row beside it.
        const bands = new Set(clear[step]!.flat().flatMap((cell) => cell.bg ?? []));
        if (color === "always") expect(bands).toContain(theme.selectedHunk);
        expect(bands.size, `bands on screen ${step}`).toBeGreaterThan(step ? 1 : 0);
      });
    });
  }

  jjTest("keeps what opens on top solid, with or without a menu row", async () => {
    const { launch } = createTransparentPtyTestRepo();
    for (const menu of ["true", "false"]) {
      const session = await launch(
        `history_view = "jj"\ntransparent_background = true\nmenu_bar = ${menu}\n`,
      );
      await session.waitForText(/The first/, { timeout: 15_000 });
      await session.press("f10");
      await session.waitForText(/File {2}View/, { timeout: 5_000 });
      await session.press("right");
      await session.waitForText(/Minimal/, { timeout: 5_000 });
      const screen = await settledCells(session);
      const menuRow = screen.find((cells) => rowText(cells).includes("Navigate"))!;
      if (menu === "false") expect(isSolid(menuRow)).toBe(true);
      else expect(menuRow.some((cell) => cell.bg === null)).toBe(true);
      const entry = rowOf(screen, "Minimal");
      const start = rowText(entry).indexOf("Minimal");
      expect(isSolid(entry.slice(start, start + "Minimal".length + 2))).toBe(true);
      await session.press("escape");

      // The panel asks a question and is solid; the caption it adds to the list isn't.
      await session.press("down");
      await session.press(["shift", "r"]);
      await session.waitForText(/<< move >>/, { timeout: 5_000 });
      const rebase = await settledCells(session);
      expect(isSolid(rowOf(rebase, "Esc").slice(1, -1))).toBe(true);
      expect(isClear(rowOf(rebase, "<< onto >>"))).toBe(true);
      expect(isClear(rowOf(rebase, "The first"))).toBe(true);
      session.close();
    }
  });

  jjTest("follows the repository's file, a theme preview, and a review and back", async () => {
    const { cwd, launch } = createTransparentPtyTestRepo();
    const config = 'history_view = "jj"\ntransparent_background = true\n';
    const session = await launch(config);
    await session.waitForText(/The first/, { timeout: 15_000 });
    expect(isClear(rowOf(await settledCells(session), "The first"))).toBe(true);
    // The key row is the one the theme list leaves uncovered.
    const keyColors = async () => {
      const row = rowOf(await settledCells(session), "F10 Menu");
      expect(isClear(row)).toBe(true);
      return row.map((cell) => cell.fg);
    };
    const before = await keyColors();
    await session.press("t");
    await session.waitForText(/Theme/, { timeout: 5_000 });
    await session.press("down");
    const preview = await keyColors();
    expect(preview).not.toEqual(before);
    await session.press("enter");
    expect(await keyColors()).toEqual(preview);
    expect(isClear(rowOf(await settledCells(session), "The first"))).toBe(true);
    await session.press("down");
    await session.press("enter");
    await session.waitForText(/export const note/, { timeout: 15_000 });
    await session.press("q");
    await session.waitForText(/The first/, { timeout: 15_000 });
    expect(isClear(rowOf(await settledCells(session), "The first"))).toBe(true);
    session.close();

    mkdirSync(join(cwd, ".hunk"));
    writeFileSync(join(cwd, ".hunk", "config.toml"), "transparent_background = false\n");
    const repository = await launch(config);
    await repository.waitForText(/The first/, { timeout: 15_000 });
    expect((await settledCells(repository)).every(isSolid)).toBe(true);
    repository.close();

    rmSync(join(cwd, ".hunk"), { recursive: true });
    const wrong = await launch('history_view = "jj"\ntransparent_background = "yes"\n');
    await wrong.waitForText(/The first/, { timeout: 15_000 });
    expect((await settledCells(wrong)).every(isSolid)).toBe(true);
    wrong.close();
  });
});
