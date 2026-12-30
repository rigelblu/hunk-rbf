import type { HistoryCommit } from "../../core/history/types";
import type { ExtensionVcsHistoryChangedFiles } from "../../extension-api/types";
import type { VcsHistorySource } from "../../core/vcs/types";
import type { HistoryFilesState } from "./changedFileRows";

/** Most files named per revision. No list is longer on screen, and the count covers the rest. */
const NAMED_FILES_LIMIT = 100;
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
    { files: ExtensionVcsHistoryChangedFiles; logicalId?: string }
  >();
  /** The version of a change that was read last, to show until its next version is read. */
  private readonly lastVersions = new Map<string, string>();
  /** Asked for without an answer. The next move or source asks again. */
  private readonly failed = new Set<string>();
  private wanted: { source: VcsHistorySource; commits: readonly FilesCommit[] } | null = null;
  private running: AbortController | null = null;
  /** Every question whose process may still run, stopped ones too. */
  private readonly unsettled = new Set<Promise<void>>();
  private slowTimer: ReturnType<typeof setTimeout> | null = null;
  private slowRevisionId: string | null = null;

  constructor(private readonly onChange: () => void) {}

  /** Name the highlighted commit first, then its neighbors. A new source asks open questions again. */
  want(source: VcsHistorySource, commits: readonly [FilesCommit, ...FilesCommit[]]) {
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
    this.wanted = { source, commits };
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
    if (answer) return { kind: "read", files: answer.files };
    if (this.failed.has(commit.revisionId)) return { kind: "failed" };
    const logicalId = ownLogicalId(commit);
    const lastVersion = logicalId && this.answers.get(this.lastVersions.get(logicalId) ?? "");
    if (lastVersion) return { kind: "read", files: lastVersion.files };
    return { kind: "reading", slow: this.slowRevisionId === commit.revisionId };
  }

  private readNext() {
    if (this.running || !this.wanted) return;
    const { source, commits } = this.wanted;
    const unknown = commits
      .map((commit) => commit.revisionId)
      .filter((id) => !this.answers.has(id) && !this.failed.has(id));
    if (unknown.length === 0) return;
    const revisionIds = unknown[0] === commits[0]!.revisionId ? unknown.slice(0, 1) : unknown;
    const reading = new AbortController();
    this.running = reading;
    const settle = (answers: readonly ExtensionVcsHistoryChangedFiles[]) => {
      // Whoever stopped this question has already let go of it.
      if (reading.signal.aborted) return;
      this.running = null;
      for (const files of answers)
        this.keep(
          files,
          commits.find((commit) => commit.revisionId === files.revisionId),
        );
      for (const id of revisionIds) if (!this.answers.has(id)) this.failed.add(id);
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
          limitPerRevision: NAMED_FILES_LIMIT,
          signal: reading.signal,
        }),
      )
      .then(settle, () => settle([]))
      .finally(() => this.unsettled.delete(question));
    this.unsettled.add(question);
  }

  private keep(files: ExtensionVcsHistoryChangedFiles, commit: FilesCommit | undefined) {
    const logicalId = ownLogicalId(commit);
    this.answers.set(files.revisionId, { files, ...(logicalId ? { logicalId } : {}) });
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
