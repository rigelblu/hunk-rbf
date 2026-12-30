import type { HistoryCommit } from "../../core/history/types";
import type { ExtensionVcsHistoryChangedFiles } from "../../extension-api/types";
import type { VcsHistorySource } from "../../core/vcs/types";
import type { HistoryFilesState } from "./changedFileRows";

/** Files named per revision while the user only looks. The count covers the rest. */
const NAMED_FILES_LIMIT = 100;
/** Files named once the user goes into the list or has files selected. */
const ALL_FILES_LIMIT = 10_000;
/** Most revisions whose files are kept. */
const KEPT_ANSWERS_LIMIT = 300;
/** A shorter wait shows nothing, so a quick answer doesn't flash a word. */
const SLOW_READ_MS = 400;

type FilesCommit = Pick<HistoryCommit, "revisionId" | "logicalId" | "isDivergent">;

/** The change a commit is one version of, when no other visible commit shares it. */
function ownLogicalId(commit: FilesCommit | undefined) {
  return commit?.isDivergent ? undefined : commit?.logicalId;
}

/**
 * Reads and keeps the files of the revisions around the highlight.
 *
 * Every move of the highlight, refresh and new query says which revisions matter now through
 * `want`. One question runs at a time: the highlighted revision alone, then all its unknown
 * neighbors, so a held key is followed and never waited for. A revision's id never changes what it
 * holds, so an answer stays true. The controller owns the highlight, the rows and whether a list
 * shows; this class changes none of them, and only tells it when the highlighted answer changed.
 */
export class HistoryFiles {
  private readonly answers = new Map<
    string,
    { files: ExtensionVcsHistoryChangedFiles; limit: number; logicalId?: string }
  >();
  /** The version of a change that was read last, to show until its next version is read. */
  private readonly lastVersions = new Map<string, string>();
  /** The limit each question without an answer was asked at. The next move or source asks again. */
  private readonly failed = new Map<string, number>();
  private wanted: {
    source: VcsHistorySource;
    commits: readonly FilesCommit[];
    needsAll: boolean;
  } | null = null;
  private running: AbortController | null = null;
  /** Every question whose process may still run, stopped ones too. */
  private readonly unsettled = new Set<Promise<void>>();
  private slowTimer: ReturnType<typeof setTimeout> | null = null;
  private slowRevisionId: string | null = null;

  constructor(private readonly onChange: () => void) {}

  /**
   * Name the highlighted commit first, then its neighbors. `needsAll` reads every file of the
   * highlighted one. A new source asks open questions again.
   */
  want(
    source: VcsHistorySource,
    commits: readonly [FilesCommit, ...FilesCommit[]],
    needsAll = false,
  ) {
    const previous = this.wanted;
    const isNewSource = previous?.source !== source;
    const highlighted = commits[0];
    if (isNewSource) this.stopReading();
    if (isNewSource || previous?.commits[0]?.revisionId !== highlighted.revisionId) {
      this.failed.clear();
      this.stopSlowTimer();
      if (this.stateFor(highlighted).kind === "reading")
        this.slowTimer = setTimeout(() => {
          this.slowRevisionId = highlighted.revisionId;
          this.onChange();
        }, SLOW_READ_MS);
    }
    this.wanted = { source, commits, needsAll };
    this.readNext();
  }

  /** Stop reading while no list shows. Answers stay. */
  rest() {
    if (!this.wanted) return;
    this.wanted = null;
    this.stopReading();
    this.stopSlowTimer();
  }

  /** Resolve once no question runs any more, for an owner that is about to leave the repository. */
  async settled() {
    await Promise.all(this.unsettled);
  }

  /** Report what is known of a commit's files, by its own id or else by its change's last version. */
  stateFor(commit: FilesCommit): HistoryFilesState {
    const answer = this.answers.get(commit.revisionId);
    if (answer)
      return {
        kind: "read",
        files: answer.files,
        isCurrent: true,
        isFull: this.isFull(answer),
      };
    if (this.failed.has(commit.revisionId)) return { kind: "failed" };
    const logicalId = ownLogicalId(commit);
    const lastVersion = logicalId && this.answers.get(this.lastVersions.get(logicalId) ?? "");
    if (lastVersion)
      return { kind: "read", files: lastVersion.files, isCurrent: false, isFull: false };
    return { kind: "reading", slow: this.slowRevisionId === commit.revisionId };
  }

