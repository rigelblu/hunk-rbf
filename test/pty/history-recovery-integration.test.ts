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

for (const cols of [80, 120])
  nativeTest(
    `real File-menu recovery confirms/cancels and repeats Undo/Redo at ${cols} columns`,
    async () => {
      const { repo, session } = await launchRecoveryTest(cols);
      const head = repo.operation();
      await session.press("f10");
      await session.press("down");
      // File rows: Open, Copy, Refresh, Auto-refresh, Undo, Redo, Quit (separators skipped).
      await session.press("down");
      await session.press("down");
      await session.press("down");
      await session.press("enter");
      await session.waitForText("Undo repository operation", { timeout: 15_000 });
      expect(await session.text()).toContain("[Cancel]");
      expect(repo.operation()).toBe(head);
      await session.press("enter");
      await session.waitIdle();
      expect(repo.operation()).toBe(head);
      for (const [direction, expected] of [
        ["Undo", "second"],
        ["Undo", "first"],
        ["Redo", "second"],
        ["Redo", "third"],
      ]) {
        await session.press("f10");
        await session.click(new RegExp(`(?:^|[│ ])${direction} +(?:│|$)`));
        await session.waitForText(`${direction} repository operation`, { timeout: 15_000 });
        await session.press("tab");
        await session.press("tab");
        await session.press("enter");
        await session.waitForText("Native target:");
        await session.press("escape");
        await session.press("tab");
        await session.press("tab");
        if (direction === "Redo" && expected === "third") await session.click("[Redo]");
        else await session.press("enter");
        await session.waitForText(`${direction} completed.`, { timeout: 15_000 });
        expect(repo.description()).toBe(expected!);
        await session.press("escape");
      }
      await session.press("q");
    },
  );

nativeTest("real dirty Redo refuses and leaves pending disk/head intact", async () => {
  const { repo, session } = await launchRecoveryTest(80, true);
  const head = repo.operation();
  await session.press("f10");
  await session.click("Redo");
  await session.waitForText(/unrecorded changes/, { timeout: 15_000 });
  expect(await session.text()).toContain("may make Redo unavailable");
  expect(repo.operation()).toBe(head);
  expect(readFileSync(join(repo.dir, "note.txt"), "utf8")).toBe("pending work\n");
  await session.press("escape");
  await session.press("q");
});

nativeTest("File recovery remains available with an empty filtered history", async () => {
  const { repo, session } = await launchRecoveryTest(80, false, true);
  await session.press("f10");
  await session.click("Undo");
  await session.waitForText("Undo repository operation", { timeout: 15_000 });
  await session.press("tab");
  await session.press("enter");
  await session.waitForText("Undo completed.", { timeout: 15_000 });
  expect(repo.description()).toBe("second");
  await session.press("q");
});
