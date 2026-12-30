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

/** Open JJ history over the shared rows, with an editor that would fail if anything opened it. */
async function openTestHistory() {
  const repo = createJjEditTestRepo();
  repos.push(repo);
  mkdirSync(join(repo.env.XDG_CONFIG_HOME, "hunk"), { recursive: true });
  writeFileSync(
    join(repo.env.XDG_CONFIG_HOME, "hunk", "config.toml"),
    'history_view = "jj"\nhistory_auto_refresh = false\n',
  );
  const session = await harness.launchHunk({
    args: ["log", "--vcs", "jj", "--color", "never", "--no-extensions"],
    cwd: repo.dir,
    env: { ...repo.env, JJ_EDITOR: "false" },
    cols: 100,
    rows: 34,
  });
  await session.waitForText(EDIT_TEST_ROWS.validate, { timeout: 20_000 });
  await session.click(EDIT_TEST_ROWS.validate);
  const files = (revset: string) =>
    repo.template(revset, 'self.diff().files().map(|f| f.path()).join(" ")');
  return { repo, session, files, source: repo.ref(repo.named(EDIT_TEST_ROWS.validate)) };
}

jjTest("s splits the selected file off its revision, and u takes it back", async () => {
  const { repo, session, files, source } = await openTestHistory();
  const before = repo.operations().length;
  const change = `change_id(${source.logicalId})`;
  session.writeRaw("ll");
  await session.waitForText("m Select file", { timeout: 20_000 });
  await session.press("m");
  await session.waitForText("✓ A shared.ts", { timeout: 20_000 });
  await session.press("s");
  const asking = await session.waitForText(/Enter Split · Esc Cancel/, { timeout: 20_000 });
  expect(asking).toContain("1 selected file stays in the original revision.");
  expect(asking).toContain("✓ A shared.ts");
  expect(asking).toMatch(/ {2}A validate\.ts/);
  expect(repo.operations()).toHaveLength(before);
  // Esc is free, and s asks again from the same place.
  await session.press("escape");
  await session.waitForText("m Unselect file", { timeout: 20_000 });
  await session.press("s");
  await session.waitForText(/Enter Split · Esc Cancel/, { timeout: 20_000 });
  await session.press("enter");
  const done = await session.waitForText(/1 revision was split\./, { timeout: 20_000 });
  expect(done).not.toContain("✓");
  expect(files(change)).toBe("shared.ts");
  expect(files(`${change}+ & ${repo.named(EDIT_TEST_ROWS.validate)}`)).toBe("validate.ts");
  // The list is open under the original, below the new revision.
  const lines = (
    await harness.waitForSnapshot(session, (text) => /A shared\.ts/.test(text), 20_000)
  ).split("\n");
  const titles = lines.flatMap((line, at) => (line.includes(EDIT_TEST_ROWS.validate) ? [at] : []));
  expect(titles).toHaveLength(2);
  expect(lines[titles[1]! + 1]).toMatch(/A shared\.ts/);
  await session.press("u");
  await session.waitForText(/Enter/, { timeout: 20_000 });
  await session.press("enter");
  for (let turn = 0; turn < 100 && files(change) === "shared.ts"; turn += 1) await Bun.sleep(100);
  expect(files(change)).toBe("shared.ts validate.ts");
  expect(repo.ref(change).revisionId).toBe(source.revisionId);
});

jjTest("the Commit menu does the same, and every file is too many", async () => {
  const { repo, session } = await openTestHistory();
  const before = repo.operations();
  await session.press("s");
  await session.waitForText("Choose files first: press l twice.", { timeout: 20_000 });
  session.writeRaw("ll");
  await session.waitForText("m Select file", { timeout: 20_000 });
  session.writeRaw("mjm");
  await harness.waitForSnapshot(session, (text) => text.split("✓").length === 3, 20_000);
  await session.click("Commit");
  await session.click("Split selected files…");
  const refused = await session.waitForText(/Leave at least one file out\./, { timeout: 20_000 });
  expect(refused.split("✓")).toHaveLength(3);
  await session.press("escape");
  await session.waitForText("m Unselect file", { timeout: 20_000 });
  expect(repo.operations()).toEqual(before);
});
