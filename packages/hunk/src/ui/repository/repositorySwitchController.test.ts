import { RepositoryDiscoveryController } from "../../app/repositoryDiscovery/controller";
import { resolveTheme } from "../themes";
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestVcsAppBootstrap } from "../../../../../test/helpers/app-bootstrap";
import { createTestExtensionSession } from "../../../../../test/helpers/extension-session";
import {
  createTestReviewState,
  createTestStoredNote,
} from "../../../../../test/helpers/review-store-helpers";
import { createTestDeferred } from "../../../../../test/helpers/diff-helpers";
import { createReviewSessionRuntime } from "../../app/session/reviewRuntime";
import { captureRepositoryLaunch } from "../../app/repositorySwitch/input";
import { persistedViewPreferencesFromOptions } from "../../core/run/config";
import {
  fileLanguageRegistrationSnapshot,
  replaceExtensionFileLanguages,
  restoreFileLanguageRegistrations,
} from "../../core/changeset/fileLanguage";
import type { DiscoveryWorkerMessage } from "../../app/repositoryDiscovery/types";
import type { RepositoryHostControls } from "../session/HunkSessionHost";
import { SessionActivity } from "../session/sessionActivity";
import { RepositorySwitchController } from "./repositorySwitchController";

class TestSwitchWorker extends EventEmitter {
  postMessage() {}
  async terminate() {
    return 0;
  }
  message(message: DiscoveryWorkerMessage) {
    this.emit("message", message);
  }
}
/** Build real retained semantic state around controlled discovery, readiness and cleanup boundaries. */
async function createTestSwitch() {
  const folder = await mkdtemp(join(tmpdir(), "hunk-switch-"));
  const beta = join(folder, "beta"),
    alpha = join(folder, "alpha");
  await mkdir(beta);
  await mkdir(alpha);
  const root = await realpath(beta),
    targetRoot = await realpath(alpha);
  const worker = new TestSwitchWorker();
  const activity = new SessionActivity();
  const state = createTestReviewState(["beta"]);
  const order: string[] = [];
  const controls: RepositoryHostControls = {
    kind: () => "review",
    repoRoot: () => root,
    providerName: () => "Git",
    switchRefusal: () => null,
    viewPreferences: () => persistedViewPreferencesFromOptions({}),
    historyAutoRefreshOverride: () => undefined,
    sessionThemeId: () => "nord",
    themeMode: () => "dark",
    theme: () => resolveTheme(undefined, null),
    reviewStore: () => ({ getSnapshot: () => state }),
    resume: () => {
      order.push("resume");
    },
    dispose: async () => {
      order.push("retire-old");
    },
  };
  const bootstrap = createTestVcsAppBootstrap({ files: [] });
  const runtime = createReviewSessionRuntime(bootstrap, alpha, { active: false });
  const extensionSession = createTestExtensionSession(alpha);
  const ready = createTestDeferred<void>();
  let prepares = 0,
    mountedActivity: SessionActivity | undefined;
  let preparationGate: Promise<void> | undefined;
  let cleanupGate: Promise<void> | undefined;
  let mountError: Error | undefined;
  let cleanupFailures = 0;
  let refused: string | null = null;
  let valid = true;
  controls.switchRefusal = () => refused;
  const launch = captureRepositoryLaunch(
    { kind: "vcs", staged: false, options: {} },
    folder,
    "entry.ts",
  )!;
  const controller = new RepositorySwitchController(launch, {
    createDiscovery: (root, provider) =>
      new RepositoryDiscoveryController(
        root,
        { worker: () => worker, validate: async () => true },
        provider,
        undefined,
        undefined,
        { autoOpenSingleResult: false },
      ),
    activeHost: () => ({ activity, controls }),
    validate: async () => valid,
    prepareTarget: async (request) => {
      // The switch hands the target the theme picked in the host it leaves.
      expect(request.sessionThemeId).toBe("nord");
      prepares++;
      order.push("prepare");
      await preparationGate;
      return {
        route: {
          kind: "review",
          instanceId: 1,
          bootstrap: { ...bootstrap, extensions: extensionSession.current },
          runtime,
          extensionSession,
        },
        initialization: {
          theme: { customThemes: [] },
          viewPreferences: controls.viewPreferences(),
        },
        dispose: async () => {
          order.push("dispose-target");
          await cleanupGate;
          if (cleanupFailures-- > 0) throw new Error("staged cleanup refused");
          runtime.stop();
          await extensionSession.shutdown();
        },
      };
    },
    mountTarget: async (_target, targetActivity, signal) => {
      order.push("mount-target");
      mountedActivity = targetActivity;
      if (mountError) throw mountError;
      await Promise.race([
        ready.promise,
        new Promise<void>((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        ),
      ]);
    },
    unmountTarget: async () => {
      order.push("unmount-target");
    },
    commitTarget: () => {
      order.push("commit");
    },
  });
  const seed = async () => {
    await controller.request();
    worker.message({
      kind: "candidate",
      path: alpha,
      canonicalPath: targetRoot,
      label: "alpha",
      providers: ["git"],
    });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    worker.message({ kind: "done" });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    return controller.getSnapshot().discovery!.getSnapshot().results[0]!;
  };
  return {
    controller,
    activity,
    controls,
    state,
    order,
    ready,
    seed,
    folder,
    root,
    prepares: () => prepares,
    targetActivity: () => mountedActivity,
    gatePreparation: (gate: Promise<void>) => {
      preparationGate = gate;
    },
    gateCleanup: (gate: Promise<void>) => {
      cleanupGate = gate;
    },
    failCleanupOnce: () => {
      cleanupFailures = 1;
    },
    failMount: () => {
      mountError = new Error("mount failed");
    },
    refuse: () => {
      refused = "An action is still cleaning up.";
    },
    retarget: () => {
      valid = false;
    },
    async close() {
      ready.resolve();
      await controller.shutdown();
      runtime.stop();
      await extensionSession.shutdown();
      await rm(folder, { recursive: true, force: true });
    },
  };
}

/** Reach one asynchronous boundary without time-based production assumptions. */
async function waitForTest(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await Bun.sleep(1);
  }
  throw new Error("Switch boundary did not arrive.");
}

