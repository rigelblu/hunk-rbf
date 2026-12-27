/**
 * Observe review inputs and forward event hints, startup progress, and final readiness.
 * Native recursive paths remain platform-owned. Portable trees use separate depth-zero
 * Chokidar batches for public ready boundaries; one wide directory's scan remains indivisible.
 */
import { existsSync, lstatSync, watch as nativeFsWatch } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { watch as chokidarWatch, type ChokidarOptions, type FSWatcher } from "chokidar";

import { closeWatcher } from "./closeWatcher";
import type { WatchEventSource, WatchEventSourceCallbacks } from "./controller";
import type {
  DirectoryEntriesWatchTarget,
  DirectoryTreeWatchTarget,
  WatchPlan,
  WatchTarget,
} from "./plan";
import { createChunkedTreeWatcher } from "./portableTree";

export interface WatchObserver extends WatchEventSource {
  ready: Promise<void>;
  closed: Promise<void>;
}

export interface WatchRegistration {
  close(): void | Promise<void>;
  onError(callback: (error: unknown) => void): void;
  whenReady(callback: () => void): void;
  onProgress?(callback: () => void): void;
}

export type WatchTreeBackend = (
  target: DirectoryTreeWatchTarget,
  onEvent: () => void,
) => WatchRegistration;

export type WatchEntriesBackend = (
  target: DirectoryEntriesWatchTarget,
  onEvent: () => void,
) => WatchRegistration;

export interface NativeRecursiveWatchHandle {
  close(): void;
  onError(callback: (error: unknown) => void): void;
}

export type NativeRecursiveWatchFactory = (
  directory: string,
  onChange: (filename: string | Buffer | null) => void,
) => NativeRecursiveWatchHandle;

export interface WatchObserverOptions {
  platform?: NodeJS.Platform;
  treeBackends?: {
    native: WatchTreeBackend;
    portable: WatchTreeBackend;
  };
  entriesBackends?: {
    native: WatchEntriesBackend;
    portable: WatchEntriesBackend;
  };
}

const WATCH_OPTIONS = {
  ignoreInitial: true,
  persistent: true,
  followSymlinks: false,
  usePolling: false,
  awaitWriteFinish: false,
} as const;

