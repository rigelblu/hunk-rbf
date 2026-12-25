/**
 * Lets a review stay on one JJ change while the change is rewritten.
 *
 * A revision opened from history is planned by its change id when it can still change, so every load
 * shows the newest version. The check for changes reads commit ids, not a diff: an id changes
 * exactly when the content, the description or the parents do.
 *
 * A check lets JJ record a working copy only when the followed change is one, and then only that
 * workspace's: this one, or another whose folder JJ knows. JJ writes nothing when no file changed.
 * Hunk marks a followed review itself, so a change id typed at the command line never starts this.
 */
import { realpathSync } from "node:fs";
import {
  HunkExtensionUserError,
  type ExtensionVcsHistoryCommit,
  type ExtensionVcsHistoryReviewAction,
  type ExtensionVcsLoadContext,
  type ExtensionVcsShowInput,
} from "hunkdiff/extension";
import { firstJjErrorLine, runJjTextAsync } from "./commands";
import { isFullJjChangeId, noSingleVersion, shortJjChangeId } from "./followMessages";
import { resolveJjRepoStoreDirectory } from "./repoStore";

/** One line per commit: its id, `@` for this workspace's working copy, then workspace names as JSON. */
const FOLLOW_TEMPLATE =
  'commit_id ++ " " ++ if(current_working_copy, "@", "-") ++ " [" ++ ' +
  'working_copies.map(|w| w.name().escape_json()).join(",") ++ "]\\n"';

/** Plan a review that follows its change, or stays on one commit that can't or mustn't move. */
export function planJjRevisionShow(
  commit: ExtensionVcsHistoryCommit,
): Extract<ExtensionVcsHistoryReviewAction, { kind: "revision-show" }> {
  return isFullJjChangeId(commit.logicalId) &&
    commit.isImmutable === false &&
    commit.isDivergent === false
    ? { kind: "revision-show", revisionId: commit.logicalId, followsLogicalChange: true }
    : { kind: "revision-show", revisionId: commit.revisionId };
}

/** Name a followed change as jj does, with the working copy it is: `muvuynsy (@)`, `muvuynsy (agent@)`. */
export function jjFollowTitle(
  repoName: string,
  revision: string,
  commit: ExtensionVcsHistoryCommit | undefined,
) {
  if (!isFullJjChangeId(revision)) return `${repoName} show ${revision}`;
  const isCurrent = commit?.decorations.some((decoration) => decoration.kind === "head") ?? false;
  const names = (commit?.decorations ?? []).flatMap((decoration) =>
    decoration.kind === "ref" && decoration.workspaceName !== undefined
      ? [`${decoration.workspaceName}@`]
      : [],
  );
  const mark = isCurrent ? "@" : names.join(", ");
  return `${repoName} show ${shortJjChangeId(revision)}${mark ? ` (${mark})` : ""}`;
}

type FollowOptions = Pick<ExtensionVcsLoadContext, "cwd" | "signal"> & { jjExecutable?: string };

interface FollowedVersion {
  commitId: string;
  /** Whether it is the working copy of the workspace the command ran in. */
  isCurrent: boolean;
  /** Every workspace whose working copy it is. */
  workspaces: string[];
}

/**
 * Read the one version a followed change has now.
 *
 * Without other arguments the read records nothing. `change_id()` keeps a bookmark or tag of the
 * same name from being read instead.
 */
async function readFollowedVersion(
  input: ExtensionVcsShowInput,
  { cwd, signal, jjExecutable = "jj" }: FollowOptions,
  globalArgs: readonly string[] = ["--ignore-working-copy"],
): Promise<FollowedVersion> {
  const revision = input.ref ?? "@";
  const text = await runJjTextAsync({
    input,
    args: [
      ...globalArgs,
      "log",
      "--no-graph",
      "-r",
      isFullJjChangeId(revision) ? `change_id(${revision})` : revision,
      "-T",
      FOLLOW_TEMPLATE,
    ],
    cwd,
    jjExecutable,
    signal,
    describeFailure: (stderr) => new HunkExtensionUserError(firstJjErrorLine(stderr)),
  });
  const versions = text.split("\n").filter(Boolean);
  if (versions.length !== 1) throw noSingleVersion(revision, versions.length > 1);
  const [commitId, current] = versions[0]!.split(" ", 2) as [string, string];
  return {
    commitId,
    isCurrent: current === "@",
    workspaces: JSON.parse(versions[0]!.slice(versions[0]!.indexOf("["))) as string[],
  };
}

/**
 * Find the version a followed review shows when it opens or reloads.
 *
 * JJ records this workspace's edits first when the change is its working copy, as opening any
 * review of it does. Another workspace's edits are left alone: only a live check records those.
 */
export async function resolveFollowedCommit(input: ExtensionVcsShowInput, options: FollowOptions) {
  const known = await readFollowedVersion(input, options);
  return (known.isCurrent ? await readFollowedVersion(input, options, []) : known).commitId;
}

/**
 * Read which version a followed change has now, and let JJ record the working copy it is.
 *
 * Hunk calls it in the background, and only after the user turned automatic refresh on.
 */
export async function getJjFollowSignature(
  input: ExtensionVcsShowInput,
  options: FollowOptions,
): Promise<string> {
  const known = await readFollowedVersion(input, options);
  const version = known.isCurrent
    ? await readFollowedVersion(input, options, [])
    : await recordOtherWorkspaces(known, input, options);
  return JSON.stringify([version.commitId, version.workspaces]);
}

/**
 * Let JJ record the edits in whichever other workspace has the change as its working copy.
 *
 * Two workspaces can share one. Recording in the first then leaves the second stale, so a stale one
 * only counts as a failure when no other could be read.
 */
async function recordOtherWorkspaces(
  known: FollowedVersion,
  input: ExtensionVcsShowInput,
  options: FollowOptions,
): Promise<FollowedVersion> {
  let read = false;
  let failure: { error: unknown } | undefined;
  for (const workspace of known.workspaces) {
    const root = await readWorkspaceRoot(workspace, input, options);
    if (!root) continue;
    try {
      const version = await readFollowedVersion(input, options, ["-R", root]);
      if (version.commitId !== known.commitId) return version;
      read = true;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      failure ??= { error };
    }
  }
  if (failure && !read) throw failure.error;
  return known;
}

/**
 * Find a workspace's folder, once it is certain that the change is the working copy there.
 *
 * JJ keeps the folder a workspace was made in. By now it can be gone, or hold another workspace or
 * another repository, whose edits nobody asked to record. JJ knows no folder for a workspace made
 * before 0.38.
 */
async function readWorkspaceRoot(
  name: string,
  input: ExtensionVcsShowInput,
  options: FollowOptions,
): Promise<string | undefined> {
  const read = async (...args: string[]) =>
    (await runJjTextAsync({ input, args: ["--ignore-working-copy", ...args], ...options })).replace(
      /\r?\n$/,
      "",
    );
  try {
    const root = await read("workspace", "root", `--name=${name}`);
    const store = (workspaceRoot: string) =>
      realpathSync.native(resolveJjRepoStoreDirectory(workspaceRoot));
    if (!root || store(root) !== store(await read("workspace", "root"))) return undefined;
    const there = await readFollowedVersion(input, options, ["--ignore-working-copy", "-R", root]);
    return there.isCurrent ? root : undefined;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return undefined;
  }
}
