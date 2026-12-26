import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import { resolve } from "node:path";
import type {
  RepositoryResult,
  RepositorySelectionController,
} from "../../core/run/repositorySelection";
import { resolveTheme } from "../themes";
import { RepositorySelector } from "./RepositorySelector";

for (const switching of [false, true]) {
  for (const sequence of ["typed filter", "no match", "two Down keys"] as const) {
    test(`${switching ? "live" : "startup"} chooser honors ${sequence} when Enter arrives before another render`, async () => {
      const root = resolve("fixture");
      const results: RepositoryResult[] = ["alpha", "beta", "gamma"].map((label) => ({
        path: resolve(root, label),
        canonicalPath: resolve(root, label),
        label,
        provider: "git",
        providers: ["git"],
      }));
      const opened: string[] = [];
      const snapshot = { phase: "complete" as const, results, directories: 2 };
      const controller: RepositorySelectionController = {
        subscribe: () => () => undefined,
        getSnapshot: () => snapshot,
        start() {},
        open: async (result) => {
          opened.push(result.label);
        },
        cancel: async () => undefined,
        dispose: async () => undefined,
      };
      const setup = await testRender(
        <RepositorySelector
          controller={controller}
          theme={resolveTheme(undefined, null)}
          plan={{
            kind: "repository-selection",
            command: "diff",
            cwd: root,
            input: { kind: "vcs", staged: false, options: {} },
          }}
          switching={
            switching
              ? {
                  currentRoot: resolve(root, "current"),
                  currentName: "current",
                  onChangeFolder() {},
                }
              : undefined
          }
        />,
        { width: 80, height: 24 },
      );
      try {
        await act(async () => {
          await setup.renderOnce();
        });
        await act(async () => {
          if (sequence === "two Down keys") {
            setup.mockInput.pressArrow("down");
            setup.mockInput.pressArrow("down");
          } else setup.mockInput.typeText(sequence === "no match" ? "zzz" : "beta");
          setup.mockInput.pressEnter();
        });
        expect(opened).toEqual(
          sequence === "no match" ? [] : [sequence === "two Down keys" ? "gamma" : "beta"],
        );
      } finally {
        await act(async () => setup.renderer.destroy());
      }
    });
  }
}

test("a failed search names the folder first and its reason below", async () => {
  const snapshot = {
    phase: "failed" as const,
    results: [],
    directories: 0,
    reason: "permission denied",
  };
  const controller: RepositorySelectionController = {
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
    start() {},
    open: async () => undefined,
    cancel: async () => undefined,
    dispose: async () => undefined,
  };
  const setup = await testRender(
    <RepositorySelector
      controller={controller}
      theme={resolveTheme(undefined, null)}
      plan={{
        kind: "repository-selection",
        command: "diff",
        cwd: "/locked",
        input: { kind: "vcs", staged: false, options: {} },
      }}
    />,
    { width: 80, height: 24 },
  );
  try {
    await act(async () => {
      await setup.renderOnce();
    });
    expect(setup.captureCharFrame()).toMatch(/Could not search \/locked: +│\n│ permission denied/);
  } finally {
    await act(async () => setup.renderer.destroy());
  }
});
