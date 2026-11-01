import { realpath } from "node:fs/promises";
import { runAbortableCommand } from "@hunk/vcs/async-process";

/** Validate an observed native marker read-only; callers own cancellation and uncertainty. */
export async function validateRepository(
  directory: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const result = await runAbortableCommand(
    ["git", "--no-optional-locks", "rev-parse", "--show-toplevel"],
    { cwd: directory, signal },
  );
  if (result.exitCode !== 0) return false;
  const root = await realpath(
    result.stdout.replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, ""),
  );
  signal?.throwIfAborted();
  if (root !== directory) return false;
  signal?.throwIfAborted();
  return true;
}
