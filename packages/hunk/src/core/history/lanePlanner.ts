import type {
  HistoryCommit,
  HistoryGraphCell,
  HistoryLaneCheckpoint,
  PlannedHistoryPage,
} from "./types";

/** Create the empty graph state used before the first history page. */
export function createHistoryLaneCheckpoint(): HistoryLaneCheckpoint {
  return { lanes: [] };
}

/** List a commit's parent edges in parent order, with a placeholder for each cut-off parent. */
function planOutgoingEdges(commit: HistoryCommit) {
  const cutoffs = new Set(commit.graphCutoffParentRevisionIds);
  const allowedOrdinary = new Set(commit.graphParentRevisionIds ?? commit.parentRevisionIds);
  const seen = new Set<string>();
  const parents: string[] = [];
  const placeholders: symbol[] = [];
  const outgoing: Array<string | symbol> = [];
  for (const parent of [
    ...commit.parentRevisionIds,
    ...(commit.graphParentRevisionIds ?? []),
    ...(commit.graphCutoffParentRevisionIds ?? []),
  ]) {
    if (seen.has(parent)) continue;
    seen.add(parent);
    if (cutoffs.has(parent)) {
      const placeholder = Symbol();
      placeholders.push(placeholder);
      outgoing.push(placeholder);
    } else if (allowedOrdinary.has(parent)) {
      parents.push(parent);
      outgoing.push(parent);
    }
  }
  return { parents, placeholders, outgoing };
}

/** Plan one newest-first page while preserving enough lane state for continuation. */
export function planHistoryPage(
  commits: readonly HistoryCommit[],
  checkpoint: HistoryLaneCheckpoint = createHistoryLaneCheckpoint(),
): PlannedHistoryPage {
  const lanes = [...checkpoint.lanes];
  const pageRevisionIds = new Set<string>();
  const rows: PlannedHistoryPage["rows"] = [];

  for (const commit of commits) {
    if (pageRevisionIds.has(commit.revisionId)) {
      throw new Error(`History contains duplicate revision ${commit.revisionId}.`);
    }
    pageRevisionIds.add(commit.revisionId);

    let lane = lanes.indexOf(commit.revisionId);
    if (lane < 0) {
      // Independent tips (for example `--all`) enter at the right edge, as in jj and git. At the
      // left every open lane would jump one place, and a merge above would seem to lead to the
      // tip. Missing shallow parents may also produce a new tip; neither case invents ancestry.
      lane = lanes.length;
      lanes.push(commit.revisionId);
    }

    const lanesBefore = [...lanes];
    const { parents, placeholders, outgoing } = planOutgoingEdges(commit);
    const existingParents = parents.filter((parent) => {
      const index = lanesBefore.indexOf(parent);
      return index >= 0 && index !== lane;
    });
    const transient: Array<string | symbol> = [...lanesBefore];
    // The first parent goes on in the merge's own lane. The others open at the right edge, like a
    // new tip: beside the merge they would push every open lane one place over.
    transient.splice(lane, 1, ...outgoing.slice(0, 1));
    transient.push(...outgoing.slice(1));

    // A merge parent can already be active through another child. Keep its leftmost lane and
    // collapse duplicates so topology state stays bounded by the active frontier.
    const frontier = [...new Set(transient)];
    lanes.splice(
      0,
      lanes.length,
      ...frontier.filter((entry): entry is string => typeof entry === "string"),
    );

    const parentLanes = outgoing.map((id) => frontier.indexOf(id));
    const convergences = lanesBefore.flatMap((revisionId, from) => {
      if (from === lane) return [];
      const to = frontier.indexOf(revisionId);
      return to >= 0 && to !== from ? [{ from, to }] : [];
    });
    for (const parent of existingParents) {
      const to = frontier.indexOf(parent);
      if (
        to >= 0 &&
        lane !== to &&
        !convergences.some((edge) => edge.from === lane && edge.to === to)
      ) {
        convergences.push({ from: lane, to });
      }
    }
    const cutoffLanes = placeholders.map((id) => frontier.indexOf(id));
    const continuationLanes = placeholders.length
      ? lanes.map((id) => frontier.indexOf(id))
      : undefined;
    const cutoffConvergences = continuationLanes?.flatMap((from, to) =>
      from === to ? [] : [{ from, to }],
    );
    const width = Math.max(lanesBefore.length, frontier.length, lane + 1);
    const cells: HistoryGraphCell[] = Array.from({ length: width }, (_, index) => ({
      kind: index === lane ? "node" : index < lanesBefore.length ? "vertical" : "empty",
    }));

    rows.push({
      commit,
      lane,
      cells,
      lanesBefore,
      lanesAfter: [...lanes],
      ...(cutoffLanes.length ? { cutoffLanes, continuationLanes, cutoffConvergences } : {}),
      parentLanes,
      convergences,
    });
  }

  return {
    rows,
    checkpoint: { lanes: [...lanes] },
  };
}
