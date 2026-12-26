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

jjTest("a conflicted working copy says so in every view, until its files are fixed", async () => {
  const repo = createJjEditTestRepo();
  repos.push(repo);
  repo.jj("edit", repo.named(EDIT_TEST_ROWS.conflicted));
  mkdirSync(join(repo.env.XDG_CONFIG_HOME, "hunk"), { recursive: true });
  writeFileSync(
    join(repo.env.XDG_CONFIG_HOME, "hunk", "config.toml"),
    'history_view = "timeline"\n',
  );
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
    cwd: repo.dir,
    env: repo.env,
    cols: 100,
    rows: 34,
  });
  const marked = `(conflict) ${EDIT_TEST_ROWS.conflicted}`;
  const first = await session.waitForText(marked, { timeout: 20_000 });
  // Only that one has a conflict, and it's the working copy.
  expect(first.match(/\(conflict\)/g)).toHaveLength(1);
  expect(first).toContain(EDIT_TEST_ROWS.validate);
  await session.press(["alt", "g"]);
  await harness.waitForSnapshot(session, (text) => /●.*\(conflict\) fix/.test(text), 20_000);
  await session.press(["ctrl", "g"]);
  // jj style draws `@` where another conflicted revision has `×`, and ends that line in the word.
  await harness.waitForSnapshot(
    session,
    (text) => /@ .*\(@\).* conflict *\n[ │]*fix: tidy/.test(text),
    20_000,
  );

  repo.write("shared.ts", "both\n");
  await session.press(["ctrl", "r"]);
  const fixed = await harness.waitForSnapshot(
    session,
    (text) => text.includes(EDIT_TEST_ROWS.conflicted) && !/ conflict *$/m.test(text),
    20_000,
  );
  expect(fixed).toContain("(@)");
  expect(repo.template("@", "conflict")).toBe("false");
});
