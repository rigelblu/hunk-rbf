/** Lets Hunk quit while work it started, but can't stop, is still running. */
import { formatCliError, HunkUserError } from "../run/errors";

/** Quitting has two such waits, one before and one after the last screen: 10 s together. */
const QUIT_STEP_LIMIT_MS = 5_000;

/** Says that Hunk quit without proof that a command it started had stopped. */
export class QuitUnfinishedError extends HunkUserError {
  constructor() {
    super("Hunk quit, but a command it started may still be running.", [
      "Check the repository before you change its history again.",
    ]);
  }
}

/**
 * Waits for one step of quitting, and throws `QuitUnfinishedError` once it has taken too long.
 *
 * The owner of the work never gives up on it: a limit there would let a new command start beside
 * one that still writes. Only quitting stops waiting, because nothing can start after it.
 */
export async function withinQuitLimit<T>(
  step: Promise<T>,
  limitMs = QUIT_STEP_LIMIT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The step can still fail after the wait for it ended.
  step.catch(() => undefined);
  try {
    return await Promise.race([
      step,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new QuitUnfinishedError()), limitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Reports a failed run on stderr and sets its exit code. */
export function reportCliFailure(error: unknown) {
  process.stderr.write(formatCliError(error));
  process.exitCode = 1;
  // The command that didn't stop would keep this process alive, and the prompt away, until it ends.
  if (error instanceof QuitUnfinishedError) process.exit(1);
}
