/**
 * Tells which workspaces' `@` hold no changes right now, unrecorded edits included.
 *
 * History reads what JJ recorded, and an edit is on disk before JJ records it. Opening history and
 * its automatic check both ask here before a working copy is called empty. JJ answers from the
 * workspace's own files with `--no-integrate-operation`, so nothing lands in the operation log.
 *
 * One memory serves both callers. Within one operation a commit goes from empty to not empty and
 * never back, and a new memory gets a new number in the fingerprint. Without that, an edit taken
 * back and made again around a refresh would leave a false `(empty)` on screen.
 */
import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runAbortableCommand } from "@hunk/vcs/async-process";

/** How long the rows wait. A label is worth no more, so a late answer only leaves it out. */
const ROWS_LIMIT_MS = 500;
/** How long the automatic check waits. A workspace that is late then counts as edited. */
const CHECK_LIMIT_MS = 2_000;

/** Take one limit for both from a test, which must not depend on how busy its machine is. */
const limitSignal = (limitMs: number) =>
  AbortSignal.timeout(Number(process.env.HUNK_TEST_EMPTINESS_LIMIT_MS) || limitMs);

/**
 * What JJ recorded for each workspace: its `@`, whether that is empty, whether Hunk runs in it, its
 * name, and its folder if known. `json` leaves no tab in a name or a folder.
 *
 * `target().current_working_copy()` is no answer to where Hunk runs, because it's true for every
 * workspace on the same commit. Without `self.`, a user's template alias could replace a word.
 */
const WORKSPACES_TEMPLATE =
  'self.target().commit_id() ++ "\\t" ++ if(self.target().empty(), "empty", "changed") ++ "\\t" ++ ' +
  'if(self.current_workspace(), "here", "elsewhere") ++ "\\t" ++ json(self.name()) ++ "\\t" ++ ' +
  'json(self.root()) ++ "\\n"';

/** The commit that a folder's files make now, and the name of the workspace in that folder. */
const FOLDER_TEMPLATE =
  'if(self.current_workspace(), self.target().commit_id() ++ "\\t" ++ json(self.name()))';

interface CheckOptions {
  cwd: string;
  signal?: AbortSignal;
  /** Holds the JJ commands still running, for a caller that must see them end. */
  running?: Set<Promise<unknown>>;
}

export type WorkingCopyEmptiness = ReturnType<typeof createWorkingCopyEmptiness>;

