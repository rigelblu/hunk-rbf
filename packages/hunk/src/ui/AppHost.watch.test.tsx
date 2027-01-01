import { createTestHostClient } from "../../../../test/helpers/session-host-client";
import { createTwoFilesPatch } from "diff";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, spyOn, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { capturedTestColorToHex } from "../../../../test/helpers/test-color-helpers";
import { createWatchTestRuntime } from "../../../../test/helpers/watchTest";
import { getBundledVcsCatalog } from "../app/vcsCatalog";
import { loadAppBootstrap } from "../core/changeset/loaders";
import { applyExtensionRegistrations } from "../extensions/apply";
import { runExtensionFactory } from "../extensions/runExtension";
import { createEmptyExtensionLoadResult } from "../extensions/types";
import { TestAppHost as AppHost } from "../../../../test/helpers/app-host";
import { resolveTheme } from "./themes";
import { SessionActivity } from "./session/sessionActivity";
import { SessionActivityProvider } from "./session/useSessionActivity";
import { createTestDeferred } from "../../../../test/helpers/diff-helpers";

async function flush(setup: Awaited<ReturnType<typeof testRender>>) {
  await act(async () => {
    await Promise.resolve();
    await setup.renderOnce();
    await Promise.resolve();
    await setup.renderOnce();
  });
}

/**
 * Yield across render and filesystem turns until an asynchronous view update is visible.
 *
 * An expired wait throws rather than letting the test proceed against a stale
 * frame, so "the update never arrived" reads as exactly that.
 */
