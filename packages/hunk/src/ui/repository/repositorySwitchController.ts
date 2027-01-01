/**
 * Switch repository pauses the current checkout and stages one fresh target.
 *
 * The controller joins admitted work before discovery, checks identity and mounted health before
 * commit, and joins provisional cleanup before rollback. Discovery and each checkout host retain
 * their own resource ownership; this transaction never keeps a per-repository review cache.
 */
import { realpath, readdir, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { expandHomePath } from "../../extensions/discovery";
import {
  fileLanguageRegistrationSnapshot,
  restoreFileLanguageRegistrations,
  type FileLanguageRegistrationSnapshot,
} from "../../core/documents/fileLanguage";
import type {
  RepositoryResult,
  NativeProvider,
  RepositorySelectionController,
  RepositoryLaunchContext,
} from "../../core/run/repositorySelection";
import { prepareRepositoryTarget, type RepositoryHostControls } from "../session/HunkSessionHost";
import { SessionActivity } from "../session/sessionActivity";
import type { PreparedRepositoryTarget } from "../session/HunkSessionHost";

export interface RepositorySwitchHost {
  activity: SessionActivity;
  controls: RepositoryHostControls;
}
export interface RepositorySwitchSnapshot {
  phase:
    | "idle"
    | "blocked"
    | "finishing"
    | "choosing"
    | "folder"
    | "opening"
    | "cancelling"
    | "failed";
  searchRevision: number;
  searchFolder?: string;
  currentRoot?: string;
  target?: RepositoryResult;
  reason?: string;
  folderError?: string;
  committing?: boolean;
  discovery?: RepositorySelectionController;
}
export interface RepositorySwitchDependencies {
  createDiscovery(root: string, provider?: NativeProvider): RepositorySelectionController;
  activeHost(): RepositorySwitchHost | undefined;
  mountTarget(
    target: PreparedRepositoryTarget,
    activity: SessionActivity,
    signal: AbortSignal,
  ): Promise<void>;
  /** Refuse a pending surface that failed after its first frame resolved. */
  assertTargetHealthy?(): void;
  unmountTarget(): Promise<void>;
  commitTarget(target: PreparedRepositoryTarget, activity: SessionActivity): void;
  prepareTarget?: typeof prepareRepositoryTarget;
  validate(
    target: RepositoryResult,
    signal: AbortSignal,
    provider?: NativeProvider,
  ): Promise<boolean>;
}

export class RepositorySwitchController {
  private snapshot: RepositorySwitchSnapshot = { phase: "idle", searchRevision: 0 };
  private listeners = new Set<() => void>();
  private work = new Set<Promise<void>>();
  private generation = 0;
  private folderGeneration = 0;
  private abort = new AbortController();
  private retained?: RepositorySwitchHost;
  private languages?: FileLanguageRegistrationSnapshot;
  private pending?: PreparedRepositoryTarget;
  private pendingActivity?: SessionActivity;
  private cancellation?: Promise<void>;
  private closed = false;
  private shutdownPromise?: Promise<void>;

  constructor(
    readonly launch: RepositoryLaunchContext,
    private readonly deps: RepositorySwitchDependencies,
  ) {}

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Publish one immutable switch state without altering either checkout's review state. */
  private publish(update: Partial<RepositorySwitchSnapshot>) {
    this.snapshot = { ...this.snapshot, ...update };
    for (const listener of Array.from(this.listeners)) listener();
  }

  /** Join tracked entry/preparation work even when a provider ignores cancellation temporarily. */
  private track(run: () => Promise<void>) {
    const work = run();
    this.work.add(work);
    const finished = () => {
      this.work.delete(work);
    };
    void work.then(finished, finished);
    return work;
  }

  /** Close old admission synchronously before draining or starting filesystem discovery. */
  request() {
    if (this.closed || this.snapshot.phase !== "idle") return Promise.resolve();
    const host = this.deps.activeHost();
    if (!host) return Promise.resolve();
    const refusal = host.controls.switchRefusal();
    if (refusal) {
      this.publish({ phase: "blocked", reason: refusal });
      return Promise.resolve();
    }
    this.retained = host;
    this.abort = new AbortController();
    const generation = ++this.generation;
    const settlement = host.activity.quiesce();
    this.publish({ phase: "finishing", reason: undefined, target: undefined });
    return this.track(async () => {
      try {
        await settlement;
        if (!this.current(generation)) return;
        this.languages = fileLanguageRegistrationSnapshot();
        const root = host.controls.repoRoot();
        if (!root) throw new Error("The current review has no switchable repository.");
        const canonicalRoot = await realpath(root);
        if (!this.current(generation)) return;
        this.publish({
          currentRoot: canonicalRoot,
          searchFolder:
            this.snapshot.searchFolder ?? this.launch.searchFolder ?? dirname(canonicalRoot),
        });
        this.startDiscovery();
      } catch (error) {
        if (this.current(generation)) await this.fail(error);
      }
    });
  }

  /** Start a bounded inventory with explicit Open even when it contains only one checkout. */
  private startDiscovery() {
    const discovery = this.deps.createDiscovery(
      this.snapshot.searchFolder!,
      this.launch.options.vcs as NativeProvider | undefined,
    );
    this.publish({
      phase: "choosing",
      discovery,
      reason: undefined,
      target: undefined,
      folderError: undefined,
    });
    discovery.start();
  }

  /** Leave the hot-path filter for the optional separate folder editor. */
  openFolder() {
    if (this.snapshot.phase !== "choosing" && this.snapshot.phase !== "failed")
      return Promise.resolve();
    // A switch that failed before it knew a folder has none to change.
    if (!this.snapshot.searchFolder) return Promise.resolve();
    const recovering = this.snapshot.phase === "failed";
    const generation = this.generation;
    const discovery = this.snapshot.discovery;
    this.publish({ phase: "finishing" });
    return this.track(async () => {
      try {
        await discovery?.dispose();
        if (recovering) {
          await this.discardPending();
          if (this.languages) restoreFileLanguageRegistrations(this.languages);
        }
        if (this.closed || generation !== this.generation) return;
        if (recovering) {
          ++this.generation;
          this.abort = new AbortController();
        }
        if (!this.abort.signal.aborted) this.publish({ phase: "folder", folderError: undefined });
      } catch (error) {
        this.publishFailure(error, "Could not finish staged repository cleanup: ");
      }
    });
  }

  /** Validate a folder before replacing session scope; invalid input never starts another scan. */
  changeFolder(value: string) {
    if (this.snapshot.phase !== "folder") return Promise.resolve();
    const folderGeneration = ++this.folderGeneration;
    if (!value.trim()) {
      this.publish({ folderError: "Enter a directory path." });
      return Promise.resolve();
    }
    const generation = this.generation;
    return this.track(async () => {
      try {
        const path = resolve(this.snapshot.searchFolder!, expandHomePath(value));
        const info = await stat(path);
        if (!info.isDirectory()) throw new Error("That path is not a directory.");
        await readdir(path);
        if (
          !this.current(generation) ||
          folderGeneration !== this.folderGeneration ||
          this.snapshot.phase !== "folder"
        )
          return;
        this.publish({ searchFolder: path, searchRevision: this.snapshot.searchRevision + 1 });
        this.startDiscovery();
      } catch (error) {
        if (
          !this.current(generation) ||
          folderGeneration !== this.folderGeneration ||
          this.snapshot.phase !== "folder"
        )
          return;
        const code = (error as NodeJS.ErrnoException).code;
        this.publish({
          folderError:
            code === "ENOENT"
              ? "That folder does not exist."
              : code === "EACCES" || code === "EPERM"
                ? "That folder cannot be read."
                : error instanceof Error
                  ? error.message
                  : "That folder could not be opened.",
        });
      }
    });
  }

  /** Return from folder entry to a fresh inventory of the unchanged session folder. */
  backFromFolder() {
    if (this.snapshot.phase !== "folder") return;
    ++this.folderGeneration;
    this.startDiscovery();
  }

  /** Capture one selected identity and join scanning before running target factories. */
  select(target: RepositoryResult) {
    if (this.snapshot.phase !== "choosing") return Promise.resolve();
    const discovery = this.snapshot.discovery!;
    if (!discovery.getSnapshot().results.includes(target)) return Promise.resolve();
    const generation = this.generation;
    this.publish({ phase: "opening", target });
    return this.track(async () => {
      try {
        await discovery.open(target);
        if (!this.current(generation)) return;
        if (!(await this.validate(target)))
          throw new Error("Repository changed or is no longer available. Retry the search.");
        if (!this.current(generation)) return;
        if (target.canonicalPath === this.snapshot.currentRoot) {
          await this.resume();
          return;
        }
        await this.prepare(target, generation);
      } catch (error) {
        if (this.current(generation)) await this.fail(error);
      }
    });
  }

  /** Validate the lexical alias and native root again at each side of target staging. */
  private validate(target: RepositoryResult) {
    return this.deps.validate(
      target,
      this.abort.signal,
      this.launch.options.vcs as NativeProvider | undefined,
    );
  }
  private current(generation: number) {
    return !this.closed && generation === this.generation && !this.abort.signal.aborted;
  }

  /** Mount a quiet target, then transfer authority only after readiness and final identity checks. */
  private async prepare(target: RepositoryResult, generation: number) {
    const host = this.retained!;
    this.pending = await (this.deps.prepareTarget ?? prepareRepositoryTarget)({
      kind: host.controls.kind(),
      cwd: target.canonicalPath,
      launch: this.launch,
      preferences: host.controls.viewPreferences(),
      sessionThemeId: host.controls.sessionThemeId() ?? undefined,
      historyAutoRefreshOverride: host.controls.historyAutoRefreshOverride(),
      themeMode: host.controls.themeMode(),
      signal: this.abort.signal,
    });
    this.pendingActivity = new SessionActivity("inactive");
    if (!this.current(generation)) return;
    await this.deps.mountTarget(this.pending, this.pendingActivity, this.abort.signal);
    if (!this.current(generation)) return;
    if (!(await this.validate(target)))
      throw new Error("Repository changed before it was ready. Retry the search.");
    if (!this.current(generation)) return;
    const refusal = host.controls.switchRefusal();
    if (refusal) throw new Error(refusal);
    this.deps.assertTargetHealthy?.();
    const targetLanguages = fileLanguageRegistrationSnapshot();
    this.publish({ committing: true });
    host.activity.retire();
    // Disposal revokes old broker/extension authority synchronously, then joins its resources.
    try {
      await host.controls.dispose();
    } catch (error) {
      console.error("hunk: previous repository cleanup failed after switch commit.", error);
    }
    if (this.closed) {
      await this.discardPending();
      return;
    }
    restoreFileLanguageRegistrations(targetLanguages);
    const prepared = this.pending;
    const activity = this.pendingActivity;
    this.pending = undefined;
    this.pendingActivity = undefined;
    this.deps.commitTarget(prepared, activity);
    activity.activate();
    this.retained = undefined;
    this.languages = undefined;
    this.publish({ phase: "idle", discovery: undefined, committing: false, reason: undefined });
  }

  /** Join provisional unmount and resource retirement before restoring old global registrations. */
  private async discardPending() {
    this.pendingActivity?.retire();
    await this.deps.unmountTarget();
    if (this.pending) await this.pending.dispose();
    this.pending = undefined;
    this.pendingActivity = undefined;
  }

  /** Report a joined cleanup failure without resuming the current checkout or discarding provisional ownership. */
  private publishFailure(error: unknown, prefix = "") {
    const detail = error instanceof Error ? error.message : String(error);
    this.publish({ phase: "failed", reason: prefix + detail, committing: false });
  }

  /** Keep the old host paused for retry while showing a recoverable target error. */
  private async fail(error: unknown) {
    try {
      await this.discardPending();
    } catch (cleanupError) {
      this.publishFailure(cleanupError, "Could not finish staged repository cleanup: ");
      return;
    }
    if (this.languages) restoreFileLanguageRegistrations(this.languages);
    this.publishFailure(error);
  }

  /** Restore the same mounted host after every admitted and provisional operation has settled. */
  private async resume() {
    await this.snapshot.discovery?.dispose();
    await this.discardPending();
    if (this.languages) restoreFileLanguageRegistrations(this.languages);
    this.retained?.controls.resume();
    this.retained?.activity.activate();
    this.retained = undefined;
    this.languages = undefined;
    this.publish({ phase: "idle", discovery: undefined, target: undefined, reason: undefined });
  }

  /** Cancel the pending switch, never the current review or an already committed successor. */
  cancel() {
    if (this.cancellation) return this.cancellation;
    if (this.snapshot.phase === "idle" || this.snapshot.committing) return Promise.resolve();
    if (this.snapshot.phase === "blocked") {
      this.publish({ phase: "idle", reason: undefined });
      return Promise.resolve();
    }
    ++this.generation;
    this.abort.abort(new Error("Repository switch cancelled."));
    this.publish({ phase: "cancelling" });
    const cancelling = (async () => {
      await Promise.allSettled(this.work);
      try {
        await this.resume();
      } catch (error) {
        this.publishFailure(error, "Could not finish staged repository cleanup: ");
      }
    })();
    this.cancellation = cancelling;
    void cancelling.then(
      () => {
        this.cancellation = undefined;
      },
      () => {
        this.cancellation = undefined;
      },
    );
    return cancelling;
  }

  /** Retry inventory after an open failure without replaying target setup or old content inputs. */
  retry() {
    if (this.snapshot.phase !== "failed" || !this.snapshot.searchFolder) return Promise.resolve();
    const generation = this.generation;
    const discovery = this.snapshot.discovery;
    this.publish({ phase: "finishing" });
    return this.track(async () => {
      try {
        await discovery?.dispose();
        await this.discardPending();
        if (this.languages) restoreFileLanguageRegistrations(this.languages);
        // Cancelled meanwhile: a new search would outlive the switch.
        if (this.closed || generation !== this.generation) return;
        ++this.generation;
        this.abort = new AbortController();
        this.startDiscovery();
      } catch (error) {
        this.publishFailure(error, "Could not finish staged repository cleanup: ");
      }
    });
  }

  /** End owned work on real process shutdown; this does not reactivate the retained checkout. */
  shutdown() {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.closed = true;
    ++this.generation;
    this.abort.abort(new Error("Hunk session is shutting down."));
    this.shutdownPromise = (async () => {
      await Promise.allSettled(this.work);
      await this.snapshot.discovery?.dispose();
      await this.discardPending();
    })();
    return this.shutdownPromise;
  }
}