/** Stop waiting when the signal ends, also for work that can't be stopped, as on a dead drive. */
async function waitUntil<Value>(work: Promise<Value>, signal: AbortSignal) {
  let stop!: () => void;
  const ended = new Promise<never>((_resolve, reject) => {
    stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([work, ended]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Wait for stopped commands to be gone, because Windows keeps a folder while one runs in it. */
export async function joinStoppedChecks(running: ReadonlySet<Promise<unknown>>) {
  await waitUntil(Promise.allSettled(running), AbortSignal.timeout(ROWS_LIMIT_MS)).catch(
    () => undefined,
  );
}

/** Find the store behind a workspace without blocking the screen if its drive doesn't answer. */
async function readStore(root: string) {
  const local = join(root, ".jj", "repo");
  // A workspace added later has a file here that names the store; the first one has the store.
  const pointer = await readFile(local, "utf8").catch(() => undefined);
  if (pointer === undefined) return realpath(local);
  return realpath(resolve(await realpath(join(root, ".jj")), pointer.replace(/[\r\n]+$/, "")));
}

/** Create the checker that opening history and automatic refresh share. */
export function createWorkingCopyEmptiness({
  jjExecutable = "jj",
}: { jjExecutable?: string } = {}) {
  /** What the checks of one operation, asked from one workspace, found so far. */
  let memory = {
    number: 0,
    operationId: "",
    /** The folder Hunk runs in, because which other folders can be found depends on it. */
    folder: "",
    notEmpty: new Set<string>(),
    /** Whether the last automatic check got no answer, and so can't tell when an edit comes. */
    isUnanswered: false,
  };

  const startMemory = (operationId: string, folder: string) => {
    memory = {
      number: memory.number + 1,
      operationId,
      folder,
      notEmpty: new Set(),
      isUnanswered: false,
    };
  };

  /** Run one JJ command, and reject when it fails. */
  const run = async (args: string[], { cwd, signal, running }: CheckOptions) => {
    const command = runAbortableCommand([jjExecutable, "--no-pager", "--color", "never", ...args], {
      cwd,
      signal,
      env: { ...process.env },
    });
    running?.add(command);
    const result = await command.finally(() => running?.delete(command));
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result;
  };

  /** Tell whether `root` holds that workspace, and its files still make the commit JJ recorded. */
  const isUnchanged = async (
    { commitId, name, root }: { commitId: string; name: string; root: string },
    options: CheckOptions,
  ) => {
    // The folder can hold another repository by now, whose files are none of Hunk's business.
    if ((await readStore(root)) !== (await readStore(options.cwd))) return false;
    const { stdout, stderr } = await run(
      [
        "-R",
        root,
        "--no-integrate-operation",
        // The user's config must not let a question update files or ask for a signing passphrase.
        "--config",
        "snapshot.auto-update-stale=false",
        "--config",
        "signing.behavior=drop",
        "workspace",
        "list",
        "-T",
        FOLDER_TEMPLATE,
      ],
      options,
    );
    // JJ names an operation it left behind: the edits, or a Git change still to import. Asking
    // again would write its files again, so that counts as a no, too.
    return stdout.trim() === `${commitId}\t${name}` && !stderr.includes("--no-integrate-operation");
  };

  /**
   * Check every `@` that JJ recorded as empty at one operation, until `limit` ends.
   *
   * A workspace that is late then is left out, and `rememberLate` keeps it out.
   */
  const check = async (
    operationId: string,
    { signal, ...rest }: CheckOptions,
    limit: AbortSignal,
    rememberLate: boolean,
  ) => {
    const options = { ...rest, signal: signal ? AbortSignal.any([signal, limit]) : limit };
    // The rows name the real folder and the automatic check may name a link to it.
    const folder = await waitUntil(realpath(options.cwd), options.signal);
    if (memory.operationId !== operationId || memory.folder !== folder)
      startMemory(operationId, folder);
    // Another check can start a new memory meanwhile, which this one's answers don't belong to.
    const own = memory;
    const listing = await waitUntil(
      run(
        [
          "--ignore-working-copy",
          "--at-op",
          operationId,
          "workspace",
          "list",
          "-T",
          WORKSPACES_TEMPLATE,
        ],
        options,
      ),
      options.signal,
    );
    const workspaces = listing.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t"))
      .filter(([, recorded]) => recorded === "empty")
      .map(([commitId, , place, name, root]) => ({
        commitId: commitId!,
        name: name!,
        // JJ before 0.38 saved no folder, and a folder moved since isn't where JJ saved it.
        root: place === "here" ? options.cwd : (JSON.parse(root!) as string | null),
      }));
    const late = new Set<string>();
    await Promise.all(
      workspaces.map(async ({ commitId, name, root }) => {
        if (own.notEmpty.has(commitId)) return;
        const unchanged =
          root !== null &&
          (await waitUntil(isUnchanged({ commitId, name, root }, options), options.signal).catch(
            () => false,
          ));
        // A cancelled check found nothing out.
        if (unchanged || signal?.aborted) return;
        if (limit.aborted && !rememberLate) late.add(commitId);
        else own.notEmpty.add(commitId);
      }),
    );
    signal?.throwIfAborted();
    return { own, late, commits: [...new Set(workspaces.map(({ commitId }) => commitId))].sort() };
  };

  return {
    /** List the working-copy commits that are empty, leaving out any that can't answer in time. */
    async readEmpty(operationId: string, options: CheckOptions): Promise<ReadonlySet<string>> {
      const { own, late, commits } = await check(
        operationId,
        options,
        limitSignal(ROWS_LIMIT_MS),
        false,
      );
      if (own.isUnanswered) return new Set();
      return new Set(commits.filter((id) => !own.notEmpty.has(id) && !late.has(id)));
    },

    /**
     * Read a text that changes whenever `readEmpty` could have a new answer for the rows.
     *
     * Without an answer from JJ it can't change with the next edit, so until one comes the rows get
     * no label either.
     */
    async readFingerprint({ cwd, signal }: CheckOptions) {
      const running = new Set<Promise<unknown>>();
      const limit = limitSignal(CHECK_LIMIT_MS);
      const asking = signal ? AbortSignal.any([signal, limit]) : limit;
      try {
        const operation = await waitUntil(
          run(
            [
              "--ignore-working-copy",
              "op",
              "log",
              "--no-graph",
              "--limit",
              "1",
              "--template",
              "id",
            ],
            { cwd, signal: asking, running },
          ),
          asking,
        );
        const { own, commits } = await check(
          operation.stdout.trim(),
          { cwd, signal, running },
          limit,
          true,
        );
        own.isUnanswered = false;
        return commits
          .map((id) => (own.notEmpty.has(id) ? `${id} not empty in ${own.number}` : `${id} empty`))
          .join("\n");
      } catch (error) {
        if (signal?.aborted) {
          await joinStoppedChecks(running);
          throw error;
        }
        memory.isUnanswered = true;
        return `no answer in ${memory.number}`;
      }
    },

    /** Ask every workspace anew, as after the user refreshed by hand. */
    forget() {
      startMemory("", "");
    },
  };
}
