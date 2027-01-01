import { REPOSITORY_MARKER } from "./discoveryMarker";
import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  buildJjDiffArgs,
  buildJjShowArgs,
  createJjStagedError,
  resolveJjDiffEndpointsAsync,
  resolveJjRangeEndpointsAsync,
  resolveJjRepoRootAsync,
  runJjTextAsync,
  type JjDiffEndpoints,
} from "./commands";
import {
  countJjReviewCommits,
  loadJjReviewCommits,
  openJjHistory,
  recordJjWorkingCopy,
  planJjHistoryRangeReview,
} from "./history";
export { buildJjFindDestinationExpressions } from "./findDestinationExpression";
import { readJjHistoryWatchSignature } from "./historyWatchSignature";
import { resolveJjRepoStoreDirectory } from "./repoStore";
import { createWorkingCopyEmptiness } from "./workingCopyEmptiness";
import { createJjMutationCapability } from "./mutationRunner";
import {
  getJjFollowSignature,
  jjFollowTitle,
  planJjRevisionShow,
  resolveFollowedCommit,
} from "./reviewFollow";
import { readJjFileBytes, readJjFileSource, type JjFileSourceSpec } from "./source";
import { describeDiffRange } from "@hunk/vcs/diff-target";
import { commitReviewInfo, comparisonReviewInfo } from "@hunk/vcs/review-info";
import {
  HUNK_VCS_DETECTION_BASELINE_PRIORITY,
  type ExtensionVcsAdapter,
  type ExtensionVcsDiffInput,
  type ExtensionVcsFileBytesReader,
  type ExtensionVcsFileSourceReader,
  type ExtensionVcsFileSourceRequest,
  type HunkExtensionAPI,
} from "hunkdiff/extension";

/**
 * Hunk's Jujutsu backend, as a bundled extension.
 *
 * This file is written the way a third-party VCS extension would be: it sees
 * only the published `hunkdiff/extension` contract plus implementation helpers
 * owned by this package and explicit `@hunk/vcs` infrastructure leaves. If
 * something here cannot be said in those types, the contract is missing
 * something.
 * Private JJ/Git startup discovery is the explicit native-only exception: its helpers
 * do not extend the public registration API or third-party provider discovery.
 */

/** Find the directory outside the repository where JJ keeps this repository's own config. */
function resolveJjExternalRepoConfigDirectory(repoStoreDirectory: string): string | undefined {
  let configId: string;
  try {
    configId = fs.readFileSync(join(repoStoreDirectory, "config-id"), "utf8").trim();
  } catch {
    return undefined;
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(configId)) return undefined;
  const roots = [
    process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "jj") : undefined,
    process.platform === "win32" && process.env.APPDATA
      ? join(process.env.APPDATA, "jj")
      : undefined,
    process.env.HOME ? join(process.env.HOME, ".config", "jj") : undefined,
    process.platform === "darwin" && process.env.HOME
      ? join(process.env.HOME, "Library", "Application Support", "jj")
      : undefined,
  ].filter((root): root is string => Boolean(root));
  for (const root of roots) {
    const directory = join(root, "repos", configId);
    try {
      if (fs.statSync(directory).isDirectory()) return directory;
    } catch {}
  }
  return undefined;
}

