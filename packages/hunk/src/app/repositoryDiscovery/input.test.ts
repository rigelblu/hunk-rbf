import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";
import { createAgentContextStdinReader } from "./input";

test("notes stdin is lazy and replays the exact invocation payload once across retries", async () => {
  let opened = 0;
  const content = JSON.stringify({ summary: "linked notes 日本語", files: [] });
  const read = createAgentContextStdinReader(() => {
    opened++;
    return new ReadableStream({
      start(controller) {
        const bytes = new TextEncoder().encode(content);
        controller.enqueue(bytes.slice(0, 15));
        controller.enqueue(bytes.slice(15));
        controller.close();
      },
    });
  }, new AbortController().signal);
  expect(opened).toBe(0);
  const first = read();
  expect(read()).toBe(first);
  expect(await first).toBe(content);
  expect(await read()).toBe(content);
  expect(opened).toBe(1);
});

test("startup cancellation cancels a blocked notes reader before returning", async () => {
  const startup = new AbortController();
  let cancelled = false;
  const read = createAgentContextStdinReader(
    () =>
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
    startup.signal,
  );
  const pending = read();
  startup.abort(new Error("notes input cancelled"));
  await expect(pending).rejects.toThrow("notes input cancelled");
  expect(cancelled).toBe(true);
});

for (const args of [["pager"], ["patch", "-"]]) {
  test(`non-discovery ${args[0]} keeps default SIGINT behavior while stdin stays open`, async () => {
    const entrypoint = new URL("../../main.tsx", import.meta.url);
    const child = Bun.spawn([process.execPath, fileURLToPath(entrypoint), ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      await Bun.sleep(250);
      child.kill("SIGINT");
      expect(
        await Promise.race([child.exited.then(() => true), Bun.sleep(1500).then(() => false)]),
      ).toBe(true);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      child.stdin.end();
      await child.exited;
    }
  });
}
