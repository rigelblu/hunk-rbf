/** Place in test/pty/: clicking the visible field dismisses an open menu before typing. */
import { afterEach, expect, test } from "bun:test";
import { createJjRecoveryTestRepo } from "../helpers/jjRecoveryTestRepo";
import { createPtyHarness } from "./harness";
const harness = createPtyHarness();
const repos: ReturnType<typeof createJjRecoveryTestRepo>[] = [];
afterEach(async () => {
  await harness.cleanup();
  for (const repo of repos.splice(0)) repo.dispose();
});
const nativeTest = process.platform === "darwin" && Bun.which("jj") ? test : test.skip;
nativeTest(
  "review: visible summary field click dismisses File menu and q remains literal",
  async () => {
    const repo = createJjRecoveryTestRepo();
    repos.push(repo);
    const before = repo.operation();
    const session = await harness.launchHunk({
      args: ["log", "--vcs", "jj", "--no-extensions", "--color", "never"],
      cwd: repo.dir,
      env: repo.env,
      cols: 80,
      rows: 24,
    });
    await session.waitForText("third", { timeout: 20000 });
    await session.press("e");
    await session.waitForText("Enter Save", { timeout: 20000 });
    await session.press(["ctrl", "u"]);
    await session.type("x".repeat(400) + "VISIBLE_TAIL_MARKER");
    await session.text({
      waitFor: (text) => text.includes("VISIBLE_TAIL_MARKER") && text.includes("Enter Save"),
      timeout: 20000,
    });
    await session.press("f10");
    await session.waitForText("Auto-refresh history:");
    const raw = session
      .getTerminalData()
      .lines.map((line) => line.spans.map((span) => span.text).join(""));
    const menuEdge = raw.find((line) => line.includes("┌"))?.indexOf("┐") ?? -1;
    const markerRow = raw.findIndex((line) => line.includes("VISIBLE_TAIL_MARKER"));
    const markerX = raw[markerRow]?.indexOf("VISIBLE_TAIL_MARKER") ?? -1;
    expect(menuEdge).toBeGreaterThan(0);
    expect(markerX).toBeGreaterThan(menuEdge);
    await session.click("VISIBLE_TAIL_MARKER");
    const afterClick = await session.text();
    await session.press("q");
    await session.press("end");
    const afterQ = await session.text();
    expect(afterClick).not.toContain("Auto-refresh history:");
    expect(afterQ).toContain("qVISIBLE_TAIL_MARKER");
    expect(afterQ).not.toContain("Discard summary?");
    expect(repo.operation()).toBe(before);
  },
  60000,
);
