import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { createPtyHarness } from "./harness";

const harness = createPtyHarness();
const fixture = fileURLToPath(new URL("./fixtures/revision-destination.tsx", import.meta.url));
setDefaultTimeout(20_000);
afterEach(async () => {
  await harness.cleanup();
});

/** Run the actual panel and retained controller with an explicitly fake operation host. */
async function launchDestinationHostTest(
  placements: boolean,
  note: boolean,
  extraArgs: string[] = [],
) {
  const args = [placements ? "--placements" : "", note ? "--note" : "", ...extraArgs]
    .filter(Boolean)
    .join(" ");
  const session = await harness.launchShellCommand({
    command: `exec ${harness.shellQuote(process.execPath)} ${harness.shellQuote(fixture)} ${args}`,
    cols: 80,
    rows: 18,
  });
  await session.waitForText(/Choose move destination/);
  return session;
}

for (const placements of [false, true])
  for (const note of [false, true])
    test(`private destination host measures its real dock with placements=${placements}, note=${note}`, async () => {
      const session = await launchDestinationHostTest(placements, note);
      try {
        const frame = await session.waitForText(
          new RegExp(`Rows: ${3 + (placements ? 2 : 0) + (note ? 1 : 0)}`),
        );
        const lines = frame.replace(/^\n/, "").split("\n");
        const title = lines.findIndex((line) => line.includes("Choose move destination"));
        const last = lines.findIndex((line) =>
          line.includes(note ? "Host note" : placements ? "Onto hint" : "Destination:"),
        );
        expect(last - title + 1).toBe(3 + (placements ? 2 : 0) + (note ? 1 : 0));
        if (placements) {
          session.writeRaw("B");
          const refused = await session.waitForText(/Choose another placement/);
          expect(refused).not.toContain("Enter Preview");
          await session.click("Onto");
          await session.waitForText(/Enter Preview/);
        }
        await session.press("escape");
        await session.waitForText(/Closed; focus A/);
      } finally {
        session.close();
      }
    });

test("host action mouse/key state, unloaded found candidate and narrow reflow share real modal ownership", async () => {
  const session = await launchDestinationHostTest(true, true);
  try {
    session.writeRaw("A");
    await session.waitForText(/After hint/);
    await session.click("F Find");
    await session.waitForText(/Action B after/);
    let frame = await session.waitForText(/not in view/);
    expect(frame).not.toMatch(/Revision [ABC] destination/);
    session.resize({ cols: 42, rows: 24 });
    await session.waitForText(/Host note/);
    session.writeRaw("F");
    await session.waitForText(/Action X after/);
    await session.press("enter");
    frame = await session.waitForText(/Chosen A into X after/);
    expect(frame).toContain("Closed; focus A");
  } finally {
    session.close();
  }
});

test("Preview click at a delayed history page chooses the requested row after navigation settles", async () => {
  const session = await launchDestinationHostTest(false, false, ["--delayed-page"]);
  try {
    await session.press("down");
    await session.click("Enter Preview");
    const pending = await session.text({ immediate: true });
    expect(pending).toContain("No choice");
    expect(pending).not.toContain("Chosen A into B");
    session.writeRaw("r");
    const chosen = await session.waitForText(/Chosen A into C none/);
    expect(chosen).toContain("Closed; focus A");
  } finally {
    session.close();
  }
});

test("long host controls stay fitted and clickable in a 24-column destination dock", async () => {
  const session = await launchDestinationHostTest(true, true, ["--long-labels"]);
  try {
    session.resize({ cols: 24, rows: 24 });
    const frame = await session.waitForText(/F Find destination.*…/);
    expect(frame).toMatch(/o \[A very long.*…/);
    expect(frame).toContain("Host note");
    await session.click("F Find destination");
    await session.waitForText(/Action B onto/);
    session.writeRaw("A");
    await session.waitForText(/After hint/);
    await session.press("enter");
    await session.waitForText(/Chosen A into X after/);
  } finally {
    session.close();
  }
});
