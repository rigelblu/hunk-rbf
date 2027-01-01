import { statSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/** Share native marker spelling between ordinary detection and private startup discovery. */
export const REPOSITORY_MARKER = ".git";

/** Inspect one directory without suppressing permission or I/O errors as absence. */
export async function hasRepositoryMarker(directory: string): Promise<boolean> {
  try {
    await lstat(join(directory, REPOSITORY_MARKER));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Recognizes a directory in a bare repository, which has no `.git` marker because it is the Git
 * directory itself. Looks for what Git looks for, without running Git.
 */
export function isInsideBareRepository(cwd: string): boolean {
  const isDirectory = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory();
  for (let current = resolve(cwd); ; current = dirname(current)) {
    try {
      if (
        statSync(join(current, "HEAD"), { throwIfNoEntry: false })?.isFile() &&
        isDirectory(join(current, "objects")) &&
        isDirectory(join(current, "refs"))
      ) {
        return true;
      }
    } catch {
      // A directory that can't be read is no repository Hunk could open either.
    }
    if (dirname(current) === current) return false;
  }
}
