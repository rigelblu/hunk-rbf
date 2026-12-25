import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHistoryBootstrap } from "../../packages/hunk/src/app/historyBootstrap";
import { getBundledVcsCatalog } from "../../packages/hunk/src/app/vcsCatalog";
import { createWatchObserver } from "../../packages/hunk/src/core/watch/observer";
import { LogController } from "../../packages/hunk/src/ui/log/controller";

/** Run fixture commands and preserve a failed command's diagnostic. */
function runTestCommand(cwd: string, args: string[], stdin?: string) {
  const result = Bun.spawnSync(args, {
    cwd,
    env: { ...process.env },
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

const jjTest = Bun.which("jj") && Bun.which("git") ? test : test.skip;

jjTest(
  "failed replacement preserves every page of a production JJ cursor",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "hunk-refresh-jj-"));
    const configHome = mkdtempSync(join(tmpdir(), "hunk-refresh-config-"));
    let controller: LogController | undefined;
    let shutdown: (() => Promise<void>) | undefined;
    try {
      runTestCommand(cwd, ["git", "init", "-q"]);
      runTestCommand(cwd, ["git", "symbolic-ref", "HEAD", "refs/heads/main"]);
      let stream = "";
      for (let i = 1; i <= 300; i++) {
        const subject = `History ${i}`;
        stream += `commit refs/heads/main\nmark :${i}\nauthor Test <history@example.com> ${1700000000 + i} +0000\ncommitter Test <history@example.com> ${1700000000 + i} +0000\ndata ${subject.length}\n${subject}\n${i > 1 ? `from :${i - 1}\n` : ""}\n`;
      }
      runTestCommand(cwd, ["git", "fast-import", "--quiet"], stream);
      runTestCommand(cwd, ["jj", "git", "init", "--colocate"]);
      const expectedIds = runTestCommand(cwd, [
        "jj",
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "--revisions",
        "all() ~ root()",
        "--template",
        'commit_id ++ "\\n"',
      ])
        .trim()
        .split("\n");
      const runtime = await loadHistoryBootstrap({
        input: {
          kind: "history",
          color: "never",
          format: "compact",
          ascii: false,
          static: false,
          vcs: "jj",
          all: true,
          extensionsEnabled: false,
          extensionPaths: [],
        },
        cwd,
        env: { ...process.env, XDG_CONFIG_HOME: configHome },
        baseVcsCatalog: getBundledVcsCatalog(),
      });
      shutdown = () => runtime.extensionSession.shutdown();
      controller = new LogController(runtime);
      expect(await controller.loadMore()).toBeTrue();
      expect(controller.getSnapshot().rows.length).toBe(256);
      expect(controller.getSnapshot().historyDone).toBeFalse();
      const continuation = controller.loadMore();
      runtime.reopenSource = async () => {
        throw new Error("injected replacement-open failure");
      };
      expect(await controller.refresh()).toBeFalse();
      expect(await continuation).toBeTrue();
      while (!controller.getSnapshot().historyDone) expect(await controller.loadMore()).toBeTrue();
      const ids = controller.getSnapshot().rows.map((r) => r.commit.revisionId);
      expect(ids.length).toBeGreaterThan(256);
      expect(new Set(ids)).toEqual(new Set(expectedIds));
      expect(ids.length).toBe(expectedIds.length);
    } finally {
      await controller?.close();
      await shutdown?.();
      rmSync(cwd, { recursive: true, force: true });
      rmSync(configHome, { recursive: true, force: true });
    }
  },
  20_000,
);

