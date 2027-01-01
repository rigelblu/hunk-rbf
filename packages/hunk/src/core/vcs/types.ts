import type {
  ExtensionReviewDescriptor,
  ExtensionVcsHistoryChangedFiles,
  ExtensionVcsStatusCapability,
  ExtensionVcsHistoryCommit,
  ExtensionVcsHistoryGraphStyle,
  ExtensionVcsHistoryInput,
  ExtensionVcsHistoryPage,
  ExtensionVcsHistoryScope,
  ExtensionVcsHistoryRangeReviewAction,
  ExtensionVcsHistoryRangeSelection,
  ExtensionVcsHistoryReviewAction,
  ExtensionVcsHistoryReviewOptions,
  ExtensionVcsMutationCapability,
  ExtensionVcsWatchPlan,
} from "../../extension-api/types";
import type { DiffFile } from "../changeset/model";
import type {
  VcsDiffCommandInput,
  VcsShowCommandInput,
  VcsStashShowCommandInput,
} from "../run/commandInputs";
import type { BuildDiffFileOptions } from "../changeset/diffFile";

export type VcsId = string;

export interface VcsDetection {
  id: VcsId;
  repoRoot: string;
}

export interface VcsLoadContext {
  cwd: string;
  signal?: AbortSignal;
}

export type VcsReviewInput = VcsDiffCommandInput | VcsShowCommandInput | VcsStashShowCommandInput;

export type VcsReviewOperation =
  | { kind: "working-tree-diff"; input: VcsDiffCommandInput }
  | { kind: "revision-show"; input: VcsShowCommandInput }
  | { kind: "stash-show"; input: VcsStashShowCommandInput };

export type VcsReviewOperationKind = VcsReviewOperation["kind"];

export interface VcsOperation<Input extends VcsReviewInput> {
  load(input: Input, context: VcsLoadContext): Promise<VcsPatchResult>;
  watchSignature?: (input: Input, context: VcsLoadContext) => string | Promise<string>;
  watchPlan?: (input: Input, context: VcsLoadContext) => ExtensionVcsWatchPlan;
}

export interface VcsOperations {
  "working-tree-diff"?: VcsOperation<VcsDiffCommandInput>;
  "revision-show"?: VcsOperation<VcsShowCommandInput>;
  "stash-show"?: VcsOperation<VcsStashShowCommandInput>;
}

/** Internal history cursor after extension-boundary validation. */
export interface VcsHistorySource {
  readonly scope?: ExtensionVcsHistoryScope;
  /** Exact accepted query text; absent when the provider omitted it or it failed validation. */
  readonly expression?: string;
  readonly graphStyle?: ExtensionVcsHistoryGraphStyle;
  readonly graphSnapshotId?: string;
  openGraph?(
    style: ExtensionVcsHistoryGraphStyle,
    options?: { signal?: AbortSignal },
  ): Promise<VcsHistorySource>;
  read(options: { limit: number; signal?: AbortSignal }): Promise<ExtensionVcsHistoryPage>;
  /** Absent when the provider can't list a revision's files. Works after the last page. */
  readChangedFiles?(
    revisionIds: readonly string[],
    options: { limitPerRevision: number; signal?: AbortSignal },
  ): Promise<readonly ExtensionVcsHistoryChangedFiles[]>;
  close(): Promise<void>;
}

/** Optional provider-neutral read-only history and review-planning capability. */
export interface VcsHistoryCapability {
  /** True only when the provider registered `acceptsExpression: true`; set once at registration. */
  readonly acceptsExpression?: true;
  open(input: ExtensionVcsHistoryInput, context: VcsLoadContext): Promise<VcsHistorySource>;
  planReview(
    commit: ExtensionVcsHistoryCommit,
    context: VcsLoadContext,
    options?: ExtensionVcsHistoryReviewOptions,
  ): Promise<ExtensionVcsHistoryReviewAction>;
  planRangeReview?(
    selection: ExtensionVcsHistoryRangeSelection,
    context: VcsLoadContext,
    options?: ExtensionVcsHistoryReviewOptions,
  ): Promise<ExtensionVcsHistoryRangeReviewAction>;
  watchSignature?: (
    input: ExtensionVcsHistoryInput,
    context: VcsLoadContext,
  ) => string | Promise<string>;
  watchPlan?: (input: ExtensionVcsHistoryInput, context: VcsLoadContext) => ExtensionVcsWatchPlan;
  recordWorkingCopy?: (context: VcsLoadContext) => Promise<void>;
}

/**
 * One adapter operation's result, after the conversion boundary.
 *
 * Adapters return the published `ExtensionVcsPatchResult`; this is what
 * `toInternalVcsPatchResult` turns it into. The two extra fields here are the
 * diff-engine side of published capabilities rather than privileges: every
 * backend Hunk ships crosses the same boundary to reach them.
 */
export interface VcsPatchResult {
  repoRoot: string;
  sourceLabel: string;
  title: string;
  patchText: string;
  /** Validated provider-neutral context for a revision-backed review. */
  review?: ExtensionReviewDescriptor;
  /** Repo-root-relative untracked paths Hunk synthesizes into added-file diffs. */
  untrackedPaths?: string[];
  /** Exact old/new content lookups, built from the result's `readFileSource`. */
  sourceFetcherBuilder?: BuildDiffFileOptions["sourceFetcherBuilder"];
  /** Exact old/new byte lookups, built from the result's `readFileBytes`. */
  byteFetcherBuilder?: BuildDiffFileOptions["byteFetcherBuilder"];
  /** Diff files built from the result's declarative `extraFiles` entries. */
  extraFiles?: DiffFile[];
}

/** Complete ordered VCS capability set used throughout one session. */
export interface VcsCatalog {
  adapters: readonly VcsAdapter[];
  defaultAdapterId: VcsId;
  /** Adapter ids owned by the base product and unavailable to user registrations. */
  reservedIds: ReadonlySet<VcsId>;
}

export interface VcsAdapter {
  id: VcsId;
  name: string;
  detect(cwd: string): VcsDetection | null;
  operations: VcsOperations;
  history?: VcsHistoryCapability;
  /** Local history changes the provider can prepare and apply. Absent when it offers none. */
  mutations?: ExtensionVcsMutationCapability;
  status?: ExtensionVcsStatusCapability;
  /** Detection order weight; higher is consulted first. See the public contract. */
  detectionPriority?: number;
}