describe("repository switch transaction", () => {
  test("failed provisional cleanup retains quarantine until a successful Back retry", async () => {
    const f = await createTestSwitch();
    try {
      f.failMount();
      f.failCleanupOnce();
      await f.controller.select(await f.seed());
      expect(f.controller.getSnapshot().phase).toBe("failed");
      expect(f.controller.getSnapshot().reason).toContain("staged cleanup refused");
      expect(f.activity.active).toBe(false);
      expect(f.order).not.toContain("retire-old");
      await f.controller.cancel();
      expect(f.activity.active).toBe(true);
      expect(f.controller.getSnapshot().phase).toBe("idle");
      expect(f.order.filter((entry) => entry === "dispose-target")).toHaveLength(2);
    } finally {
      await f.close();
    }
  });

  test("Change folder does nothing when the switch failed before it knew a folder", async () => {
    const f = await createTestSwitch();
    try {
      await rm(f.root, { recursive: true });
      await f.controller.request();
      expect(f.controller.getSnapshot()).toMatchObject({ phase: "failed" });
      expect(f.controller.getSnapshot().searchFolder).toBeUndefined();
      await f.controller.openFolder();
      expect(f.controller.getSnapshot().phase).toBe("failed");
      await f.controller.cancel();
      expect(f.activity.active).toBe(true);
    } finally {
      await f.close();
    }
  });

  test("cancelling a Retry that is still cleaning up never starts another search", async () => {
    const f = await createTestSwitch();
    const gate = createTestDeferred<void>();
    try {
      f.failMount();
      f.failCleanupOnce();
      await f.controller.select(await f.seed());
      expect(f.controller.getSnapshot().phase).toBe("failed");
      const phases: string[] = [];
      f.controller.subscribe(() => phases.push(f.controller.getSnapshot().phase));
      f.gateCleanup(gate.promise);
      const retrying = f.controller.retry();
      const cancelling = f.controller.cancel();
      gate.resolve();
      await Promise.all([retrying, cancelling]);
      expect(phases).toEqual(["finishing", "cancelling", "idle"]);
      expect(f.activity.active).toBe(true);
    } finally {
      gate.resolve();
      await f.close();
    }
  });

  test("failure Change folder stays quarantined until pending cleanup can finish", async () => {
    const f = await createTestSwitch();
    try {
      f.failMount();
      f.failCleanupOnce();
      await f.controller.select(await f.seed());
      expect(f.controller.getSnapshot().phase).toBe("failed");
      f.failCleanupOnce();
      await f.controller.openFolder();
      expect(f.controller.getSnapshot().phase).toBe("failed");
      expect(f.activity.active).toBe(false);
      await f.controller.openFolder();
      expect(f.controller.getSnapshot().phase).toBe("folder");
      expect(f.activity.active).toBe(false);
      expect(f.order).not.toContain("retire-old");
      await f.controller.cancel();
      expect(f.activity.active).toBe(true);
    } finally {
      await f.close();
    }
  });
  test("requires explicit singleton Open and retires old authority only after a quiet target is ready", async () => {
    const f = await createTestSwitch();
    try {
      const target = await f.seed();
      expect(f.controller.getSnapshot().discovery?.getSnapshot().phase).toBe("complete");
      expect(f.prepares()).toBe(0);
      const open = f.controller.select(target);
      await waitForTest(() => Boolean(f.targetActivity()));
      expect(f.activity.active).toBe(false);
      expect(f.targetActivity()?.active).toBe(false);
      expect(f.order).not.toContain("retire-old");
      f.ready.resolve();
      await open;
      expect(f.order.indexOf("retire-old")).toBeLessThan(f.order.indexOf("commit"));
      expect(f.activity.getSnapshot()).toBe("retired");
      expect(f.targetActivity()?.active).toBe(true);
      expect(f.controller.getSnapshot().phase).toBe("idle");
    } finally {
      await f.close();
    }
  });
  test("saved notes close without an intermediate confirmation after target readiness", async () => {
    const f = await createTestSwitch();
    try {
      f.state.userNotes = [
        createTestStoredNote({ id: "user-note", fileKey: "beta", source: "user" }),
      ];
      f.ready.resolve();
      await f.controller.select(await f.seed());
      expect(f.prepares()).toBe(1);
      expect(f.controller.getSnapshot().phase).toBe("idle");
      expect(f.order).toContain("retire-old");
      expect(f.order).toContain("commit");
    } finally {
      await f.close();
    }
  });
  test("cancelling target preparation preserves saved notes on the same old review", async () => {
    const f = await createTestSwitch();
    try {
      f.state.userNotes = [
        createTestStoredNote({
          id: "user-note",
          fileKey: "beta",
          source: "user",
          summary: "Keep me",
        }),
      ];
      const notes = f.state.userNotes;
      const opening = f.controller.select(await f.seed());
      await waitForTest(() => Boolean(f.targetActivity()));
      await f.controller.cancel();
      await opening;
      expect(f.state.userNotes).toBe(notes);
      expect(f.state.userNotes[0]?.note.summary).toBe("Keep me");
      expect(f.activity.active).toBe(true);
      expect(f.order).not.toContain("retire-old");
    } finally {
      await f.close();
    }
  });
  test("late action ownership refuses commit and preserves the old review", async () => {
    const f = await createTestSwitch();
    try {
      const opening = f.controller.select(await f.seed());
      await waitForTest(() => Boolean(f.targetActivity()));
      f.refuse();
      f.ready.resolve();
      await opening;
      expect(f.controller.getSnapshot().phase).toBe("failed");
      expect(f.order).toContain("dispose-target");
      expect(f.order).not.toContain("retire-old");
      expect(f.order).not.toContain("commit");
      await f.controller.cancel();
      expect(f.activity.active).toBe(true);
    } finally {
      await f.close();
    }
  });
  test("cancel waits for late target cleanup before restoring old globals and activity", async () => {
    const f = await createTestSwitch();
    const original = fileLanguageRegistrationSnapshot();
    const preparation = createTestDeferred<void>(),
      cleanup = createTestDeferred<void>();
    try {
      const target = await f.seed();
      await f.controller.cancel();
      // Install beta's active registration before the next transaction captures it.
      replaceExtensionFileLanguages([
        { matcher: { kind: "extension", value: "beta" }, language: "typescript" },
      ]);
      const next = await f.seed();
      f.gatePreparation(preparation.promise);
      f.gateCleanup(cleanup.promise);
      const open = f.controller.select(next);
      await waitForTest(() => f.prepares() === 1);
      const cancel = f.controller.cancel();
      preparation.resolve();
      await waitForTest(() => f.order.includes("dispose-target"));
      replaceExtensionFileLanguages([
        { matcher: { kind: "extension", value: "late-alpha" }, language: "javascript" },
      ]);
      expect(f.activity.active).toBe(false);
      cleanup.resolve();
      await Promise.all([open, cancel]);
      expect(f.activity.active).toBe(true);
      expect(
        fileLanguageRegistrationSnapshot().registrations.some(
          (entry) => entry.matcher.value === "beta",
        ),
      ).toBe(true);
      expect(
        fileLanguageRegistrationSnapshot().registrations.some(
          (entry) => entry.matcher.value === "late-alpha",
        ),
      ).toBe(false);
      expect(target.label).toBe("alpha");
    } finally {
      preparation.resolve();
      cleanup.resolve();
      await f.close();
      restoreFileLanguageRegistrations(original);
    }
  });
  test("a retargeted alias before preparation never runs target setup", async () => {
    const f = await createTestSwitch();
    try {
      const target = await f.seed();
      f.retarget();
      await f.controller.select(target);
      expect(f.prepares()).toBe(0);
      expect(f.controller.getSnapshot().phase).toBe("failed");
      expect(f.order).not.toContain("retire-old");
      await f.controller.cancel();
      expect(f.activity.active).toBe(true);
    } finally {
      await f.close();
    }
  });
  test("a retargeted alias after first frame cleans the target before restoring beta", async () => {
    const f = await createTestSwitch();
    try {
      const open = f.controller.select(await f.seed());
      await waitForTest(() => Boolean(f.targetActivity()));
      f.retarget();
      f.ready.resolve();
      await open;
      expect(f.controller.getSnapshot().phase).toBe("failed");
      expect(f.order).toContain("dispose-target");
      expect(f.order).not.toContain("retire-old");
      expect(f.order).not.toContain("commit");
      await f.controller.cancel();
      expect(f.activity.active).toBe(true);
    } finally {
      await f.close();
    }
  });
  test("shutdown joins late target setup and cleanup without activation or resuming beta", async () => {
    const f = await createTestSwitch();
    const preparation = createTestDeferred<void>(),
      cleanup = createTestDeferred<void>();
    try {
      f.gatePreparation(preparation.promise);
      f.gateCleanup(cleanup.promise);
      const open = f.controller.select(await f.seed());
      await waitForTest(() => f.prepares() === 1);
      let done = false;
      const shutdown = f.controller.shutdown().then(() => {
        done = true;
      });
      preparation.resolve();
      await waitForTest(() => f.order.includes("dispose-target"));
      expect(done).toBe(false);
      expect(f.activity.active).toBe(false);
      cleanup.resolve();
      await Promise.all([open, shutdown]);
      expect(f.order).not.toContain("commit");
      expect(f.order).not.toContain("resume");
      expect(f.targetActivity()?.active).not.toBe(true);
    } finally {
      preparation.resolve();
      cleanup.resolve();
      await f.close();
    }
  });
  test("busy cleanup refuses entry and pending mount failure leaves beta available", async () => {
    const f = await createTestSwitch();
    try {
      f.refuse();
      await f.controller.request();
      expect(f.controller.getSnapshot().phase).toBe("blocked");
      expect(f.activity.active).toBe(true);
      expect(f.prepares()).toBe(0);
    } finally {
      await f.close();
    }
    const failed = await createTestSwitch();
    try {
      failed.failMount();
      await failed.controller.select(await failed.seed());
      expect(failed.controller.getSnapshot().phase).toBe("failed");
      expect(failed.order).toContain("dispose-target");
      expect(failed.order).not.toContain("retire-old");
      await failed.controller.cancel();
      expect(failed.activity.active).toBe(true);
    } finally {
      await failed.close();
    }
  });
});
