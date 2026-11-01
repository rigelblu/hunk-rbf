/** Own scan admission, native child disposal and the one committed startup selection. */
import { Worker } from "node:worker_threads";
import { validateRepository as validateGit } from "@hunk/git/discovery";
import { validateRepository as validateJj } from "@hunk/jj/discovery";
import {
  DEFAULT_DISCOVERY_LIMITS,
  type DiscoveryLimits,
  type DiscoveryWorkerMessage,
  type DiscoveryWorkerRequest,
  type NativeProvider,
  type RepositoryResult,
} from "./types";

export interface DiscoveryWorker {
  on(event: "message", listener: (message: DiscoveryWorkerMessage) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  postMessage(message: unknown): void;
  terminate(): Promise<number>;
}
export interface DiscoveryDependencies {
  worker(request: DiscoveryWorkerRequest): DiscoveryWorker;
  validate(provider: NativeProvider, path: string, signal: AbortSignal): Promise<boolean>;
}
/** Spawn the same entrypoint so source and compiled CLI builds contain the private worker. */
export function createDiscoveryDependencies(entrypoint: string | URL): DiscoveryDependencies {
  return {
    worker: (request) =>
      new Worker(
        typeof entrypoint === "string" && entrypoint.startsWith("file:")
          ? new URL(entrypoint)
          : entrypoint,
        { workerData: request },
      ),
    validate: (provider, path, signal) =>
      (provider === "jj" ? validateJj : validateGit)(path, signal),
  };
}
import type { DiscoveryPhase, DiscoverySnapshot } from "../../core/run/repositorySelection";
export type { DiscoveryPhase, DiscoverySnapshot } from "../../core/run/repositorySelection";
/** Keep one search attempt and join its worker/native tasks before retry, opening or shell return. */
export class RepositoryDiscoveryController {
  private snapshot: DiscoverySnapshot = { phase: "scanning", results: [], directories: 0 };
  private listeners = new Set<() => void>();
  private generation = 0;
  private worker?: DiscoveryWorker;
  private abort?: AbortController;
  private tasks = new Set<Promise<void>>();
  private timer?: ReturnType<typeof setTimeout>;
  private disposal: Promise<void> = Promise.resolve();
  private issues = 0;
  private started = false;
  constructor(
    readonly root: string,
    private deps: DiscoveryDependencies,
    private requestedProvider?: NativeProvider,
    private limits: DiscoveryLimits = DEFAULT_DISCOVERY_LIMITS,
    recovery?: { results: readonly RepositoryResult[]; reason: string },
    private readonly options: { autoOpenSingleResult?: boolean } = {},
  ) {
    if (recovery) {
      this.snapshot = {
        phase: "failed",
        results: recovery.results,
        directories: 0,
        reason: recovery.reason,
      };
      this.started = true;
    }
  }
  /** Subscribe to immutable snapshots used by both the terminal and lifecycle tests. */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = () => this.snapshot;
  /** Publish a new snapshot synchronously so cancellation closes admission before any await. */
  private publish(patch: Partial<DiscoverySnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }
  /** Start one generation only after the previous attempt has fully disposed. */
  start() {
    if (this.started && !["complete", "partial", "failed"].includes(this.snapshot.phase)) return;
    this.started = true;
    const generation = ++this.generation;
    this.issues = 0;
    this.publish({
      phase: "scanning",
      results: [],
      directories: 0,
      reason: undefined,
      selected: undefined,
    });
    const abort = (this.abort = new AbortController());
    let worker: DiscoveryWorker;
    try {
      worker = this.worker = this.deps.worker({
        hunkRepositoryDiscovery: true,
        root: this.root,
        directories: this.limits.directories,
      });
    } catch (error) {
      this.publish({ phase: "failed", reason: String(error) });
      return;
    }
    const active = () =>
      generation === this.generation && !abort.signal.aborted && this.snapshot.phase === "scanning";
    worker.on("message", (message) => {
      if (!active()) return;
      if (message.kind === "issue") {
        this.issues++;
        this.publish({ reason: "skipped unreadable or unverified directories" });
      } else if (message.kind === "progress") this.publish({ directories: message.directories });
      else if (message.kind === "done")
        void this.complete(message.reason, message.failed, message.directories);
      else if (message.kind === "candidate") {
        const task = (async () => {
          const providers: NativeProvider[] = [];
          for (const provider of message.providers) {
            if (!active()) return;
            try {
              if (await this.deps.validate(provider, message.canonicalPath, abort.signal))
                providers.push(provider);
              else this.issues++;
            } catch {
              if (!active()) return;
              this.issues++;
            }
          }
          if (!active()) return;
          if (
            providers.length &&
            (!this.requestedProvider || providers.includes(this.requestedProvider))
          ) {
            const result: RepositoryResult = { ...message, provider: providers[0]!, providers };
            this.publish({ results: [...this.snapshot.results, result] });
            if (this.snapshot.results.length >= this.limits.results) {
              void this.complete("result limit reached");
              return;
            }
          }
          if (active()) worker.postMessage("continue");
        })();
        this.tasks.add(task);
        void task.finally(() => this.tasks.delete(task));
      }
    });
    worker.on("error", (error) => {
      if (active()) void this.complete(error.message, true);
    });
    worker.on("exit", (code) => {
      if (active()) void this.complete(`discovery worker exited (${code})`, true);
    });
    this.timer = setTimeout(() => {
      if (active()) void this.complete("time limit reached");
    }, this.limits.milliseconds);
  }
  /** Fence admission immediately, then join native children and the child-free filesystem worker. */
  private stop(): Promise<void> {
    ++this.generation;
    if (this.timer) clearTimeout(this.timer);
    this.abort?.abort();
    const worker = this.worker;
    this.worker = undefined;
    const tasks = [...this.tasks];
    this.disposal = Promise.allSettled([this.disposal, worker?.terminate(), ...tasks]).then(
      () => undefined,
    );
    return this.disposal;
  }
  /** Publish a final inventory only after disposal; complete singleton alone commits automatically. */
  private async complete(reason?: string, failed = false, directories = this.snapshot.directories) {
    if (this.snapshot.phase !== "scanning") return;
    const incomplete =
      reason ?? (this.issues ? "skipped unreadable or unverified directories" : undefined);
    this.publish({ phase: "settling", reason: incomplete, directories });
    await this.stop();
    if (this.getSnapshot().phase !== "settling") return;
    this.publish({
      phase: failed ? "failed" : incomplete ? "partial" : "complete",
      reason: incomplete,
    });
    if (
      this.options.autoOpenSingleResult !== false &&
      !failed &&
      !incomplete &&
      this.snapshot.results.length === 1
    )
      await this.open(this.snapshot.results[0]!);
  }
  /** Capture one identity before closing scan admission; caller tears down the renderer before bootstrap. */
  async open(result: RepositoryResult) {
    if (
      !["scanning", "complete", "partial"].includes(this.snapshot.phase) ||
      !this.snapshot.results.includes(result)
    )
      return;
    this.publish({ phase: "opening", selected: result });
    await this.stop();
  }
  /** Acknowledge cancellation visibly and return only after every owned task settles. */
  async cancel() {
    if (["opening", "cancelled"].includes(this.snapshot.phase)) return;
    this.publish({ phase: "cancelling" });
    await this.stop();
    this.publish({ phase: "cancelled" });
  }
  /** Join cleanup during runner teardown, including failures before the first render. */
  async dispose() {
    await this.stop();
  }
}

/** Recheck the chosen lexical alias in an isolated worker before running read-only native validation. */
export async function revalidateRepository(
  result: RepositoryResult,
  deps: DiscoveryDependencies,
  signal: AbortSignal,
  provider?: NativeProvider,
) {
  signal.throwIfAborted();
  const worker = deps.worker({
    hunkRepositoryDiscovery: true,
    root: result.path,
    directories: 1,
    revalidate: result,
  });
  try {
    const valid = await new Promise<boolean>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      worker.on("message", (message) => {
        if (message.kind === "revalidated") {
          signal.removeEventListener("abort", abort);
          resolve(message.valid);
        }
      });
      worker.on("error", (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      });
      worker.on("exit", () => {
        signal.removeEventListener("abort", abort);
        resolve(false);
      });
    });
    signal.throwIfAborted();
    return (
      valid && (await deps.validate(provider ?? result.provider, result.canonicalPath, signal))
    );
  } finally {
    await worker.terminate();
  }
}
