import { createTestVcsAppBootstrap } from "../../../../../test/helpers/app-bootstrap";
import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  captureRepositoryLaunch,
  captureResumedRepositoryLaunch,
  repositorySwitchHistoryInput,
  repositorySwitchOptions,
  repositorySwitchReviewInput,
} from "./input";

describe("repository switch launch inputs", () => {
  test("drops review content and notes grants while retaining raw launch authority", () => {
    const cwd = resolve("fixture", "launch");
    const launch = captureRepositoryLaunch(
      {
        kind: "show",
        ref: "old",
        pathspecs: ["old.ts"],
        options: {
          agentContext: "notes.json",
          extensionPaths: ["local.ts"],
          extensions: false,
          watch: false,
          experimental: true,
          vcs: "jj",
          excludeUntracked: true,
        },
      },
      cwd,
      "entry.ts",
    )!;
    const review = repositorySwitchReviewInput(launch);
    expect(review).toEqual({
      kind: "vcs",
      staged: false,
      options: {
        extensionPaths: [resolve(cwd, "local.ts")],
        extensions: false,
        watch: false,
        experimental: true,
        vcs: "jj",
      },
    });
    expect(repositorySwitchHistoryInput(launch)).not.toHaveProperty("revision");
    expect(repositorySwitchHistoryInput(launch)).not.toHaveProperty("pathspecs");
  });
  test("does not promote absent extension/watch/VCS flags or configured refresh into CLI overrides", () => {
    const launch = captureRepositoryLaunch(
      {
        kind: "history",
        revision: "old",
        color: "auto",
        format: "compact",
        ascii: false,
        static: false,
        extensionsEnabled: true,
        extensionPaths: [],
        author: "old",
        pathspecs: ["old"],
      },
      resolve("launch"),
      "entry.ts",
    )!;
    expect(launch.options.extensions).toBeUndefined();
    expect(launch.options.watch).toBeUndefined();
    expect(launch.options.vcs).toBeUndefined();
    expect(repositorySwitchOptions(launch).historyAutoRefresh).toBeUndefined();
    expect(repositorySwitchOptions(launch, false).historyAutoRefresh).toBe(false);
    expect(repositorySwitchHistoryInput(launch)).not.toHaveProperty("author");
    expect(repositorySwitchReviewInput(launch).options.experimental).toBe(false);
  });
  test("keeps non-native and non-repository launches outside this private discovery path", () => {
    expect(
      captureRepositoryLaunch(
        { kind: "vcs", staged: false, options: { vcs: "custom" } },
        resolve("launch"),
        "entry.ts",
      ),
    ).toBeUndefined();
    expect(
      captureRepositoryLaunch({ kind: "help", text: "help" }, resolve("launch"), "entry.ts"),
    ).toBeUndefined();
  });
});

test("switching after resume leaves configured VCS, theme and watch with the old repository", () => {
  const bootstrap = createTestVcsAppBootstrap({
    files: [],
    vcsOptions: { vcs: "git", theme: "nord", watch: true, extensions: false, experimental: true },
  });
  const launch = captureResumedRepositoryLaunch(bootstrap, "entry.ts");
  expect(launch?.options).toEqual({ extensions: false, experimental: true });
  expect(
    captureResumedRepositoryLaunch({ ...bootstrap, cliThemeOverride: "dracula" }, "entry.ts")
      ?.options.theme,
  ).toBe("dracula");
});
