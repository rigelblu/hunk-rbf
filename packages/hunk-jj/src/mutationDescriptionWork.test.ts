import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDescriptionWorkRegistry } from "./mutationDescriptionWork";

const unixTest = process.platform === "win32" ? test.skip : test;
const fixtures: string[] = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Injects permission failure only for the newly created test process group. */
function failTestOwnedGroupPermission(childPid: number): () => void {
  const originalKill = process.kill;
  process.kill = ((pid: number, signal?: number | NodeJS.Signals) => {
    if (pid === -childPid)
      throw Object.assign(new Error("Simulated owned-group permission failure."), {
        code: "EPERM",
      });
    return originalKill(pid, signal);
  }) as typeof process.kill;
  return () => {
    process.kill = originalKill;
  };
}

unixTest(
  "provider finalization retains original cleanup and recovers after closure proof",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "hunk-description-work-"));
    fixtures.push(cwd);
    const proc = Bun.spawn([process.execPath, "-e", "process.exit(0)"], {
      cwd,
      detached: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    await proc.exited;
    const registry = createDescriptionWorkRegistry();
    const work = registry.create("original", cwd);
    work.commands.push({ pid: proc.pid, joined: true, closed: false, task: Promise.resolve() });
    const restoreKill = failTestOwnedGroupPermission(proc.pid);
    let completed = false;
    const task = registry.finishAndSettle(work).then(() => {
      completed = true;
    });
    try {
      await Bun.sleep(40);
      expect(completed).toBe(false);
      expect(registry.hasPending()).toBe(true);
    } finally {
      restoreKill();
    }
    await task;
    expect(completed).toBe(true);
    expect(registry.hasPending()).toBe(false);
  },
  10_000,
);
