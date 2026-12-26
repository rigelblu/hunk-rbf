import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RepositoryDiscoveryController,
  createDiscoveryDependencies,
  revalidateRepository,
  type DiscoveryDependencies,
  type DiscoveryWorker,
} from "./controller";
import type { DiscoveryWorkerMessage } from "./types";

/** Wait for an observable lifecycle condition, failing rather than hanging the test process. */
async function waitForTest(predicate: () => boolean) {
  const until = Date.now() + 4000;
  while (!predicate()) {
    if (Date.now() > until) throw new Error("Lifecycle condition timed out");
    await Bun.sleep(5);
  }
}
/** Expose worker messages and delayed disposal without introducing real subprocesses. */
class TestWorker extends EventEmitter {
  terminated = 0;
  posted: unknown[] = [];
  disposal: Promise<number> = Promise.resolve(0);
  postMessage(message: unknown) {
    this.posted.push(message);
  }
  terminate() {
    this.terminated++;
    return this.disposal;
  }
  message(message: DiscoveryWorkerMessage) {
    this.emit("message", message);
  }
}
/** Construct one native candidate with the same canonical identity as a worker result. */
function createTestCandidate(providers: ("git" | "jj")[] = ["git"]) {
  return {
    kind: "candidate" as const,
    path: join(tmpdir(), "repo"),
    canonicalPath: join(tmpdir(), "repo"),
    label: "repo",
    providers,
  };
}
/** Bind a controlled worker and validator to the real controller. */
function createTestController(
  worker = new TestWorker(),
  validate: DiscoveryDependencies["validate"] = async () => true,
  provider?: "git" | "jj",
  milliseconds = 4000,
) {
  return {
    worker,
    controller: new RepositoryDiscoveryController(
      tmpdir(),
      { worker: () => worker as DiscoveryWorker, validate },
      provider,
      { directories: 20, results: 10, milliseconds },
    ),
  };
}

describe("repository discovery ownership", () => {
  test("only a complete total singleton automatically opens", async () => {
    const { worker, controller } = createTestController();
    controller.start();
    worker.message(createTestCandidate());
    await waitForTest(() => worker.posted.length === 1);
    expect(controller.getSnapshot().phase).toBe("scanning");
    worker.message({ kind: "done" });
    await waitForTest(() => controller.getSnapshot().phase === "opening");
    expect(controller.getSnapshot().selected?.label).toBe("repo");
    await controller.dispose();
  });
  test("partial singleton waits for explicit selection and preserves its reason", async () => {
    const { worker, controller } = createTestController();
    controller.start();
    worker.message(createTestCandidate());
    await waitForTest(() => worker.posted.length === 1);
    worker.message({ kind: "issue", reason: "permission denied" });
    worker.message({ kind: "done" });
    await waitForTest(() => controller.getSnapshot().phase === "partial");
    expect(controller.getSnapshot().selected).toBeUndefined();
    await controller.open(controller.getSnapshot().results[0]!);
    expect(controller.getSnapshot().phase).toBe("opening");
    await controller.dispose();
  });
  test("a late native result cannot enter a cancelled generation; cancellation awaits disposal", async () => {
    let settle!: (valid: boolean) => void;
    let signal: AbortSignal | undefined;
    const { worker, controller } = createTestController(
      new TestWorker(),
      async (_, __, current) => {
        signal = current;
        return await new Promise((done) => {
          settle = done;
        });
      },
    );
    controller.start();
    worker.message(createTestCandidate());
    const cancelled = controller.cancel();
    expect(signal?.aborted).toBe(true);
    expect(controller.getSnapshot().phase).toBe("cancelling");
    worker.message({ kind: "done" });
    settle(true);
    await cancelled;
    expect(controller.getSnapshot().phase).toBe("cancelled");
    expect(controller.getSnapshot().results).toHaveLength(0);
    expect(worker.posted).toHaveLength(0);
    await controller.dispose();
  });
  test("a bound stops admission but does not promise disposal has finished", async () => {
    const worker = new TestWorker();
    let joined!: (code: number) => void;
    worker.disposal = new Promise((done) => {
      joined = done;
    });
    const { controller } = createTestController(worker, undefined, undefined, 20);
    controller.start();
    await waitForTest(() => controller.getSnapshot().phase === "settling");
    expect(controller.getSnapshot().reason).toBe("time limit reached");
    controller.start();
    expect(controller.getSnapshot().phase).toBe("settling");
    const cancel = controller.cancel();
    expect(controller.getSnapshot().phase).toBe("cancelling");
    joined(0);
    await cancel;
    expect(controller.getSnapshot().phase).toBe("cancelled");
  });
  test("explicit Git admits a colocated root with JJ as its detected label", async () => {
    const { worker, controller } = createTestController(undefined, undefined, "git");
    controller.start();
    worker.message(createTestCandidate(["jj", "git"]));
    await waitForTest(() => worker.posted.length === 1);
    expect(controller.getSnapshot().results[0]?.provider).toBe("jj");
    await controller.cancel();
  });
  test("invalid observed metadata makes the inventory incomplete", async () => {
    const { worker, controller } = createTestController(undefined, async () => false);
    controller.start();
    worker.message(createTestCandidate());
    await waitForTest(() => worker.posted.length === 1);
    worker.message({ kind: "done" });
    await waitForTest(() => controller.getSnapshot().phase === "partial");
    expect(controller.getSnapshot().results).toHaveLength(0);
    await controller.dispose();
  });
});

