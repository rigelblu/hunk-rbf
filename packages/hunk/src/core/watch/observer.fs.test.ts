import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { watch as chokidarWatch } from "chokidar";

import { createWatchController } from "./controller";
import {
  createNativeTreeWatcher,
  createWatchEventSource,
  createWatchObserver,
  type WatchObserver,
} from "./observer";
import type { WatchPlan, WatchTarget } from "./plan";
import { createChunkedTreeWatcher } from "./portableTree";

const WAIT_MS = 3_000;
const ABSENCE_MS = 250;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

/** Reject when a lifecycle or filesystem event exceeds its explicit test bound. */
async function bounded<T>(promise: Promise<T>, timeoutMs = WAIT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Create a disposable real directory for one watcher test. */
async function temporaryDirectory() {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "hunk-watch-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Build an exact-entry plan for one or more files in a shared parent directory. */
function entriesPlan(directory: string, entries: string[]): WatchPlan {
  return {
    coverage: "hybrid",
    targets: [{ kind: "directory-entries", directory, entries, sources: ["content"] }],
  };
}

/** Start an observer and expose queued events so mutations cannot race test listeners. */
async function startObserver(plan: WatchPlan, platform = process.platform) {
  let eventCount = 0;
  let pendingEvents = 0;
  const waiters: Array<() => void> = [];
  const observer = createWatchObserver(
    plan,
    {
      onEvent() {
        eventCount++;
        const waiter = waiters.shift();
        if (waiter) waiter();
        else pendingEvents++;
      },
      onError(error) {
        throw error;
      },
    },
    { platform },
  );
  cleanups.push(async () => {
    observer.close();
    await bounded(observer.closed);
  });
  await bounded(observer.ready);

  return {
    observer,
    get eventCount() {
      return eventCount;
    },
    nextEvent() {
      if (pendingEvents > 0) {
        pendingEvents--;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => waiters.push(resolve));
    },
  };
}

/** Assert that no observer event arrives during a short bounded interval. */
async function expectNoEvent(nextEvent: Promise<void>) {
  const outcome = await Promise.race([
    nextEvent.then(() => "event" as const),
    new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ABSENCE_MS)),
  ]);
  expect(outcome).toBe("timeout");
}

