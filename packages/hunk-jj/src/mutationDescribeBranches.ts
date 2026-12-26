/** Correlates native physical origins inside a supplied operation boundary without granting authoring permission. */
import { JjDescribeContentError, type JjDescribeContentScope } from "./mutationDescribeContent";

type NativeRead = (args: readonly string[]) => Promise<string>;
const EVOLUTION_LIMIT = 4_097;
const COMMIT_ID = /^[0-9a-f]{40,128}$/;
const OPERATION_ID = /^[0-9a-f]{128}$/;
// JJ knows no operation for a commit it fetched from Git, or whose operation was abandoned.
const EVOLUTION_TEMPLATE =
  'json(commit.commit_id()) ++ "\\t" ++ if(operation, json(operation.id()), "null") ++ "\\t" ++ json(predecessors.map(|p| p.commit_id())) ++ "\\n"';
interface NativePredecessorEdge {
  revisionId: string;
  operationId: string | null;
  predecessors: string[];
}

/** Rejects truncated, malformed or bounded-out native evolution rather than inventing missing lineage. */
function parsePredecessorEdges(text: string): NativePredecessorEdge[] {
  if (text === "" || !text.endsWith("\n")) throw new JjDescribeContentError();
  const lines = text.slice(0, -1).split("\n");
  if (lines.length >= EVOLUTION_LIMIT) throw new JjDescribeContentError();
  return lines.map((line) => {
    try {
      const columns = line.split("\t");
      if (columns.length !== 3) throw new JjDescribeContentError();
      const [revisionId, operationId, predecessors] = columns.map((column) => JSON.parse(column));
      if (
        typeof revisionId !== "string" ||
        !COMMIT_ID.test(revisionId) ||
        (operationId !== null &&
          (typeof operationId !== "string" || !OPERATION_ID.test(operationId))) ||
        !Array.isArray(predecessors) ||
        predecessors.some((id) => typeof id !== "string" || !COMMIT_ID.test(id)) ||
        new Set(predecessors).size !== predecessors.length
      )
        throw new JjDescribeContentError();
      return { revisionId, operationId, predecessors };
    } catch {
      throw new JjDescribeContentError();
    }
  });
}

interface NativeBranchEvidence {
  origins: ReadonlyMap<string, string>;
  operationPaths: ReadonlyMap<string, readonly string[]>;
  originalCount: number;
}

/** Resolves every visible member through complete bounded paths and accounts for every original. */
async function readNativeBranchEvidence(
  read: NativeRead,
  operationId: string,
  before: JjDescribeContentScope,
  after: JjDescribeContentScope,
  operationIds: readonly string[],
): Promise<NativeBranchEvidence> {
  const originals = new Map(before.witnesses.map((witness) => [witness.revisionId, witness]));
  const visible = new Set(after.witnesses.map((witness) => witness.revisionId));
  const boundary = new Set(operationIds);
  if (
    originals.size !== before.witnesses.length ||
    visible.size !== after.witnesses.length ||
    boundary.size !== operationIds.length ||
    boundary.size > 2 ||
    operationIds.some((id) => !OPERATION_ID.test(id))
  )
    throw new JjDescribeContentError();
  const changed = after.witnesses.some((witness) => !originals.has(witness.revisionId));
  const edges = changed
    ? parsePredecessorEdges(
        await read([
          "--at-op",
          operationId,
          "evolog",
          "--no-graph",
          "--limit",
          String(EVOLUTION_LIMIT),
          "-r",
          after.witnesses.map((witness) => `commit_id(${witness.revisionId})`).join(" | "),
          "-T",
          EVOLUTION_TEMPLATE,
        ]),
      )
    : [];
  const edgesByRevision = new Map<string, NativePredecessorEdge & { operationId: string }>();
  for (const edge of edges) {
    const { operationId } = edge;
    if (operationId === null || !boundary.has(operationId)) continue;
    if (edgesByRevision.has(edge.revisionId) || originals.has(edge.revisionId))
      throw new JjDescribeContentError();
    edgesByRevision.set(edge.revisionId, { ...edge, operationId });
  }
  const origins = new Map<string, string>();
  const operationPaths = new Map<string, readonly string[]>();
  const covered = new Set<string>();
  for (const witness of after.witnesses) {
    let cursor = witness.revisionId;
    const visited = new Set<string>();
    const path: string[] = [];
    while (!originals.has(cursor)) {
      if (visited.has(cursor) || visited.size >= boundary.size) throw new JjDescribeContentError();
      visited.add(cursor);
      const edge = edgesByRevision.get(cursor);
      if (!edge || edge.predecessors.length !== 1) throw new JjDescribeContentError();
      path.push(edge.operationId);
      cursor = edge.predecessors[0]!;
    }
    if (originals.get(cursor)!.logicalId !== witness.logicalId) throw new JjDescribeContentError();
    covered.add(cursor);
    origins.set(witness.revisionId, cursor);
    operationPaths.set(witness.revisionId, path);
  }
  if (covered.size !== originals.size) throw new JjDescribeContentError();
  return { origins, operationPaths, originalCount: originals.size };
}

/** Requires one visible output per original before authoring effects can be admitted. */
export async function readDescribeBranchCorrespondence(
  read: NativeRead,
  operationId: string,
  before: JjDescribeContentScope,
  after: JjDescribeContentScope,
  operationIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const evidence = await readNativeBranchEvidence(read, operationId, before, after, operationIds);
  if (evidence.origins.size !== evidence.originalCount) throw new JjDescribeContentError();
  return evidence.origins;
}

/** Reads the selected branch and isolates command-authored text when native effects fork it. */
export async function readDescribeBranchReadback(
  read: NativeRead,
  operationId: string,
  before: JjDescribeContentScope,
  after: JjDescribeContentScope,
  operationIds: readonly string[],
  selected: { originalRevisionId: string; commandOperationId: string | undefined },
): Promise<{ correspondence: ReadonlyMap<string, string> | null; revisionId: string }> {
  const evidence = await readNativeBranchEvidence(read, operationId, before, after, operationIds);
  if (evidence.origins.size === evidence.originalCount)
    return {
      correspondence: evidence.origins,
      revisionId: describedRevisionId(evidence.origins, selected.originalRevisionId),
    };
  const command = selected.commandOperationId;
  if (command === undefined || !operationIds.includes(command)) throw new JjDescribeContentError();
  const candidates = [...evidence.origins].filter(
    ([revisionId, original]) =>
      original === selected.originalRevisionId &&
      evidence.operationPaths.get(revisionId)!.includes(command),
  );
  if (candidates.length !== 1) throw new JjDescribeContentError();
  return { correspondence: null, revisionId: candidates[0]![0] };
}

/** Resolves the selected original only after the full visible correspondence has been proved. */
export function describedRevisionId(
  correspondence: ReadonlyMap<string, string>,
  originalRevisionId: string,
): string {
  const matches = [...correspondence].filter(([, original]) => original === originalRevisionId);
  if (matches.length !== 1) throw new JjDescribeContentError();
  return matches[0]![0];
}