async function flushUntil(
  setup: Awaited<ReturnType<typeof testRender>>,
  predicate: () => boolean,
  description: string,
  attempts = 50,
) {
  for (let attempt = 0; attempt < attempts && !predicate(); attempt++) {
    await flush(setup);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  if (!predicate()) {
    throw new Error(`Timed out after ${attempts} render passes waiting for ${description}.`);
  }
}

/** Advance the injected watch debounce and settle its asynchronous soft reload. */
async function advanceWatch(
  setup: Awaited<ReturnType<typeof testRender>>,
  watch: ReturnType<typeof createWatchTestRuntime>,
  milliseconds: number,
) {
  await act(async () => {
    watch.advanceBy(milliseconds);
    await Promise.resolve();
    await Promise.resolve();
  });
  for (let attempt = 0; attempt < 12; attempt++) {
    await flush(setup);
  }
}

describe("watched input lifecycle", () => {
  test("an observer event reloads after the controlled debounce and preserves the resolved theme", async () => {
    const dir = mkdtempSync(join(process.cwd(), ".hunk-watch-ui-"));
    const left = join(dir, "before.ts");
    const right = join(dir, "after.ts");
    writeFileSync(left, "export const answer = 41;\n");
    writeFileSync(right, "export const answer = 42;\n");

    const bootstrap = await loadAppBootstrap({
      kind: "diff",
      left,
      right,
      options: { mode: "split", theme: "auto", watch: true },
    });
    bootstrap.initialThemeMode = "light";
    const watch = createWatchTestRuntime();
    const setup = await testRender(<AppHost bootstrap={bootstrap} watchRuntime={watch.runtime} />, {
      width: 220,
      height: 20,
    });

    try {
      await flush(setup);
      expect(watch.sources).toHaveLength(1);
      await act(async () => {
        await setup.mockInput.pressTab();
      });
      await flush(setup);
      await act(async () => {
        await setup.mockInput.typeText("after");
      });
      await flush(setup);
      writeFileSync(right, "export const answer = 42;\nexport const observed = true;\n");
      watch.setSignature("signature:1");
      watch.emit();

      await advanceWatch(setup, watch, 199);
      expect(setup.captureCharFrame()).not.toContain("observed");
      await advanceWatch(setup, watch, 1);
      await flushUntil(
        setup,
        () => setup.captureCharFrame().includes("observed"),
        "the watched reload to show the updated file",
      );
      expect(setup.captureCharFrame()).toContain("observed");
      expect(setup.captureCharFrame()).toContain("filter:");
      expect(setup.captureCharFrame()).toContain("after");
      expect(watch.sources).toHaveLength(1);
      expect(watch.sources[0]?.closeCount).toBe(0);

      const lightTheme = resolveTheme("auto", "light");
      const renderedBackgrounds = setup
        .captureSpans()
        .lines.flatMap((line) => line.spans)
        .map((span) => capturedTestColorToHex(span.bg)?.toLowerCase());
      expect(renderedBackgrounds).toContain(lightTheme.panel.toLowerCase());
    } finally {
      await act(async () => setup.renderer.destroy());
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test("a sidecar event refreshes notes through the canonical reload pipeline", async () => {
    const dir = mkdtempSync(join(process.cwd(), ".hunk-watch-sidecar-ui-"));
    // Give the sidecar its own project scope instead of relying on the runner's ancestors.
    mkdirSync(join(dir, ".hunk"));
    const left = join(dir, "before.ts");
    const right = join(dir, "after.ts");
    const sidecar = join(dir, "agent.json");
    writeFileSync(left, "export const answer = 41;\n");
    writeFileSync(right, "export const answer = 42;\n");
    writeFileSync(sidecar, JSON.stringify({ version: 1, files: [] }));

    const bootstrap = await loadAppBootstrap(
      {
        kind: "diff",
        left,
        right,
        options: {
          agentContext: sidecar,
          agentNotes: true,
          mode: "unified",
          watch: true,
        },
      },
      { cwd: dir },
    );
    const watch = createWatchTestRuntime();
    const setup = await testRender(<AppHost bootstrap={bootstrap} watchRuntime={watch.runtime} />, {
      width: 140,
      height: 24,
    });

    try {
      await flush(setup);
      expect(setup.captureCharFrame()).not.toContain("Watch rationale updated");
      writeFileSync(
        sidecar,
        JSON.stringify({
          version: 1,
          files: [
            {
              path: "after.ts",
              annotations: [{ newRange: [1, 1], summary: "Watch rationale updated" }],
            },
          ],
        }),
      );
      watch.setSignature("signature:sidecar");
      watch.emit();
      await advanceWatch(setup, watch, 200);
      await flushUntil(
        setup,
        () => setup.captureCharFrame().includes("Watch rationale updated"),
        "the watched reload to show the updated rationale",
      );
      expect(setup.captureCharFrame()).toContain("Watch rationale updated");
    } finally {
      await act(async () => setup.renderer.destroy());
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test("replacement and unmount dispose observers once while late events remain inert", async () => {
    const dir = mkdtempSync(join(process.cwd(), ".hunk-watch-dispose-ui-"));
    const left = join(dir, "before.ts");
    const right = join(dir, "after.ts");
    writeFileSync(left, "before\n");
    writeFileSync(right, "first\n");
    const bootstrap = await loadAppBootstrap({
      kind: "diff",
      left,
      right,
      options: { mode: "unified", watch: true },
    });
    const watch = createWatchTestRuntime();
    // A check asks for the signature before it reads any file. So a late event that still counts
    // shows here at once, however long its reload would take to reach the screen.
    const getSignature = watch.runtime.getSignature!;
    let checks = 0;
    watch.runtime.getSignature = (...args) => {
      checks += 1;
      return getSignature(...args);
    };
    const setup = await testRender(<AppHost bootstrap={bootstrap} watchRuntime={watch.runtime} />, {
      width: 120,
      height: 20,
    });

    try {
      await flush(setup);
      // A reload whose plan differs needs an observer of its own.
      watch.setPlan({
        coverage: "hybrid",
        targets: [
          { kind: "directory-entries", directory: dir, entries: [right], sources: ["content"] },
        ],
      });
      const oldSource = watch.sources[0]!;
      writeFileSync(right, "second\n");
      watch.setSignature("signature:replacement");
      watch.emit(0);
      await advanceWatch(setup, watch, 200);
      // The reload reads real files, so its replacement observer can take more passes than that.
      await flushUntil(
        setup,
        () => watch.sources.length === 2,
        "the watched reload to replace the observer",
      );
      expect(watch.sources).toHaveLength(2);
      expect(oldSource.closeCount).toBe(1);
      expect(checks).toBe(1);

      writeFileSync(right, "late\n");
      watch.setSignature("signature:late");
      oldSource.callbacks.onEvent();
      await advanceWatch(setup, watch, 200);
      expect(setup.captureCharFrame()).not.toContain("late");
      expect(watch.sources).toHaveLength(2);
      expect(checks).toBe(1);

      await act(async () => setup.renderer.destroy());
      expect(oldSource.closeCount).toBe(1);
      expect(watch.sources[1]?.closeCount).toBe(1);
      oldSource.callbacks.onEvent();
      watch.sources[1]?.callbacks.onEvent();
      watch.advanceBy(10_000);
      await Promise.resolve();
      expect(watch.sources[1]?.closeCount).toBe(1);
      expect(checks).toBe(1);
    } finally {
      setup.renderer.destroy();
      rmSync(dir, { force: true, recursive: true });
    }
  });
});

test("repository pause joins an admitted watch signature and ignores its late event until resume", async () => {
  const dir = mkdtempSync(join(process.cwd(), ".hunk-watch-switch-ui-"));
  const left = join(dir, "before.ts"),
    right = join(dir, "after.ts");
  writeFileSync(left, "export const answer = 41;\n");
  writeFileSync(right, "export const answer = 42;\n");
  const bootstrap = await loadAppBootstrap({ kind: "diff", left, right, options: { watch: true } });
  const signature = createTestDeferred<string>();
  const watch = createWatchTestRuntime();
  let reads = 0;
  watch.runtime.getSignature = () => {
    reads++;
    return signature.promise;
  };
  const activity = new SessionActivity();
  const setup = await testRender(
    <SessionActivityProvider activity={activity}>
      <AppHost bootstrap={bootstrap} watchRuntime={watch.runtime} />
    </SessionActivityProvider>,
    { width: 120, height: 24 },
  );
  try {
    await flush(setup);
    watch.emit();
    await advanceWatch(setup, watch, 200);
    expect(reads).toBe(1);
    let settled = false;
    let drain!: Promise<void>;
    await act(async () => {
      drain = activity.quiesce().then(() => {
        settled = true;
      });
    });
    await flush(setup);
    expect(settled).toBe(false);
    expect(watch.sources[0]?.closeCount).toBe(1);
    writeFileSync(right, "export const late = true;\n");
    watch.emit(0);
    signature.resolve("signature:late");
    await drain;
    await advanceWatch(setup, watch, 10_000);
    expect(setup.captureCharFrame()).not.toContain("late = true");
    expect(reads).toBe(1);
    await act(async () => activity.activate());
    await flush(setup);
    expect(watch.sources).toHaveLength(2);
    watch.emit();
    await advanceWatch(setup, watch, 200);
    await flushUntil(
      setup,
      () => setup.captureCharFrame().includes("late = true"),
      "the resumed observer to reload",
    );
    expect(reads).toBeGreaterThan(1);
  } finally {
    signature.resolve("signature:late");
    await act(async () => setup.renderer.destroy());
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("live review opened from history", () => {
  const theme = "github-dark-default";
  const numbered = (name: string, count: number) =>
    Array.from({ length: count }, (_, index) => `${name} ${index + 1}`);

  /** Mount a review the way history opens one it keeps current, over a change held in memory. */
  async function openLiveTestReview(
    files: Record<string, string[]>,
    {
      returnToHistory = true,
      watchPlan,
    }: { returnToHistory?: boolean; watchPlan?: () => never } = {},
  ) {
    let failure: Error | undefined;
    let gate: ReturnType<typeof createTestDeferred<void>> | undefined;
    const revisions: Array<{ ref?: string; followsLogicalChange?: true }> = [];
    let loads = 0;
    const signature = () => {
      if (failure) throw failure;
      return JSON.stringify(files);
    };
    const extensions = createEmptyExtensionLoadResult(process.cwd());
    await runExtensionFactory({
      metadata: { id: "live-test", sourcePath: "hunk:bundled/live-test", origin: "bundled" },
      registry: extensions.registry,
      issues: extensions.issues,
      factory(hunk) {
        // Its rows name no source line, so nothing but their own ids can find them again.
        hunk.registerFileView({
          id: "pages",
          title: "Pages",
          matches: (file) => file.path.endsWith(".md"),
          layout: ({ file }) => ({
            rows: numbered("page", 40).map((text, index) => ({
              id: `${index}`,
              spans: [{ text }],
            })),
            hunkRows: (file.hunks ?? []).map(() => ({ startRow: 0, endRow: 39 })),
          }),
        });
        hunk.registerCommand({ id: "pages", title: "Pages", key: "f8" }, (ctx) =>
          ctx.fileViews.toggle("pages"),
        );
        hunk.registerVcsAdapter({
          id: "live-test",
          name: "Live test",
          detect: () => ({ id: "live-test", repoRoot: process.cwd() }),
          detectionPriority: 10_000,
          operations: {
            "revision-show": {
              async load({ ref, followsLogicalChange }) {
                revisions.push({ ref, followsLogicalChange });
                loads += 1;
                signature();
                const patchText = Object.entries(files)
                  .map(
                    ([path, lines]) =>
                      `diff --git a/${path} b/${path}\n` +
                      createTwoFilesPatch(`a/${path}`, `b/${path}`, "", `${lines.join("\n")}\n`),
                  )
                  .join("");
                await gate?.promise;
                return {
                  repoRoot: process.cwd(),
                  sourceLabel: process.cwd(),
                  title: "live test",
                  patchText,
                };
              },
              watchSignature: signature,
              ...(watchPlan ? { watchPlan } : {}),
            },
          },
        });
      },
    });
    expect(extensions.issues).toEqual([]);
    const { vcsCatalog } = applyExtensionRegistrations(extensions, getBundledVcsCatalog());
    const bootstrap = await loadAppBootstrap(
      {
        kind: "show",
        ref: "change",
        followsLogicalChange: true,
        options: { mode: "unified", theme, watch: true, vcs: "live-test" },
      },
      { vcsCatalog },
    );
    bootstrap.extensions = extensions;
    const watch = createWatchTestRuntime();
    delete watch.runtime.getSignature;
    if (watchPlan) delete watch.runtime.resolvePlan;
    const broker = createTestHostClient();
    const setup = await testRender(
      <AppHost
        bootstrap={bootstrap}
        hostClient={broker.hostClient}
        returnToHistory={returnToHistory}
        watchRuntime={watch.runtime}
      />,
      { width: 100, height: 14 },
    );
    await flush(setup);
    const live = {
      broker,
      watch,
      setup,
      frame: () => setup.captureCharFrame(),
      status: () => setup.captureCharFrame().trimEnd().split("\n").at(-1)!.trimEnd(),
      revisions,
      loads: () => loads,
      change(next: Record<string, string[]>) {
        files = next;
      },
      /** Make every check and load fail with this error, or work again. */
      failWith(error?: Error) {
        failure = error;
      },
      /** Keep the next loads from ending until the returned function is called. */
      holdLoads() {
        const held = createTestDeferred<void>();
        gate = held;
        return () => {
          gate = undefined;
          held.resolve();
        };
      },
      /** Run the next check, and the reload it asks for. */
      async check() {
        watch.emit();
        await advanceWatch(setup, watch, 200);
        await new Promise((resolve) => setTimeout(resolve, 1));
        await flush(setup);
      },
      async press(key: "escape" | "f8" | "f10" | "tab" | (string & {})) {
        await act(async () => {
          if (key === "escape") setup.mockInput.pressEscape();
          else if (key === "f8" || key === "f10") setup.mockInput.pressKey(key.toUpperCase());
          else if (key === "tab") setup.mockInput.pressTab();
          else await setup.mockInput.typeText(key);
        });
        // A lone Escape is only one once nothing follows it.
        if (key === "escape") await new Promise((resolve) => setTimeout(resolve, 30));
        await flush(setup);
      },
      close: () => act(async () => setup.renderer.destroy()),
    };
    return live;
  }

  for (const returnToHistory of [true, false]) {
    test(`browser refresh returns refresh-in-use for a late draft from ${returnToHistory ? "history" : "the CLI"}`, async () => {
      const live = await openLiveTestReview({ "a.ts": ["first"] }, { returnToHistory });
      const release = live.holdLoads();
      try {
        live.change({ "b.ts": ["second"] });
        const refresh = live.broker.dispatchCommand({
          type: "command",
          requestId: "late-draft",
          command: "refresh_review",
          input: { sessionId: "session-1" },
        });
        await flushUntil(live.setup, () => live.loads() === 2, "the browser reload");
        await live.press("c");
        await live.press("still writing");
        release();
        await expect(refresh).resolves.toMatchObject({ ok: false, code: "refresh-in-use" });
        expect(live.frame()).toContain("still writing");
        expect(live.frame()).not.toContain("b.ts");
      } finally {
        release();
        await live.close();
      }
    });
  }

  test("browser refresh preserves an unfinished terminal note in a live review", async () => {
    const live = await openLiveTestReview({ "a.ts": ["first"], "b.ts": ["x"] });
    const published = spyOn(live.broker.hostClient, "replaceSession");
    try {
      await live.press("c");
      await live.press("half a thought");
      expect(live.frame()).toContain("half a thought");
      live.change({ "b.ts": ["x"] });

      await live.check();
      expect(live.loads()).toBe(1);
      expect(live.frame()).toContain("update waiting");

      const loads = live.loads();
      let result: unknown;
      await act(async () => {
        result = await live.broker.dispatchCommand({
          type: "command",
          requestId: "r",
          command: "refresh_review",
          input: { sessionId: "session-1" },
        });
      });
      await flush(live.setup);
      expect(live.frame()).toContain("half a thought");
      expect(live.loads()).toBe(loads);
      expect(result).toMatchObject({
        ok: false,
        code: "refresh-in-use",
        message: "The review is in use in the terminal.",
      });

      expect(published).not.toHaveBeenCalled();
      await live.press("escape");
      await flushUntil(live.setup, () => !live.frame().includes("a.ts"), "the deferred update");
      expect(live.loads()).toBe(2);
      expect(published).toHaveBeenCalledTimes(1);
      expect(live.watch.sources).toHaveLength(1);
      expect(live.watch.sources[0]?.closeCount).toBe(0);
    } finally {
      await live.close();
    }
  });

  test("the session keeps following the history revision across watched reloads", async () => {
    const live = await openLiveTestReview({ "a.ts": ["before"] });
    try {
      live.change({ "a.ts": ["after"] });
      await live.check();
      await flushUntil(live.setup, () => live.frame().includes("after"), "the revised patch");
      expect(live.revisions).toEqual([
        { ref: "change", followsLogicalChange: true },
        { ref: "change", followsLogicalChange: true },
      ]);
    } finally {
      await live.close();
    }
  });

  test("says it is live, and when something new last came", async () => {
    const live = await openLiveTestReview({ "a.ts": ["first"] });
    try {
      expect(live.status()).toEndWith("● live");
      await live.check();
      // A reload by hand that brings nothing new is no update.
      await live.press("r");
      await flushUntil(live.setup, () => live.loads() === 2, "the reload by hand");
      await live.check();
      expect(live.status()).toEndWith("● live");

      live.change({ "a.ts": ["first", "second"] });
      await live.check();
      await flushUntil(live.setup, () => live.frame().includes("second"), "the update");
      expect(live.status()).toMatch(/● live · updated \d\d:\d\d:\d\d$/);
      const updated = live.status();
      await live.check();
      expect(live.status()).toBe(updated);
    } finally {
      await live.close();
    }
  });

  test("a watched review from the command line keeps its row and never waits", async () => {
    const plain = await openLiveTestReview({ "a.ts": ["first"] }, { returnToHistory: false });
    try {
      expect(plain.frame()).not.toContain("● live");
      await plain.press("?");
      plain.change({ "a.ts": ["first", "second"] });
      await plain.check();
      expect(plain.loads()).toBe(2);
      await plain.press("escape");
      await flushUntil(plain.setup, () => plain.frame().includes("second"), "the update");
      expect(plain.frame()).not.toContain("● live");
    } finally {
      await plain.close();
    }
  });

  for (const [name, key] of [
    ["a menu", "f10"],
    ["the help", "?"],
    ["the filter", "tab"],
    ["a note", "c"],
  ] as const)
    test(`an update waits while ${name} is open, and lands after it closes`, async () => {
      const live = await openLiveTestReview({ "a.ts": ["first"] });
      try {
        await live.press(key);
        live.change({ "a.ts": ["first", "second"] });
        for (let round = 0; round < 2; round += 1) {
          await live.check();
          expect(live.frame()).toContain("● live · update waiting");
        }
        expect(live.loads()).toBe(1);
        await live.press("escape");
        await live.check();
        await flushUntil(live.setup, () => live.frame().includes("second"), "the late update");
        expect(live.status()).toMatch(/ updated /);
      } finally {
        await live.close();
      }
    });

  test("an update that is loading when a note is started doesn't take the note away", async () => {
    const live = await openLiveTestReview({ "a.ts": ["first"] });
    try {
      const release = live.holdLoads();
      live.change({ "a.ts": ["first", "second"] });
      await live.check();
      expect(live.loads()).toBe(2);
      await live.press("c");
      await live.press("half a thought");
      release();
      await flushUntil(live.setup, () => live.frame().includes("update waiting"), "the hold");
      expect(live.frame()).toContain("half a thought");
      expect(live.frame()).not.toContain("second");
      await live.press("escape");
      await live.check();
      await flushUntil(live.setup, () => live.frame().includes("second"), "the late update");
    } finally {
      await live.close();
    }
  });

  test("a deferred failure shows its reason after the draft closes", async () => {
    const live = await openLiveTestReview({ "a.ts": ["first"] });
    try {
      await live.press("c");
      live.change({ "a.ts": ["second"] });
      await live.check();
      expect(live.frame()).toContain("update waiting");
      live.failWith(new Error("Revision disappeared"));
      await live.press("escape");
      await flushUntil(live.setup, () => live.status().includes("○ live"), "the deferred failure");
      expect(live.status()).toEndWith("○ live · can't update: Revision disappeared");
    } finally {
      await live.close();
    }
  });

  test("a failure gives its reason until the screen is current again, however often it repeats", async () => {
    const live = await openLiveTestReview({ "a.ts": ["first"] });
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    const gone = new Error("Change muvuynsy no longer exists.\nPick another revision.");
    try {
      for (const cause of ["check", "check", "r"]) {
        live.failWith(gone);
        if (cause === "r") await live.press("r");
        else await live.check();
        await flushUntil(live.setup, () => live.frame().includes("○ live"), `the failed ${cause}`);
        expect(live.status()).toEndWith("○ live · can't update: Change muvuynsy no longer exists");
        live.failWith(undefined);
        await live.check();
        expect(live.status(), cause).toEndWith("● live");
      }
      expect(logged.mock.calls.filter(([text]) => String(text).startsWith("Failed to"))).toEqual(
        [],
      );
    } finally {
      logged.mockRestore();
      await live.close();
    }
  });

  test("a throwing extension watchPlan reports can't update instead of leaving live on screen", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    const live = await openLiveTestReview(
      { "a.ts": ["first"] },
      {
        watchPlan: () => {
          throw new Error("Watch plan unavailable.\nCheck extension config.");
        },
      },
    );
    try {
      await flushUntil(live.setup, () => live.frame().includes("○ live"), "the watchPlan failure");
      expect(live.status()).toEndWith("○ live · can't update: Watch plan unavailable");
      expect(live.frame()).not.toContain("● live");
      expect(logged.mock.calls.filter(([text]) => String(text).startsWith("Failed to"))).toEqual(
        [],
      );
    } finally {
      logged.mockRestore();
      await live.close();
    }
  });

  test("the line at the top stays there when a file above it grows", async () => {
    const live = await openLiveTestReview({
      "a.ts": numbered("early", 4),
      "b.ts": numbered("mine", 40),
    });
    const top = () => /mine \d+/.exec(live.frame())?.[0];
    try {
      await act(async () => {
        for (let step = 0; step < 15; step += 1) await live.setup.mockMouse.scroll(40, 7, "down");
      });
      await flushUntil(
        live.setup,
        () => top() !== undefined && top() !== "mine 1",
        "the scrolled rows",
      );
      const before = top();
      expect(before).not.toBe("mine 1");
      live.change({ "a.ts": numbered("early", 24), "b.ts": ["new", ...numbered("mine", 40)] });
      await live.check();
      await flushUntil(live.setup, () => / updated /.test(live.status()), "the update");
      // Long enough for the pane to have put the place back a second and a third time.
      await new Promise((resolve) => setTimeout(resolve, 80));
      await flush(live.setup);
      expect(top()).toBe(before);
    } finally {
      await live.close();
    }
  });

  test("the row at the top of an extension's view stays there, also while the view is prepared again", async () => {
    // The plain diff that stands in for the view is too short to hold the same place.
    const live = await openLiveTestReview({ "b.md": numbered("mine", 3) });
    const top = () => /page \d+/.exec(live.frame())?.[0];
    try {
      await live.press("f8");
      await flushUntil(live.setup, () => live.frame().includes("page 1"), "the view");
      await act(async () => {
        for (let step = 0; step < 15; step += 1) await live.setup.mockMouse.scroll(40, 7, "down");
      });
      await flushUntil(
        live.setup,
        () => top() !== undefined && top() !== "page 1",
        "the scrolled rows",
      );
      const before = top();
      expect(before).not.toBe("page 1");
      const settle = async () => {
        await flushUntil(live.setup, () => top() !== undefined, "the view after a reload");
        await new Promise((resolve) => setTimeout(resolve, 80));
        await flush(live.setup);
      };
      await live.press("r");
      await flushUntil(live.setup, () => live.loads() === 2, "the reload by hand");
      await settle();
      expect(top()).toBe(before);
      live.change({ "b.md": numbered("mine", 4) });
      await live.check();
      await settle();
      expect(top()).toBe(before);
    } finally {
      await live.close();
    }
  });
});
