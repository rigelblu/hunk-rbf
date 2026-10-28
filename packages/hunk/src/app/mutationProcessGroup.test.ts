import { afterEach, expect, spyOn, test } from "bun:test";
import { settleMutationProcessGroup } from "./mutationProcessGroup";

const OWNED_PID = 918273;
const calls: Array<[number, Parameters<typeof process.kill>[1]]> = [];
let kill: ReturnType<typeof spyOn<typeof process, "kill">> | undefined;

/** Model a kernel observation without signalling any real process. */
function kernelError(code: string) {
  return Object.assign(new Error(`kill: ${code}`), { code });
}

afterEach(() => {
  kill?.mockRestore();
  kill = undefined;
  calls.length = 0;
});

test("an uncertain owned group stays held until a later ESRCH proves it empty", async () => {
  let probes = 0;
  kill = spyOn(process, "kill").mockImplementation((pid, signal) => {
    calls.push([pid, signal]);
    throw kernelError(++probes === 1 ? "EPERM" : "ESRCH");
  });
  await settleMutationProcessGroup(OWNED_PID, "not settled");
  expect(calls).toEqual([
    [-OWNED_PID, 0],
    [-OWNED_PID, 0],
  ]);
});

test("persistent permission uncertainty fails within the existing settlement bound", async () => {
  kill = spyOn(process, "kill").mockImplementation((pid, signal) => {
    calls.push([pid, signal]);
    throw kernelError("EPERM");
  });
  const started = performance.now();
  await expect(settleMutationProcessGroup(OWNED_PID, "not settled")).rejects.toMatchObject({
    code: "EPERM",
  });
  expect(performance.now() - started).toBeGreaterThanOrEqual(1900);
  expect(performance.now() - started).toBeLessThan(3500);
  expect(calls.length).toBeGreaterThan(1);
  expect(calls.every(([pid, signal]) => pid === -OWNED_PID && signal === 0)).toBe(true);
});

test("a denied stop retains ownership, then retries and escalates only its group until empty", async () => {
  let stopped = false;
  let terms = 0;
  kill = spyOn(process, "kill").mockImplementation((pid, signal) => {
    calls.push([pid, signal]);
    if (signal === 0 && stopped) throw kernelError("ESRCH");
    if (signal === "SIGTERM" && ++terms === 1) throw kernelError("EPERM");
    if (signal === "SIGKILL") stopped = true;
    return true;
  });
  await settleMutationProcessGroup(OWNED_PID, "not settled");
  expect(terms).toBe(2);
  expect(calls.some(([, signal]) => signal === "SIGKILL")).toBe(true);
  expect(calls.every(([pid]) => pid === -OWNED_PID)).toBe(true);
  expect(calls.at(-1)).toEqual([-OWNED_PID, 0]);
});
