import { realpath } from "node:fs/promises";
import { runAbortableCommand } from "@hunk/vcs/async-process";

/** Validate an observed native marker read-only; callers own cancellation and uncertainty. */
export async function validateRepository(
  directory: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const result = await runAbortableCommand(["jj", "--ignore-working-copy", "root"], {
    cwd: directory,
    signal,
  });
  if (result.exitCode !== 0) return false;
  const root = await realpath(
    result.stdout.replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, ""),
  );
  signal?.throwIfAborted();
  if (root !== directory) return false;

  // `jj root` also accepts an empty .jj folder; attest the metadata without snapshotting it.
  const metadata = await runAbortableCommand(
    ["jj", "--ignore-working-copy", "log", "-r", "root()", "--no-graph", "--limit", "1"],
    { cwd: directory, signal },
  );
  if (metadata.exitCode !== 0) return false;
  signal?.throwIfAborted();
  return true;
}
