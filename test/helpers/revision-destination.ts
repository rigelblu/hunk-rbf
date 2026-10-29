/** Delay a second history page while the real controller retains a pending destination move. */
import { createTestExtensionSession } from "./extension-session";
import { persistedViewPreferencesFromOptions } from "../../packages/hunk/src/core/run/config";
import type { HistoryRuntime } from "../../packages/hunk/src/ui/history/types";
import { LogController } from "../../packages/hunk/src/ui/log/controller";

/** Load A/B immediately and C only after the caller releases its navigation barrier. */
export async function createTestPagedDestinationController(nextPage: Promise<void>) {
  let started!: () => void;
  const pageStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let reads = 0;
  const source: HistoryRuntime["source"] = {
    async read() {
      const first = reads++ === 0;
      if (!first) {
        started();
        await nextPage;
      }
      return {
        commits: (first ? ["A", "B"] : ["C"]).map((revisionId) => ({
          revisionId,
          displayId: revisionId,
          subject: revisionId,
          parentRevisionIds: [],
          authorName: "Test",
          authoredAt: "2026-10-28T00:00:00Z",
          decorations: [],
        })),
        done: !first,
      };
    },
    close: async () => {},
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
    source,
    extensionSession: createTestExtensionSession(),
    providerId: "test",
    providerName: "Test",
    repoRoot: "test-repo",
    notices: [],
    customThemes: [],
    keybindings: {},
    initialViewPreferences: persistedViewPreferencesFromOptions({}),
    promptSaveViewPreferences: true,
    planReview: async (commit) => ({ kind: "revision-show", revisionId: commit.revisionId }),
    reopenSource: async () => source,
    close: async () => {},
  };
  const controller = new LogController(runtime);
  await controller.loadMore();
  return { controller, pageStarted };
}
