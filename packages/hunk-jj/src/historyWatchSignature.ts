/**
 * Fingerprints what decides which rows JJ history shows and how it labels them.
 *
 * Automatic refresh reads this on every hint and every few seconds, so it covers the repository and
 * not the opened query: every visible head, bookmark, tag and working copy, and the resolved
 * config. Descriptions, dates and parents need no reading, because a commit id changes with them.
 * A ref that moves outside the opened history refreshes it once for nothing, which costs less than
 * reading the whole history each time.
 */
import { createHash } from "node:crypto";
import { runAbortableCommand } from "@hunk/vcs/async-process";

const WATCHED_REVISIONS =
  "visible_heads() | bookmarks() | remote_bookmarks() | tags() | remote_tags() | working_copies()";

const names = (refs: string, name: string, mark = '""') =>
  `${refs}.map(|r| stringify(${name}).escape_json() ++ ${mark}).join(" ")`;
/** The rows mark a name `??` in conflict and `*` out of step with its remote; no commit moves. */
const STATE = 'if(r.conflict(), "?", "") ++ if(r.synced(), "=", "")';
/** Untracking a remote copy moves nothing, but it changes what the rows call immutable. */
const REMOTE_STATE = `if(r.tracked(), "+", "-") ++ ${STATE}`;
const WATCHED_TEMPLATE = [
  "commit_id",
  names("local_bookmarks", "r.name()", STATE),
  names("remote_bookmarks", 'r.name() ++ "@" ++ r.remote()', REMOTE_STATE),
  names("local_tags", "r.name()", STATE),
  names("remote_tags", 'r.name() ++ "@" ++ r.remote()', REMOTE_STATE),
  names("working_copies", "r.name()"),
]
  .join(' ++ "|" ++ ')
  .concat(' ++ "\\n"');

/** Read the fingerprint without recording the working copy; rejects with JJ's own first line. */
export async function readJjHistoryWatchSignature({
  cwd,
  jjExecutable = "jj",
  signal,
}: {
  cwd: string;
  jjExecutable?: string;
  signal?: AbortSignal;
}): Promise<string> {
  const read = async (...args: string[]) => {
    const result = await runAbortableCommand(
      [jjExecutable, "--ignore-working-copy", "--no-pager", "--color", "never", ...args],
      { cwd, signal, env: { ...process.env } },
    );
    if (result.exitCode !== 0)
      throw new Error(
        result.stderr.trim().split(/\r?\n/, 1)[0] || "Jujutsu could not read history.",
      );
    return result.stdout;
  };
  const [config, revisions] = await Promise.all([
    read("config", "list"),
    read("log", "--no-graph", "-r", WATCHED_REVISIONS, "-T", WATCHED_TEMPLATE),
  ]);
  return `${createHash("sha256").update(config).digest("hex")}\n${revisions}`;
}
