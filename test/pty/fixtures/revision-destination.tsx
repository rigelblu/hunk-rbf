/** Exercise a private destination host with the real retained flow; no repository command runs. */
import { createCliRenderer } from "@opentui/core";
import { createRoot, useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useSyncExternalStore } from "react";
import { createTestRevisionSourcePanelController } from "../../helpers/revision-source-panel";
import { createTestPagedDestinationController } from "../../helpers/revision-destination";
import { HistoryMutationFlowController } from "../../../packages/hunk/src/ui/log/HistoryMutationFlowController";
import type { HistoryMutationRuntime } from "../../../packages/hunk/src/ui/history/types";
import {
  openRevisionDestinationMode,
  revisionDestinationPanelRows,
  type RevisionDestinationHost,
} from "../../../packages/hunk/src/ui/log/revisionDestination";
import { resolveTheme } from "../../../packages/hunk/src/ui/themes";

const delayedPage = process.argv.includes("--delayed-page");
const longLabels = process.argv.includes("--long-labels");
let releasePage = () => {};
const controller = delayedPage
  ? (
      await createTestPagedDestinationController(
        new Promise<void>((resolve) => {
          releasePage = resolve;
        }),
      )
    ).controller
  : await createTestRevisionSourcePanelController();
const runtime: HistoryMutationRuntime = {
  availability: async () => ({ kind: "supported", kinds: ["rebase"], providerVersion: "test" }),
  prepare: async () => ({
    kind: "refused",
    reason: "No repository command runs in this test host.",
  }),
  apply: async () => ({ kind: "not-run", reason: "cancelled" }),
  dispose: async () => {},
};
const flow = new HistoryMutationFlowController(controller, runtime);
await flow.beginSources("rebase");
flow.continueSources(flow.getSnapshot().visit!);
await new Promise<void>((resolve) => setImmediate(resolve));
const source = controller.getSnapshot().rows[0]!.commit;
const outside = {
  ...source,
  revisionId: "X",
  logicalId: "outside",
  displayId: "X",
  subject: "Outside revision",
};
await controller.select(1, 20);
let status = "No choice";
const host: RevisionDestinationHost = {
  operationLabel: "move",
  availability: (_commit, _role, placementId) =>
    placementId === "before"
      ? { kind: "unavailable", reason: "Choose another placement." }
      : { kind: "eligible" },
  ...(process.argv.includes("--placements")
    ? {
        placements: [
          {
            id: "onto",
            label: longLabels ? "A very long placement name" : "Onto",
            key: "o",
            hint: "Onto hint",
          },
          { id: "after", label: "After", key: "A", hint: "After hint" },
          { id: "before", label: "Before", key: "B", hint: "Before hint" },
        ],
      }
    : {}),
  ...(process.argv.includes("--note") ? { panelNote: "Host note" } : {}),
  actions: [
    {
      id: "find",
      key: "F",
      label: longLabels ? "Find destination by revision" : "Find",
      run(state) {
        status = `Action ${state.candidate?.revisionId ?? "none"} ${state.placementId ?? "none"}`;
        openRevisionDestinationMode(flow, host, {
          sources: [source],
          candidate: outside,
          initialPlacementId: state.placementId,
        });
      },
    },
  ],
  onChoose(sources, candidate, placementId) {
    status = `Chosen ${sources.map((source) => source.revisionId).join(",")} into ${candidate.revisionId} ${placementId ?? "none"}`;
    void flow.cancelVisit(flow.getSnapshot().visit!);
  },
};
openRevisionDestinationMode(flow, host, { sources: [source] });

/** Mount the real panel and keys against deterministic history rows and live PTY dimensions. */
function DestinationHostTestFixture() {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const operation = useSyncExternalStore(flow.subscribe, flow.getSnapshot);
  const { width, height } = useTerminalDimensions();
  const frame = {
    theme: resolveTheme("github-dark-default", null),
    terminalWidth: width,
    terminalHeight: height,
    highlighted: controller.getSelectedRow()?.commit ?? null,
  };
  const modal = operation.modal;
  useKeyboard(async (key) => {
    if (delayedPage && key.name === "r") {
      releasePage();
      return;
    }
    if (modal?.handleKey(key, frame)) return;
    if (key.name === "down") await controller.move(1, 20);
    if (key.name === "up") await controller.move(-1, 20);
  });
  const rows = modal?.rows?.(frame) ?? 0;
  const padding = Math.max(0, height - 3 - snapshot.rows.length * 2 - rows);
  return (
    <box style={{ width, height, flexDirection: "column" }}>
      <text style={{ height: 1 }}>Destination host test — no repository commands</text>
      <text style={{ height: 1 }}>{status}</text>
      <text style={{ height: 1 }}>
        {modal
          ? `Rows: ${revisionDestinationPanelRows(host, frame)} · ${modal.statusLine?.(frame)}`
          : `Closed; focus ${frame.highlighted?.revisionId}`}
      </text>
      {snapshot.rows.map((row, index) => (
        <box key={row.commit.revisionId} style={{ height: 2, flexDirection: "column" }}>
          <text>
            {index === snapshot.selected ? ">" : " "} Revision {row.commit.revisionId}{" "}
            {modal?.rowMark?.(row.commit, frame)?.tags.join(" ") ?? ""}
          </text>
          <text> History row</text>
        </box>
      ))}
      <box style={{ height: padding }} />
      {modal?.render(frame)}
    </box>
  );
}
const renderer = await createCliRenderer({
  exitOnCtrlC: true,
  screenMode: "alternate-screen",
  useThread: false,
});
createRoot(renderer).render(<DestinationHostTestFixture />);
