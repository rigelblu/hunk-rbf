/** Provide a mock history controller for mutation controller tests. */
import { createTestExtensionSession } from "./extension-session";
import { persistedViewPreferencesFromOptions } from "../../packages/hunk/src/core/run/config";
import type { HistoryRuntime } from "../../packages/hunk/src/ui/history/types";
import { LogController } from "../../packages/hunk/src/ui/log/controller";
import type { ExtensionVcsHistoryCommit } from "../../packages/hunk/src/extension-api/types";

/** Load three deterministic revisions through the actual history controller. */
export async function createTestRevisionSourcePanelController(
  revisions: () => ExtensionVcsHistoryCommit[] | Promise<ExtensionVcsHistoryCommit[]> = () =>
    ["A", "B", "C"].map((revisionId, index, list) => ({
      revisionId,
      displayId: revisionId,
      subject: revisionId,
      parentRevisionIds: index + 1 < list.length ? [list[index + 1]!] : [],
      authorName: "Test",
      authoredAt: "2026-10-14T00:00:00Z",
      decorations: [],
    })),
  /** Page through the history instead of returning it at once, so a test can hold a page back. */
  pages?: (call: number) => Promise<{ commits: ExtensionVcsHistoryCommit[]; done: boolean }>,
) {
  const preferences = persistedViewPreferencesFromOptions({});
  const makeSource = () => {
    let calls = 0;
    return {
      read: async () =>
        pages ? pages(++calls) : { commits: await revisions(), done: true as const },
      close: async () => {},
    };
  };
  const runtime: HistoryRuntime = {
    input: {
      kind: "history",
      color: "never",
      format: "compact",
      ascii: false,
      static: false,
      extensionsEnabled: false,
      extensionPaths: [],
    },
    source: makeSource(),
    extensionSession: createTestExtensionSession(),
    providerId: "test",
    providerName: "Test",
    repoRoot: "test-repo",
    notices: [],
    customThemes: [],
    keybindings: {},
    initialViewPreferences: preferences,
    promptSaveViewPreferences: true,
    planReview: async (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
    reopenSource: async () => makeSource(),
    close: async () => {},
  };
  const controller = new LogController(runtime);
  await controller.loadMore();
  return controller;
}