/** Run a native command only in a fresh, disposable fixture. */
function runTestCommand(cwd: string, command: string[]) {
  const result = Bun.spawnSync(command, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}
const gitTest = Bun.which("git") ? test : test.skip;
const nativeDependencies = () =>
  createDiscoveryDependencies(new URL("../../main.tsx", import.meta.url).href);

describe("production filesystem worker and native validators", () => {
  gitTest(
    "finds nested checkouts and external directory links once; excludes metadata/dependencies and cycles",
    async () => {
      const base = realpathSync.native(mkdtempSync(join(tmpdir(), "hunk-discovery-native-")));
      const root = join(base, "parent");
      const outside = join(base, "external");
      mkdirSync(root);
      mkdirSync(outside);
      for (const path of [
        join(root, "alpha"),
        join(root, "alpha", "nested"),
        outside,
        join(root, "node_modules", "ignored"),
      ]) {
        mkdirSync(path, { recursive: true });
        runTestCommand(path, ["git", "init"]);
      }
      symlinkSync(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
      symlinkSync(root, join(root, "cycle"), process.platform === "win32" ? "junction" : "dir");
      symlinkSync(
        outside,
        join(root, "z-alias"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const controller = new RepositoryDiscoveryController(root, nativeDependencies());
      try {
        controller.start();
        await waitForTest(() => controller.getSnapshot().phase === "complete");
        expect(controller.getSnapshot().results.map((result) => result.label)).toEqual([
          "alpha",
          join("alpha", "nested"),
          "linked",
        ]);
        expect(controller.getSnapshot().results.map((result) => result.canonicalPath)).toContain(
          outside,
        );
        const linked = controller
          .getSnapshot()
          .results.find((result) => result.label === "linked")!;
        expect(
          await revalidateRepository(linked, nativeDependencies(), new AbortController().signal),
        ).toBe(true);
      } finally {
        await controller.dispose();
        rmSync(base, { recursive: true, force: true });
      }
    },
  );
  gitTest(
    "automatically commits a real complete singleton and leaves malformed metadata partial",
    async () => {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "hunk-discovery-one-")));
      const repo = join(root, "one");
      mkdirSync(repo);
      runTestCommand(repo, ["git", "init"]);
      const controller = new RepositoryDiscoveryController(root, nativeDependencies());
      try {
        controller.start();
        await waitForTest(() => controller.getSnapshot().phase === "opening");
        expect(controller.getSnapshot().selected?.canonicalPath).toBe(repo);
      } finally {
        await controller.dispose();
      }
      mkdirSync(join(root, "bad", ".git"), { recursive: true });
      const partial = new RepositoryDiscoveryController(root, nativeDependencies());
      try {
        partial.start();
        await waitForTest(() => partial.getSnapshot().phase === "partial");
        expect(partial.getSnapshot().results).toHaveLength(1);
        expect(partial.getSnapshot().selected).toBeUndefined();
      } finally {
        await partial.dispose();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

const jjTest = Bun.which("jj") ? test : test.skip;
jjTest(
  "production JJ validation deduplicates colocated Git and rejects an empty JJ marker",
  async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "hunk-discovery-jj-")));
    const repo = join(root, "workspace");
    mkdirSync(repo);
    runTestCommand(repo, ["jj", "git", "init", "--colocate"]);
    const controller = new RepositoryDiscoveryController(root, nativeDependencies());
    try {
      controller.start();
      await waitForTest(() => controller.getSnapshot().phase === "opening");
      expect(controller.getSnapshot().results).toHaveLength(1);
      expect(controller.getSnapshot().selected?.provider).toBe("jj");
      expect(controller.getSnapshot().selected?.providers).toEqual(["jj", "git"]);
    } finally {
      await controller.dispose();
    }
    mkdirSync(join(root, "fake", ".jj"), { recursive: true });
    const partial = new RepositoryDiscoveryController(root, nativeDependencies());
    try {
      partial.start();
      await waitForTest(() => partial.getSnapshot().phase === "partial");
      expect(partial.getSnapshot().results).toHaveLength(1);
    } finally {
      await partial.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

gitTest(
  "selected aliases are revalidated and cannot silently move to a different checkout",
  async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "hunk-discovery-retarget-")));
    const start = join(root, "start");
    const first = join(root, "first");
    const second = join(root, "second");
    for (const path of [start, first, second]) mkdirSync(path);
    runTestCommand(first, ["git", "init"]);
    runTestCommand(second, ["git", "init"]);
    const alias = join(start, "linked");
    const kind = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(first, alias, kind);
    const controller = new RepositoryDiscoveryController(start, nativeDependencies());
    try {
      controller.start();
      await waitForTest(() => controller.getSnapshot().phase === "opening");
      const selected = controller.getSnapshot().selected!;
      unlinkSync(alias);
      symlinkSync(second, alias, kind);
      expect(
        await revalidateRepository(selected, nativeDependencies(), new AbortController().signal),
      ).toBe(false);
    } finally {
      await controller.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("a disappeared starting root is Failed, with its actual filesystem reason", async () => {
  const root = join(tmpdir(), `hunk-missing-root-${crypto.randomUUID()}`);
  const controller = new RepositoryDiscoveryController(root, nativeDependencies());
  try {
    controller.start();
    await waitForTest(() => controller.getSnapshot().phase === "failed");
    expect(controller.getSnapshot().reason).toContain("ENOENT");
    expect(controller.getSnapshot().results).toHaveLength(0);
  } finally {
    await controller.dispose();
  }
});

gitTest(
  "frontier order chooses the smallest relative alias, including punctuation before separators",
  async () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "hunk-discovery-order-")));
    const root = join(base, "parent");
    const outside = join(base, "outside");
    mkdirSync(join(root, "a"), { recursive: true });
    mkdirSync(outside);
    runTestCommand(outside, ["git", "init"]);
    const kind = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(outside, join(root, "a", "z"), kind);
    symlinkSync(outside, join(root, "a-b"), kind);
    const controller = new RepositoryDiscoveryController(root, nativeDependencies());
    try {
      controller.start();
      await waitForTest(() => controller.getSnapshot().phase === "opening");
      expect(controller.getSnapshot().selected?.label).toBe("a-b");
    } finally {
      await controller.dispose();
      rmSync(base, { recursive: true, force: true });
    }
  },
);

