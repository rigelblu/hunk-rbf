import {
  chmodSync,
  copyFileSync,
  lstatSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import path from "node:path";

/** Finds the file an install must replace: behind a link the linked file, also when it is gone. */
function installedFile(destination: string): string {
  if (!lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink()) return destination;
  try {
    return realpathSync(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return installedFile(path.resolve(path.dirname(destination), readlinkSync(destination)));
  }
}

/**
 * Installs a program file over an older one, in one step.
 *
 * Copies it beside its destination first, then renames it into place. Programs that run from the
 * old file keep it until they end; writing into that file would change them while they run. When
 * the copy fails, the old program stays. A link at the destination stays a link: the file it
 * points to is replaced.
 */
export function replaceProgram(
  source: string,
  destination: string,
  platform: NodeJS.Platform = process.platform,
) {
  if (platform === "win32") {
    // Windows locks a running program: it can't be replaced either way, and the copy says so.
    copyFileSync(source, destination);
    return;
  }
  const target = installedFile(destination);
  const staged = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.new`);
  try {
    copyFileSync(source, staged);
    chmodSync(staged, 0o755);
    renameSync(staged, target);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}
