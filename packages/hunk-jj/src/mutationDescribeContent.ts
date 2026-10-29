/** Attests complete resolved native inventories at pinned operations for Describe. */
import { createHash } from "node:crypto";
import type { ExtensionVcsMutationRevision } from "hunkdiff/extension";

type NativeRead = (args: readonly string[]) => Promise<string>;

export interface JjDescribeContentWitness {
  operationId: string;
  revisionId: string;
  logicalId: string;
  description: string;
  tree: string;
  parents: { logicalId: string; tree: string }[];
  isWorkingCopy: boolean;
  hasConflict: boolean;
  isImmutable: boolean;
  isEmpty: boolean;
  isRoot: boolean;
}
export interface JjDescribeContentScope {
  witnesses: JjDescribeContentWitness[];
}
export interface JjDescribeContentPlan {
  original: JjDescribeContentScope;
  before: JjDescribeContentScope;
  expected: JjDescribeContentScope;
  configuration: string;
  pendingFingerprint: string;
}

/** Records why incomplete, ambiguous or unsupported native content cannot authorize Save. */
export class JjDescribeContentError extends Error {
  constructor() {
    super("The complete native description/content profile could not be verified.");
  }
}

const ENTRY_TEMPLATE =
  '"[" ++ stringify(path).escape_json() ++ "," ++ file_type.escape_json() ++ "," ++ executable ++ "," ++ stringify(normal_value).escape_json() ++ "," ++ conflict ++ "]\\n"';
const PATH_TEMPLATE = 'stringify(path).escape_json() ++ "\\n"';

/** Parses only complete native records, retaining escaped newline/control filenames as data. */
function records(text: string): unknown[] {
  if (text !== "" && !text.endsWith("\n")) throw new JjDescribeContentError();
  return text === ""
    ? []
    : text
        .slice(0, -1)
        .split("\n")
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            throw new JjDescribeContentError();
          }
        });
}

/** Compares a structured entry inventory with independently requested full path membership. */
async function readTree(
  read: NativeRead,
  operationId: string,
  revisionId: string,
): Promise<string> {
  const base = ["--at-op", operationId, "file", "list", "-r", `commit_id(${revisionId})`];
  const [entryText, pathText] = await Promise.all([
    read([...base, "-T", ENTRY_TEMPLATE]),
    read([...base, "-T", PATH_TEMPLATE]),
  ]);
  const entries = records(entryText);
  const paths = records(pathText);
  if (entries.length !== paths.length || entries.length > 100_000)
    throw new JjDescribeContentError();
  const seen = new Set<string>();
  const canonical = entries
    .map((value) => {
      if (!Array.isArray(value) || value.length !== 5) throw new JjDescribeContentError();
      const [path, type, executable, object, conflict] = value;
      if (
        typeof path !== "string" ||
        path === "" ||
        seen.has(path) ||
        (type !== "file" && type !== "symlink") ||
        typeof executable !== "boolean" ||
        typeof object !== "string" ||
        !/^[0-9a-f]{40,128}$/.test(object) ||
        conflict !== false ||
        (type === "symlink" && executable)
      )
        throw new JjDescribeContentError();
      seen.add(path);
      return [path, type, executable, object] as const;
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (
    paths.some((path) => typeof path !== "string") ||
    new Set(paths).size !== paths.length ||
    JSON.stringify([...paths].sort()) !== JSON.stringify(canonical.map(([path]) => path))
  ) {
    throw new JjDescribeContentError();
  }
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** Reads every affected target/working-copy descendant and ordered parent content at the same pin. */
export async function readDescribeContentScope(
  read: NativeRead,
  operationId: string,
  revisions: readonly ExtensionVcsMutationRevision[],
): Promise<JjDescribeContentScope> {
  if (revisions.length > 1_000) throw new JjDescribeContentError();
  const logical = new Set<string>();
  const trees = new Map<string, Promise<string>>();
  const tree = (revisionId: string) => {
    let result = trees.get(revisionId);
    if (!result) {
      result = readTree(read, operationId, revisionId);
      trees.set(revisionId, result);
    }
    return result;
  };
  const witnesses: JjDescribeContentWitness[] = [];
  for (const revision of revisions) {
    if (
      !revision.logicalId ||
      logical.has(revision.logicalId) ||
      revision.hasConflict ||
      revision.isDivergent
    ) {
      throw new JjDescribeContentError();
    }
    logical.add(revision.logicalId);
    witnesses.push({
      operationId,
      revisionId: revision.revisionId,
      logicalId: revision.logicalId,
      description: revision.description,
      tree: await tree(revision.revisionId),
      parents: await Promise.all(
        revision.parents.map(async (parent) => ({
          logicalId: parent.logicalId ?? parent.revisionId,
          tree: await tree(parent.revisionId),
        })),
      ),
      isWorkingCopy: revision.isWorkingCopy,
      hasConflict: revision.hasConflict,
      isImmutable: revision.isImmutable,
      isEmpty: revision.isEmpty,
      isRoot: revision.isRoot,
    });
  }
  return { witnesses };
}

/** Ignores dry-run commit identities, comparing complete membership/content/ordered lineage instead. */
export function describeContentShape(
  scope: JjDescribeContentScope,
  editorLogicalId?: string,
): string {
  return JSON.stringify(
    scope.witnesses
      .map(({ revisionId: _revision, operationId: _operation, ...witness }) =>
        witness.logicalId === editorLogicalId
          ? { ...witness, description: "<editor-authored>" }
          : witness,
      )
      .sort((a, b) => (a.logicalId < b.logicalId ? -1 : a.logicalId > b.logicalId ? 1 : 0)),
  );
}

/** Verifies the original selected content and lineage before a new preview can use its raw text. */
export function originalDescribeContentMatches(
  original: JjDescribeContentScope,
  before: JjDescribeContentScope,
  sourceId: string,
): boolean {
  const left = original.witnesses.find((witness) => witness.revisionId === sourceId);
  const right = before.witnesses.find((witness) => witness.revisionId === sourceId);
  return (
    left !== undefined &&
    right !== undefined &&
    left.description === right.description &&
    left.tree === right.tree &&
    JSON.stringify(left.parents) === JSON.stringify(right.parents)
  );
}
