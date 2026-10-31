/** Attests complete resolved native inventories at pinned operations for Describe. */
import { createHash } from "node:crypto";
import type { ExtensionVcsMutationRevision } from "hunkdiff/extension";
import { describeBranchIdentity } from "./mutationDescribeIdentity";

type NativeRead = (args: readonly string[]) => Promise<string>;

export interface JjDescribeContentWitness {
  operationId: string;
  revisionId: string;
  logicalId: string;
  description: string;
  tree: string;
  parents: { revisionId: string; logicalId: string; tree: string }[];
  isWorkingCopy: boolean;
  hasConflict: boolean;
  isDivergent: boolean;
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
  expectedBranches: ReadonlyMap<string, string>;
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
  const physical = new Set<string>();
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
    if (!revision.logicalId || physical.has(revision.revisionId) || revision.hasConflict) {
      throw new JjDescribeContentError();
    }
    physical.add(revision.revisionId);
    witnesses.push({
      operationId,
      revisionId: revision.revisionId,
      logicalId: revision.logicalId,
      description: revision.description,
      tree: await tree(revision.revisionId),
      parents: await Promise.all(
        revision.parents.map(async (parent) => ({
          revisionId: parent.revisionId,
          logicalId: parent.logicalId ?? parent.revisionId,
          tree: await tree(parent.revisionId),
        })),
      ),
      isWorkingCopy: revision.isWorkingCopy,
      hasConflict: revision.hasConflict,
      isDivergent: revision.isDivergent,
      isImmutable: revision.isImmutable,
      isEmpty: revision.isEmpty,
      isRoot: revision.isRoot,
    });
  }
  return { witnesses };
}

/** Checks that an exact selected read agrees with the complete witness at the same operation. */
export function describeRevisionMatchesWitness(
  scope: JjDescribeContentScope,
  operationId: string,
  revision: ExtensionVcsMutationRevision,
  expectedRevisionId: string,
): boolean {
  const witness = scope.witnesses.find((member) => member.revisionId === expectedRevisionId);
  return (
    witness !== undefined &&
    witness.operationId === operationId &&
    revision.revisionId === expectedRevisionId &&
    revision.logicalId === witness.logicalId &&
    revision.description === witness.description &&
    revision.isWorkingCopy === witness.isWorkingCopy &&
    revision.isEmpty === witness.isEmpty &&
    revision.hasConflict === witness.hasConflict &&
    revision.isDivergent === witness.isDivergent &&
    revision.isImmutable === witness.isImmutable &&
    revision.isRoot === witness.isRoot &&
    JSON.stringify(
      revision.parents.map((parent) => [parent.revisionId, parent.logicalId ?? parent.revisionId]),
    ) === JSON.stringify(witness.parents.map((parent) => [parent.revisionId, parent.logicalId]))
  );
}

/** Compares complete content and ordered physical lineage through an attested original-branch mapping. */
export function describeContentShape(
  scope: JjDescribeContentScope,
  correspondence: ReadonlyMap<string, string>,
  editorOriginalId?: string,
): string {
  const key = (id: string) => {
    const original = correspondence.get(id);
    if (original === undefined) throw new JjDescribeContentError();
    return original;
  };
  return JSON.stringify(
    scope.witnesses
      .map(({ revisionId, operationId: _operation, parents, ...witness }) => ({
        ...witness,
        revisionId: key(revisionId),
        parents: parents.map((parent) => ({
          ...parent,
          revisionId: describeBranchIdentity(correspondence, parent.revisionId),
        })),
        ...(key(revisionId) === editorOriginalId ? { description: "<editor-authored>" } : {}),
      }))
      .sort((a, b) => (a.revisionId < b.revisionId ? -1 : a.revisionId > b.revisionId ? 1 : 0)),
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
