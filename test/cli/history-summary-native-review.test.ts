/** Place in test/cli/. Six independent actual-native review probes. */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
// These probes exercise the explicitly qualified native Describe profile.
const nativeTest = process.platform === "darwin" && Bun.which("jj") ? test : test.skip;
import { createJjRecoveryTestRepo } from "../helpers/jjRecoveryTestRepo";
import { createTestRevisionSourcePanelController } from "../helpers/revision-source-panel";
import { createJjMutationCapability } from "../../packages/hunk-jj/src/mutationRunner";
import {
  createHistoryMutationCoordinator,
  runCapturedMutationCommand,
} from "../../packages/hunk/src/app/mutationCoordinator";
import { HistoryMutationFlowController } from "../../packages/hunk/src/ui/log/HistoryMutationFlowController";

async function waitTestState(predicate: () => boolean) {
  for (let i = 0; i < 1000; i++) {
    if (predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error("current-reader transition timed out");
}

nativeTest(
  "review: native Check result reaches the unique rewritten version after original result is unread",
  async () => {
    const repo = createJjRecoveryTestRepo();
    let dispatches = 0;
    const host = createHistoryMutationCoordinator({
      capability: createJjMutationCapability({ env: repo.env }),
      cwd: repo.dir,
      runCaptured: (invocation, signal) => {
        dispatches++;
        return runCapturedMutationCommand(invocation, signal, { env: repo.env });
      },
    });
    const refs = () => {
      const [revisionId, logicalId] = repo
        .run([
          "--ignore-working-copy",
          "log",
          "--no-graph",
          "-r",
          "@",
          "-T",
          'commit_id ++ " " ++ change_id',
        ])
        .split(" ");
      if (!revisionId || !logicalId)
        throw new Error("Expected exact native revision and logical IDs");
      return [
        {
          revisionId,
          logicalId,
          displayId: logicalId.slice(0, 8),
          subject: repo.description(),
          parentRevisionIds: [],
          authorName: "Recovery Test",
          authoredAt: "2026-10-29T00:00:00Z",
          decorations: [],
        },
      ];
    };
    const controller = await createTestRevisionSourcePanelController(refs);
    const runtime = {
      ...host,
      apply: async (...args: Parameters<typeof host.apply>) => {
        const actual = await host.apply(...args);
        if (actual.kind !== "ran") return actual;
        // Inject readback unavailability after the real native write, at the provider-result boundary.
        return {
          ...actual,
          description: { kind: "unread" as const, reason: "injected actual raw read unavailable" },
          verdict: {
            ...actual.verdict,
            outcome: "unexpected" as const,
            headline: "Original Save outcome unknown",
          },
        };
      },
    };
    const flow = new HistoryMutationFlowController(controller, runtime);
    try {
      const original = refs()[0]!;
      expect(await flow.beginSources("describe")).toBe(true);
      await waitTestState(() => flow.summaryReady());
      flow.editSummary({ kind: "clear" });
      flow.editSummary({ kind: "insert", text: "actual saved summary" });
      await waitTestState(() => flow.summaryReady());
      let s = flow.getSnapshot();
      flow.summaryAction("save", s.visit, s.attempt);
      await waitTestState(() => flow.getSnapshot().phase === "result");
      await Bun.sleep(20);
      const current = controller.getSnapshot().rows[controller.getSnapshot().selected]!.commit;
      expect(current.revisionId).not.toBe(original.revisionId);
      expect(current.logicalId).toBe(original.logicalId);
      expect(current.subject).toBe("actual saved summary");
      expect(dispatches).toBe(1);
      const oldResult = structuredClone(flow.getSnapshot().result);
      s = flow.getSnapshot();
      flow.closeResult(s.attempt);
      await waitTestState(() => flow.getSnapshot().phase === "idle");
      await controller.refreshAfterMutation();
      expect(oldResult).toMatchObject({ kind: "ran", verdict: { outcome: "unexpected" } });
      expect(flow.getSnapshot().result).toBeNull();
      expect(repo.description()).toBe("actual saved summary");
      expect(dispatches).toBe(1);
    } finally {
      await flow.shutdown();
      await host.close();
      await controller.close();
      repo.dispose();
    }
  },
  60000,
);

nativeTest(
  "review: opening an exact description refuses divergent operation heads without integrating them",
  async () => {
    const repo = createJjRecoveryTestRepo();
    const cap = createJjMutationCapability({ env: repo.env });
    try {
      const [revisionId, logicalId] = repo
        .run([
          "--ignore-working-copy",
          "log",
          "--no-graph",
          "-r",
          "@",
          "-T",
          'commit_id ++ " " ++ change_id',
        ])
        .split(" ");
      if (!revisionId || !logicalId)
        throw new Error("Expected exact native revision and logical IDs");
      const base = repo.operation();
      repo.run(["--ignore-working-copy", "--at-op", base, "describe", "-m", "left"]);
      repo.run(["--ignore-working-copy", "--at-op", base, "describe", "-m", "right"]);
      const heads = () => readdirSync(join(repo.dir, ".jj", "repo", "op_heads", "heads")).sort();
      const before = heads();
      expect(before).toHaveLength(2);
      const read = await cap.descriptions!.read(
        { revisionId, logicalId },
        { cwd: repo.dir, readId: "independent-divergent-read" },
      );
      const after = heads();
      expect(after).toEqual(before);
      expect(read.kind).not.toBe("read");
    } finally {
      repo.dispose();
    }
  },
  60000,
);

for (const phase of ["prepare", "apply-final-check"] as const) {
  nativeTest(
    `review: Describe ${phase} refuses divergent heads without integrating`,
    async () => {
      const repo = createJjRecoveryTestRepo();
      const cap = createJjMutationCapability({ env: repo.env });
      try {
        const [revisionId, logicalId] = repo
          .run([
            "--ignore-working-copy",
            "log",
            "--no-graph",
            "-r",
            "@",
            "-T",
            'commit_id ++ " " ++ change_id',
          ])
          .split(" ");
        if (!revisionId || !logicalId)
          throw new Error("Expected exact native revision and logical IDs");
        const original = await cap.descriptions!.read(
          { revisionId, logicalId },
          { cwd: repo.dir, readId: `independent-${phase}` },
        );
        if (original.kind !== "read") throw new Error(JSON.stringify(original));
        const request = {
          kind: "describe" as const,
          source: { revisionId, logicalId },
          originalObservationId: original.observation.observationId,
          description: "candidate text\n",
        };
        const prepared =
          phase === "apply-final-check" ? await cap.prepare(request, { cwd: repo.dir }) : null;
        if (prepared && prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
        const base = repo.operation();
        repo.run(["--ignore-working-copy", "--at-op", base, "describe", "-m", "left"]);
        repo.run(["--ignore-working-copy", "--at-op", base, "describe", "-m", "right"]);
        const heads = () => readdirSync(join(repo.dir, ".jj", "repo", "op_heads", "heads")).sort();
        const before = heads();
        expect(before).toHaveLength(2);
        const actual =
          prepared?.kind === "ready"
            ? await cap.apply(prepared.prepared.handleId, repo.execution, { cwd: repo.dir })
            : await cap.prepare(request, { cwd: repo.dir });
        const after = heads();
        expect(after).toEqual(before);
        expect(repo.calls).toHaveLength(0);
        expect(actual.kind).not.toBe("ran");
      } finally {
        repo.dispose();
      }
    },
    60000,
  );
}

nativeTest(
  "review: actual Describe readback cannot integrate heads created after the started writer",
  async () => {
    const repo = createJjRecoveryTestRepo();
    const heads = () => readdirSync(join(repo.dir, ".jj", "repo", "op_heads", "heads")).sort();
    let afterFork: string[] = [],
      dispatches = 0;
    const host = createHistoryMutationCoordinator({
      capability: createJjMutationCapability({ env: repo.env }),
      cwd: repo.dir,
      runCaptured: async (invocation, signal) => {
        dispatches++;
        const actual = await runCapturedMutationCommand(invocation, signal, { env: repo.env });
        const base = repo.operation();
        repo.run(["--ignore-working-copy", "--at-op", base, "describe", "-m", "left after save"]);
        repo.run(["--ignore-working-copy", "--at-op", base, "describe", "-m", "right after save"]);
        afterFork = heads();
        return actual;
      },
    });
    try {
      const [revisionId, logicalId] = repo
        .run([
          "--ignore-working-copy",
          "log",
          "--no-graph",
          "-r",
          "@",
          "-T",
          'commit_id ++ " " ++ change_id',
        ])
        .split(" ");
      if (!revisionId || !logicalId)
        throw new Error("Expected exact native revision and logical IDs");
      const observed = await host.descriptions!.read({ revisionId, logicalId });
      if (observed.kind !== "read") throw new Error(JSON.stringify(observed));
      const prepared = await host.prepare({
        kind: "describe",
        source: { revisionId, logicalId },
        originalObservationId: observed.observation.observationId,
        description: "saved before concurrent heads\n",
      });
      if (prepared.kind !== "ready") throw new Error(JSON.stringify(prepared));
      const result = await host.apply(prepared.prepared.handleId, new AbortController().signal);
      const after = heads();
      expect(afterFork).toHaveLength(2);
      expect(after).toEqual(afterFork);
      expect(result).toMatchObject({ kind: "ran", verdict: { outcome: "unexpected" } });
      expect(dispatches).toBe(1);
    } finally {
      await host.close();
      repo.dispose();
    }
  },
  60000,
);

/** Keep current hints read-only, exact, and unique even when the original exact version is hidden. */
nativeTest(
  "review: native stale hints do not choose conflicting or ambiguous logical versions",
  async () => {
    const repo = createJjRecoveryTestRepo();
    const cap = createJjMutationCapability({ env: repo.env });
    const heads = () => readdirSync(join(repo.dir, ".jj", "repo", "op_heads", "heads")).sort();
    try {
      const [revisionId, logicalId] = repo
        .run([
          "--ignore-working-copy",
          "log",
          "--no-graph",
          "-r",
          "@",
          "-T",
          'commit_id ++ " " ++ change_id',
        ])
        .split(" ");
      if (!revisionId || !logicalId)
        throw new Error("Expected exact native revision and logical IDs");
      repo.run(["--ignore-working-copy", "describe", "-m", "unique current summary"]);
      let before = heads();
      const unique = await cap.descriptions!.read(
        { revisionId, logicalId },
        { cwd: repo.dir, readId: "review-unique-hint" },
      );
      expect(unique.kind).toBe("stale");
      if (unique.kind !== "stale") throw new Error("expected stale hidden original");
      expect(unique.current?.logicalId).toBe(logicalId);
      expect(unique.current?.revisionId).not.toBe(revisionId);
      expect(heads()).toEqual(before);
      const conflicting = await cap.descriptions!.read(
        { revisionId, logicalId: "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz" },
        { cwd: repo.dir, readId: "review-conflicting-hint" },
      );
      expect(conflicting.kind).toBe("stale");
      if (conflicting.kind !== "stale")
        throw new Error("expected stale conflicting logical identity");
      expect(conflicting.current).toBeUndefined();
      expect(heads()).toEqual(before);
      const base = repo.operation();
      repo.run(["--ignore-working-copy", "--at-op", base, "describe", "-m", "left version"]);
      repo.run(["--ignore-working-copy", "--at-op", base, "describe", "-m", "right version"]);
      // Deliberately integrate only as fixture setup, before the observation oracle starts.
      const versions = repo.run([
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        `change_id(${logicalId})`,
        "-T",
        'commit_id ++ "\\n"',
      ]);
      expect(versions.trim().split("\n").length).toBe(2);
      before = heads();
      const ambiguous = await cap.descriptions!.read(
        { revisionId, logicalId },
        { cwd: repo.dir, readId: "review-ambiguous-hint" },
      );
      expect(ambiguous.kind).toBe("stale");
      if (ambiguous.kind !== "stale") throw new Error("expected stale ambiguous versions");
      expect(ambiguous.current).toBeUndefined();
      expect(heads()).toEqual(before);
    } finally {
      repo.dispose();
    }
  },
  60000,
);