/** Normalize an absolute runtime path for exact event and ignored-root comparisons. */
function normalizedPath(path: string) {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

/** Match immutable ignored roots without repeatedly walking shared ancestors during a scan. */
function createIgnoredRootMatcher(ignoredRoots: string[]) {
  const roots = new Set(ignoredRoots.map(normalizedPath));
  const decisions = new Map<string, boolean>();
  return (path: string) => {
    let current = normalizedPath(path);
    const ancestors: string[] = [];
    let ignored = false;
    for (;;) {
      if (roots.has(current)) {
        ignored = true;
        break;
      }
      const cached = decisions.get(current);
      if (cached !== undefined) {
        ignored = cached;
        break;
      }
      ancestors.push(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    // Root membership cannot change within a plan. Bound memoization so runtime file churn
    // cannot retain every path ever observed; clearing it changes cost, never pruning policy.
    if (decisions.size + ancestors.length > 8_192) decisions.clear();
    for (const ancestor of ancestors) decisions.set(ancestor, ignored);
    return ignored;
  };
}

/** Adapt one Chokidar handle to the observer's backend-neutral lifecycle. */
function chokidarRegistration(watcher: FSWatcher): WatchRegistration {
  return {
    close: () => closeWatcher(watcher),
    onError: (callback) => watcher.on("error", callback),
    whenReady: (callback) => watcher.once("ready", callback),
  };
}

/** Construct one Bun/Node native recursive handle behind a small test seam. */
const defaultNativeRecursiveWatch: NativeRecursiveWatchFactory = (directory, onChange) => {
  const watcher = nativeFsWatch(directory, { recursive: true }, (_event, filename) => {
    onChange(filename);
  });
  return {
    close: () => watcher.close(),
    onError: (callback) => watcher.on("error", callback),
  };
};

/** Return whether a native callback supplied enough path context for ignored-root filtering. */
function isTrustworthyNativeFilename(filename: string) {
  return filename.length > 0 && (isAbsolute(filename) || /[\\/]/.test(filename));
}

/** Observe one tree with Bun's bounded native recursion and in-process ignore filtering. */
export function createNativeTreeWatcher(
  target: DirectoryTreeWatchTarget,
  onEvent: () => void,
  watchNative: NativeRecursiveWatchFactory = defaultNativeRecursiveWatch,
): WatchRegistration {
  const isIgnored = createIgnoredRootMatcher(target.ignoredRoots);
  const watcher = watchNative(target.directory, (rawFilename) => {
    const filename = Buffer.isBuffer(rawFilename) ? rawFilename.toString() : rawFilename;
    if (!filename || !isTrustworthyNativeFilename(filename)) {
      onEvent();
      return;
    }

    if (!isIgnored(resolve(target.directory, filename))) onEvent();
  });

  return {
    close: () => watcher.close(),
    onError: (callback) => watcher.onError(callback),
    // Native registration has no scan-ready event; construction itself establishes the watch.
    whenReady: (callback) => queueMicrotask(callback),
  };
}

/** Observe one tree with Git-pruned Chokidar recursion on portable platforms. */
function createPortableTreeWatcher(
  target: DirectoryTreeWatchTarget,
  onEvent: () => void,
): WatchRegistration {
  const isIgnored = createIgnoredRootMatcher(target.ignoredRoots);
  return createChunkedTreeWatcher(target.directory, isIgnored, onEvent);
}

const DEFAULT_TREE_BACKENDS = {
  native: createNativeTreeWatcher,
  portable: createPortableTreeWatcher,
} satisfies WatchObserverOptions["treeBackends"];

/** Construct one non-recursive native directory watcher behind a small test seam. */
const defaultNativeEntriesWatch: NativeRecursiveWatchFactory = (directory, onChange) => {
  const watcher = nativeFsWatch(directory, { recursive: false }, (_event, filename) => {
    onChange(filename);
  });
  return {
    close: () => watcher.close(),
    onError: (callback) => watcher.on("error", callback),
  };
};

const DEFAULT_ANCESTOR_CHECK_INTERVAL_MS = 50;
const DEFAULT_STARTUP_RECHECK_DELAYS_MS = [50, 150, 350] as const;

export interface NativeDirectoryEntriesRuntime {
  pathExists?: (path: string) => boolean;
  readEntrySignature?: (path: string) => string;
  ancestorCheckIntervalMs?: number;
  startupRecheckDelaysMs?: readonly number[];
}

/** Return whether a filesystem error reports a missing path. */
function isNotFoundError(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/** Fingerprint one target entry by inode, size, and nanosecond timestamps for startup re-checks. */
function defaultEntrySignature(path: string): string {
  try {
    const stat = lstatSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    if (isNotFoundError(error)) return "missing";
    return "error";
  }
}

/**
 * Observe exact entries in one directory with non-recursive native `fs.watch`.
 * Avoids Chokidar overlapping a native recursive tree watch on macOS. When the target
 * directory is absent at startup, watches the nearest existing ancestor (with a light
 * fallback re-check until macOS FSEvents settles) and promotes once it appears. Also runs
 * a short bounded stat re-check after attaching to catch writes during FSEvents startup.
 */
export function createNativeDirectoryEntriesWatcher(
  target: DirectoryEntriesWatchTarget,
  onEvent: () => void,
  watchNative: NativeRecursiveWatchFactory = defaultNativeEntriesWatch,
  runtime: NativeDirectoryEntriesRuntime = {},
): WatchRegistration {
  const pathExists = runtime.pathExists ?? existsSync;
  const readEntrySignature = runtime.readEntrySignature ?? defaultEntrySignature;
  const ancestorCheckIntervalMs =
    runtime.ancestorCheckIntervalMs ?? DEFAULT_ANCESTOR_CHECK_INTERVAL_MS;
  const startupRecheckDelaysMs =
    runtime.startupRecheckDelaysMs ?? DEFAULT_STARTUP_RECHECK_DELAYS_MS;
  const directory = resolve(target.directory);
  const entryPaths = target.entries.map((entry) => resolve(directory, entry));
  const entries = new Set(entryPaths.map(normalizedPath));
  const errorCallbacks: Array<(error: unknown) => void> = [];
  let activeWatcher: NativeRecursiveWatchHandle | undefined;
  let watchedDirectory: string | undefined;
  let ancestorTimer: ReturnType<typeof setInterval> | undefined;
  let startupTimers: Array<ReturnType<typeof setTimeout>> = [];
  let entryBaseline: string[] | undefined;
  let closed = false;

  const forwardError = (error: unknown) => {
    if (closed) return;
    for (const callback of errorCallbacks) callback(error);
  };

  const clearAncestorTimer = () => {
    if (ancestorTimer !== undefined) {
      clearInterval(ancestorTimer);
      ancestorTimer = undefined;
    }
  };

  const clearStartupTimers = () => {
    for (const timer of startupTimers) clearTimeout(timer);
    startupTimers = [];
  };

  const snapshotEntries = () => entryPaths.map((entry) => readEntrySignature(entry));

  /** Schedule bounded stat re-checks to catch writes that raced macOS FSEvents startup. */
  const scheduleStartupRechecks = () => {
    clearStartupTimers();
    if (entryPaths.length === 0) return;
    for (const delayMs of startupRecheckDelaysMs) {
      const timer = setTimeout(() => {
        if (closed || !entryBaseline) return;
        const current = snapshotEntries();
        if (current.some((signature, index) => signature !== entryBaseline![index])) {
          entryBaseline = current;
          onEvent();
        }
      }, delayMs);
      timer.unref?.();
      startupTimers.push(timer);
    }
  };

  /** Poll lightly while waiting on an ancestor so a mkdir racing FSEvents startup still promotes. */
  const ensureAncestorTimer = () => {
    if (ancestorTimer !== undefined || closed) return;
    ancestorTimer = setInterval(() => {
      if (closed || !watchedDirectory || watchedDirectory === directory) {
        clearAncestorTimer();
        return;
      }
      if (!pathExists(nextMissingChild(watchedDirectory))) return;
      try {
        attach(true);
      } catch (error) {
        forwardError(error);
      }
    }, ancestorCheckIntervalMs);
    ancestorTimer.unref?.();
  };

  /** Return the immediate child of `ancestor` on the path to `directory`. */
  const nextMissingChild = (ancestor: string) => {
    let current = directory;
    for (;;) {
      const parent = dirname(current);
      if (parent === ancestor || parent === current) return current;
      current = parent;
    }
  };

  /** Attach to `directory`, or walk up to the deepest existing ancestor when missing. */
  const attach = (wasWaitingForDirectory: boolean) => {
    for (;;) {
      if (closed) return;
      let candidate = directory;
      let nextWatcher: NativeRecursiveWatchHandle | undefined;
      let preAttachBaseline: string[] | undefined;

      for (;;) {
        if (candidate === watchedDirectory) return;
        const watchingTarget = candidate === directory;
        const expectedChild = watchingTarget
          ? undefined
          : normalizedPath(nextMissingChild(candidate));
        const candidateDirectory = candidate;
        if (watchingTarget) preAttachBaseline = snapshotEntries();
        try {
          nextWatcher = watchNative(candidateDirectory, (rawFilename) => {
            if (closed) return;
            const filename = Buffer.isBuffer(rawFilename) ? rawFilename.toString() : rawFilename;
            if (watchingTarget) {
              if (!filename || entries.has(normalizedPath(resolve(directory, filename)))) {
                entryBaseline = snapshotEntries();
                onEvent();
              }
              return;
            }
            if (
              !filename ||
              normalizedPath(resolve(candidateDirectory, filename)) === expectedChild
            ) {
              try {
                attach(true);
              } catch (error) {
                forwardError(error);
              }
            }
          });
          break;
        } catch (error) {
          const parent = dirname(candidate);
          if (!isNotFoundError(error) || parent === candidate) throw error;
          candidate = parent;
        }
      }

      const previousWatcher = activeWatcher;
      activeWatcher = nextWatcher;
      watchedDirectory = candidate;
      nextWatcher.onError(forwardError);
      previousWatcher?.close();

      if (candidate === directory) {
        clearAncestorTimer();
        entryBaseline = preAttachBaseline;
        scheduleStartupRechecks();
        // An entry may have been written between directory creation and watcher promotion.
        if (wasWaitingForDirectory && entryPaths.some((entry) => pathExists(entry))) {
          entryBaseline = snapshotEntries();
          onEvent();
        }
        return;
      }

      // If the next segment appeared while switching handles, advance immediately instead of
      // waiting for an event that already fired before this ancestor handle attached.
      if (!pathExists(nextMissingChild(candidate))) {
        ensureAncestorTimer();
        return;
      }
    }
  };

  attach(false);

  return {
    close() {
      if (closed) return;
      closed = true;
      clearAncestorTimer();
      clearStartupTimers();
      const watcher = activeWatcher;
      activeWatcher = undefined;
      watcher?.close();
    },
    onError(callback) {
      errorCallbacks.push(callback);
    },
    // Native registration has no scan-ready event; construction itself establishes the watch.
    whenReady(callback) {
      queueMicrotask(callback);
    },
  };
}

/** Create a depth-zero Chokidar watcher for one exact parent-directory target. */
function createChokidarDirectoryEntriesWatcher(
  target: DirectoryEntriesWatchTarget,
  onEvent: () => void,
) {
  const entries = new Set(target.entries.map(normalizedPath));
  const options: ChokidarOptions = { ...WATCH_OPTIONS, depth: 0 };
  const watcher = chokidarWatch(target.directory, options);
  watcher.on("all", (_event, path) => {
    if (entries.has(normalizedPath(path))) onEvent();
  });
  return chokidarRegistration(watcher);
}

const DEFAULT_ENTRIES_BACKENDS = {
  native: createNativeDirectoryEntriesWatcher,
  portable: createChokidarDirectoryEntriesWatcher,
} satisfies WatchObserverOptions["entriesBackends"];

/** Select and construct the watcher for one neutral target. */
function watchTarget(
  target: WatchTarget,
  onEvent: () => void,
  platform: NodeJS.Platform,
  treeBackends: NonNullable<WatchObserverOptions["treeBackends"]>,
  entriesBackends: NonNullable<WatchObserverOptions["entriesBackends"]>,
) {
  if (target.kind === "directory-entries") {
    return platform === "darwin"
      ? entriesBackends.native(target, onEvent)
      : entriesBackends.portable(target, onEvent);
  }

  return platform === "darwin" || platform === "win32"
    ? treeBackends.native(target, onEvent)
    : treeBackends.portable(target, onEvent);
}

/** Close every constructed watcher, including handles whose close method throws. */
function closeRegistrations(registrations: WatchRegistration[]) {
  return Promise.all(
    registrations.map((registration) => Promise.resolve().then(() => registration.close())),
  );
}

/** Observe a hybrid watch plan and expose bounded lifecycle promises for callers. */
export function createWatchObserver(
  plan: WatchPlan,
  callbacks: WatchEventSourceCallbacks,
  options: WatchObserverOptions = {},
): WatchObserver {
  let isClosed = false;
  const registrations: WatchRegistration[] = [];
  let resolveReady!: () => void;
  let resolveClosed!: () => void;
  const ready = new Promise<void>((resolvePromise) => {
    resolveReady = resolvePromise;
  });
  const closed = new Promise<void>((resolvePromise) => {
    resolveClosed = resolvePromise;
  });
  let remainingReady = plan.targets.length;
  const platform = options.platform ?? process.platform;
  const treeBackends = options.treeBackends ?? DEFAULT_TREE_BACKENDS;
  const entriesBackends = options.entriesBackends ?? DEFAULT_ENTRIES_BACKENDS;

  const onEvent = () => {
    if (!isClosed) callbacks.onEvent();
  };
  const markReady = () => {
    if (isClosed) return;
    remainingReady--;
    callbacks.onProgress?.();
    if (remainingReady === 0) {
      resolveReady();
      callbacks.onReady?.();
    }
  };

  try {
    for (const target of plan.targets) {
      const registration = watchTarget(target, onEvent, platform, treeBackends, entriesBackends);
      registrations.push(registration);
      registration.onError((error) => {
        if (!isClosed) callbacks.onError(error);
      });
      registration.onProgress?.(() => {
        if (!isClosed) callbacks.onProgress?.();
      });
      registration.whenReady(markReady);
    }
  } catch (error) {
    isClosed = true;
    resolveReady();
    void closeRegistrations(registrations).then(resolveClosed, resolveClosed);
    throw error;
  }

  if (remainingReady === 0) {
    queueMicrotask(() => {
      if (isClosed) return;
      resolveReady();
      callbacks.onReady?.();
    });
  }

  return {
    ready,
    closed,
    /** Mark closed immediately, then release every watcher handle exactly once. */
    close() {
      if (isClosed) return;
      isClosed = true;
      resolveReady();
      void closeRegistrations(registrations).then(resolveClosed, resolveClosed);
    },
  };
}

/** Adapt a hybrid plan to the controller's injected event-source factory. */
export function createWatchEventSource(plan: WatchPlan) {
  if (plan.coverage === "poll-only") return undefined;
  return (callbacks: WatchEventSourceCallbacks) => createWatchObserver(plan, callbacks);
}
