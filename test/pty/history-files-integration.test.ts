import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createJjEditTestRepo, EDIT_TEST_ROWS } from "../helpers/jjEditTestRepo";
import { createPtyHarness } from "./harness";

const jjTest = Bun.which("jj") ? test : test.skip;
const harness = createPtyHarness();
const repos: Array<ReturnType<typeof createJjEditTestRepo>> = [];
setDefaultTimeout(90_000);
afterEach(async () => {
  await harness.cleanup();
  for (const repo of repos.splice(0)) repo.dispose();
});

jjTest(
  "l shows a revision's files, they follow the highlight, and nothing is recorded",
  async () => {
    const repo = createJjEditTestRepo();
    repos.push(repo);
    repo.jj("edit", repo.named(EDIT_TEST_ROWS.conflicted));
    mkdirSync(join(repo.env.XDG_CONFIG_HOME, "hunk"), { recursive: true });
    writeFileSync(
      join(repo.env.XDG_CONFIG_HOME, "hunk", "config.toml"),
      'history_view = "jj"\nhistory_auto_refresh = false\n',
    );
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
      cwd: repo.dir,
      env: repo.env,
      cols: 100,
      rows: 34,
    });
    await session.waitForText(EDIT_TEST_ROWS.conflicted, { timeout: 20_000 });
    const before = repo.operations();
    // JJ hasn't recorded this file, and a list only says what it has.
    repo.write("unsaved.ts", "new\n");
    await session.press("g");
    await session.press("l");
    const lists = new Map<string, string>();
    const subjects = Object.values(EDIT_TEST_ROWS);
    const files: Record<string, RegExp> = {
      [EDIT_TEST_ROWS.parse]: /A config\.ts/,
      [EDIT_TEST_ROWS.validate]: /A shared\.ts\n.*A validate\.ts/,
      [EDIT_TEST_ROWS.report]: /A report\.ts/,
      [EDIT_TEST_ROWS.conflicted]: /M shared\.ts conflict/,
      [EDIT_TEST_ROWS.agent]: /A agent\.ts/,
    };
    // Walk down every row. Each list stands right under its own title, and there is only one.
    for (let step = 0; step < 9 && lists.size < subjects.length; step += 1) {
      const frame = await harness.waitForSnapshot(
        session,
        (text) => /^.* [AMDR] \S+\.(ts|md)|No changed files/m.test(text),
        20_000,
      );
      const lines = frame.split("\n");
      const first = lines.findIndex((text) => /(^|[│ ])[AMDR] \S+\.(ts|md)/.test(text));
      const title = subjects.find((subject) => lines[first - 1]?.includes(subject));
      if (title) lists.set(title, lines.slice(first, first + 3).join("\n"));
      await session.press("j");
      await Bun.sleep(150);
    }
    for (const subject of subjects) expect(lists.get(subject)).toMatch(files[subject]!);
    expect([...lists.values()].join("\n")).not.toContain("unsaved.ts");
    expect(repo.operations()).toEqual(before);

    // An action needs the rows. Esc gives them back to the list.
    await session.click(EDIT_TEST_ROWS.report);
    await harness.waitForSnapshot(session, (text) => text.includes("A report.ts"), 20_000);
    await session.press("a");
    await harness.waitForSnapshot(
      session,
      (text) => text.includes("Esc Cancel") && !text.includes("A report.ts"),
      20_000,
    );
    await session.press("escape");
    await harness.waitForSnapshot(session, (text) => text.includes("A report.ts"), 20_000);
    // The next Esc is for the list itself.
    await session.press("escape");
    await harness.waitForSnapshot(session, (text) => !text.includes("A report.ts"), 20_000);
    await session.press("l");
    await harness.waitForSnapshot(session, (text) => text.includes("A report.ts"), 20_000);
    expect(repo.operations()).toEqual(before);

    // Two quick keys go into the files. Marks outlive an action, and nothing is recorded.
    await session.press("escape");
    session.writeRaw("ll");
    await session.waitForText("m Select file", { timeout: 20_000 });
    await session.press("m");
    await session.waitForText("✓ A report.ts", { timeout: 20_000 });
    session.writeRaw("Rj");
    await harness.waitForSnapshot(
      session,
      (text) => /Esc Cancel/.test(text) && !text.includes("report.ts"),
      20_000,
    );
    await session.press("escape");
    await session.waitForText("✓ A report.ts", { timeout: 20_000 });
    await session.waitForText("m Unselect file", { timeout: 20_000 });
    // A Rebase onto a revision it can't take fails with its message open, on another row. Esc
    // gives back the row, the place in its files and the mark.
    await session.press("k");
    session.writeRaw("R");
    await session.waitForText("Esc Cancel", { timeout: 20_000 });
    await session.press("escape");
    await session.waitForText("✓ A report.ts", { timeout: 20_000 });
    // A refused action keeps its message open. Moving behind it costs no mark, and Esc brings all back.
    await session.press("h");
    await session.press("escape");
    session.writeRaw("G");
    session.writeRaw("a");
    const refused = await session.waitForText(/immutable/i, { timeout: 20_000 });
    expect(refused).not.toMatch(/ [AMDR] \S+\.(ts|md)/);
    await session.press("escape");
    await session.click(EDIT_TEST_ROWS.report);
    await session.press("l");
    await session.waitForText("✓ A report.ts", { timeout: 20_000 });
    expect(repo.operations()).toEqual(before);

    // Ctrl+R records first, so the newest file is in the list of the working copy.
    await session.press(["ctrl", "r"]);
    await session.press("g");
    let seen = "";
    for (let step = 0; step < 9 && !seen.includes("A unsaved.ts"); step += 1) {
      await Bun.sleep(300);
      seen = await session.text({ immediate: true });
      await session.press("j");
    }
    expect(seen).toContain("A unsaved.ts");
    await session.press("h");
    await harness.waitForSnapshot(session, (text) => !/ [AMDR] \S+\.ts/.test(text), 20_000);
  },
);