jjTest(
  "production JJ marks preserve A/C across B review, rewrites, and explicit unresolved removal",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "hunk-marked-jj-"));
    const configHome = mkdtempSync(join(tmpdir(), "hunk-marks-config-"));
    let controller: LogController | undefined;
    let shutdown: (() => Promise<void>) | undefined;
    try {
      runTestCommand(cwd, ["jj", "git", "init"]);
      for (const subject of ["C", "B", "A"]) {
        if (subject !== "C") runTestCommand(cwd, ["jj", "new"]);
        await Bun.write(join(cwd, "sample.txt"), `${subject}\n`);
        runTestCommand(cwd, ["jj", "describe", "-m", subject]);
      }
      const runtime = await loadHistoryBootstrap({
        input: {
          kind: "history",
          color: "never",
          format: "compact",
          ascii: false,
          static: false,
          vcs: "jj",
          extensionsEnabled: false,
          extensionPaths: [],
        },
        cwd,
        env: { ...process.env, XDG_CONFIG_HOME: configHome },
        baseVcsCatalog: getBundledVcsCatalog(),
      });
      shutdown = () => runtime.extensionSession.shutdown();
      controller = new LogController(runtime);
      await controller.loadMore();
      const index = (subject: string) =>
        controller!.getSnapshot().rows.findIndex((row) => row.commit.subject === subject);
      const a = index("A"),
        b = index("B"),
        c = index("C");
      expect([a, b, c]).toEqual([0, 1, 2]);
      const originalC = controller.getSnapshot().rows[c]!.commit.revisionId;
      const originalA = controller.getSnapshot().rows[a]!.commit.revisionId;
      controller.toggleMark(a);
      controller.toggleMark(c);
      await controller.select(b, 20);
      expect(controller.getSelectedRows().map((row) => row.commit.subject)).toEqual(["B"]);
      expect(await runtime.planReview(controller.getSelectedRow()!.commit)).toMatchObject({
        kind: "revision-show",
        revisionId: controller.getSelectedRow()!.commit.logicalId,
        followsLogicalChange: true,
      });
      expect(controller.getOperationTargets()).toMatchObject({
        revisionIds: [originalA, originalC],
      });
      await controller.select(a, 20);
      await controller.select(c, 20, { extend: true });
      expect(controller.getSelectedRows().map((row) => row.commit.subject)).toEqual([
        "A",
        "B",
        "C",
      ]);
      runTestCommand(cwd, ["jj", "abandon", "-r", originalC]);
      expect(await controller.refresh()).toBeTrue();
      const replacementA = controller.getSnapshot().rows[index("A")]!.commit.revisionId;
      expect(replacementA).not.toBe(originalA);
      expect(controller.getSnapshot().marks).toMatchObject([
        { kind: "resolved", revisionId: replacementA },
        { kind: "unresolved", reason: "missing", mark: { revisionId: originalC, subject: "C" } },
      ]);
      expect(controller.getOperationTargets()).toMatchObject({
        kind: "blocked",
        reason: "unresolved",
      });
      controller.removeUnresolvedMarks();
      expect(controller.getOperationTargets()).toMatchObject({
        kind: "ready",
        revisionIds: [replacementA],
      });
    } finally {
      await controller?.close();
      await shutdown?.();
      rmSync(cwd, { recursive: true, force: true });
      rmSync(configHome, { recursive: true, force: true });
    }
  },
  20_000,
);

jjTest(
  "JJ history watchPlan refreshes after first jj config set --repo and fires on config.toml and repeat edits",
  async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "hunk-jj-watch-cfg-")));
    const configHome = realpathSync(mkdtempSync(join(tmpdir(), "hunk-jj-watch-xdg-")));
    const previousXdg = process.env.XDG_CONFIG_HOME;
    const previousJjConfig = process.env.JJ_CONFIG;
    process.env.XDG_CONFIG_HOME = configHome;
    delete process.env.JJ_CONFIG;
    let observer: ReturnType<typeof createWatchObserver> | undefined;
    let controller: LogController | undefined;
    let shutdown: (() => Promise<void>) | undefined;
    try {
      runTestCommand(cwd, ["jj", "git", "init", "--no-colocate", "."]);
      const runtime = await loadHistoryBootstrap({
        input: {
          kind: "history",
          color: "never",
          format: "compact",
          ascii: false,
          static: false,
          vcs: "jj",
          extensionsEnabled: false,
          extensionPaths: [],
        },
        cwd,
        env: { ...process.env, XDG_CONFIG_HOME: configHome },
        baseVcsCatalog: getBundledVcsCatalog(),
      });
      shutdown = () => runtime.extensionSession.shutdown();
      controller = new LogController(runtime);
      expect(await controller.loadMore()).toBeTrue();
      expect(runtime.planHistoryWatch!().targets).toHaveLength(2);

      let events = 0;
      const errors: unknown[] = [];
      const startObserver = (plan: ReturnType<NonNullable<typeof runtime.planHistoryWatch>>) =>
        createWatchObserver(plan, {
          onEvent: () => {
            events += 1;
          },
          onError: (error) => {
            errors.push(error);
          },
        });
      const waitForEvent = async (before: number) => {
        const deadline = Date.now() + 5_000;
        while (events <= before && Date.now() < deadline) {
          await Bun.sleep(25);
        }
        return events;
      };

      observer = startObserver(runtime.planHistoryWatch!());
      await observer.ready;

      const beforeFirstConfigSet = events;
      runTestCommand(cwd, ["jj", "config", "set", "--repo", 'revset-aliases."trunk()"', "none()"]);
      expect(await waitForEvent(beforeFirstConfigSet)).toBeGreaterThan(beforeFirstConfigSet);

      expect(await controller.refresh()).toBeTrue();
      expect(runtime.planHistoryWatch!().targets).toHaveLength(3);
      await observer.close();
      observer = startObserver(runtime.planHistoryWatch!());
      await observer.ready;

      const beforeLocalWrite = events;
      writeFileSync(
        join(cwd, ".jj", "repo", "config.toml"),
        '[revset-aliases]\n"trunk()" = "none()"\n',
      );
      expect(await waitForEvent(beforeLocalWrite)).toBeGreaterThan(beforeLocalWrite);

      const beforeRepeatConfigSet = events;
      runTestCommand(cwd, ["jj", "config", "set", "--repo", 'revset-aliases."trunk()"', "root()"]);
      expect(await waitForEvent(beforeRepeatConfigSet)).toBeGreaterThan(beforeRepeatConfigSet);
      expect(errors).toEqual([]);
    } finally {
      await observer?.close();
      await controller?.close();
      await shutdown?.();
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      if (previousJjConfig === undefined) delete process.env.JJ_CONFIG;
      else process.env.JJ_CONFIG = previousJjConfig;
      rmSync(cwd, { recursive: true, force: true });
      rmSync(configHome, { recursive: true, force: true });
    }
  },
  20_000,
);