  /** Report whether the last question about a revision ended without an answer. */
  hasFailed(revisionId: string) {
    return this.failed.has(revisionId);
  }

  /** Let a failed question be asked again, because the user asks for the files themselves. */
  retry(revisionId: string) {
    // Forgetting the highlight starts its wait anew, with a word when it takes long.
    if (this.failed.delete(revisionId) && this.wanted)
      this.wanted = { ...this.wanted, commits: [] };
  }

  /** Tell whether asking again could name more files of a revision. */
  private isFull({ files, limit }: { files: ExtensionVcsHistoryChangedFiles; limit: number }) {
    return (
      limit >= ALL_FILES_LIMIT ||
      (files.files.length === files.total &&
        (files.inheritedConflicts?.paths.length ?? 0) === (files.inheritedConflicts?.total ?? 0))
    );
  }

  /** Tell whether a question is still open. One that failed isn't asked again at the same limit. */
  private isUnknown(revisionId: string, limit: number) {
    const answer = this.answers.get(revisionId);
    if (answer && (answer.limit >= limit || this.isFull(answer))) return false;
    return (this.failed.get(revisionId) ?? 0) < limit;
  }

  private readNext() {
    if (this.running || !this.wanted?.commits.length) return;
    const { source, commits, needsAll } = this.wanted;
    const highlightedId = commits[0]!.revisionId;
    const highlightedLimit = needsAll ? ALL_FILES_LIMIT : NAMED_FILES_LIMIT;
    const asksHighlighted = this.isUnknown(highlightedId, highlightedLimit);
    const limit = asksHighlighted ? highlightedLimit : NAMED_FILES_LIMIT;
    const revisionIds = asksHighlighted
      ? [highlightedId]
      : commits
          .slice(1)
          .map((commit) => commit.revisionId)
          .filter((id) => this.isUnknown(id, limit));
    if (revisionIds.length === 0) return;
    const reading = new AbortController();
    this.running = reading;
    const settle = (answers: readonly ExtensionVcsHistoryChangedFiles[]) => {
      // Whoever stopped this question has already let go of it.
      if (reading.signal.aborted) return;
      this.running = null;
      for (const files of answers)
        this.keep(
          files,
          limit,
          commits.find((commit) => commit.revisionId === files.revisionId),
        );
      const answered = new Set(answers.map((files) => files.revisionId));
      for (const id of revisionIds) if (!answered.has(id)) this.failed.set(id, limit);
      const highlighted = this.wanted?.commits[0]?.revisionId;
      if (highlighted !== undefined && revisionIds.includes(highlighted)) {
        this.stopSlowTimer();
        this.onChange();
      }
      this.readNext();
    };
    const question = Promise.resolve()
      .then(() =>
        source.readChangedFiles!(revisionIds, {
          limitPerRevision: limit,
          signal: reading.signal,
        }),
      )
      .then(settle, () => settle([]))
      .finally(() => this.unsettled.delete(question));
    this.unsettled.add(question);
  }

  private keep(
    files: ExtensionVcsHistoryChangedFiles,
    limit: number,
    commit: FilesCommit | undefined,
  ) {
    const logicalId = ownLogicalId(commit);
    this.answers.set(files.revisionId, { files, limit, ...(logicalId ? { logicalId } : {}) });
    if (logicalId) this.lastVersions.set(logicalId, files.revisionId);
    if (this.answers.size <= KEPT_ANSWERS_LIMIT) return;
    const near = new Set(this.wanted?.commits.map((entry) => entry.revisionId));
    for (const [revisionId, answer] of this.answers) {
      if (this.answers.size <= KEPT_ANSWERS_LIMIT) return;
      if (near.has(revisionId) || revisionId === files.revisionId) continue;
      this.answers.delete(revisionId);
      if (answer.logicalId && this.lastVersions.get(answer.logicalId) === revisionId)
        this.lastVersions.delete(answer.logicalId);
    }
  }

  private stopReading() {
    this.running?.abort();
    this.running = null;
  }

  private stopSlowTimer() {
    if (this.slowTimer) clearTimeout(this.slowTimer);
    this.slowTimer = null;
    this.slowRevisionId = null;
  }
}
