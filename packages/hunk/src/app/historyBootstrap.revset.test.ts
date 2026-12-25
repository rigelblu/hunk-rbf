import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HistoryCommandInput } from "../core/run/commandInputs";
import type { ExtensionVcsHistoryInput } from "../extension-api/types";
import type { VcsAdapter, VcsHistorySource } from "../core/vcs/types";
import { loadHistoryBootstrap } from "./historyBootstrap";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

/** Record the effective query at the provider boundary without rewriting it. */
async function createRevsetTestBootstrap({
  acceptsExpression = true,
  overrides = {},
  interactive = true,
  openError,
}: {
  acceptsExpression?: boolean;
  overrides?: Partial<HistoryCommandInput>;
  interactive?: boolean;
  openError?: Error;
} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "hunk-saved-revset-"));
  const configHome = mkdtempSync(join(tmpdir(), "hunk-saved-revset-config-"));
  cleanup.push(async () => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(configHome, { recursive: true, force: true });
  });
  mkdirSync(join(configHome, "hunk"));
  writeFileSync(join(configHome, "hunk", "config.toml"), 'history_revset = "  @  "\n');
  const opened: ExtensionVcsHistoryInput[] = [];
  const watched: ExtensionVcsHistoryInput[] = [];
  const adapter: VcsAdapter = {
    id: "test",
    name: "Test",
    detect: () => ({ id: "test", repoRoot: cwd }),
    operations: {},
    history: {
      ...(acceptsExpression ? { acceptsExpression: true as const } : {}),
      async open(input) {
        opened.push(input);
        if (openError) throw openError;
        return {
          ...(input.kind === "expression" ? { expression: input.expression } : {}),
          async read() {
            return { commits: [], done: true };
          },
          async close() {},
        } satisfies VcsHistorySource;
      },
      async planReview(commit) {
        return { kind: "revision-show", revisionId: commit.revisionId };
      },
      watchPlan(input) {
        watched.push(input);
        return { coverage: "poll-only", targets: [] };
      },
      watchSignature(input) {
        return JSON.stringify(input);
      },
    },
  };
  const input: HistoryCommandInput = {
    kind: "history",
    color: "never",
    format: "compact",
    ascii: false,
    static: false,
    vcs: "test",
    extensionsEnabled: false,
    extensionPaths: [],
    ...overrides,
  };
  const bootstrap = await loadHistoryBootstrap({
    input,
    interactive,
    cwd,
    env: { ...process.env, XDG_CONFIG_HOME: configHome },
    baseVcsCatalog: {
      adapters: [adapter],
      defaultAdapterId: "test",
      reservedIds: new Set(["test"]),
    },
  });
  cleanup.push(async () => {
    await bootstrap.close();
    await bootstrap.extensionSession.shutdown();
  });
  return { bootstrap, opened, watched };
}

describe("configured startup revsets", () => {
  test("opens exact expression input and moves watch, refresh and Reset with the launch query", async () => {
    const { bootstrap, opened, watched } = await createRevsetTestBootstrap({
      overrides: { maxCount: 7 },
    });
    const launch = { kind: "expression", expression: "@", maxCount: 7 } as const;
    expect(opened).toEqual([launch]);
    // Planned only when a watch starts, so that a launch without auto-refresh doesn't pay for it.
    expect(watched).toEqual([]);
    bootstrap.planHistoryWatch!();
    expect(watched).toEqual([launch]);
    expect(bootstrap.initialHistoryInput).toEqual(launch);
    expect(await bootstrap.source.read({ limit: 256 })).toEqual({ commits: [], done: true });
    const replacement = bootstrap.queryReplacement!;
    const target = { kind: "expression", expression: "@-", maxCount: 7 } as const;
    await replacement.accept(target, await replacement.open(target));
    await bootstrap.reopenSource();
    expect(opened.at(-1)).toEqual(target);
    bootstrap.planHistoryWatch!();
    expect(watched.at(-1)).toEqual(target);
    await replacement.accept({ kind: "launch" }, await replacement.open({ kind: "launch" }));
    await bootstrap.reopenSource();
    expect(opened.at(-1)).toEqual(launch);
    bootstrap.planHistoryWatch!();
    expect(watched.at(-1)).toEqual(launch);
  });

  test("keeps every explicit legacy CLI selector authoritative without mixing it into the expression", async () => {
    const selectors: Array<
      Pick<
        HistoryCommandInput,
        "revision" | "all" | "firstParent" | "author" | "grep" | "since" | "until" | "pathspecs"
      >
    > = [
      { revision: "chosen" },
      { all: true },
      { firstParent: true },
      { author: "Ada" },
      { grep: "subject" },
      { since: "yesterday" },
      { until: "today" },
      { pathspecs: ["file.ts"] },
    ];
    for (const selector of selectors) {
      const { bootstrap, opened } = await createRevsetTestBootstrap({
        overrides: { ...selector, maxCount: 3 },
      });
      expect(opened).toEqual([{ ...selector, maxCount: 3 }]);
      expect(bootstrap.initialHistoryInput).toBeUndefined();
    }
  });

  test("skips the saved query in both forced and automatically selected static history", async () => {
    for (const overrides of [{}, { static: true }]) {
      const { bootstrap, opened } = await createRevsetTestBootstrap({
        interactive: false,
        overrides,
      });
      expect(opened).toEqual([{}]);
      expect(bootstrap.initialHistoryInput).toBeUndefined();
      expect(bootstrap.notices.join(" ")).not.toContain("history_revset");
    }
  });

  test("reports capability fallback instead of passing an expression to an unsupported provider", async () => {
    const { bootstrap, opened } = await createRevsetTestBootstrap({ acceptsExpression: false });
    expect(opened).toEqual([{}]);
    expect(bootstrap.initialHistoryInput).toBeUndefined();
    expect(bootstrap.notices).toContain(
      "Configured history_revset is unavailable for Test; using its default history.",
    );
  });

  test("retains an immediate configured-expression error with its correction", async () => {
    await expect(
      createRevsetTestBootstrap({ openError: new Error("Controlled open failure.") }),
    ).rejects.toThrow("Configured history_revset could not load: Controlled open failure.");
  });

  test("strips terminal controls from a configured-expression open error", async () => {
    const error = await createRevsetTestBootstrap({
      openError: new Error("bad \x1b]52;c;SGVsbG8=\x07revset\r\nhere"),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message.startsWith("Configured history_revset could not load: bad ")).toBe(true);
    expect(message).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
  });
});