for (const [name, selection, config] of [
  ["a row limit", { all: true, maxCount: 3 }, ""],
  ["one named revision", { revision: "@--" }, ""],
  ["a revset from the config", {}, 'history_revset = "@ | @-- | @-"\n'],
] as const)
  jjTest(
    `a mark follows its rewritten revision in a view with ${name}`,
    async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-mark-follows-")));
      const cwd = join(root, "repo");
      let controller: LogController | undefined;
      let shutdown: (() => Promise<void>) | undefined;
      try {
        await Bun.write(join(root, "config", "hunk", "config.toml"), config);
        runTestCommand(root, ["jj", "git", "init", cwd]);
        for (const subject of ["C", "B"]) runTestCommand(cwd, ["jj", "commit", "-m", subject]);
        const runtime = await loadHistoryBootstrap({
          input: {
            kind: "history",
            color: "never",
            format: "compact",
            ascii: false,
            static: false,
            vcs: "jj",
            extensionsEnabled: false,
            extensionPaths: [],
            ...selection,
          },
          cwd,
          interactive: true,
          env: { ...process.env, XDG_CONFIG_HOME: join(root, "config") },
          baseVcsCatalog: getBundledVcsCatalog(),
        });
        shutdown = () => runtime.extensionSession.shutdown();
        controller = new LogController(runtime);
        await controller.loadMore();
        const marked = controller.getSnapshot().rows.findIndex((row) => row.commit.subject === "C");
        controller.toggleMark(marked);

        runTestCommand(cwd, ["jj", "describe", "-r", "@--", "-m", "C, reworded"]);
        expect(await controller.refresh()).toBeTrue();
        const rewritten = controller
          .getSnapshot()
          .rows.find((row) => row.commit.subject === "C, reworded")!;
        expect(controller.getOperationTargets()).toMatchObject({
          kind: "ready",
          source: "marks",
          revisionIds: [rewritten.commit.revisionId],
        });

        // Gone for good: the mark stays where it is, and blocks what would act on it.
        runTestCommand(cwd, ["jj", "abandon", rewritten.commit.revisionId]);
        await controller.refresh();
        expect(controller.getOperationTargets()).toMatchObject({ kind: "blocked" });
      } finally {
        await controller?.close();
        await shutdown?.();
        rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

for (const selection of [{}, { all: true }, { all: true, maxCount: 5 }])
  jjTest(
    `a mark on one of two versions never moves to the other (${JSON.stringify(selection)})`,
    async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "hunk-mark-versions-")));
      const cwd = join(root, "repo");
      let controller: LogController | undefined;
      let shutdown: (() => Promise<void>) | undefined;
      try {
        runTestCommand(root, ["jj", "git", "init", cwd]);
        runTestCommand(cwd, ["jj", "commit", "-m", "Base"]);
        runTestCommand(cwd, ["jj", "commit", "-m", "Shared"]);
        const read = (...args: string[]) =>
          runTestCommand(cwd, ["jj", "--ignore-working-copy", ...args]).trim();
        const operation = read("op", "log", "--no-graph", "-n1", "-T", "id");
        runTestCommand(cwd, ["jj", "describe", "-r", "@-", "-m", "Mine"]);
        runTestCommand(cwd, ["jj", "--at-op", operation, "describe", "-r", "@-", "-m", "Theirs"]);
        const runtime = await loadHistoryBootstrap({
          input: {
            kind: "history",
            color: "never",
            format: "compact",
            ascii: false,
            static: false,
            vcs: "jj",
            extensionsEnabled: false,
            extensionPaths: [],
            ...selection,
          },
          cwd,
          env: { ...process.env, XDG_CONFIG_HOME: join(root, "config") },
          baseVcsCatalog: getBundledVcsCatalog(),
        });
        shutdown = () => runtime.extensionSession.shutdown();
        controller = new LogController(runtime);
        await controller.loadMore();
        const rows = () => controller!.getSnapshot().rows.map(({ commit }) => commit);
        const mine = rows().findIndex((commit) => commit.subject === "Mine");
        expect(rows()[mine]!.isDivergent).toBeTrue();
        controller.toggleMark(mine);

        runTestCommand(cwd, ["jj", "abandon", rows()[mine]!.revisionId]);
        await controller.refresh();
        expect(rows().map((commit) => commit.subject)).toContain("Theirs");
        expect(controller.getOperationTargets()).toMatchObject({ kind: "blocked" });
      } finally {
        await controller?.close();
        await shutdown?.();
        rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );
