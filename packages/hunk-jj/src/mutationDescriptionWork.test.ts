import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDescriptionWorkRegistry } from "./mutationDescriptionWork";
import { createJjMutationCapability } from "./mutationRunner";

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

unixTest(
  "a command that never proves closed stops the wait, and blocks new work until it is gone",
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
    try {
      await registry.finishAndSettle(work, 0);
      expect(registry.hasPending()).toBe(true);
      // The same work, given up on once, isn't waited for a second time.
      const started = performance.now();
      await registry.finishAndSettle(work);
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(registry.hasPending()).toBe(true);
    } finally {
      restoreKill();
    }
    expect(registry.hasPending()).toBe(false);
  },
  20_000,
);

test("Describe starts no command on a platform that can't prove one closed", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    // An executable that doesn't exist would be the refusal's reason if anything had started it.
    const capability = createJjMutationCapability({ jjExecutable: "/hunk-test/no-such-jj" });
    expect(
      await capability.prepare(
        {
          kind: "describe",
          source: { revisionId: "a".repeat(40) },
          originalObservationId: "none",
          description: "new",
        },
        { cwd: tmpdir() },
      ),
    ).toEqual({
      kind: "refused",
      code: "description-profile-unsupported",
      reason: "This native description profile is not verified.",
    });
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});