for (const limit of ["directories", "results"] as const) {
  gitTest(`native ${limit} bound preserves an explicitly partial inventory`, async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "hunk-discovery-bound-")));
    for (const name of ["a", "b", "c"]) {
      const path = join(root, name);
      mkdirSync(path);
      runTestCommand(path, ["git", "init"]);
    }
    const controller = new RepositoryDiscoveryController(root, nativeDependencies(), undefined, {
      directories: limit === "directories" ? 2 : 100,
      results: limit === "results" ? 1 : 100,
      milliseconds: 4000,
    });
    try {
      controller.start();
      await waitForTest(() => controller.getSnapshot().phase === "partial");
      expect(controller.getSnapshot().reason).toBe(
        `${limit === "directories" ? "directory" : "result"} limit reached`,
      );
      expect(controller.getSnapshot().selected).toBeUndefined();
    } finally {
      await controller.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

const unixGitTest = process.platform !== "win32" && Bun.which("git") ? test : test.skip;
unixGitTest(
  "native operation paths preserve CR/newline/escape bytes while inspecting markers",
  async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "hunk-discovery-bytes-")));
    const names = ["carriage\r", "line\nbreak", "escape\x1b[2J"];
    for (const name of names) {
      const path = join(root, name);
      mkdirSync(path);
      runTestCommand(path, ["git", "init"]);
    }
    const controller = new RepositoryDiscoveryController(root, nativeDependencies());
    try {
      controller.start();
      await waitForTest(() => controller.getSnapshot().phase === "complete");
      expect(controller.getSnapshot().results.map((result) => result.label)).toEqual(
        [...names].sort(),
      );
    } finally {
      await controller.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

unixGitTest("denied subtree is Partial and denied starting root is Failed", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "hunk-discovery-denied-")));
  const denied = join(root, "denied");
  mkdirSync(denied);
  chmodSync(denied, 0);
  const controller = new RepositoryDiscoveryController(root, nativeDependencies());
  const failed = new RepositoryDiscoveryController(denied, nativeDependencies());
  try {
    controller.start();
    await waitForTest(() => controller.getSnapshot().phase === "partial");
    expect(controller.getSnapshot().reason).toContain("unreadable");
    failed.start();
    await waitForTest(() => failed.getSnapshot().phase === "failed");
    expect(failed.getSnapshot().reason).toContain("EACCES");
  } finally {
    await controller.dispose();
    await failed.dispose();
    chmodSync(denied, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

jjTest("Git linked worktrees and JJ workspaces remain distinct working directories", async () => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "hunk-discovery-workspaces-")));
  const parent = join(base, "parent");
  const git = join(base, "git-store");
  const jj = join(base, "jj-store");
  for (const path of [parent, git, jj]) mkdirSync(path);
  runTestCommand(git, ["git", "init"]);
  runTestCommand(git, [
    "git",
    "-c",
    "user.name=Discovery Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  ]);
  runTestCommand(git, ["git", "worktree", "add", "--detach", join(parent, "git-one"), "HEAD"]);
  runTestCommand(git, ["git", "worktree", "add", "--detach", join(parent, "git-two"), "HEAD"]);
  runTestCommand(jj, ["jj", "git", "init", "--no-colocate"]);
  runTestCommand(jj, ["jj", "workspace", "add", join(parent, "jj-one")]);
  runTestCommand(jj, ["jj", "workspace", "add", join(parent, "jj-two")]);
  const controller = new RepositoryDiscoveryController(parent, nativeDependencies());
  try {
    controller.start();
    await waitForTest(() => controller.getSnapshot().phase === "complete");
    expect(controller.getSnapshot().results.map((result) => result.label)).toEqual([
      "git-one",
      "git-two",
      "jj-one",
      "jj-two",
    ]);
    expect(
      new Set(controller.getSnapshot().results.map((result) => result.canonicalPath)).size,
    ).toBe(4);
  } finally {
    await controller.dispose();
    rmSync(base, { recursive: true, force: true });
  }
});
