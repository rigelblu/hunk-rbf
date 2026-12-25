import { expect, test } from "bun:test";
import { join } from "node:path";
import { QuitUnfinishedError, withinQuitLimit } from "./quitLimit";

test("a step that ends in time keeps its own result or failure", async () => {
  expect(await withinQuitLimit(Promise.resolve("closed"), 1_000)).toBe("closed");
  await expect(withinQuitLimit(Promise.reject(new Error("refused")), 1_000)).rejects.toThrow(
    "refused",
  );
});

test("a step that never ends stops holding up the quit", async () => {
  await expect(withinQuitLimit(new Promise(() => {}), 20)).rejects.toBeInstanceOf(
    QuitUnfinishedError,
  );
});

for (const unfinished of [true, false])
  test(`the process ${unfinished ? "ends at once although its command still runs" : "lets other work end first"}`, async () => {
    const script = `
      import { QuitUnfinishedError, reportCliFailure } from "./quitLimit.ts";
      const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(${unfinished ? 20_000 : 300})"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      console.log(child.pid);
      reportCliFailure(${unfinished ? "new QuitUnfinishedError()" : 'new Error("other failure")'});
      child.exited.then(() => console.log("child ended"));
    `;
    const started = performance.now();
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: join(import.meta.dir),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, errors, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    try {
      expect(exitCode).toBe(1);
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(output.includes("child ended")).toBe(!unfinished);
      expect(errors).toContain(unfinished ? "may still be running" : "other failure");
    } finally {
      try {
        process.kill(Number.parseInt(output, 10), "SIGKILL");
      } catch {
        // The child ended by itself.
      }
    }
  });