/** Verify an irrelevant mutation cannot refresh even when a backend emits a conservative hint. */
async function expectNoRefresh(
  plan: WatchPlan,
  getSignature: () => string,
  mutate: () => Promise<void>,
) {
  let observer!: WatchObserver;
  let checks = 0;
  let refreshes = 0;
  const controller = createWatchController({
    initialSignature: getSignature(),
    createEventSource: (callbacks) => {
      observer = createWatchObserver(plan, callbacks);
      return observer;
    },
    getSignature: () => {
      checks++;
      return getSignature();
    },
    refresh: () => {
      refreshes++;
    },
    quietDelayMs: 10,
    healthyCheckMs: 50,
  });
  cleanups.push(async () => {
    controller.close();
    await bounded(observer.closed);
  });
  await bounded(observer.ready);
  await mutate();
  await bounded(
    (async () => {
      while (checks < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    })(),
  );
  expect(refreshes).toBe(0);
}

describe("filesystem watch observer", () => {
  test("does not create an event-source factory for poll-only plans", () => {
    expect(createWatchEventSource({ coverage: "poll-only", targets: [] })).toBeUndefined();
  });

  test("observes an ordinary file write after readiness", async () => {
    const directory = await temporaryDirectory();
    const file = join(directory, "input.patch");
    await writeFile(file, "before");
    const source = await startObserver(entriesPlan(directory, [file]));

    await writeFile(file, "after");
    await bounded(source.nextEvent());
  });

  test("observes temp-file atomic replacement", async () => {
    const directory = await temporaryDirectory();
    const file = join(directory, "input.patch");
    const temporary = join(directory, ".input.patch.tmp");
    await writeFile(file, "before");
    const source = await startObserver(entriesPlan(directory, [file]));

    await writeFile(temporary, "after");
    await rename(temporary, file);
    await bounded(source.nextEvent());
  });

  test("observes deletion and recreation", async () => {
    const directory = await temporaryDirectory();
    const file = join(directory, "input.patch");
    await writeFile(file, "before");
    const source = await startObserver(entriesPlan(directory, [file]));

    await unlink(file);
    await bounded(source.nextEvent());
    await writeFile(file, "after");
    await bounded(source.nextEvent());
  });

  test("ignores sibling files for an exact-entry target", async () => {
    const directory = await temporaryDirectory();
    const target = join(directory, "target.patch");
    const sibling = join(directory, "sibling.patch");
    await writeFile(target, "target");
    await writeFile(sibling, "before");
    const plan = entriesPlan(directory, [target]);

    await expectNoRefresh(
      plan,
      () => readFileSync(target, "utf8"),
      () => writeFile(sibling, "after"),
    );
  });

  test("observes recursive worktree events", async () => {
    const directory = await temporaryDirectory();
    const nestedDirectory = join(directory, "src", "nested");
    await mkdir(nestedDirectory, { recursive: true });
    const file = join(nestedDirectory, "file.ts");
    await writeFile(file, "before");
    const source = await startObserver({
      coverage: "hybrid",
      targets: [{ kind: "directory-tree", directory, ignoredRoots: [], sources: ["worktree"] }],
    });

    await writeFile(file, "after");
    await bounded(source.nextEvent());
  });

  test("observes atomic replacement in a recursive tree", async () => {
    const directory = await temporaryDirectory();
    const nestedDirectory = join(directory, "src", "nested");
    await mkdir(nestedDirectory, { recursive: true });
    const file = join(nestedDirectory, "file.ts");
    const temporary = join(nestedDirectory, ".file.ts.tmp");
    await writeFile(file, "before");
    const source = await startObserver({
      coverage: "hybrid",
      targets: [{ kind: "directory-tree", directory, ignoredRoots: [], sources: ["worktree"] }],
    });

    await writeFile(temporary, "after");
    await rename(temporary, file);
    await bounded(source.nextEvent());
  });

  test("observes files written into a newly created directory", async () => {
    const directory = await temporaryDirectory();
    const source = await startObserver({
      coverage: "hybrid",
      targets: [{ kind: "directory-tree", directory, ignoredRoots: [], sources: ["worktree"] }],
    });
    const nestedDirectory = join(directory, "new", "nested");

    await mkdir(nestedDirectory, { recursive: true });
    await bounded(source.nextEvent());
    await new Promise((resolve) => setTimeout(resolve, 50));
    const eventsAfterCreation = source.eventCount;
    await writeFile(join(nestedDirectory, "file.ts"), "content");
    await bounded(
      (async () => {
        while (source.eventCount === eventsAfterCreation) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      })(),
    );
  });

  // Exercise inotify re-registration rather than native recursive backends.
  for (const scenario of ["initial", "runtime", "new-child", "rename"] as const) {
    test.skipIf(process.platform !== "linux")(
      `portable batches observe writes after intermediate directory recreation (${scenario})`,
      async () => {
        const parent = await temporaryDirectory();
        const directory = join(parent, "root");
        const intermediate = join(directory, "a");
        const nested = join(intermediate, "b");
        await mkdir(directory);
        if (scenario !== "runtime") {
          await mkdir(nested, { recursive: true });
          await writeFile(join(nested, "file"), "before");
        }
        const source = await startObserver({
          coverage: "hybrid",
          targets: [{ kind: "directory-tree", directory, ignoredRoots: [], sources: ["worktree"] }],
        });
        if (scenario === "runtime") {
          await mkdir(nested, { recursive: true });
          await writeFile(join(nested, "file"), "before");
          await new Promise((resolve) => setTimeout(resolve, ABSENCE_MS));
        }
        const moved = join(parent, "moved");
        if (scenario === "rename") await rename(intermediate, moved);
        else await rm(intermediate, { recursive: true });
        // Let unlinkDir retire the old inode before recreating the same pathname.
        await new Promise((resolve) => setTimeout(resolve, ABSENCE_MS));
        if (scenario === "rename") await rename(moved, intermediate);
        else await mkdir(nested, { recursive: true });
        const destination = scenario === "new-child" ? join(intermediate, "c") : nested;
        await mkdir(destination, { recursive: true });
        // Discard earlier hints: both the subtree and intermediate inode must recover.
        for (const file of [join(destination, "new-file"), join(intermediate, "direct-file")]) {
          await new Promise((resolve) => setTimeout(resolve, ABSENCE_MS));
          const beforeWrite = source.eventCount;
          await writeFile(file, "after");
          await bounded(
            (async () => {
              while (source.eventCount === beforeWrite)
                await new Promise((resolve) => setTimeout(resolve, 5));
            })(),
          );
        }
      },
    );
  }

  test("does not refresh for excluded worktree metadata churn", async () => {
    const directory = await temporaryDirectory();
    const metadataDirectory = join(directory, ".git");
    await mkdir(metadataDirectory);
    const metadata = join(metadataDirectory, "index");
    const worktreeFile = join(directory, "file.ts");
    await writeFile(metadata, "before");
    await writeFile(worktreeFile, "before");
    const plan: WatchPlan = {
      coverage: "hybrid",
      targets: [
        {
          kind: "directory-tree",
          directory,
          ignoredRoots: [metadataDirectory],
          sources: ["worktree"],
        },
      ],
    };

    // Windows may report only the basename from a recursive callback. That ambiguous hint is
    // intentionally conservative, so assert the user-visible signature/refresh policy instead.
    await expectNoRefresh(
      plan,
      () => readFileSync(worktreeFile, "utf8"),
      () => writeFile(metadata, "after"),
    );
  });

  // Creating directory symlinks requires privileges not guaranteed on Windows CI.
  test.skipIf(process.platform === "win32")(
    "portable batches prune ignored and symlinked trees",
    async () => {
      const parent = await temporaryDirectory();
      const directory = join(parent, "worktree");
      const ignored = join(directory, "node_modules");
      const external = join(parent, "external");
      await mkdir(ignored, { recursive: true });
      await mkdir(external);
      await writeFile(join(ignored, "dependency.ts"), "before");
      await writeFile(join(external, "external.ts"), "before");
      await symlink(external, join(directory, "linked"), "dir");
      const source = await startObserver(
        {
          coverage: "hybrid",
          targets: [
            { kind: "directory-tree", directory, ignoredRoots: [ignored], sources: ["worktree"] },
          ],
        },
        "linux",
      );
      const initialEvents = source.eventCount;
      await writeFile(join(ignored, "dependency.ts"), "after");
      await writeFile(join(external, "external.ts"), "after");
      await new Promise((resolve) => setTimeout(resolve, ABSENCE_MS));
      expect(source.eventCount).toBe(initialEvents);
      await mkdir(join(directory, "new", "nested"), { recursive: true });
      await bounded(source.nextEvent());
      await new Promise((resolve) => setTimeout(resolve, 50));
      const afterCreation = source.eventCount;
      await writeFile(join(directory, "new", "nested", "file.ts"), "after");
      await bounded(
        (async () => {
          while (source.eventCount === afterCreation)
            await new Promise((resolve) => setTimeout(resolve, 5));
        })(),
      );
    },
  );

  test.skipIf(process.platform === "win32")(
    "a portable symlink root does not traverse its referent",
    async () => {
      const parent = await temporaryDirectory();
      const external = join(parent, "external");
      const directory = join(parent, "linked");
      await mkdir(join(external, "nested"), { recursive: true });
      const file = join(external, "nested", "file.ts");
      await writeFile(file, "before");
      await symlink(external, directory, "dir");
      // Let macOS deliver the symlink creation before the exact parent watch starts.
      if (process.platform === "darwin")
        await new Promise((resolve) => setTimeout(resolve, ABSENCE_MS));
      const admitted: string[] = [];
      const source = createChunkedTreeWatcher(
        directory,
        () => false,
        () => {},
        {
          watch(paths, options) {
            admitted.push(...(typeof paths === "string" ? [paths] : paths));
            return chokidarWatch(paths, options);
          },
        },
      );
      cleanups.push(() => bounded(source.close()));
      await bounded(new Promise<void>((resolveReady) => source.whenReady(resolveReady)));
      await writeFile(file, "after");
      await new Promise((resolve) => setTimeout(resolve, ABSENCE_MS));
      // A symlink-root watcher can emit conservative hints from its parent. Assert the
      // traversal boundary, not absence of hints from that public Chokidar fallback.
      expect(admitted).toEqual([directory]);
    },
  );

  test("portable observation recovers a missing root without recursively watching its parent", async () => {
    const parent = await temporaryDirectory();
    const directory = join(parent, "missing");
    const nested = join(directory, "nested");
    const admitted: string[] = [];
    let onNestedReady = () => {};
    let onFileEvent = () => {};
    const errors: unknown[] = [];
    let events = 0;
    const observer = createWatchObserver(
      {
        coverage: "hybrid",
        targets: [{ kind: "directory-tree", directory, ignoredRoots: [], sources: ["worktree"] }],
      },
      {
        onEvent() {
          events++;
        },
        onError(error) {
          errors.push(error);
        },
      },
      {
        platform: "linux",
        treeBackends: {
          native: createNativeTreeWatcher,
          portable(target, onEvent) {
            return createChunkedTreeWatcher(target.directory, () => false, onEvent, {
              watch(paths, options) {
                const batch = typeof paths === "string" ? [paths] : paths;
                admitted.push(...batch);
                const watcher = chokidarWatch(paths, options);
                watcher.on("all", (event, path) => {
                  if ((event === "add" || event === "change") && path === join(nested, "file.ts")) {
                    onFileEvent();
                  }
                });
                if (batch.includes(nested)) watcher.once("ready", () => onNestedReady());
                return watcher;
              },
              // Exceed the old fixed sleep to exercise registration under CI load.
              schedule(callback) {
                const timer = setTimeout(callback, 150);
                return () => clearTimeout(timer);
              },
            });
          },
        },
      },
    );
    cleanups.push(async () => {
      observer.close();
      await bounded(observer.closed);
    });
    await bounded(observer.ready);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "ENOENT" });
    for (let index = 0; index < 2; index++) {
      const nestedReady = new Promise<void>((resolve) => {
        onNestedReady = resolve;
      });
      await mkdir(nested, { recursive: true });
      await bounded(nestedReady);
      const beforeWrite = events;
      const fileObserved = new Promise<void>((resolve) => {
        onFileEvent = resolve;
      });
      await writeFile(join(nested, "file.ts"), "content");
      // Registration also emits reconciliation hints; only a file event proves coverage.
      await bounded(fileObserved);
      expect(events).toBeGreaterThan(beforeWrite);
      await rm(directory, { recursive: true });
      // Let the parent scan settle before reusing the pathname, as in subtree recovery tests.
      await new Promise((resolve) => setTimeout(resolve, ABSENCE_MS));
    }
    expect(admitted.length).toBeGreaterThan(0);
    expect(
      admitted.every((path) => path === directory || path.startsWith(`${directory}${sep}`)),
    ).toBe(true);
  });

  // Before Hunk lists the root's folders, it still finds them, but nobody watches the root itself.
  // Later, the folder it belongs in must be watched first, and that comes after "ready".
  for (const moment of ["before it is listed", "before its parent is watched"] as const)
    test(`watches a missing root that appears ${moment}`, async () => {
      const directory = join(await temporaryDirectory(), "missing");
      const make = () => mkdirSync(join(directory, "nested"), { recursive: true });
      let events = 0;
      const source = createChunkedTreeWatcher(
        directory,
        () => false,
        () => {
          events += 1;
        },
        {
          watch(paths, options) {
            const watcher = chokidarWatch(paths, options);
            if (existsSync(directory)) return watcher;
            if (moment === "before it is listed") watcher.prependOnceListener("ready", make);
            else {
              const add = watcher.add.bind(watcher);
              // Chokidar adds the parent itself. Hold it back until the root is there.
              watcher.add = (...parent) => {
                setTimeout(() => add(...parent), 50);
                return watcher;
              };
            }
            return watcher;
          },
        },
      );
      // The listing failed: the root was missing until now.
      source.onError(make);
      cleanups.push(() => bounded(source.close()));
      await bounded(new Promise<void>((resolveReady) => source.whenReady(resolveReady)));
      /** Wait until no event came for a while, so that the next one is the next write's. */
      const quiet = async () => {
        for (let last = -1; last !== events; ) {
          last = events;
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
      };
      for (const file of [join(directory, "file.ts"), join(directory, "nested", "file.ts")]) {
        await quiet();
        const before = events;
        await writeFile(file, "content");
        await bounded(
          (async () => {
            while (events === before) await new Promise((resolve) => setTimeout(resolve, 5));
          })(),
        );
      }
    });

  test("watches a missing root whose parent is missing too, when both appear soon after", async () => {
    const parent = join(await temporaryDirectory(), "missing");
    let events = 0;
    const source = createChunkedTreeWatcher(
      join(parent, "root"),
      () => false,
      () => {
        events += 1;
      },
    );
    source.onError(() => undefined);
    cleanups.push(() => bounded(source.close()));
    await bounded(new Promise<void>((resolveReady) => source.whenReady(resolveReady)));
    mkdirSync(join(parent, "root"), { recursive: true });
    // Nothing can tell Hunk about them, so it looks once more, after two seconds.
    await bounded(
      (async () => {
        while (!events) await new Promise((resolve) => setTimeout(resolve, 20));
      })(),
    );
    await new Promise((resolve) => setTimeout(resolve, ABSENCE_MS));
    const before = events;
    await writeFile(join(parent, "root", "file.ts"), "content");
    await bounded(
      (async () => {
        while (events === before) await new Promise((resolve) => setTimeout(resolve, 5));
      })(),
    );
  });

  for (const kind of ["directory-tree", "directory-entries"] as const)
    test(`a process can end at once after closing a ${kind} watch that is still scanning`, async () => {
      const directory = await temporaryDirectory();
      const target: WatchTarget =
        kind === "directory-tree"
          ? { kind, directory, ignoredRoots: [], sources: ["worktree"] }
          : { kind, directory, entries: ["input.patch"], sources: ["content"] };
      const script = `
        import { FSWatcher } from "chokidar";
        import { createWatchObserver } from "./observer.ts";
        const scanning = Promise.withResolvers();
        const throttle = FSWatcher.prototype._throttle;
        FSWatcher.prototype._throttle = function (type, ...rest) {
          const limit = throttle.call(this, type, ...rest);
          if (type === "readdir") scanning.resolve();
          return limit;
        };
        const observer = createWatchObserver(
          { coverage: "hybrid", targets: [${JSON.stringify(target)}] },
          { onEvent() {}, onError(error) { throw error; } },
          { platform: "linux" },
        );
        await scanning.promise;
        observer.close();
        await observer.closed;
        const closed = performance.now();
        process.on("exit", () => console.log(performance.now() - closed));
      `;
      const child = Bun.spawn([process.execPath, "-e", script], {
        cwd: import.meta.dir,
        stdout: "pipe",
        stderr: "inherit",
      });
      cleanups.push(async () => {
        child.kill("SIGKILL");
        await child.exited;
      });
      expect(await bounded(child.exited, 20_000)).toBe(0);
      // Without a number the child never reached its end, and an empty output must not pass as 0 ms.
      const waited = Number.parseFloat(await new Response(child.stdout).text());
      expect(waited).toBeGreaterThanOrEqual(0);
      expect(waited).toBeLessThan(500);
    });

  test("close releases handles and suppresses later events", async () => {
    const directory = await temporaryDirectory();
    const file = join(directory, "input.patch");
    await writeFile(file, "before");
    const source = await startObserver(entriesPlan(directory, [file]));

    source.observer.close();
    await bounded(source.observer.closed);
    await writeFile(file, "after");
    await expectNoEvent(source.nextEvent());
  });

  test.skipIf(process.platform !== "darwin")(
    "observes nested writes in a directory-tree overlapping a directory-entries parent",
    async () => {
      const repo = await temporaryDirectory();
      const env = {
        ...process.env,
        HOME: repo,
        GIT_CONFIG_GLOBAL: join(repo, ".absent-gitconfig"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Watch Tester",
        GIT_AUTHOR_EMAIL: "watch@example.com",
        GIT_COMMITTER_NAME: "Watch Tester",
        GIT_COMMITTER_EMAIL: "watch@example.com",
      };
      const init = Bun.spawnSync(["git", "init", "-q"], {
        cwd: repo,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env,
      });
      expect(init.exitCode).toBe(0);

      const gitDir = join(repo, ".git");
      const refsDir = join(gitDir, "refs");
      const source = await startObserver({
        coverage: "hybrid",
        targets: [
          {
            kind: "directory-entries",
            directory: gitDir,
            entries: [join(gitDir, "HEAD"), join(gitDir, "packed-refs"), join(gitDir, "shallow")],
            sources: ["vcs-metadata"],
          },
          {
            kind: "directory-tree",
            directory: refsDir,
            ignoredRoots: [],
            sources: ["vcs-metadata"],
          },
        ],
      });

      await new Promise((resolve) => setTimeout(resolve, 100));
      const beforeCommit = source.eventCount;
      const commit = Bun.spawnSync(["git", "commit", "--allow-empty", "-qm", "first"], {
        cwd: repo,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env,
      });
      expect(commit.exitCode).toBe(0);
      await bounded(
        (async () => {
          while (source.eventCount === beforeCommit) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        })(),
        1_500,
      );
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "observes a directory-entries target whose directory is missing at startup",
    async () => {
      const root = await temporaryDirectory();
      const missing = join(root, "nested", "dir");
      const target = join(missing, "HEAD");
      const sibling = join(missing, "index");
      const source = await startObserver(entriesPlan(missing, [target]));

      await mkdir(missing, { recursive: true });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const afterCreate = source.eventCount;
      await writeFile(sibling, "ignored");
      await new Promise((resolve) => setTimeout(resolve, ABSENCE_MS));
      expect(source.eventCount).toBe(afterCreate);

      const beforeWrite = source.eventCount;
      await writeFile(target, "ref: refs/heads/main\n");
      await bounded(
        (async () => {
          while (source.eventCount === beforeWrite) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        })(),
      );

      await new Promise((resolve) => setTimeout(resolve, 50));
      const beforeRename = source.eventCount;
      const temporary = join(missing, "HEAD.lock");
      await writeFile(temporary, "ref: refs/heads/feature\n");
      await rename(temporary, target);
      await bounded(
        (async () => {
          while (source.eventCount === beforeRename) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        })(),
      );
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "observes a directory-entries target after its directory is removed or renamed and recreated",
    async () => {
      const root = await temporaryDirectory();
      const directory = join(root, "watched");
      const target = join(directory, "HEAD");
      await mkdir(directory);
      await writeFile(target, "before");
      const source = await startObserver(entriesPlan(directory, [target]));

      await rm(directory, { recursive: true, force: true });
      await new Promise((resolve) => setTimeout(resolve, 150));
      await mkdir(directory);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const beforeRecreateWrite = source.eventCount;
      await writeFile(target, "after-rm");
      await bounded(
        (async () => {
          while (source.eventCount === beforeRecreateWrite) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        })(),
      );

      await rename(directory, join(root, "watched-old"));
      await new Promise((resolve) => setTimeout(resolve, 150));
      await mkdir(directory);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const beforeRenameWrite = source.eventCount;
      await writeFile(target, "after-rename");
      await bounded(
        (async () => {
          while (source.eventCount === beforeRenameWrite) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        })(),
      );
    },
  );
});