/** Return the last path segment for review titles. */
function basename(path: string) {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** Walk upward to detect a Jujutsu workspace marker without spawning JJ during config resolution. */
function detectJjRepo(cwd: string) {
  let current = resolve(cwd);
  for (;;) {
    if (fs.existsSync(join(current, REPOSITORY_MARKER))) {
      return { id: "jj" as const, repoRoot: current };
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/* -------------------------------------------------------------------------- */
/* Exact file sources                                                          */
/* -------------------------------------------------------------------------- */

/** Lets Hunk load complete files later and recognize when cached source is still current. */
interface JjSourceCapability {
  readFileSource: ExtensionVcsFileSourceReader;
  readFileBytes: ExtensionVcsFileBytesReader;
  sourceCacheKey: string;
}

/** Include every resolved old-side commit in retained source identity. */
function jjOldSideCacheKey(oldCommitIds: string[]) {
  return oldCommitIds.length === 1
    ? `commit:${oldCommitIds[0]}`
    : `merged-parents:${oldCommitIds.join(",")}`;
}

/**
 * Let Hunk load complete file text when a user expands context omitted from the patch.
 *
 * `jj diff` includes changed lines and only a few unchanged lines around them. When the
 * user expands a collapsed gap, Hunk calls `readFileSource` for the rest of the file.
 * This reader uses commit IDs resolved before the patch was generated, so the returned
 * text still matches the review even if `@` or a bookmark has moved. The cache key names
 * both sides of that resolved diff so Hunk never carries source text across a change to
 * either side.
 *
 * With exactly one parent, the old text comes from that commit and the new text comes
 * from the reviewed commit. The old side of a rename uses `previousPath`; added files
 * and root commits have no old text, while deleted files have no new text. A merge is
 * different: JJ compares it with a virtual tree made by merging all parents, but
 * `jj file show` cannot read that virtual tree. The new side is still exact and can
 * expand gaps, while old-side reads return `null` rather than showing content from an
 * arbitrary parent.
 */
function createJjSourceCapability(
  repoRoot: string,
  endpoints: JjDiffEndpoints,
  jjExecutable: string,
): JjSourceCapability {
  const oldCommitId = endpoints.oldCommitIds.length === 1 ? endpoints.oldCommitIds[0] : undefined;

  /** Locate one requested side, or nothing when that side has no single readable commit. */
  const sideSourceSpec = ({
    path,
    previousPath,
    changeType,
    side,
  }: ExtensionVcsFileSourceRequest): JjFileSourceSpec | undefined => {
    if (side === "old") {
      return changeType === "new" || oldCommitId === undefined
        ? undefined
        : { repoRoot, commitId: oldCommitId, path: previousPath ?? path };
    }
    return changeType === "deleted"
      ? undefined
      : { repoRoot, commitId: endpoints.newCommitId, path };
  };

  return {
    sourceCacheKey: [
      "jj-source-v1",
      jjOldSideCacheKey(endpoints.oldCommitIds),
      `commit:${endpoints.newCommitId}`,
    ].join(":"),
    readFileSource: (request) => {
      const spec = sideSourceSpec(request);
      return spec ? readJjFileSource(spec, { jjExecutable }) : Promise.resolve(null);
    },
    readFileBytes: (request) => {
      const spec = sideSourceSpec(request);
      return spec ? readJjFileBytes(spec, { jjExecutable }) : Promise.resolve(null);
    },
  };
}

/** Describe resolved Jujutsu commits without treating the default working copy as a commit review. */
async function createJjReviewInfo(
  input: ExtensionVcsDiffInput,
  endpoints: JjDiffEndpoints | undefined,
  repoRoot: string,
  jjExecutable: string,
  signal?: AbortSignal,
) {
  if (!endpoints) return undefined;
  if (input.rangeEndpoints && endpoints.oldCommitIds.length === 1) {
    const base = endpoints.oldCommitIds[0]!;
    const head = endpoints.newCommitId;
    const revset = `${base}..${head}`;
    const [commits, commitCount] = await Promise.all([
      loadJjReviewCommits(revset, { cwd: repoRoot, jjExecutable, signal }),
      countJjReviewCommits(revset, { cwd: repoRoot, jjExecutable, signal }),
    ]);
    return comparisonReviewInfo("Jujutsu", base, head, commits, commitCount);
  }
  if (!input.range) return undefined;
  const commit = (
    await loadJjReviewCommits(
      endpoints.newCommitId,
      {
        cwd: repoRoot,
        jjExecutable,
        signal,
      },
      1,
    )
  )[0];
  return commit ? commitReviewInfo("Jujutsu", commit) : undefined;
}

/* -------------------------------------------------------------------------- */
/* The adapter                                                                 */
/* -------------------------------------------------------------------------- */

export interface JjVcsAdapterOptions {
  jjExecutable?: string;
}

/** Create a Jujutsu adapter, optionally using a caller-supplied `jj` executable. */
export function createJjVcsAdapter({ jjExecutable = "jj" }: Readonly<JjVcsAdapterOptions> = {}) {
  const emptiness = createWorkingCopyEmptiness({ jjExecutable });
  return {
    id: "jj",
    name: "Jujutsu",
    detect: detectJjRepo,
    // Above Git: a colocated jj repository carries a `.git` directory too, and
    // reviewing it as plain Git would show the wrong working copy.
    detectionPriority: HUNK_VCS_DETECTION_BASELINE_PRIORITY + 200,
    mutations: createJjMutationCapability({ jjExecutable }),
    history: {
      acceptsExpression: true,
      open(input, { cwd, signal }) {
        return openJjHistory(input, { cwd, jjExecutable, signal, emptiness });
      },
      recordWorkingCopy({ cwd, signal }) {
        emptiness.forget();
        return recordJjWorkingCopy({ cwd, jjExecutable, signal });
      },
      async watchSignature(_input, { cwd, signal }) {
        const [recorded, workingCopies] = await Promise.allSettled([
          readJjHistoryWatchSignature({ cwd, jjExecutable, signal }),
          // An edit JJ hasn't recorded gives no hint, so this is where history notices one.
          emptiness.readFingerprint({ cwd, signal }),
        ]);
        // Both have ended by now, so a cancelled read leaves no jj running in the repository.
        if (recorded.status === "rejected") throw recorded.reason;
        if (workingCopies.status === "rejected") throw workingCopies.reason;
        return `${recorded.value}\n${workingCopies.value}`;
      },
      watchPlan(_input, { cwd }) {
        const repoStoreDirectory = resolveJjRepoStoreDirectory(cwd);
        const externalRepoConfigDir = resolveJjExternalRepoConfigDirectory(repoStoreDirectory);
        return {
          coverage: "hybrid" as const,
          targets: [
            {
              kind: "directory-tree" as const,
              directory: join(repoStoreDirectory, "op_heads"),
              ignoredRoots: [],
              sources: ["vcs-metadata" as const],
            },
            {
              kind: "directory-entries" as const,
              directory: repoStoreDirectory,
              entries: [
                join(repoStoreDirectory, "config.toml"),
                join(repoStoreDirectory, "config-id"),
              ],
              sources: ["vcs-metadata" as const],
            },
            ...(externalRepoConfigDir
              ? [
                  {
                    kind: "directory-entries" as const,
                    directory: externalRepoConfigDir,
                    entries: [join(externalRepoConfigDir, "config.toml")],
                    sources: ["vcs-metadata" as const],
                  },
                ]
              : []),
          ],
        };
      },
      // JJ's single-revision diff compares ordinary commits with their parent,
      // merges with their merged-parent tree, and first commits with the root.
      planReview(commit, _context?: unknown, options?: { parentRevisionId?: string }) {
        const parent = options?.parentRevisionId;
        if (parent && !commit.parentRevisionIds.includes(parent)) {
          throw new Error("The selected revision is not a parent of this Jujutsu commit.");
        }
        return parent
          ? {
              kind: "revision-range" as const,
              fromRevisionId: parent,
              toRevisionId: commit.revisionId,
            }
          : planJjRevisionShow(commit);
      },
      planRangeReview(selection, { cwd, signal }, options?: { parentRevisionId?: string }) {
        return planJjHistoryRangeReview(selection, { cwd, jjExecutable, signal }, options);
      },
    },
    operations: {
      "working-tree-diff": {
        async load(input, { cwd, signal }) {
          if (input.staged) {
            throw createJjStagedError(input);
          }
          const repoRoot = await resolveJjRepoRootAsync(input, { cwd, jjExecutable, signal });
          const repoName = basename(repoRoot);
          const sourceEndpoints = input.rangeEndpoints
            ? await resolveJjRangeEndpointsAsync(input, input.rangeEndpoints, {
                cwd,
                jjExecutable,
                signal,
              })
            : await resolveJjDiffEndpointsAsync(input, input.range ?? "@", {
                cwd,
                jjExecutable,
                signal,
              });
          const sourceCapability = sourceEndpoints
            ? createJjSourceCapability(repoRoot, sourceEndpoints, jjExecutable)
            : undefined;
          const review = await createJjReviewInfo(
            input,
            sourceEndpoints,
            repoRoot,
            jjExecutable,
            signal,
          );
          const pinnedInput = input.rangeEndpoints
            ? sourceEndpoints?.oldCommitIds.length === 1
              ? {
                  from: sourceEndpoints.oldCommitIds[0]!,
                  to: sourceEndpoints.newCommitId,
                }
              : undefined
            : sourceEndpoints?.newCommitId;
          const range = describeDiffRange(input);
          return {
            repoRoot,
            sourceLabel: repoRoot,
            title: range ? `${repoName} ${range}` : `${repoName} working copy`,
            patchText: await runJjTextAsync({
              input,
              args: buildJjDiffArgs(input, pinnedInput),
              cwd,
              jjExecutable,
              signal,
            }),
            review,
            ...sourceCapability,
          };
        },
        // Watching repeats this while the screen is in use, so it must never run synchronously.
        watchSignature(input, { cwd, signal }) {
          return runJjTextAsync({
            input,
            args: buildJjDiffArgs(input, undefined, true),
            cwd,
            jjExecutable,
            signal,
          });
        },
      },
      "revision-show": {
        async load(input, { cwd, signal }) {
          const repoRoot = await resolveJjRepoRootAsync(input, { cwd, jjExecutable, signal });
          const repoName = basename(repoRoot);
          const revset = input.ref ?? "@";
          const followed = input.followsLogicalChange
            ? await resolveFollowedCommit(input, { cwd, jjExecutable, signal })
            : undefined;
          const sourceEndpoints = await resolveJjDiffEndpointsAsync(
            input,
            followed ?? revset,
            { cwd, jjExecutable, signal },
            followed !== undefined,
          );
          const sourceCapability = sourceEndpoints
            ? createJjSourceCapability(repoRoot, sourceEndpoints, jjExecutable)
            : undefined;
          const commit = sourceEndpoints
            ? (
                await loadJjReviewCommits(
                  sourceEndpoints.newCommitId,
                  {
                    cwd: repoRoot,
                    jjExecutable,
                    signal,
                  },
                  1,
                )
              )[0]
            : undefined;
          return {
            repoRoot,
            sourceLabel: repoRoot,
            title: jjFollowTitle(repoName, revset, commit),
            patchText: await runJjTextAsync({
              input,
              args: buildJjShowArgs(input, sourceEndpoints?.newCommitId, followed !== undefined),
              cwd,
              jjExecutable,
              signal,
            }),
            ...(commit ? { review: commitReviewInfo("Jujutsu", commit) } : {}),
            ...sourceCapability,
          };
        },
        watchSignature(input, { cwd, signal }) {
          if (input.followsLogicalChange)
            return getJjFollowSignature(input, { cwd, signal, jjExecutable });
          return runJjTextAsync({
            input,
            args: buildJjShowArgs(input),
            cwd,
            jjExecutable,
            signal,
          });
        },
      },
    },
  } satisfies ExtensionVcsAdapter;
}

export const JjVcsAdapter = createJjVcsAdapter();

export default function (hunk: HunkExtensionAPI) {
  hunk.registerVcsAdapter(JjVcsAdapter);
}
