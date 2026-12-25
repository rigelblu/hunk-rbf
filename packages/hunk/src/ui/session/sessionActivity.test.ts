import { describe, expect, test } from "bun:test";
import { SessionActivity } from "./sessionActivity";

/** Hold an admitted operation until the test releases its actual completion. */
function createTestCompletion() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("repository session activity", () => {
  test("closes admission before joining work and prevents premature resume", async () => {
    const activity = new SessionActivity();
    const write = createTestCompletion();
    const observations: boolean[] = [];
    activity.subscribe(() => observations.push(activity.active));
    activity.registerDrain(() => write.promise);

    const settled = activity.quiesce();
    expect(activity.active).toBe(false);
    expect(observations).toEqual([false]);
    expect(() => activity.activate()).toThrow("still finishing current work");
    expect(activity.quiesce()).toBe(settled);

    write.resolve();
    await settled;
    activity.activate();
    expect(activity.active).toBe(true);
    expect(observations).toEqual([false, false, true]);
  });

  test("joins an owner registered while admitted work completes", async () => {
    const activity = new SessionActivity();
    const reload = createTestCompletion();
    const reconciliation = createTestCompletion();
    let joined = false;
    activity.registerDrain(() => reload.promise);
    const settled = activity.quiesce().then(() => {
      joined = true;
    });
    activity.registerDrain(() => reconciliation.promise);
    reload.resolve();
    await Promise.resolve();
    expect(joined).toBe(false);
    reconciliation.resolve();
    await settled;
    expect(joined).toBe(true);
  });

  test("waits for every owner before reporting a failed drain", async () => {
    const activity = new SessionActivity();
    const reload = createTestCompletion();
    const failure = new Error("old reload failed");
    let reported = false;
    activity.registerDrain(() => Promise.reject(failure));
    activity.registerDrain(() => reload.promise);
    const settled = activity.quiesce().catch((error) => {
      reported = true;
      return error;
    });
    await Promise.resolve();
    expect(reported).toBe(false);
    expect(activity.active).toBe(false);
    reload.resolve();
    const error = await settled;
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.errors).toContain(failure);
    activity.activate();
    expect(activity.active).toBe(true);
  });

  test("keeps a prepared target inactive and retirement permanent", async () => {
    const activity = new SessionActivity("inactive");
    expect(activity.active).toBe(false);
    activity.activate();
    expect(activity.active).toBe(true);
    activity.retire();
    activity.retire();
    expect(activity.active).toBe(false);
    expect(() => activity.activate()).toThrow("retired");
    await expect(activity.quiesce()).rejects.toThrow("retired");
  });
});
