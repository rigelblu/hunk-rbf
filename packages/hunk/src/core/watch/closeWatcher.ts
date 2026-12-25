/** Closes a Chokidar watcher together with the scan timers that Chokidar leaves behind. */
import type { FSWatcher } from "chokidar";

/**
 * Closes one watcher without leaving its scan timers running.
 *
 * Chokidar limits each directory scan with a one-second timer and stops it when the scan ends. A
 * close during a scan drops the timer without stopping it, and the process then waits it out.
 */
export function closeWatcher(watcher: FSWatcher): Promise<void> {
  for (const actions of watcher._throttled?.values() ?? []) {
    for (const action of actions.values()) action.clear();
  }
  return watcher.close();
}
