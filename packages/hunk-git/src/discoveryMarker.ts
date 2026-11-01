import { lstat } from "node:fs/promises";
import { join } from "node:path";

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
