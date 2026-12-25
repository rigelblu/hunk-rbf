/** Process-group ownership shared by captured and handed-over mutation commands. */
const TERMINATION_GRACE_MS = 250;
const SETTLEMENT_TIMEOUT_MS = 2_000;

/** Probe only the process group created for this command, including orphaned children. */
function groupExists(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/** Tell whether an owned group is proved empty, without signalling it. An unclear answer is no. */
export function isMutationProcessGroupGone(pid: number) {
  try {
    return !groupExists(pid);
  } catch {
    return false;
  }
}

/** Signal the owned group; an already empty group needs no further cleanup. */
export function signalMutationProcessGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/** Stop remaining group members and verify settlement before releasing mutation ownership. */
export async function settleMutationProcessGroup(pid: number, failureMessage: string) {
  const started = performance.now();
  let terminationStarted: number | undefined;
  for (;;) {
    let permissionFailure: unknown;
    try {
      if (!groupExists(pid)) return;
      if (terminationStarted === undefined) {
        signalMutationProcessGroup(pid, "SIGTERM");
        terminationStarted = performance.now();
      } else if (performance.now() - terminationStarted >= TERMINATION_GRACE_MS) {
        signalMutationProcessGroup(pid, "SIGKILL");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      // EPERM leaves the group's state unknown. Keep ownership until ESRCH proves it empty.
      permissionFailure = error;
    }
    if (performance.now() - started >= SETTLEMENT_TIMEOUT_MS)
      throw permissionFailure ?? new Error(failureMessage);
    await Bun.sleep(10);
  }
}
