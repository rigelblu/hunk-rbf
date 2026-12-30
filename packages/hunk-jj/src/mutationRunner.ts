/**
 * Prepares and applies history changes by running plain `jj` processes.
 *
 * A history command asks to abandon, create, describe, edit, squash, rebase or recover an
 * operation. `prepare` reads the facts, asks the kind for a plan, previews it with a dry run that jj
 * never makes current, and returns the kind's words for the confirm step.
 * `apply` checks that nothing moved since that preview, lets the host run the
 * command once, reads back what jj recorded and asks the kind for a verdict.
 *
 * This module owns every process and every read. A kind module owns the
 * arguments and the wording, and stays pure. The host owns the terminal, the
 * confirmation and the rule that one mutation runs at a time. Recovery rests
 * on jj's own operation log: nothing here keeps state outside the repository.
 */
import {
  supportsDescribeProfile,
  describeProfileId,
  supportsDescribePlatform,
} from "./mutationDescribeProfile";
import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isValidUtf16, utf8Receipt } from "@hunk/vcs/utf8";
import {
  captureNativeEnvironment,
  sameNativeEnvironment,
  type NativeEnvironment,
} from "@hunk/vcs/native-environment";
import {
  readEditorMetadata,
  readEditorMetadataPolicy,
  discardableRevisions,
  editorMetadataMatches,
  type EditorMetadata,
  type EditorMetadataPolicy,
} from "./mutationDescribeEditorMetadata";
import {
  readDescribeContentScope,
  describeContentShape,
  describeRevisionMatchesWitness,
  originalDescribeContentMatches,
  JjDescribeContentError,
  type JjDescribeContentScope,
  type JjDescribeContentPlan,
} from "./mutationDescribeContent";
import {
  readDescribeBranchCorrespondence,
  readDescribeBranchReadback,
  describedRevisionId,
} from "./mutationDescribeBranches";
import { describeBranchIdentity } from "./mutationDescribeIdentity";
import {
  createDescriptionWorkRegistry,
  descriptionReadCompletion,
  descriptionWorkSettlement,
  type JjDescriptionWork,
  type JjDescriptionCommandWork,
} from "./mutationDescriptionWork";
import { runAbortableCommand } from "@hunk/vcs/async-process";
import type {
  ExtensionVcsDescriptionObservation,
  ExtensionVcsDescriptionReadResult,
  ExtensionVcsDescribeReadback,
  ExtensionVcsMutationBookmarkChange,
  ExtensionVcsMutationCapability,
  ExtensionVcsMutationChange,
  ExtensionVcsMutationFacts,
  ExtensionVcsMutationFileState,
  ExtensionVcsMutationOperation,
  ExtensionVcsMutationPreparation,
  ExtensionVcsMutationProjection,
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationRequest,
  ExtensionVcsMutationResult,
  ExtensionVcsMutationRevision,
  ExtensionVcsMutationRevisionChange,
  ExtensionVcsMutationRevisionRef,
  ExtensionVcsMutationRevisionState,
} from "hunkdiff/extension";
import {
  isJjMutationRefusal,
  type JjDryRun,
  type JjAbandonCommand,
  type JjChangedFiles,
  type JjRecoveryProof,
  type JjMutationKind,
  type JjMutationPlan,
  type JjDescribeJudgmentEvidence,
} from "./mutationKind";
import { recoveryEffectKey } from "./mutationRecovery";
import { JJ_MUTATION_KINDS, listJjMutationKinds } from "./mutationKinds";

/** The lowest jj the mutation tests have passed on. */
export const JJ_MUTATION_MINIMUM_VERSION = "0.46.0";

/** How far back the read-back looks for the operation the facts were read at. */
const OPERATION_READ_LIMIT = 200;
/** How long the read-back after a command may take. It runs on its own clock, so a stopped command is still read. */
const READ_BACK_TIMEOUT_MS = 30_000;
const COMMAND_WORD_PATTERN = /^[a-z][a-z-]*$/;
/** How many change ids one revset names, so a large rebase never outgrows the command line. */
const CHANGE_ID_CHUNK_SIZE = 300;
/** How many addresses one question holds. Each stands in it twice, and Windows allows 32,767 characters. */
const ADDRESS_CHUNK_SIZE = 100;
const COMMIT_ID_PATTERN = /^[0-9a-f]{40,64}$/;
const CHANGE_ID_PATTERN = /^[a-z]{8,64}$/;
const OPERATION_ID_PATTERN = /^[0-9a-f]{8,128}$/;
/** Any line jj prints for an operation it wrote and did not make current, snapshot or not. */
const UNCOMMITTED_LINE_PATTERN =
  /^(Snapshot operation|Operation) left uncommitted because --no-integrate-operation was requested: ([0-9a-f]+)/gm;
const GIT_IMPORT_WAITING_REASON =
  "Git has changes JJ has not read yet. Run `jj git import`, then try again.";
const STALE_WORKING_COPY_PATTERN = /working copy is stale/i;

/** One JSON object per revision, so descriptions and bookmark names survive any character. */
const REVISION_TEMPLATE =
  '"{\\"c\\":\\"" ++ commit_id ++ "\\",\\"g\\":\\"" ++ change_id ++ "\\",\\"p\\":[" ++ ' +
  'parents.map(|p| "[\\"" ++ p.commit_id() ++ "\\",\\"" ++ p.change_id() ++ "\\"]").join(",") ++ ' +
  '"],\\"d\\":" ++ description.escape_json() ++ ",\\"e\\":" ++ empty ++ ",\\"x\\":" ++ conflict ++ ' +
  '",\\"v\\":" ++ divergent ++ ",\\"w\\":" ++ current_working_copy ++ ",\\"i\\":" ++ immutable ++ ' +
  '",\\"r\\":" ++ root ++ ",\\"h\\":" ++ hidden ++ ",\\"b\\":[" ++ ' +
  'local_bookmarks.map(|b| b.name().escape_json()).join(",") ++ "],\\"rb\\":[" ++ ' +
  'remote_bookmarks.map(|b| "[" ++ b.name().escape_json() ++ "," ++ b.remote().escape_json() ++ "]").join(",") ++ ' +
  '"],\\"ws\\":[" ++ working_copies.map(|w| w.name().escape_json()).join(",") ++ "]}\\n"';

const OPERATION_TEMPLATE =
  '"{\\"o\\":\\"" ++ id ++ "\\",\\"s\\":" ++ snapshot ++ ",\\"d\\":" ++ description.escape_json() ++ ' +
  '",\\"a\\":" ++ attributes.escape_json() ++ ",\\"p\\":[" ++ ' +
  'parents.map(|p| "\\"" ++ p.id() ++ "\\"").join(",") ++ "]}\\n"';

/**
 * JJ 0.48 stopped exporting bookmarks to Git from a command run with `--ignore-working-copy`. The
 * next plain command exports them first, as an operation with exactly this description.
 */
const REF_EXPORT_DESCRIPTION = "export git refs";

/** A commit's id, change id, its unique letters and first description line, as one JSON object. */
const COMMIT_NAME_TEMPLATE =
  '"{\\"c\\":\\"" ++ commit_id ++ "\\",\\"g\\":\\"" ++ change_id.shortest(8) ++ "\\",\\"u\\":\\"" ++ change_id.shortest() ++ "\\",\\"d\\":" ++ description.first_line().escape_json() ++ "}\\n"';
/** The number history's row puts behind a divergent change id, for a commit that has a row. */
const ROW_NUMBER_TEMPLATE =
  'if(hidden, "", "{\\"c\\":\\"" ++ commit_id ++ "\\",\\"n\\":\\"" ++ if(divergent, "/" ++ change_offset) ++ "\\"}\\n")';
/** A commit id as JJ writes it into an operation's description. */
const COMMIT_ID_IN_DESCRIPTION = /\b[0-9a-f]{40}\b/g;
/** Most commit ids named per question; a description naming more keeps the rest short. */
const MAX_NAMED_COMMITS = 8;
/** Most Undos and Redos followed back to the operation whose effect they restored. */
const MAX_RESTORE_HOPS = 32;
/** An Undo's or Redo's description, which names only the operation whose state it restored. */
const RESTORE_DESCRIPTION = /^(?:undo|redo): restore to operation ([0-9a-f]{8,128})$/;
/** An operation id in a description, captured down to the 12 characters worth showing. */
const OPERATION_ID_IN_DESCRIPTION = /\boperation ([0-9a-f]{12})[0-9a-f]{0,116}\b/g;

const BOOKMARK_TEMPLATE =
  '"{\\"n\\":" ++ name.escape_json() ++ ",\\"r\\":" ++ if(remote, remote.escape_json(), "null") ++ ' +
  '",\\"x\\":" ++ conflict ++ ",\\"t\\":[" ++ ' +
  'added_targets.map(|c| "[\\"" ++ c.commit_id() ++ "\\",\\"" ++ c.change_id() ++ "\\"]").join(",") ++ ' +
  '"]}\\n"';

export interface JjMutationRunnerOptions {
  jjExecutable?: string;
  /** The environment for jj's reads. Absent: jj inherits Hunk's, so it reads the user's configuration. */
  env?: Record<string, string | undefined>;
}

/** Where and how one call runs jj. */
interface JjSession {
  jjExecutable: string;
  env?: Record<string, string | undefined>;
  cwd: string;
  signal?: AbortSignal;
  /** Recovery reads refuse divergent heads instead of letting JJ integrate them. */
  preserveOperationHeads?: boolean;
  descriptionWork?: JjDescriptionWork;
  observations?: ReadonlyMap<string, DescriptionOriginal>;
  original?: DescriptionOriginal;
}

/** Frozen original data retained independently by observations and prepared handles. */
interface DescriptionOriginal {
  observation: ExtensionVcsDescriptionObservation;
  cwd: string;
  configuration: string;
  content: JjDescribeContentScope;
  readId: string;
  nativeEnv: NativeEnvironment;
}

/** One observed revision, plus whether jj still shows it. */
interface ObservedRevision extends ExtensionVcsMutationRevision {
  isHidden: boolean;
}

/** What the working copy holds that jj has not recorded. */
interface PendingRead {
  files: ExtensionVcsMutationFileState;
  isStale: boolean;
  /** A digest of the pending content, so a file saved again under the same name is not "the same". */
  fingerprint: string;
  /**
   * Git moved a ref jj has not read. The next jj command would import it, and that import can
   * hide or abandon revisions nobody chose, so no preview, check or run goes ahead with it waiting.
   */
  isImportWaiting: boolean;
  snapshotId?: string;
}

/** Everything `apply` needs from a preparation that reached the confirm step. */
interface PreparedMutation {
  kind: JjMutationKind;
  plan: JjMutationPlan;
  prepared: ExtensionVcsMutationPrepared;
  /** The command's arguments, each revision already addressed and checked against the facts. */
  args: string[];
  /** Each address in `args` with the exact revision it must name. */
  addresses: ResolvedAddress[];
  /** The jj subcommand, which the command's own operation is recognised by. */
  commandWord: string;
  fingerprint: string;
  /** What an Abandon of this workspace's working copy takes with it. */
  abandonedFiles?: AbandonedFiles;
  recovery?: JjRecoveryProof;
  descriptionOriginal?: DescriptionOriginal;
  descriptionContent?: JjDescribeContentPlan;
  descriptionMetadata?: {
    metadata: EditorMetadata[];
    policy: EditorMetadataPolicy;
    bookmarks: string;
  };
}

function isDescriptionRequest(
  request: ExtensionVcsMutationRequest,
): request is Extract<ExtensionVcsMutationRequest, { kind: "describe" | "describe-editor" }> {
  return request.kind === "describe" || request.kind === "describe-editor";
}

/** One revision address handed to jj, and the exact revision it has to resolve to. */
interface ResolvedAddress {
  address: string;
  revisionId: string;
}

/** A refusal jj caused, carrying its own text for Details. */
class JjReadError extends Error {
  constructor(
    message: string,
    readonly providerText: string,
  ) {
    super(message);
  }
}

/** Runs jj and returns its output without judging the exit code. */
async function runJj(
  session: JjSession,
  args: readonly string[],
  options: { stdin?: Uint8Array; keepSigningConfig?: boolean } = {},
) {
  if (session.descriptionWork?.done) throw new Error("The description read scope is closed.");
  // `ui.quiet` in the user's configuration would hide the lines the runner reads its operation ids from.
  const command = [
    session.jjExecutable,
    "--no-pager",
    "--color",
    "never",
    "--config",
    "ui.quiet=false",
    // A wrapped line would break the one-record-per-line reads.
    "--config",
    "ui.log-word-wrap=false",
    // A read or a dry run keeps no commit, so it must never start the user's signing helper.
    ...(options.keepSigningConfig ? [] : ["--config", "signing.behavior=drop"]),
    ...(session.preserveOperationHeads &&
    !args.includes("--version") &&
    !args.some((arg) => /^--at-(?:op|operation)(?:=|$)/.test(arg))
      ? ["--at-op", "@"]
      : []),
    ...args,
  ];
  return runNativeRead(session, command, options.stdin);
}

/** Retains each read/helper process in its original description settlement scope. */
async function runNativeRead(session: JjSession, command: string[], stdin?: Uint8Array) {
  if (session.descriptionWork?.done) throw new Error("The description read scope is closed.");
  const work = session.descriptionWork;
  const native: JjDescriptionCommandWork | undefined = work
    ? { joined: false, closed: false }
    : undefined;
  if (native) work!.commands.push(native);
  const task = runAbortableCommand(command, {
    cwd: session.cwd,
    env: session.env,
    signal: session.signal,
    ...(stdin === undefined ? {} : { stdin }),
    ...(work
      ? {
          strictUtf8: true,
          requireSettlement: true,
          onSpawn: (pid: number) => {
            native!.pid = pid;
          },
          onJoined: (closed: boolean) => {
            native!.joined = true;
            native!.closed = closed;
          },
        }
      : {}),
  });
  if (native)
    native.task = task.then(
      () => undefined,
      () => undefined,
    );
  try {
    return await task;
  } finally {
    if (native && native.pid === undefined) {
      native.joined = true;
      native.closed = true;
    }
  }
}

/**
 * Gives the answer of one read that ran beside others, or throws its failure.
 *
 * Reads that don't need each other's answer start together, under `Promise.allSettled`, so that no
 * `jj` outlives the step that asked. Their caller then looks at them in the order it would have
 * asked them one by one, and judges each before the next. A refusal that an earlier answer calls
 * for therefore wins over the failure of a later read, whichever ended first.
 */
function answerOf<T>(read: PromiseSettledResult<T>): T {
  if (read.status === "rejected") throw read.reason;
  return read.value;
}

/** Joins jj's two streams the way a terminal would show them. */
function jjText(result: { stdout: string; stderr: string }): string {
  return [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n");
}

/** Runs a read that never touches the working copy, and fails with jj's text. */
async function readJj(session: JjSession, args: readonly string[]): Promise<string> {
  const result = await runJj(session, ["--ignore-working-copy", ...args]);
  if (result.exitCode !== 0) {
    const text = jjText(result);
    throw new JjReadError(
      session.preserveOperationHeads && /resolved to more than one operation/i.test(text)
        ? "The repository has multiple operation heads. Reconcile them with JJ before using Undo or Redo."
        : "JJ could not read the repository.",
      text,
    );
  }
  return result.stdout;
}

/** Parses one JSON object per line. Text that is not what the template wrote is a refusal, never a crash. */
function parseJsonLines<T>(text: string): T[] {
  try {
    return text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as T);
  } catch {
    throw new JjReadError("JJ's output was not what Hunk expects.", text.slice(0, 2000));
  }
}

/** Compares dotted versions numerically: "0.46.0" is not below "0.46.0". */
function isVersionBelow(version: string, minimum: string): boolean {
  const parse = (value: string) => value.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [left, right] = [parse(version), parse(minimum)];
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

/** Reads the installed jj's version, for example "0.46.0". */
async function readJjVersion(session: JjSession): Promise<string> {
  const result = await runJj(session, ["--version"]);
  const version = /\b(\d+\.\d+\.\d+)/.exec(result.stdout)?.[1];
  if (result.exitCode !== 0 || !version) {
    throw new JjReadError("Hunk could not read the jj version.", jjText(result));
  }
  return version;
}

/** Reads the repository's current operation without recording the working copy. */
async function readCurrentOperation(session: JjSession): Promise<string> {
  const id = (await readJj(session, ["op", "log", "--no-graph", "-n", "1", "-T", "id"])).trim();
  if (!OPERATION_ID_PATTERN.test(id)) throw new JjReadError("JJ named no current operation.", id);
  return id;
}

interface RevisionRecord {
  c: string;
  g: string;
  p: [string, string][];
  d: string;
  e: boolean;
  x: boolean;
  v: boolean;
  w: boolean;
  i: boolean;
  r: boolean;
  h: boolean;
  b: string[];
  rb: [string, string][];
  ws: string[];
}

/** Turns one record of `REVISION_TEMPLATE` into the revision it describes. */
function toObservedRevision(record: RevisionRecord): ObservedRevision {
  return {
    revisionId: record.c,
    logicalId: record.g,
    parents: record.p.map(([revisionId, logicalId]) => ({ revisionId, logicalId })),
    description: record.d,
    isEmpty: record.e,
    hasConflict: record.x,
    isDivergent: record.v,
    isWorkingCopy: record.w,
    isImmutable: record.i,
    isRoot: record.r,
    isHidden: record.h,
    bookmarks: [
      ...record.b.map((name) => ({ name })),
      // A colocated repository mirrors every local bookmark to the `git` remote; that is not a remote of the user's.
      ...record.rb
        .filter(([, remote]) => remote !== "git")
        .map(([name, remote]) => ({ name, remote })),
    ],
    // JJ names no workspace in a repository that has only one.
    workspaceNames: [...new Set(record.ws)].sort(),
  };
}

/** Reads the revisions a revset names, as they stood at one operation. */
async function readRevisions(
  session: JjSession,
  operationId: string,
  revset: string,
): Promise<ObservedRevision[]> {
  const output = await readJj(session, [
    "--at-op",
    operationId,
    "log",
    "--no-graph",
    "-r",
    revset,
    "-T",
    REVISION_TEMPLATE,
  ]);
  if (session.descriptionWork && output !== "" && !output.endsWith("\n"))
    throw new JjDescribeContentError();
  const records = parseJsonLines<RevisionRecord>(output);
  if (
    session.descriptionWork &&
    records.some(
      (record) =>
        !COMMIT_ID_PATTERN.test(record.c) ||
        !CHANGE_ID_PATTERN.test(record.g) ||
        [record.e, record.x, record.v, record.w, record.i, record.r, record.h].some(
          (value) => typeof value !== "boolean",
        ) ||
        !Array.isArray(record.p) ||
        record.p.some(
          (parent) =>
            !Array.isArray(parent) ||
            parent.length !== 2 ||
            !COMMIT_ID_PATTERN.test(parent[0]) ||
            !CHANGE_ID_PATTERN.test(parent[1]),
        ) ||
        !Array.isArray(record.b) ||
        record.b.some((name) => typeof name !== "string") ||
        !Array.isArray(record.rb) ||
        record.rb.some(
          (bookmark) =>
            !Array.isArray(bookmark) ||
            bookmark.length !== 2 ||
            bookmark.some((value) => typeof value !== "string"),
        ),
    )
  )
    throw new JjDescribeContentError();
  if (
    session.descriptionWork &&
    records.some((record) => typeof record.d !== "string" || !isValidUtf16(record.d))
  ) {
    throw new TypeError("Invalid description text encoding.");
  }
  return records.map(toObservedRevision);
}

/** Reads this workspace's working copy as it stood at one operation. */
async function readWorkingCopy(
  session: JjSession,
  operationId: string,
): Promise<ExtensionVcsMutationRevision | null> {
  const [revision] = await readRevisions(session, operationId, "@");
  return revision ? toPublicRevision(revision) : null;
}

/** Hashes effective native configuration without exposing its values in result diagnostics. */
async function readDescriptionConfiguration(session: JjSession): Promise<string> {
  const result = await runJj(
    session,
    [
      "--ignore-working-copy",
      "config",
      "list",
      "--include-defaults",
      "-T",
      'name ++ "=" ++ stringify(value) ++ "\\n"',
    ],
    { keepSigningConfig: true },
  );
  if (result.exitCode !== 0) throw new JjDescribeContentError();
  return createHash("sha256").update(result.stdout).digest("hex");
}

/** Attests complete structured revision membership independently before deriving any Describe scope. */
async function readDescriptionMembers(
  session: JjSession,
  operationId: string,
  revset: string,
): Promise<ExtensionVcsMutationRevision[]> {
  const members = await readRevisions(session, operationId, revset);
  const membership = await readJj(session, [
    "--at-op",
    operationId,
    "log",
    "--no-graph",
    "-r",
    revset,
    "-T",
    'commit_id ++ "\\n"',
  ]);
  if (!membership.endsWith("\n") || members.some((member) => member.isHidden))
    throw new JjDescribeContentError();
  const ids = membership.slice(0, -1).split("\n");
  if (
    ids.some((id) => !COMMIT_ID_PATTERN.test(id)) ||
    new Set(ids).size !== ids.length ||
    new Set(members.map((member) => member.revisionId)).size !== members.length ||
    JSON.stringify([...ids].sort()) !==
      JSON.stringify(members.map((member) => member.revisionId).sort())
  )
    throw new JjDescribeContentError();
  return members.map(toPublicRevision);
}

/** Reads full visible cohorts for the exact source/working-copy descendants or a retained affected scope. */
async function readDescriptionContent(
  session: JjSession,
  operationId: string,
  sourceId: string,
  origins?: JjDescribeContentScope,
): Promise<JjDescribeContentScope> {
  if (!COMMIT_ID_PATTERN.test(sourceId)) throw new JjDescribeContentError();
  if (origins && !origins.witnesses.some((witness) => witness.revisionId === sourceId))
    throw new JjDescribeContentError();
  let logicalIds: string[];
  if (origins) {
    logicalIds = [...new Set(origins.witnesses.map((witness) => witness.logicalId))];
  } else {
    const target = await readRevisionById(session, operationId, sourceId);
    if (!target || target.isHidden) throw new JjDescribeContentError();
    const affected = await readDescriptionMembers(
      session,
      operationId,
      `descendants(commit_id(${sourceId})) | descendants(@)`,
    );
    logicalIds = [...new Set(affected.map((revision) => revision.logicalId!))];
  }
  if (
    !logicalIds.length ||
    logicalIds.length > 1_000 ||
    logicalIds.some((id) => !id || !CHANGE_ID_PATTERN.test(id))
  )
    throw new JjDescribeContentError();
  const revisions: ExtensionVcsMutationRevision[] = [];
  for (let start = 0; start < logicalIds.length; start += CHANGE_ID_CHUNK_SIZE) {
    const revset = logicalIds
      .slice(start, start + CHANGE_ID_CHUNK_SIZE)
      .map((id) => `change_id(${id})`)
      .join(" | ");
    revisions.push(...(await readDescriptionMembers(session, operationId, revset)));
  }
  return readDescribeContentScope((args) => readJj(session, args), operationId, revisions);
}

/** Resolves the exact nonintegrated status snapshot and requires its only parent to be the captured head. */
async function describeSnapshotOperations(
  session: JjSession,
  before: string,
  snapshot: string | undefined,
): Promise<string[]> {
  if (!snapshot) return [];
  const records = parseJsonLines<{ o: string; s: boolean; p: string[] }>(
    await readJj(session, [
      "--at-op",
      snapshot,
      "op",
      "log",
      "--no-graph",
      "-n",
      "1",
      "-T",
      OPERATION_TEMPLATE,
    ]),
  );
  const record = records[0];
  if (
    records.length !== 1 ||
    !record ||
    !record.o.startsWith(snapshot) ||
    !/^[0-9a-f]{128}$/.test(record.o) ||
    record.s !== true ||
    !Array.isArray(record.p) ||
    record.p.length !== 1 ||
    record.p[0] !== before
  )
    throw new JjDescribeContentError();
  return [record.o];
}

/** Drops the runner's own bookkeeping before a revision leaves this module. */
function toPublicRevision({
  isHidden: _isHidden,
  ...revision
}: ObservedRevision): ExtensionVcsMutationRevision {
  return revision;
}

/** Reads one revision by its exact id. Null when jj does not know the id. */
async function readRevisionById(
  session: JjSession,
  operationId: string,
  revisionId: string,
): Promise<ObservedRevision | null> {
  if (!COMMIT_ID_PATTERN.test(revisionId)) return null;
  try {
    return (await readRevisions(session, operationId, `commit_id(${revisionId})`))[0] ?? null;
  } catch (error) {
    if (error instanceof JjReadError) return null;
    throw error;
  }
}

/** The revisions each address names, as JJ resolves it at one operation under its settings now. */
type NamedRevisions = ReadonlyMap<string, readonly ObservedRevision[]>;

/** Addresses one exact version of a revision. */
const commitAddress = (revisionId: string) => `commit_id(${revisionId})`;
/** Addresses a revision by its change, whichever version of it is current. */
const changeAddress = (logicalId: string) => `change_id(${logicalId})`;

/**
 * Asks with one question which revisions each address names.
 *
 * JJ itself resolves every address and marks the rows it names, so the answer is the one that each
 * address would get alone. That matters because the user's `revset-aliases` can redefine even
 * `change_id()`: a row that merely has the right change id proves nothing. An address that names
 * nothing, such as an unknown commit, has no rows. Null when JJ refuses the question as a whole,
 * and then each address has to be asked for by itself.
 */
async function readNamedRevisions(
  session: JjSession,
  operationId: string,
  addresses: readonly string[],
): Promise<NamedRevisions | null> {
  const asked = [...new Set(addresses)];
  const named = new Map<string, ObservedRevision[]>(asked.map((address) => [address, []]));
  try {
    for (let start = 0; start < asked.length; start += ADDRESS_CHUNK_SIZE) {
      const chunk = asked.slice(start, start + ADDRESS_CHUNK_SIZE);
      const marks = chunk.map(
        (address) => `if(self.contained_in(${JSON.stringify(address)}), "1", "0")`,
      );
      const output = await readJj(session, [
        "--at-op",
        operationId,
        "log",
        "--no-graph",
        "-r",
        chunk.join("|"),
        "-T",
        `${marks.join(" ++ ")} ++ ${REVISION_TEMPLATE}`,
      ]);
      for (const line of output.split("\n").filter(Boolean)) {
        const [record] = parseJsonLines<RevisionRecord>(line.slice(chunk.length));
        if (!record) throw new JjReadError("JJ's output was not what Hunk expects.", line);
        chunk.forEach((address, index) => {
          if (line[index] === "1") named.get(address)!.push(toObservedRevision(record));
        });
      }
    }
  } catch (error) {
    if (error instanceof JjReadError) return null;
    throw error;
  }
  return named;
}

/** Lists every address a chosen revision can need: its exact version, and its change. */
function addressesOfRef({ revisionId, logicalId }: ExtensionVcsMutationRevisionRef): string[] {
  if (!COMMIT_ID_PATTERN.test(revisionId)) return [];
  return logicalId && CHANGE_ID_PATTERN.test(logicalId)
    ? [commitAddress(revisionId), changeAddress(logicalId)]
    : [commitAddress(revisionId)];
}

/**
 * Reads the working-copy file changes jj has not recorded.
 *
 * `jj --no-integrate-operation status` writes a snapshot jj never makes
 * current. The pending paths are the difference between `@` at the given
 * operation and `@` at that snapshot. Plain `status` output is not used: it
 * also lists files `@` already recorded.
 */
async function readPendingFiles(session: JjSession, operationId: string): Promise<PendingRead> {
  const read = (
    files: ExtensionVcsMutationFileState,
    extra: Partial<PendingRead> = {},
  ): PendingRead => ({ files, isStale: false, fingerprint: "", isImportWaiting: false, ...extra });

  const status = await runJj(session, ["--no-integrate-operation", "status"]);
  const text = jjText(status);
  if (status.exitCode !== 0) {
    return read(
      { kind: "unknown", reason: text },
      { isStale: STALE_WORKING_COPY_PATTERN.test(text) },
    );
  }
  const lines = [...status.stderr.matchAll(UNCOMMITTED_LINE_PATTERN)];
  const snapshots = lines.filter((line) => line[1] === "Snapshot operation");
  // `status` rewrites nothing itself, so any other operation it wrote is an import of Git refs.
  const isImportWaiting = lines.length > snapshots.length;
  const snapshotId = snapshots[0]?.[2];
  if (!snapshotId || snapshots.length > 1) {
    // A line about an operation or a snapshot that is not the one known line must never read as "clean".
    // A warning that merely mentions a snapshot, such as a file too large to record, is not such a line.
    const mentionsUncommitted = /left uncommitted|--no-integrate-operation/i.test(status.stderr);
    if (snapshots.length > 1 || (lines.length === 0 && mentionsUncommitted)) {
      return read({
        kind: "unknown",
        reason: `JJ's output was not what Hunk expects:\n${status.stderr.trim()}`,
      });
    }
    return read({ kind: "clean" }, { isImportWaiting });
  }

  try {
    const workingCopy = (
      await readJj(session, [
        "--at-op",
        operationId,
        "log",
        "--no-graph",
        "-r",
        "@",
        "-T",
        "commit_id",
      ])
    ).trim();
    if (!COMMIT_ID_PATTERN.test(workingCopy)) {
      throw new JjReadError("JJ's output was not what Hunk expects.", workingCopy);
    }
    const difference = [
      "--at-op",
      snapshotId,
      "diff",
      "--from",
      `commit_id(${workingCopy})`,
      "--to",
      "@",
    ];
    const summary = await readJj(session, [...difference, "--summary"]);
    const paths = summary
      .split("\n")
      .filter((line) => line.length > 2)
      .map((line) => line.slice(2));
    if (paths.length === 0) return read({ kind: "clean" }, { isImportWaiting, snapshotId });
    // The digest is derived from content only, so the same file saved again with other text differs.
    const content = await readJj(session, [...difference, "--git"]);
    return read(
      { kind: "pending", paths },
      {
        fingerprint: createHash("sha256").update(content).digest("hex"),
        isImportWaiting,
        snapshotId,
      },
    );
  } catch (error) {
    if (!(error instanceof JjReadError)) throw error;
    return read({ kind: "unknown", reason: error.providerText });
  }
}

/** The unrecorded files of a working copy that an Abandon takes with it. */
interface AbandonedFiles {
  /** One path per file, the new one of a renamed file. */
  named: string[];
  /** Every old and new path, so a rename JJ later reads as two files is still the same set. */
  touched: string[];
  /** The files that hold something. A file saved at a renamed file's old path is one of them. */
  present: string[];
}

/** Reads the paths between a working copy and a snapshot of its files, apart from their display text. */
async function readAbandonedFiles(
  session: JjSession,
  workingCopyId: string,
  snapshotId: string,
): Promise<AbandonedFiles> {
  const text = await readJj(session, [
    "--at-op",
    snapshotId,
    "diff",
    "--from",
    `commit_id(${workingCopyId})`,
    "--to",
    "@",
    "-T",
    `'[' ++ json(source.path()) ++ ',' ++ json(target.path()) ++ ',' ++ json(status) ++ "]\\n"`,
  ]);
  const files = parseJsonLines<[source: string, target: string, status: string]>(text);
  return {
    named: files.map(([, target]) => target),
    touched: [...new Set(files.flatMap(([source, target]) => [source, target]))],
    present: files.filter(([, , status]) => status !== "removed").map(([, target]) => target),
  };
}

/**
 * Says whether an Abandon prepared again asks what the user confirmed: the same revision, the same
 * conflicts and, for this workspace's working copy, the same files, with every one that holds
 * something named. New text in a named file is not a new question. For any other revision
 * unrecorded files stay where they are.
 */
function asksSameAbandon(confirmed: PreparedMutation, again: PreparedMutation): boolean {
  const [before, after] = [confirmed.prepared, again.prepared];
  const revision = before.facts.revisions[0];
  const known = new Set(confirmed.abandonedFiles?.touched);
  const named = new Set(confirmed.abandonedFiles?.named);
  const touched = again.abandonedFiles?.touched ?? [];
  return (
    after.facts.revisions.length === 1 &&
    after.facts.revisions[0]?.revisionId === revision?.revisionId &&
    after.projection.warnings.join("\n") === before.projection.warnings.join("\n") &&
    touched.length === known.size &&
    touched.every((path) => known.has(path)) &&
    (again.abandonedFiles?.present ?? []).every((path) => named.has(path))
  );
}

/** Puts files the last question didn't name first, so a new one is never only part of a count. */
function nameNewFilesFirst(confirmed: PreparedMutation, again: PreparedMutation) {
  const { files } = again.prepared.facts;
  if (files.kind !== "pending" || !again.abandonedFiles) return;
  const named = new Set(confirmed.abandonedFiles?.named);
  files.paths.sort((left, right) => Number(named.has(left)) - Number(named.has(right)));
}

/** Says whether two reads hold the same pending files with the same content. */
function samePending(left: PendingRead, right: PendingRead): boolean {
  if (left.files.kind === "unknown" || right.files.kind === "unknown") return false;
  if (left.files.kind !== right.files.kind) return false;
  return left.fingerprint === right.fingerprint;
}

/**
 * Reads the operations recorded after one operation up to another, oldest first.
 *
 * The operation log can fork and merge when two writers start from the same
 * operation, so the answer is every ancestor of `to` that is not an ancestor
 * of `from`. The walk follows parent links from `to` and stops each branch at
 * an ancestor of `from`, so the length of the whole log does not matter: two
 * adjacent operations in a log of thousands are one step apart. The bound is
 * on the distance between the two.
 *
 * jj records the full command line on every operation a command writes, so
 * the run's token reaches its snapshot and its own operation, but also an
 * import of Git refs or of Git's HEAD and a merge of the log. An operation is
 * the run's own only when the runner recognises it: a snapshot, or the
 * command itself, whose description begins with the subcommand word.
 *
 * An export of Git refs this run made for an earlier command is left out: it
 * moves no revision or bookmark, and listed as another writer's it would
 * turn a clean result into one nobody can vouch for.
 */
async function readOperations(
  session: JjSession,
  fromOperationId: string,
  toOperationId: string,
  token: string,
  commandWord: string,
): Promise<ExtensionVcsMutationOperation[]> {
  interface OperationRecord {
    o: string;
    s: boolean;
    d: string;
    a: string;
    p: string[];
  }
  const list = async (operationId: string, limit: number, template: string) =>
    readJj(session, [
      "--at-op",
      operationId,
      "op",
      "log",
      "--no-graph",
      "-n",
      String(limit),
      "-T",
      template,
    ]);
  const [listed, listedBefore] = await Promise.allSettled([
    list(toOperationId, OPERATION_READ_LIMIT, OPERATION_TEMPLATE),
    list(fromOperationId, OPERATION_READ_LIMIT * 2, 'id ++ "\\n"'),
  ]);
  const reached = new Map(
    parseJsonLines<OperationRecord>(answerOf(listed)).map((record) => [record.o, record] as const),
  );
  const head = reached.values().next().value;
  if (!head) throw new JjReadError("JJ listed no operations.", toOperationId);
  if (head.o === fromOperationId) return [];
  const known = new Set(answerOf(listedBefore).split("\n").filter(Boolean));

  const recorded: OperationRecord[] = [];
  const seen = new Set<string>();
  const queue = [head.o];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (seen.has(id) || known.has(id)) continue;
    seen.add(id);
    const record = reached.get(id);
    // The walk left what was read before it met an ancestor of `from`: the two are too far apart.
    if (!record) {
      throw new JjReadError(
        `More than ${OPERATION_READ_LIMIT} operations were recorded since the preview. Refresh history, then try again.`,
        fromOperationId,
      );
    }
    recorded.push(record);
    queue.push(...record.p);
  }
  // jj lists newest first, in an order that respects ancestry; keep it, oldest first.
  const order = [...reached.keys()];
  return recorded
    .sort((left, right) => order.indexOf(right.o) - order.indexOf(left.o))
    .flatMap((record) => {
      const carriesToken = record.a.includes(`hunk.attempt=${token}`) && record.p.length <= 1;
      if (carriesToken && !record.s && record.d === REF_EXPORT_DESCRIPTION) return [];
      return {
        operationId: record.o,
        description: record.d,
        isSnapshot: record.s,
        isOwn:
          carriesToken &&
          (record.s ||
            (commandWord === "undo" || commandWord === "redo"
              ? new RegExp(`^${commandWord}: restore to operation [0-9a-f]{128}$`).test(record.d)
              : record.d.startsWith(`${commandWord} `))),
      };
    });
}

/** Require the editor's at-most-two owned edges to terminate at the exact captured operation. */
async function editorOperationChainMatches(
  session: JjSession,
  before: string,
  after: string,
  operations: readonly ExtensionVcsMutationOperation[],
): Promise<boolean> {
  if (before === after) return operations.length === 0;
  if (
    !operations.length ||
    operations.length > 2 ||
    operations.some((operation) => !operation.isOwn)
  )
    return false;
  // The two edges, the export of Git refs JJ may put before them, and where they started.
  const records = parseJsonLines<{ o: string; d: string; p: string[] }>(
    await readJj(session, [
      "--at-op",
      after,
      "op",
      "log",
      "--no-graph",
      "-n",
      "4",
      "-T",
      OPERATION_TEMPLATE,
    ]),
  );
  const byId = new Map(records.map((record) => [record.o, record]));
  let cursor = after;
  for (const operation of [...operations].reverse()) {
    const record = byId.get(cursor);
    if (
      !record ||
      record.o !== operation.operationId ||
      !Array.isArray(record.p) ||
      record.p.length !== 1
    )
      return false;
    cursor = record.p[0]!;
  }
  // `readOperations` lists every operation but the run's own export, so only that one can be left here.
  const first = byId.get(cursor);
  if (cursor !== before && first?.d === REF_EXPORT_DESCRIPTION && first.p.length === 1)
    cursor = first.p[0]!;
  return cursor === before;
}

interface BookmarkRecord {
  n: string;
  r: string | null;
  x: boolean;
  t: [string, string][];
}

/** Reads every bookmark's targets at one operation, keyed by name and remote. */
async function readBookmarks(
  session: JjSession,
  operationId: string,
): Promise<Map<string, BookmarkRecord>> {
  const output = await readJj(session, [
    "--at-op",
    operationId,
    "bookmark",
    "list",
    "--all-remotes",
    "-T",
    BOOKMARK_TEMPLATE,
  ]);
  const bookmarks = new Map<string, BookmarkRecord>();
  for (const record of parseJsonLines<BookmarkRecord>(output)) {
    if (record.r === "git") continue;
    bookmarks.set(JSON.stringify([record.n, record.r]), record);
  }
  return bookmarks;
}

/**
 * Allows local bookmarks to follow admitted rewrites while retaining all other exact targets and
 * conflicts. A remote bookmark stays on the commit that was pushed.
 */
async function editorBookmarkShape(
  session: JjSession,
  operation: string,
  correspondence: ReadonlyMap<string, string>,
): Promise<string> {
  const bookmarks = await readBookmarks(session, operation);
  return JSON.stringify(
    [...bookmarks]
      .map(([key, record]) => [
        key,
        record.x,
        record.t
          .map(([revision, logical]) => [
            logical,
            record.r === null
              ? describeBranchIdentity(correspondence, revision)
              : ["physical", revision],
          ])
          .sort(),
      ])
      .sort(),
  );
}

/** Reads effective signing configuration without the read-only signing override. */
async function readEditorSetting(session: JjSession, name: string): Promise<string | undefined> {
  const result = await runJj(session, ["--ignore-working-copy", "config", "get", name], {
    keepSigningConfig: true,
  });
  if (result.exitCode === 0) return result.stdout.trimEnd();
  if (/not found/i.test(result.stderr)) return undefined;
  throw new JjDescribeContentError();
}

/** Lists the bookmarks whose targets differ between two operations. */
function diffBookmarks(
  before: Map<string, BookmarkRecord>,
  after: Map<string, BookmarkRecord>,
): ExtensionVcsMutationBookmarkChange[] {
  const changes: ExtensionVcsMutationBookmarkChange[] = [];
  const toRefs = (record: BookmarkRecord | undefined) =>
    (record?.t ?? []).map(([revisionId, logicalId]) => ({ revisionId, logicalId }));
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const [beforeRecord, afterRecord] = [before.get(key), after.get(key)];
    const [beforeRefs, afterRefs] = [toRefs(beforeRecord), toRefs(afterRecord)];
    const commits = (refs: ExtensionVcsMutationRevisionRef[]) =>
      JSON.stringify(refs.map((ref) => ref.revisionId).sort());
    if (commits(beforeRefs) === commits(afterRefs)) continue;
    const changeIds = (refs: ExtensionVcsMutationRevisionRef[]) =>
      JSON.stringify(refs.map((ref) => ref.logicalId).sort());
    const record = (afterRecord ?? beforeRecord)!;
    changes.push({
      name: record.n,
      ...(record.r === null ? {} : { remote: record.r }),
      before: beforeRefs,
      after: afterRefs,
      isConflicted: afterRecord?.x ?? false,
      // It followed its revision through a rewrite when it still points at the same change ids.
      followsRevision:
        beforeRefs.length > 0 &&
        afterRefs.length > 0 &&
        changeIds(beforeRefs) === changeIds(afterRefs),
    });
  }
  return changes.sort((left, right) =>
    `${left.name}@${left.remote ?? ""}`.localeCompare(`${right.name}@${right.remote ?? ""}`),
  );
}

/**
 * Builds what changed between two operations.
 *
 * It compares the visible revisions on each side, per change id, and does not
 * read jj's printed list. A change id whose visible commit ids are the same on
 * both sides has no entry, so "no entry" means the revision stayed as it was.
 */
async function readChange(
  session: JjSession,
  fromOperationId: string,
  toOperationId: string,
  token: string,
  commandWord: string,
): Promise<ExtensionVcsMutationChange> {
  // Everything that needs only the two operation ids.
  const [operationList, left, arrived, bookmarksBefore, bookmarksAfter] = await Promise.allSettled([
    readOperations(session, fromOperationId, toOperationId, token, commandWord),
    readRevisions(session, fromOperationId, `all() ~ at_operation(${toOperationId}, all())`),
    readRevisions(session, toOperationId, `all() ~ at_operation(${fromOperationId}, all())`),
    readBookmarks(session, fromOperationId),
    readBookmarks(session, toOperationId),
  ]);
  const operations = answerOf(operationList);
  if (operations.length === 0) return { operations, revisions: [], bookmarks: [] };

  const changeIds = [
    ...new Set([...answerOf(left), ...answerOf(arrived)].map((revision) => revision.logicalId)),
  ].filter((id): id is string => id !== undefined && CHANGE_ID_PATTERN.test(id));

  const revisions: ExtensionVcsMutationRevisionChange[] = [];
  if (changeIds.length > 0) {
    // Every visible version on each side, so a divergent change shows the version that stayed too.
    const before: ObservedRevision[] = [];
    const after: ObservedRevision[] = [];
    for (let start = 0; start < changeIds.length; start += CHANGE_ID_CHUNK_SIZE) {
      const revset = changeIds
        .slice(start, start + CHANGE_ID_CHUNK_SIZE)
        .map((id) => `change_id(${id})`)
        .join("|");
      const [beforeChunk, afterChunk] = await Promise.allSettled([
        readRevisions(session, fromOperationId, revset),
        readRevisions(session, toOperationId, revset),
      ]);
      before.push(...answerOf(beforeChunk));
      after.push(...answerOf(afterChunk));
    }
    for (const logicalId of changeIds) {
      revisions.push({
        logicalId,
        before: before.filter((revision) => revision.logicalId === logicalId).map(toPublicRevision),
        after: after.filter((revision) => revision.logicalId === logicalId).map(toPublicRevision),
      });
    }
  }

  return {
    operations,
    revisions,
    bookmarks: diffBookmarks(answerOf(bookmarksBefore), answerOf(bookmarksAfter)),
  };
}

/** Reads only the owned command's edge, so a prior snapshot cannot disguise exact removal. */
async function readCommandChange(
  session: JjSession,
  change: ExtensionVcsMutationChange,
  token: string,
  commandWord: string,
): Promise<ExtensionVcsMutationChange | null> {
  const own = change.operations.filter((operation) => operation.isOwn && !operation.isSnapshot);
  if (own.length === 0) return null;
  if (own.length !== 1) throw new JjReadError("JJ recorded more than one command operation.", "");
  const id = own[0]!.operationId;
  const records = parseJsonLines<{ o: string; p: string[] }>(
    await readJj(session, [
      "--at-op",
      id,
      "op",
      "log",
      "--no-graph",
      "-n",
      "1",
      "-T",
      OPERATION_TEMPLATE,
    ]),
  );
  const record = records[0];
  if (records.length !== 1 || record?.o !== id || record.p.length !== 1)
    throw new JjReadError("Hunk could not read the command's exact operation boundary.", "");
  const edge = await readChange(session, record.p[0]!, id, token, commandWord);
  if (edge.operations.length !== 1 || !edge.operations[0]!.isOwn || edge.operations[0]!.isSnapshot)
    throw new JjReadError("Hunk could not attest the command's exact operation boundary.", "");
  return edge;
}

/** Follows only an exact singleton source rewrite made by this command's own snapshot. */
async function readAbandonCommand(
  session: JjSession,
  change: ExtensionVcsMutationChange,
  source: ExtensionVcsMutationRevision,
  token: string,
): Promise<JjAbandonCommand | null> {
  const edge = await readCommandChange(session, change, token, "abandon");
  if (!edge) return null;
  const contains = (id: string) =>
    edge.revisions.some((entry) => entry.before.some((revision) => revision.revisionId === id));
  if (contains(source.revisionId)) return { change: edge, source };
  const snapshots = change.operations.filter(
    (operation) => operation.isOwn && operation.isSnapshot,
  );
  if (!source.isWorkingCopy || source.isDivergent || snapshots.length !== 1)
    throw new JjReadError("Hunk could not attest the revision this abandon acted on.", "");
  // Reuse the exact-edge reader with the snapshot's already attested identity.
  const snapshot = snapshots[0]!;
  const record = parseJsonLines<{ o: string; p: string[] }>(
    await readJj(session, [
      "--at-op",
      snapshot.operationId,
      "op",
      "log",
      "--no-graph",
      "-n",
      "1",
      "-T",
      OPERATION_TEMPLATE,
    ]),
  );
  if (record.length !== 1 || record[0]!.o !== snapshot.operationId || record[0]!.p.length !== 1)
    throw new JjReadError("Hunk could not read the source snapshot's exact boundary.", "");
  const recorded = await readChange(
    session,
    record[0]!.p[0]!,
    snapshot.operationId,
    token,
    "abandon",
  );
  const entry = recorded.revisions.find((entry) =>
    entry.before.some((revision) => revision.revisionId === source.revisionId),
  );
  const after = entry?.after[0];
  if (
    recorded.operations.length !== 1 ||
    !recorded.operations[0]!.isOwn ||
    !recorded.operations[0]!.isSnapshot ||
    entry?.before.length !== 1 ||
    entry.after.length !== 1 ||
    !after?.isWorkingCopy ||
    after.logicalId !== source.logicalId ||
    !contains(after.revisionId)
  )
    throw new JjReadError("Hunk could not follow the exact source through its snapshot.", "");
  return { change: edge, source: after };
}

/**
 * Turns a kind's arguments into jj's, choosing how each revision is addressed.
 *
 * The change id addresses the current version, so pending working-copy edits
 * go with it. A divergent change has several versions and jj refuses its
 * change id, so only then the commit id is used. Neither is ever passed as a
 * bare name: a bookmark or tag spelled like an id would win. Each address is
 * then resolved once and must name exactly the revision the facts observed.
 * `named` holds the addresses that one question resolved already, at the facts' operation.
 */
async function resolveArguments(
  session: JjSession,
  plan: JjMutationPlan,
  facts: ExtensionVcsMutationFacts,
  named: NamedRevisions | null,
): Promise<{ args: string[]; addresses: ResolvedAddress[]; commandWord: string }> {
  // The runner adds global flags itself and recognises the command's operation by this first word.
  const commandWord = plan.args[0];
  if (typeof commandWord !== "string" || !COMMAND_WORD_PATTERN.test(commandWord)) {
    throw new JjReadError(
      "This history change is not set up correctly.",
      "A plan's first argument must be the jj subcommand.",
    );
  }
  const args: string[] = [];
  const addresses: ResolvedAddress[] = [];
  const addressOf = (ref: ExtensionVcsMutationRevisionRef) => {
    const observed = facts.revisions.find((revision) => revision.revisionId === ref.revisionId);
    if (!observed) throw new Error("A mutation kind named a revision the facts do not hold.");
    const useChangeId =
      observed.logicalId !== undefined &&
      CHANGE_ID_PATTERN.test(observed.logicalId) &&
      !observed.isDivergent;
    const address = useChangeId
      ? changeAddress(observed.logicalId!)
      : commitAddress(observed.revisionId);
    addresses.push({ address, revisionId: observed.revisionId });
    return address;
  };
  for (const argument of plan.args) {
    if (typeof argument === "string") args.push(argument);
    else if ("rootsOf" in argument)
      args.push(`roots(${argument.rootsOf.map(addressOf).join("|")})`);
    else args.push(addressOf(argument.revision));
  }
  await verifyAddresses(session, facts.operationId, addresses, named);
  return { args, addresses, commandWord };
}

/**
 * Refuses unless every address names exactly the revision it was built for, at one operation.
 * Addresses that `known` doesn't hold are resolved now, all with one question.
 */
async function verifyAddresses(
  session: JjSession,
  operationId: string,
  addresses: readonly ResolvedAddress[],
  known: NamedRevisions | null = null,
): Promise<void> {
  const open = addresses.map(({ address }) => address).filter((address) => !known?.has(address));
  const asked = open.length > 1 ? await readNamedRevisions(session, operationId, open) : null;
  for (const { address, revisionId } of addresses) {
    const resolved =
      known?.get(address) ??
      asked?.get(address) ??
      (await readRevisions(session, operationId, address));
    if (resolved.length !== 1 || resolved[0]!.revisionId !== revisionId) {
      throw new JjReadError(
        "JJ does not resolve a chosen revision to the one history showed. Refresh history, then try again.",
        `${address} names ${resolved.map((revision) => revision.revisionId).join(", ") || "nothing"}`,
      );
    }
  }
}

/** Resolve one native operation prefix to full metadata without snapshotting the working copy. */
async function readRecoveryOperation(session: JjSession, prefix: string) {
  if (!/^[0-9a-f]{8,128}$/.test(prefix))
    throw new JjReadError("JJ named an invalid recovery operation.", prefix);
  const output = await readJj(session, [
    "--at-op",
    prefix,
    "op",
    "log",
    "--no-graph",
    "-n",
    "1",
    "-T",
    OPERATION_TEMPLATE,
  ]);
  const records = parseJsonLines<{ o: string; d: string; s: boolean; p: string[] }>(output);
  const record = records[0];
  if (
    records.length !== 1 ||
    !record ||
    !/^[0-9a-f]{128}$/.test(record.o) ||
    !record.o.startsWith(prefix) ||
    typeof record.d !== "string" ||
    typeof record.s !== "boolean" ||
    !Array.isArray(record.p) ||
    !record.p.every((id) => /^[0-9a-f]{128}$/.test(id))
  )
    throw new JjReadError("JJ's recovery operation could not be verified.", output);
  return record;
}

/**
 * Check that undoing `target` leads to `state`: its only parent, or the state that parent restored
 * when the parent is itself an Undo. JJ never restores to an Undo operation.
 */
async function undoRestoresState(
  session: JjSession,
  target: { p: string[] },
  state: { o: string },
): Promise<boolean> {
  const [parent, ...others] = target.p;
  if (!parent || others.length > 0) return false;
  if (parent === state.o) return true;
  return (
    (await readRecoveryOperation(session, parent)).d === `undo: restore to operation ${state.o}`
  );
}

/** Attest native recovery output against the recorded owned command and target metadata. */
async function readRecoveryProof(
  session: JjSession,
  kind: string,
  text: string,
  change: ExtensionVcsMutationChange,
): Promise<JjRecoveryProof> {
  const restored = [
    ...text.matchAll(
      /^Restored to operation: ([0-9a-f]{8,128}) (?:root\(\)|\([^\r\n]+\) [^\r\n]+)$/gm,
    ),
  ];
  const undone = [...text.matchAll(/^Undid operation: ([0-9a-f]{8,128}) \([^\r\n]+\) [^\r\n]+$/gm)];
  if (restored.length !== 1 || undone.length !== (kind === "undo" ? 1 : 0))
    throw new JjReadError("JJ did not identify one exact recovery target.", text);
  const state = await readRecoveryOperation(session, restored[0]![1]!);
  const target = kind === "undo" ? await readRecoveryOperation(session, undone[0]![1]!) : state;
  const own = change.operations.filter((op) => op.isOwn && !op.isSnapshot);
  if (
    own.length !== 1 ||
    own[0]!.description !== `${kind}: restore to operation ${state.o}` ||
    (kind === "undo" && !(await undoRestoresState(session, target, state)))
  )
    throw new JjReadError("JJ's recorded recovery does not match its target.", text);
  return {
    targetOperationId: target.o,
    restoredOperationId: state.o,
    targetDescription: target.d,
    targetIsSnapshot: kind === "undo" && target.s,
  };
}

/** A commit as a question names it, and where its change id stops being needed to tell it apart. */
interface JjCommitName {
  text: string;
  length: number;
  uniqueLength: number;
}

/**
 * Name commits by change id and first description line in one read at one operation, with how
 * many letters of each change id are unique. A commit
 * that read cannot show is left out. When the read fails, each commit is read on its own so one
 * bad id never blanks the others, except when the caller cancelled, which is rethrown.
 */
async function readCommitNames(
  session: JjSession,
  commitIds: readonly string[],
  operationId: string,
): Promise<Map<string, JjCommitName>> {
  const names = new Map<string, JjCommitName>();
  if (commitIds.length === 0) return names;
  try {
    const output = await readJj(session, [
      "--at-op",
      operationId,
      "log",
      "--no-graph",
      "-r",
      commitIds.map((id) => `present(commit_id(${id}))`).join(" | "),
      "-T",
      COMMIT_NAME_TEMPLATE,
    ]);
    for (const record of parseJsonLines<{ c: string; g: string; u: string; d: string }>(output)) {
      if (
        commitIds.includes(record.c) &&
        /^[a-z]{8,64}$/.test(record.g) &&
        typeof record.u === "string" &&
        record.u !== "" &&
        record.g.startsWith(record.u) &&
        typeof record.d === "string"
      )
        names.set(record.c, {
          text: `${record.g} ${record.d.trim() ? `"${record.d.trim()}"` : "(no description set)"}`,
          length: record.g.length,
          uniqueLength: record.u.length,
        });
    }
  } catch (error) {
    if (session.signal?.aborted) throw error;
    if (commitIds.length > 1)
      for (const id of commitIds)
        for (const [commitId, name] of await readCommitNames(session, [id], operationId))
          names.set(commitId, name);
  }
  return names;
}

/**
 * Find the number each named commit's row has in history when its change is divergent.
 *
 * A question names commits as they were before the operation, and JJ numbers a change's versions
 * anew after each one. So the number is that of the row the user sees: the commit's own while it's
 * visible, and otherwise that of the one version the operation made of it.
 */
async function readRowNumbers(
  session: JjSession,
  commitIds: readonly string[],
  { operationId, change }: { operationId: string; change: ExtensionVcsMutationChange },
): Promise<Map<string, string>> {
  const madeOf = (id: string) => {
    const entry = change.revisions.find(({ after }) => after.some((r) => r.revisionId === id));
    const only = (from: (typeof change.revisions)[number]["after"], other: typeof from) => {
      const left = from.filter((r) => !other.some((o) => o.revisionId === r.revisionId));
      return left.length === 1 ? left[0]!.revisionId : undefined;
    };
    return entry && only(entry.after, entry.before) === id
      ? only(entry.before, entry.after)
      : undefined;
  };
  const rows = new Map(
    commitIds.map((id) => [id, [id, madeOf(id)].filter((row) => row !== undefined)]),
  );
  const wanted = [...new Set([...rows.values()].flat())];
  if (wanted.length === 0) return new Map();
  try {
    const output = await readJj(session, [
      "--at-op",
      operationId,
      "log",
      "--no-graph",
      "-r",
      wanted.map((id) => `present(commit_id(${id}))`).join(" | "),
      "-T",
      ROW_NUMBER_TEMPLATE,
    ]);
    const numbers = new Map(
      parseJsonLines<{ c: string; n: string }>(output).map(({ c, n }) => [c, n] as const),
    );
    return new Map(
      [...rows].map(([id, own]) => [
        id,
        numbers.get(own.find((row) => numbers.has(row)) ?? "") ?? "",
      ]),
    );
  } catch (error) {
    if (session.signal?.aborted) throw error;
    return new Map();
  }
}

/**
 * Word what a recovery would take back in JJ's own description of the operation, with each
 * commit id replaced by that revision's change id and first line. An Undo or Redo leaves the
 * repository as the operation it restored left it, and its description names only that operation,
 * so naming follows the chain to the operation whose effect comes back or goes away. When one
 * can't be read, the last description read stands, so naming never refuses a verified recovery.
 * An operation id still in that description, or a commit id nothing can read, keeps its first 12
 * characters. A version of a divergent change also gets its row's number.
 */
async function nameRecoveryOperation(
  session: JjSession,
  operation: { o: string; d: string },
  current: { operationId: string; change: ExtensionVcsMutationChange },
) {
  let named = operation;
  const seen = new Set([named.o]);
  for (let hop = 0; hop < MAX_RESTORE_HOPS; hop++) {
    const restoring = RESTORE_DESCRIPTION.exec(named.d);
    if (!restoring) break;
    try {
      const restored = await readRecoveryOperation(session, restoring[1]!);
      if (seen.has(restored.o)) break;
      seen.add(restored.o);
      named = restored;
    } catch (error) {
      if (session.signal?.aborted) throw error;
      break;
    }
  }
  const ids = [...new Set(named.d.match(COMMIT_ID_IN_DESCRIPTION) ?? [])].slice(
    0,
    MAX_NAMED_COMMITS,
  );
  // Before the operation, the commits it rewrote are still visible; its own view is the fallback.
  const names = await readCommitNames(session, ids, `${named.o}-`);
  const missed = ids.filter((id) => !names.has(id));
  for (const [id, name] of await readCommitNames(session, missed, named.o)) names.set(id, name);
  const numbers = await readRowNumbers(session, [...names.keys()], current);
  const changeIds: NonNullable<ExtensionVcsMutationProjection["changeIds"]> = [];
  let shift = 0;
  // Operation ids are cut first, so a commit's quoted first line is never edited.
  const subject = named.d
    .replace(OPERATION_ID_IN_DESCRIPTION, "operation $1")
    .replace(COMMIT_ID_IN_DESCRIPTION, (id, at: number) => {
      const name = names.get(id);
      const number = numbers.get(id) ?? "";
      const text = name
        ? name.text.slice(0, name.length) + number + name.text.slice(name.length)
        : id.slice(0, 12);
      if (name)
        changeIds.push({
          start: at + shift,
          length: name.length + number.length,
          uniqueLength: name.uniqueLength,
        });
      shift += text.length - id.length;
      return text;
    });
  return { subject, changeIds };
}

/** One line per commit: its id, then every file it changes with its status and both paths. */
const CHANGED_FILES_TEMPLATE = [
  '"[\\"" ++ self.commit_id() ++ "\\",["',
  `self.diff().files().map(|f| "[" ++ ${["f.status()", "f.source().path()", "f.path()"]
    .map((field) => `stringify(${field}).escape_json()`)
    .join(' ++ "," ++ ')} ++ "]").join(",")`,
  '"]]\\n"',
].join(" ++ ");

/** Reads the files a kind asked about, all of them, at the operation that made its change. */
async function readKindFiles(
  session: JjSession,
  kind: JjMutationKind,
  request: ExtensionVcsMutationRequest,
  facts: ExtensionVcsMutationFacts,
  change: ExtensionVcsMutationChange,
  operationId: string,
): Promise<JjChangedFiles | undefined> {
  const ids = kind.changedFilesOf?.({ request, facts, change });
  if (!ids) return undefined;
  if (ids.length === 0) return new Map();
  const output = await readJj(session, [
    "--at-op",
    operationId,
    "log",
    "--no-graph",
    "-r",
    ids.map(commitAddress).join(" | "),
    "-T",
    CHANGED_FILES_TEMPLATE,
  ]);
  return new Map(
    parseJsonLines<[string, [string, string, string][]]>(output).map(([id, files]) => [
      id,
      files.map(([status, previousPath, path]) => ({
        path,
        ...(status === "renamed" ? { previousPath } : {}),
        isDeleted: status === "removed",
      })),
    ]),
  );
}

/** Runs the plan with `--no-integrate-operation` and reads what it would change. */
async function runDryRun(
  session: JjSession,
  facts: ExtensionVcsMutationFacts,
  args: readonly string[],
  commandWord: string,
  stdin?: { encoding: "utf-8"; text: string },
): Promise<JjDryRun> {
  const token = randomUUID();
  const result = await runJj(
    session,
    [
      "--no-integrate-operation",
      // The dry run's commits are never kept, so the signing helper is never started for them.
      "--config",
      "signing.behavior=drop",
      "--config",
      `hunk.attempt=${token}`,
      ...args,
    ],
    stdin === undefined ? {} : { stdin: new TextEncoder().encode(stdin.text) },
  );
  const text = commandWord === "describe" ? "" : jjText(result);
  if (result.exitCode !== 0) return { kind: "failed", exitCode: result.exitCode, text };
  // A snapshot line alone names no mutation. Two other lines mean jj also imported Git refs, and
  // the two read alike, so the runner refuses to pick one.
  const others = [...result.stderr.matchAll(UNCOMMITTED_LINE_PATTERN)].filter(
    (line) => line[1] === "Operation",
  );
  if (others.length === 0) {
    const snapshots = [...result.stderr.matchAll(UNCOMMITTED_LINE_PATTERN)].filter(
      (line) => line[1] === "Snapshot operation",
    );
    if (commandWord === "describe" && snapshots.length === 1)
      return {
        kind: "change",
        text,
        change: await readChange(session, facts.operationId, snapshots[0]![2]!, token, commandWord),
      };
    if (commandWord === "describe" && snapshots.length > 1) throw new JjDescribeContentError();
    return { kind: "no-operation", text };
  }
  if (others.length > 1) {
    throw new JjReadError("Git changed while Hunk was reading the repository. Try again.", text);
  }
  const [changed, workingCopy] = await Promise.allSettled([
    readChange(session, facts.operationId, others[0]![2]!, token, commandWord),
    commandWord === "edit" ? readWorkingCopy(session, others[0]![2]!) : undefined,
  ]);
  const change = answerOf(changed);
  // What a preview shows must be this command's work alone: an optional snapshot, then one operation.
  const [last, ...earlier] = [...change.operations].reverse();
  const isOnlyTheCommand =
    last !== undefined &&
    last.isOwn &&
    !last.isSnapshot &&
    earlier.length <= 1 &&
    earlier.every((operation) => operation.isOwn && operation.isSnapshot);
  if (!isOnlyTheCommand) {
    throw new JjReadError("The repository changed while Hunk was reading it. Try again.", text);
  }
  const abandonCommand =
    commandWord === "abandon"
      ? await readAbandonCommand(session, change, facts.revisions[0]!, token)
      : null;
  if (commandWord === "abandon" && !abandonCommand)
    throw new JjReadError("Hunk could not read JJ's abandon operation.", text);
  const recovery =
    commandWord === "undo" || commandWord === "redo"
      ? await readRecoveryProof(session, commandWord, text, change)
      : undefined;
  const recoveryQuestion = recovery
    ? {
        ...(await nameRecoveryOperation(
          session,
          { o: recovery.targetOperationId, d: recovery.targetDescription },
          { operationId: facts.operationId, change },
        )),
        jjWarnings: text.match(/^Warning: [^\r\n]+$/gm) ?? [],
      }
    : undefined;
  return {
    kind: "change",
    change,
    ...(abandonCommand ? { abandonCommand } : {}),
    ...(commandWord === "edit" ? { workingCopy: answerOf(workingCopy) } : {}),
    ...(recovery ? { recovery } : {}),
    ...(recoveryQuestion ? { recoveryQuestion } : {}),
    text,
  };
}

/** Words one refusal the runner itself decides. */
function refuse(
  reason: string,
  extra: Partial<Extract<ExtensionVcsMutationPreparation, { kind: "refused" }>> = {},
): { preparation: ExtensionVcsMutationPreparation } {
  return { preparation: { kind: "refused", reason, ...extra } };
}

/** Reads facts, plans and previews one request. Records nothing jj makes current. */
async function prepareMutation(
  session: JjSession,
  request: ExtensionVcsMutationRequest,
): Promise<{ preparation: ExtensionVcsMutationPreparation; mutation?: PreparedMutation }> {
  if (request.kind === "squash") {
    // Detach the whole request before the first await: neither caller aliases nor a
    // consumer of the prepared handle may retarget its final checks or native argv.
    const destination = request.destination;
    /** Admit complete revision identities before any repository read. */
    const validRef = (ref: ExtensionVcsMutationRevisionRef | undefined) =>
      ref !== null &&
      typeof ref === "object" &&
      typeof ref.revisionId === "string" &&
      ref.revisionId.length > 0 &&
      (ref.logicalId === undefined ||
        (typeof ref.logicalId === "string" && ref.logicalId.length > 0));
    if (
      !Array.isArray(request.sources) ||
      !request.sources.length ||
      !Array.from(request.sources).every(validRef) ||
      !validRef(request.destination) ||
      new Set(request.sources.map((source) => source.revisionId)).size !== request.sources.length ||
      request.sources.some((source) => source.revisionId === destination.revisionId)
    )
      return refuse("Choose distinct source revisions and a separate destination to squash.");
    /** Freeze only the small value fields the provider consumes. */
    const captureRef = (ref: ExtensionVcsMutationRevisionRef) =>
      Object.freeze({
        revisionId: ref.revisionId,
        ...(ref.logicalId === undefined ? {} : { logicalId: ref.logicalId }),
      });
    request = Object.freeze({
      kind: "squash",
      sources: Object.freeze(request.sources.map(captureRef)) as readonly [
        ExtensionVcsMutationRevisionRef,
        ...ExtensionVcsMutationRevisionRef[],
      ],
      destination: captureRef(request.destination),
    });
  }
  if (request.kind === "split" && request.files) {
    // Detach the files before the first await, so that nothing can change which ones are split.
    const files = Array.from(request.files, ({ path, previousPath, isDeleted }) =>
      Object.freeze({
        path,
        ...(previousPath === undefined ? {} : { previousPath }),
        ...(isDeleted === true ? { isDeleted } : {}),
      }),
    );
    if (
      files.length === 0 ||
      files.some(({ path, previousPath }) =>
        [path, previousPath ?? "-"].some((name) => typeof name !== "string" || name === ""),
      )
    )
      return refuse("Choose the files to split.");
    request = Object.freeze({
      kind: "split",
      source: Object.freeze({ ...request.source }),
      files: Object.freeze(files) as unknown as typeof request.files,
    });
  }
  // The registry maps each kind name to its own handler; the request's `kind` picked this one.
  const kind = JJ_MUTATION_KINDS[request.kind] as JjMutationKind | undefined;
  if (!kind) return refuse("This JJ provider cannot do that yet.");

  // Explicit @ refuses ambiguity in every otherwise unpinned read/preview, including the
  // pending snapshot. A check before an auto-reconciling read would leave a writer race there.
  session = {
    ...session,
    preserveOperationHeads:
      request.kind === "undo" || request.kind === "redo" || isDescriptionRequest(request),
  };
  const retainedOriginal = isDescriptionRequest(request)
    ? (session.original ?? session.observations?.get(request.originalObservationId))
    : undefined;
  if (request.kind === "describe-editor" && retainedOriginal)
    session = { ...session, env: retainedOriginal.nativeEnv };
  // A description's processes are followed one by one until each has closed, so its preparation
  // keeps asking one question after the other.
  const asksInOrder = isDescriptionRequest(request);
  let facts: ExtensionVcsMutationFacts | undefined;
  try {
    const [version, currentOperation] = await Promise.allSettled([
      readJjVersion(session),
      asksInOrder ? undefined : readCurrentOperation(session),
    ]);
    const providerVersion = answerOf(version);
    if (isVersionBelow(providerVersion, JJ_MUTATION_MINIMUM_VERSION)) {
      return refuse(
        `Hunk changes history with jj ${JJ_MUTATION_MINIMUM_VERSION} or newer. This is jj ${providerVersion}.`,
      );
    }

    let descriptionOriginal: DescriptionOriginal | undefined;
    if (isDescriptionRequest(request)) {
      if (!supportsDescribeProfile(providerVersion, process.platform))
        return refuse("This native description profile is not verified.", {
          code: "description-profile-unsupported",
        });
      if (request.kind === "describe" && !isValidUtf16(request.description))
        return refuse("The description input encoding is invalid.", {
          code: "description-input-invalid",
        });
      descriptionOriginal = retainedOriginal;
      if (
        !descriptionOriginal ||
        descriptionOriginal.cwd !== (await realpath(session.cwd)) ||
        descriptionOriginal.observation.observationId !== request.originalObservationId ||
        descriptionOriginal.observation.revision.revisionId !== request.source.revisionId ||
        (request.source.logicalId !== undefined &&
          descriptionOriginal.observation.revision.logicalId !== request.source.logicalId)
      ) {
        return refuse("The original description observation is missing or belongs elsewhere.", {
          code: "description-observation-invalid",
        });
      }
      if (
        request.kind === "describe-editor" &&
        !sameNativeEnvironment(descriptionOriginal.nativeEnv, process.env)
      )
        return refuse("The editor environment changed. Try again.", { code: "description-stale" });
    }
    const operationId = answerOf(currentOperation) ?? (await readCurrentOperation(session));
    if (
      request.kind === "describe-editor" &&
      operationId !== descriptionOriginal?.observation.operationId
    )
      return refuse("The revision changed after it was read.", { code: "description-stale" });
    const refs = kind.revisions(request);
    // JJ's dry run leaves out what is in place already, so only this read names all that moves.
    const movedRevset =
      request.kind === "rebase" &&
      request.scope === "descendants" &&
      // Text that is no commit id is refused below, and never reaches JJ.
      request.sources.every(({ revisionId }) => COMMIT_ID_PATTERN.test(revisionId))
        ? `descendants(${request.sources.map(({ revisionId }) => commitAddress(revisionId)).join("|")})`
        : undefined;
    const [pendingFiles, namedRevisions, movedRevisions] = await Promise.allSettled([
      readPendingFiles(session, operationId),
      asksInOrder || refs.length === 0
        ? null
        : readNamedRevisions(session, operationId, refs.flatMap(addressesOfRef)),
      movedRevset === undefined ? undefined : readRevisions(session, operationId, movedRevset),
    ]);
    const pending = answerOf(pendingFiles);
    if (pending.isStale) {
      return refuse(
        "The working copy is behind the repository. Run `jj workspace update-stale`, then try again.",
        {
          providerText: pending.files.kind === "unknown" ? pending.files.reason : undefined,
          isWorkingCopyStale: true,
        },
      );
    }
    if (pending.files.kind === "unknown") {
      return refuse("Hunk could not read which files have unrecorded changes.", {
        providerText: pending.files.reason,
      });
    }
    if (pending.isImportWaiting) return refuse(GIT_IMPORT_WAITING_REASON);

    const named = answerOf(namedRevisions);
    const revisions: ExtensionVcsMutationRevision[] = [];
    for (const ref of refs) {
      const observed = named
        ? named.get(commitAddress(ref.revisionId))?.[0]
        : await readRevisionById(session, operationId, ref.revisionId);
      if (!observed || observed.isHidden) {
        return refuse(
          "A chosen revision changed after history was loaded. Refresh history, then try again.",
          isDescriptionRequest(request) ? { code: "description-stale" } : undefined,
        );
      }
      revisions.push(toPublicRevision(observed));
    }
    facts = { providerVersion, operationId, revisions, files: pending.files };
    const moved = answerOf(movedRevisions);
    if (moved) facts.moved = moved.map(toPublicRevision);

    // jj's snapshot gives a pending working copy and every revision above it a new commit id, and a
    // divergent change has no usable change id. A command would then reach the old commit.
    const divergent = revisions.filter((revision) => revision.isDivergent);
    if (pending.files.kind === "pending" && divergent.length > 0) {
      if (divergent.some((revision) => revision.isWorkingCopy)) {
        return refuse(
          "This working-copy revision is divergent and has unrecorded file changes. Record them with a jj command, or resolve the divergence, then try again.",
          { facts },
        );
      }
      const chosen = divergent.map((revision) => `commit_id(${revision.revisionId})`).join(" | ");
      if ((await readRevisions(session, operationId, `descendants(@) & (${chosen})`)).length > 0) {
        return refuse(
          "The divergent revision you chose is above your working copy, which has unrecorded file changes. Record them with a jj command, such as `jj status`, then try again.",
          { facts },
        );
      }
    }

    let descriptionBefore: JjDescribeContentScope | undefined;
    let descriptionConfiguration: string | undefined;
    if (isDescriptionRequest(request) && descriptionOriginal) {
      if (
        facts.revisions[0]?.description !== descriptionOriginal.observation.revision.description
      ) {
        return refuse("The description changed after it was read.", {
          code: "description-stale",
          facts,
        });
      }
      descriptionConfiguration = await readDescriptionConfiguration(session);
      if (descriptionConfiguration !== descriptionOriginal.configuration)
        return refuse("The description configuration changed after it was read.", {
          code: "description-stale",
          facts,
        });
      descriptionBefore = await readDescriptionContent(
        session,
        operationId,
        facts.revisions[0]!.revisionId,
      );
      if (
        !describeRevisionMatchesWitness(
          descriptionBefore,
          operationId,
          facts.revisions[0]!,
          request.source.revisionId,
        ) ||
        !originalDescribeContentMatches(
          descriptionOriginal.content,
          descriptionBefore,
          request.source.revisionId,
        )
      ) {
        return refuse("The original description/content observation is stale.", {
          code: "description-stale",
          facts,
        });
      }
    }

    const plan = kind.plan({ request, facts });
    if (isJjMutationRefusal(plan)) {
      return refuse(plan.refused, { providerText: plan.providerText, facts });
    }

    const { args, addresses, commandWord } = await resolveArguments(session, plan, facts, named);
    const previewArgs = plan.previewArgs
      ? (await resolveArguments(session, { ...plan, args: plan.previewArgs }, facts, named)).args
      : args;
    const dryRun =
      plan.preview === "dry-run"
        ? await runDryRun(session, facts, previewArgs, commandWord, plan.stdin)
        : null;
    // The dry run recorded files the pending read called clean: a file was saved in between, or
    // jj reworded the line the read depends on. Either way the confirmation would not name them.
    if (
      dryRun?.kind === "change" &&
      pending.files.kind === "clean" &&
      dryRun.change.operations.some((operation) => operation.isSnapshot && operation.isOwn)
    ) {
      return refuse("JJ recorded file changes that Hunk had not seen. Try again.", {
        providerText: dryRun.text,
        facts,
      });
    }

    // Only this workspace's working copy takes unrecorded files with it. They are named from the
    // snapshot the dry run itself took: a file saved since the pending read is in it too.
    const abandonedSnapshot =
      request.kind === "abandon" && revisions[0]?.isWorkingCopy && dryRun?.kind === "change"
        ? dryRun.change.operations.find((operation) => operation.isSnapshot && operation.isOwn)
        : undefined;
    const abandonedFiles =
      abandonedSnapshot &&
      (await readAbandonedFiles(session, revisions[0]!.revisionId, abandonedSnapshot.operationId));
    if (abandonedFiles) facts.files = { kind: "pending", paths: abandonedFiles.named };

    let descriptionContent: JjDescribeContentPlan | undefined;
    let descriptionMetadata: PreparedMutation["descriptionMetadata"];
    let descriptionRevision: ExtensionVcsMutationRevision | undefined;
    if (
      isDescriptionRequest(request) &&
      descriptionOriginal &&
      descriptionBefore &&
      descriptionConfiguration
    ) {
      const end =
        request.kind === "describe-editor"
          ? (pending.snapshotId ?? operationId)
          : dryRun?.kind === "change"
            ? (dryRun.change.operations.at(-1)?.operationId ?? operationId)
            : operationId;
      const sourceId = facts.revisions[0]!.revisionId;
      const expected = await readDescriptionContent(session, end, sourceId, descriptionBefore);
      const expectedOperations =
        request.kind === "describe-editor"
          ? await describeSnapshotOperations(session, operationId, pending.snapshotId)
          : dryRun?.kind === "change"
            ? dryRun.change.operations.map((operation) => operation.operationId)
            : [];
      const expectedBranches = await readDescribeBranchCorrespondence(
        (args) => readJj(session, args),
        end,
        descriptionBefore,
        expected,
        expectedOperations,
      );
      const selectedId = describedRevisionId(expectedBranches, sourceId);
      const selected = await readRevisionById(session, end, selectedId);
      if (!selected || selected.isHidden) throw new JjDescribeContentError();
      descriptionRevision = toPublicRevision(selected);
      if (
        request.kind === "describe-editor" ||
        descriptionBefore.witnesses.some((witness) => witness.isDivergent)
      ) {
        const metadata = await readEditorMetadata(
          (args) => readJj(session, args),
          operationId,
          descriptionBefore,
        );
        const policy = await readEditorMetadataPolicy(
          (name) => readEditorSetting(session, name),
          async (command, stdin) => {
            const result = await runNativeRead(session, [...command], stdin);
            if (result.exitCode !== 0) throw new JjDescribeContentError();
            return result.stdout;
          },
          metadata,
        );
        descriptionMetadata = {
          metadata,
          policy,
          bookmarks: await editorBookmarkShape(session, end, expectedBranches),
        };
      }
      if (
        (await readCurrentOperation(session)) !== operationId ||
        (await readDescriptionConfiguration(session)) !== descriptionConfiguration
      )
        return refuse("The repository changed during the description preview.", {
          code: "description-stale",
          facts,
        });
      descriptionContent = {
        original: descriptionOriginal.content,
        before: descriptionBefore,
        expected,
        expectedBranches,
        configuration: descriptionConfiguration,
        pendingFingerprint: pending.fingerprint,
      };
    }

    const changedFiles =
      dryRun?.kind === "change"
        ? await readKindFiles(
            session,
            kind,
            request,
            facts,
            dryRun.change,
            dryRun.change.operations.at(-1)!.operationId,
          )
        : undefined;
    const projection = kind.project({
      request,
      facts,
      plan,
      dryRun,
      ...(changedFiles ? { changedFiles } : {}),
      ...(descriptionRevision ? { descriptionRevision } : {}),
    });
    if (isJjMutationRefusal(projection)) {
      return refuse(projection.refused, {
        providerText:
          projection.providerText ?? (dryRun?.kind === "failed" ? dryRun.text : undefined),
        facts,
      });
    }

    const prepared: ExtensionVcsMutationPrepared = {
      handleId: randomUUID(),
      request,
      facts,
      ...(dryRun?.kind === "change" ? { preview: dryRun.change } : {}),
      ...(dryRun && request.kind !== "describe"
        ? {
            previewText:
              dryRun.kind === "change" && dryRun.recovery
                ? `Native target: ${dryRun.recovery.targetOperationId}\nRestored state: ${dryRun.recovery.restoredOperationId}\n${dryRun.text}`
                : dryRun.text,
          }
        : {}),
      projection,
      ...(plan.description === undefined ? {} : { description: plan.description }),
      isInteractive: plan.interactive,
      ...(plan.stdin === undefined ? {} : { stdin: utf8Receipt(plan.stdin.text) }),
    };
    return {
      preparation: { kind: "ready", prepared },
      mutation: {
        kind,
        plan,
        prepared,
        args,
        addresses,
        commandWord,
        fingerprint: pending.fingerprint,
        ...(abandonedFiles ? { abandonedFiles } : {}),
        ...(dryRun?.kind === "change" && dryRun.recovery ? { recovery: dryRun.recovery } : {}),
        ...(descriptionOriginal ? { descriptionOriginal } : {}),
        ...(descriptionContent ? { descriptionContent } : {}),
        ...(descriptionMetadata ? { descriptionMetadata } : {}),
      },
    };
  } catch (error) {
    if (session.signal?.aborted) return { preparation: { kind: "cancelled" } };
    if (isDescriptionRequest(request))
      return refuse("The complete description preview could not be verified.", {
        code:
          error instanceof TypeError
            ? "description-input-invalid"
            : "description-profile-unsupported",
        facts,
      });
    if (error instanceof JjReadError) {
      return refuse(error.message, { providerText: error.providerText, facts });
    }
    throw error;
  }
}

/** Keeps raw native diagnostics out of initial and refreshed Describe confirmations. */
function safeDescribePreparation(
  preparation: ExtensionVcsMutationPreparation,
): ExtensionVcsMutationPreparation {
  const result = structuredClone(preparation);
  if (result.kind === "refused") {
    delete result.providerText;
    if (result.facts?.files.kind === "unknown")
      result.facts.files.reason = "Pending-file evidence is unavailable.";
  }
  return result;
}

/** Names a revision by what survives a rewrite, for comparing two previews. */
function stableId(ref: ExtensionVcsMutationRevisionRef): string {
  return ref.logicalId ?? ref.revisionId;
}

/**
 * Reduces a preparation to what the user confirmed.
 *
 * A dry run gives rewritten and created revisions a new commit id on every
 * run, so those are compared by change id, parents and marks. The revisions
 * the request names are compared by commit id: a source that moved, even by a
 * snapshot alone, may hold edits that were never shown.
 */
function confirmedShape(mutation: PreparedMutation): string {
  const { prepared } = mutation;
  const revisionShape = (revision: ExtensionVcsMutationRevision) => ({
    parents: revision.parents.map(stableId),
    isEmpty: revision.isEmpty,
    hasConflict: revision.hasConflict,
    isWorkingCopy: revision.isWorkingCopy,
  });
  const revisions = (prepared.preview?.revisions ?? []).map((entry) =>
    entry.before.length > 0
      ? {
          logicalId: entry.logicalId,
          before: entry.before.map((revision) => revision.revisionId).sort(),
          after: entry.after.map(revisionShape),
        }
      : // A created revision has a new change id on every run, so its content stands in for its id.
        {
          created: entry.after.map((revision) => ({
            ...revisionShape(revision),
            description: revision.description,
          })),
        },
  );
  const bookmarks = (prepared.preview?.bookmarks ?? []).map((bookmark) => ({
    name: bookmark.name,
    remote: bookmark.remote,
    after: bookmark.after.map(stableId).sort(),
    isConflicted: bookmark.isConflicted,
    followsRevision: bookmark.followsRevision,
  }));
  return JSON.stringify({
    recovery: mutation.recovery
      ? {
          ...mutation.recovery,
          effects: prepared.preview ? recoveryEffectKey(prepared.preview) : null,
        }
      : null,
    named: prepared.facts.revisions.map((revision) => revision.revisionId),
    moved: prepared.facts.moved?.map((revision) => revision.revisionId),
    hasPreview: prepared.preview !== undefined,
    revisions: revisions.map((entry) => JSON.stringify(entry)).sort(),
    bookmarks,
    files:
      prepared.facts.files.kind === "pending"
        ? [...prepared.facts.files.paths].sort()
        : prepared.facts.files.kind,
    // The same paths with other content are not what was confirmed.
    fingerprint: mutation.fingerprint,
    // Recovery's projection is wording: the question's names and JJ's warnings come from reads
    // that can differ between two preparations of the same proof. The full target and restored
    // operation ids and the effects above are what was confirmed.
    projection: mutation.recovery ? null : prepared.projection,
    description: prepared.description ?? null,
    isInteractive: prepared.isInteractive,
    ...(mutation.descriptionContent
      ? {
          descriptionContent: describeContentShape(
            mutation.descriptionContent.expected,
            mutation.descriptionContent.expectedBranches,
          ),
          descriptionConfiguration: mutation.descriptionContent.configuration,
          descriptionInput: prepared.stdin,
          descriptionMetadata: mutation.descriptionMetadata,
        }
      : {}),
  });
}

/** Where a confirmed revision stands now, and the version to follow when jj only recorded its files. */
interface RevisionStanding {
  state: ExtensionVcsMutationRevisionState;
  recordedAs?: ExtensionVcsMutationRevisionRef;
}

/** Says where a revision the user confirmed stands now. */
async function classifyRevision(
  session: JjSession,
  operationId: string,
  confirmed: ExtensionVcsMutationRevision,
): Promise<RevisionStanding> {
  const now = await readRevisionById(session, operationId, confirmed.revisionId);
  if (!now) return { state: "gone" };
  if (!now.isHidden) return { state: "current" };
  if (!confirmed.logicalId || !CHANGE_ID_PATTERN.test(confirmed.logicalId)) {
    return { state: "hidden" };
  }
  const versions = await readRevisions(session, operationId, `change_id(${confirmed.logicalId})`);
  if (versions.length === 0) return { state: "hidden" };
  const parents = (revision: ExtensionVcsMutationRevision) =>
    JSON.stringify(revision.parents.map((parent) => parent.revisionId));
  const only = versions.length === 1 ? versions[0]! : undefined;
  const onlyRecordedFiles =
    only !== undefined &&
    confirmed.isWorkingCopy &&
    only.isWorkingCopy &&
    only.description === confirmed.description &&
    parents(only) === parents(confirmed);
  return onlyRecordedFiles
    ? {
        state: "snapshot-only",
        recordedAs: { revisionId: only.revisionId, logicalId: only.logicalId },
      }
    : { state: "rewritten" };
}

/** Points a request at the current version of each revision jj only recorded files for. */
function followRecordedRevisions(
  request: ExtensionVcsMutationRequest,
  recorded: ReadonlyMap<string, ExtensionVcsMutationRevisionRef>,
): ExtensionVcsMutationRequest {
  const follow = (ref: ExtensionVcsMutationRevisionRef) => recorded.get(ref.revisionId) ?? ref;
  const followAll = (
    refs: readonly [ExtensionVcsMutationRevisionRef, ...ExtensionVcsMutationRevisionRef[]],
  ): [ExtensionVcsMutationRevisionRef, ...ExtensionVcsMutationRevisionRef[]] => {
    const [first, ...rest] = refs;
    return [follow(first), ...rest.map(follow)];
  };
  switch (request.kind) {
    case "describe":
    case "describe-editor":
      return request;
    case "create":
      return request.mode === "on-top"
        ? { ...request, parents: followAll(request.parents) }
        : { ...request, after: request.after.map(follow), before: request.before.map(follow) };
    case "abandon":
      return { ...request, sources: followAll(request.sources) };
    case "squash":
    case "rebase":
      return {
        ...request,
        sources: followAll(request.sources),
        destination: follow(request.destination),
      };
    case "split":
    case "edit":
      return { ...request, source: follow(request.source) };
    case "undo":
    case "redo":
      return request;
  }
}

/** Joins the signals that may stop a read, ignoring the ones that are absent. */
function anySignal(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  return present.length > 1 ? AbortSignal.any(present) : present[0];
}

/** Creates the JJ provider's mutation capability. */
export function createJjMutationCapability({
  jjExecutable = "jj",
  env,
}: Readonly<JjMutationRunnerOptions> = {}): ExtensionVcsMutationCapability {
  /** Preparations that reached the confirm step and were not applied or disposed yet. */
  const handles = new Map<string, PreparedMutation>();
  const observations = new Map<string, DescriptionOriginal>();
  const descriptionWorks = createDescriptionWorkRegistry();
  let applying = false;
  const openSession = (cwd: string, signal: AbortSignal | undefined): JjSession => ({
    jjExecutable,
    env,
    cwd,
    signal,
    observations,
  });

  return {
    descriptions: {
      async read(source, context): Promise<ExtensionVcsDescriptionReadResult> {
        const nativeEnv = captureNativeEnvironment(env ?? process.env);
        if (applying || descriptionWorks.hasPending())
          return {
            kind: "failed",
            code: "busy",
            reason: "Another native description operation is still settling.",
            completion: {
              readId: context.readId,
              commandStarted: false,
              wasInterrupted: false,
              settlement: {
                kind: "settled",
                readId: context.readId,
                proof: { kind: "not-started" },
              },
            },
          };
        const work = descriptionWorks.create(context.readId, context.cwd, context.signal);
        let observation: ExtensionVcsDescriptionObservation | undefined;
        let failure: Exclude<ExtensionVcsDescriptionReadResult, { kind: "read" }> | undefined;
        try {
          const canonical = await realpath(context.cwd);
          work.cwd = canonical;
          const session: JjSession = {
            ...openSession(canonical, work.abort.signal),
            env: nativeEnv,
            descriptionWork: work,
            preserveOperationHeads: true,
          };
          if (!supportsDescribePlatform(process.platform)) throw new JjDescribeContentError();
          const providerVersion = await readJjVersion(session);
          if (!supportsDescribeProfile(providerVersion, process.platform))
            throw new JjDescribeContentError();
          const operationId = await readCurrentOperation(session);
          const revision = await readRevisionById(session, operationId, source.revisionId);
          if (
            !revision ||
            revision.isHidden ||
            (source.logicalId !== undefined && source.logicalId !== revision.logicalId)
          ) {
            // A hint is read-only: a new exact read and explicit adoption still establish any later authority.
            const logicalId = source.logicalId ?? revision?.logicalId;
            let current: ExtensionVcsMutationRevisionRef | undefined;
            if (
              logicalId &&
              CHANGE_ID_PATTERN.test(logicalId) &&
              (!revision || revision.logicalId === logicalId)
            ) {
              const versions = (
                await readRevisions(session, operationId, `change_id(${logicalId})`)
              ).filter((version) => !version.isHidden);
              if (versions.length === 1 && (await readCurrentOperation(session)) === operationId)
                current = { revisionId: versions[0]!.revisionId, logicalId };
            }
            failure = {
              kind: "stale",
              reason: "The selected description changed after history was loaded.",
              ...(current ? { current } : {}),
              completion: descriptionReadCompletion(work),
            };
          } else {
            const configuration = await readDescriptionConfiguration(session);
            const content = await readDescriptionContent(session, operationId, revision.revisionId);
            if (
              !describeRevisionMatchesWitness(
                content,
                operationId,
                toPublicRevision(revision),
                source.revisionId,
              )
            )
              throw new JjDescribeContentError();
            if (
              (await readCurrentOperation(session)) !== operationId ||
              (await readDescriptionConfiguration(session)) !== configuration
            ) {
              failure = {
                kind: "stale",
                reason: "The repository changed while its description was being read.",
                completion: descriptionReadCompletion(work),
              };
            } else {
              observation = {
                observationId: randomUUID(),
                providerVersion,
                profileId: describeProfileId(providerVersion),
                operationId,
                revision: toPublicRevision(revision),
              };
              observations.set(observation.observationId, {
                observation: structuredClone(observation),
                cwd: canonical,
                configuration,
                content,
                readId: context.readId,
                nativeEnv,
              });
            }
          }
        } catch (error) {
          failure = work.abort.signal.aborted
            ? { kind: "cancelled", completion: descriptionReadCompletion(work) }
            : error instanceof JjDescribeContentError
              ? {
                  kind: "unsupported",
                  reason: "This complete native description/content profile is not verified.",
                  completion: descriptionReadCompletion(work),
                }
              : {
                  kind: "failed",
                  code: error instanceof TypeError ? "invalid-encoding" : "read-failed",
                  reason: "The exact description could not be read safely.",
                  completion: descriptionReadCompletion(work),
                };
        } finally {
          descriptionWorks.finish(
            work,
            observation !== undefined || descriptionWorkSettlement(work).kind !== "settled",
          );
        }
        const completion = descriptionReadCompletion(work);
        if (observation && completion.settlement.kind === "settled")
          return {
            kind: "read",
            observation,
            completion: { ...completion, settlement: completion.settlement },
          };
        if (observation) observations.delete(observation.observationId);
        if (completion.settlement.kind === "settled") descriptionWorks.forget(context.readId);
        return {
          ...(failure ?? {
            kind: "failed" as const,
            code: "read-failed" as const,
            reason: "Description read cleanup is unconfirmed.",
          }),
          completion,
        };
      },
      async settle(readId, context) {
        try {
          return await descriptionWorks.settle(readId, context.cwd);
        } catch {
          return { kind: "unknown", readId, reason: "Description read ownership is unknown." };
        }
      },
      dispose(observationId) {
        const original = observations.get(observationId);
        observations.delete(observationId);
        if (original) descriptionWorks.forget(original.readId);
      },
    },
    async availability(context) {
      if (applying || descriptionWorks.hasPending())
        return {
          kind: "unsupported",
          reason: "Another native description operation is still settling.",
        };
      try {
        const providerVersion = await readJjVersion(openSession(context.cwd, context.signal));
        if (isVersionBelow(providerVersion, JJ_MUTATION_MINIMUM_VERSION)) {
          return {
            kind: "unsupported",
            reason: `Hunk changes history with jj ${JJ_MUTATION_MINIMUM_VERSION} or newer. This is jj ${providerVersion}.`,
          };
        }
        return {
          kind: "supported",
          kinds: listJjMutationKinds().filter(
            (kind) =>
              (kind !== "describe" && kind !== "describe-editor") ||
              supportsDescribeProfile(providerVersion, process.platform),
          ),
          rebaseScopes: ["descendants"],
          splitScopes: ["files"],
          providerVersion,
        };
      } catch (error) {
        if (context.signal?.aborted) context.signal.throwIfAborted();
        return {
          kind: "unsupported",
          reason: error instanceof Error ? error.message : "Hunk could not run jj.",
        };
      }
    },

    async prepare(request, context) {
      if (applying || descriptionWorks.hasPending())
        return {
          kind: "refused",
          reason: "Another native description operation is still settling.",
        };
      if (!isDescriptionRequest(request)) {
        const { preparation, mutation } = await prepareMutation(
          openSession(context.cwd, context.signal),
          request,
        );
        if (mutation) handles.set(mutation.prepared.handleId, mutation);
        return preparation;
      }
      const copied = {
        kind: request.kind,
        source: {
          revisionId: request.source.revisionId,
          ...(request.source.logicalId === undefined
            ? {}
            : { logicalId: request.source.logicalId }),
        },
        originalObservationId: request.originalObservationId,
        ...(request.kind === "describe" ? { description: request.description } : {}),
      } as Extract<ExtensionVcsMutationRequest, { kind: "describe" | "describe-editor" }>;
      // Where no version is admitted, not even the version check runs: a platform without process
      // groups could never prove that its command closed.
      if (!supportsDescribePlatform(process.platform))
        return {
          kind: "refused",
          code: "description-profile-unsupported",
          reason: "This native description profile is not verified.",
        };
      const canonical = await realpath(context.cwd);
      const work = descriptionWorks.create(`prepare:${randomUUID()}`, canonical, context.signal);
      let prepared: Awaited<ReturnType<typeof prepareMutation>>;
      try {
        prepared = await prepareMutation(
          { ...openSession(canonical, work.abort.signal), descriptionWork: work },
          copied,
        );
      } finally {
        await descriptionWorks.finishAndSettle(work);
      }
      if (descriptionWorkSettlement(work).kind !== "settled")
        return {
          kind: "refused",
          code: "description-profile-unsupported",
          reason: "Description preview cleanup is not confirmed.",
        };
      if (prepared.mutation) handles.set(prepared.mutation.prepared.handleId, prepared.mutation);
      return safeDescribePreparation(prepared.preparation);
    },

    async apply(handleId, execution, context): Promise<ExtensionVcsMutationResult> {
      if (applying || descriptionWorks.hasPending())
        return {
          kind: "not-run",
          reason: "changed",
          detail: "Another native description operation is still settling.",
          revisions: [],
          refreshed: {
            kind: "refused",
            reason: "Another native description operation is still settling.",
          },
        };
      const confirmed = handles.get(handleId);
      // A handle is valid for one apply, whatever that apply returns.
      if (!confirmed) return { kind: "not-run", reason: "stale-handle" };
      handles.delete(handleId);
      if (execution.signal.aborted) return { kind: "not-run", reason: "cancelled" };

      const isDescribe = isDescriptionRequest(confirmed.prepared.request);
      const isEditor = confirmed.prepared.request.kind === "describe-editor";
      const canonical = isDescribe ? await realpath(context.cwd) : context.cwd;
      if (isDescribe && confirmed.descriptionOriginal?.cwd !== canonical)
        return { kind: "not-run", reason: "stale-handle" };
      applying = true;
      const checkWork = isDescribe
        ? descriptionWorks.create(
            `check:${randomUUID()}`,
            canonical,
            anySignal(execution.signal, context.signal),
          )
        : undefined;
      let readbackWork: JjDescriptionWork | undefined;
      try {
        // The user's cancel and the host's bound both stop the final check.
        const checking: JjSession = {
          ...openSession(
            canonical,
            checkWork?.abort.signal ?? anySignal(execution.signal, context.signal),
          ),
          ...(checkWork ? { descriptionWork: checkWork } : {}),
          ...(isEditor ? { env: confirmed.descriptionOriginal!.nativeEnv } : {}),
          preserveOperationHeads: confirmed.recovery !== undefined || isDescribe,
          original: confirmed.descriptionOriginal,
        };
        let running = confirmed;

        // The final check. Nothing moved: the same operation, and the same pending files with the
        // same content. A file saved after the preview moves no operation, so the files are read again.
        try {
          const confirmedOperationId = confirmed.prepared.facts.operationId;
          // The files and the addresses are asked about at the confirmed operation. When JJ is at
          // another one by now, these answers don't count, and the files are read again.
          const [currentOperation, sameFiles, sameAddresses] = await Promise.allSettled([
            readCurrentOperation(checking),
            isDescribe ? undefined : readPendingFiles(checking, confirmedOperationId),
            isDescribe
              ? undefined
              : verifyAddresses(checking, confirmedOperationId, confirmed.addresses),
          ]);
          const operationId = answerOf(currentOperation);
          const pending =
            (operationId === confirmedOperationId ? answerOf(sameFiles) : undefined) ??
            (await readPendingFiles(checking, operationId));
          // An import that is waiting can never be "the same": the run would act on a state nobody previewed.
          if (pending.isImportWaiting) {
            return {
              kind: "not-run",
              reason: "changed",
              detail: GIT_IMPORT_WAITING_REASON,
              revisions: [],
              refreshed: { kind: "refused", reason: GIT_IMPORT_WAITING_REASON },
            };
          }
          const sameConfiguration =
            !isDescribe ||
            (await readDescriptionConfiguration(checking)) ===
              confirmed.descriptionContent?.configuration;
          const nothingMoved =
            !isDescribe &&
            sameConfiguration &&
            operationId === confirmedOperationId &&
            samePending(pending, {
              files: confirmed.prepared.facts.files,
              isStale: false,
              fingerprint: confirmed.fingerprint,
              isImportWaiting: false,
            });
          // Each address must still name the confirmed revision. The operation is the same, but the
          // settings that give an address its meaning may not be.
          if (nothingMoved) answerOf(sameAddresses);
          if (!nothingMoved) {
            const standings = await Promise.all(
              confirmed.prepared.facts.revisions.map(async (revision) => ({
                revision,
                standing: await classifyRevision(checking, operationId, revision),
              })),
            );
            // A working copy jj only recorded files for is followed to its current version, so the
            // user is shown what the mutation does now. It never runs without that new confirmation.
            const recorded = new Map<string, ExtensionVcsMutationRevisionRef>();
            for (const { revision, standing } of standings) {
              if (standing.recordedAs) recorded.set(revision.revisionId, standing.recordedAs);
            }
            // Something moved: prepare again once and run only when the user would confirm the same thing.
            const { preparation, mutation } = await prepareMutation(
              checking,
              confirmed.prepared.request.kind === "abandon"
                ? confirmed.prepared.request
                : followRecordedRevisions(confirmed.prepared.request, recorded),
            );
            const isSame =
              mutation !== undefined &&
              (confirmed.prepared.request.kind === "abandon"
                ? asksSameAbandon(confirmed, mutation)
                : confirmedShape(mutation) === confirmedShape(confirmed)) &&
              // The operation moving again during this one re-preview is "different". It never loops.
              (await readCurrentOperation(checking)) === mutation.prepared.facts.operationId;
            if (!isSame) {
              if (mutation) {
                nameNewFilesFirst(confirmed, mutation);
                handles.set(mutation.prepared.handleId, mutation);
              }
              return {
                kind: "not-run",
                reason: "changed",
                detail:
                  confirmed.prepared.request.kind === "abandon"
                    ? preparation.kind === "refused"
                      ? preparation.reason
                      : "The captured revision could not be validated. Refresh history, then try again."
                    : "History or your files changed after this preview was shown.",
                revisions: standings.map(({ revision, standing }) => ({
                  revision: { revisionId: revision.revisionId, logicalId: revision.logicalId },
                  state: standing.state,
                })),
                refreshed: isDescribe ? safeDescribePreparation(preparation) : preparation,
              };
            }
            running = mutation;
          }
        } catch (error) {
          if (execution.signal.aborted) return { kind: "not-run", reason: "cancelled" };
          const reason = context.signal?.aborted
            ? "Reading the repository took too long."
            : error instanceof JjReadError
              ? error.message
              : undefined;
          if (reason === undefined && !isDescribe) throw error;
          const safeReason = reason ?? "The final description check could not be verified.";
          return {
            kind: "not-run",
            reason: "changed",
            detail: safeReason,
            revisions: [],
            refreshed: {
              kind: "refused",
              reason: safeReason,
              ...(!isDescribe && error instanceof JjReadError
                ? { providerText: error.providerText }
                : {}),
            },
          };
        }
        if (execution.signal.aborted) return { kind: "not-run", reason: "cancelled" };

        if (checkWork) {
          await descriptionWorks.finishAndSettle(checkWork);
          if (descriptionWorkSettlement(checkWork).kind !== "settled")
            return {
              kind: "not-run",
              reason: "changed",
              detail: "Description final-check cleanup is unconfirmed.",
              revisions: [],
              refreshed: {
                kind: "refused",
                reason: "Description final-check cleanup is unconfirmed.",
              },
            };
        }
        const { kind, plan, prepared, args, commandWord } = running;
        const token = randomUUID();
        const terminal = plan.interactive ? "handed-over" : "captured";
        // No awaited work may split this final environment guard from the host's first-statement capture.
        if (
          isEditor &&
          !sameNativeEnvironment(running.descriptionOriginal!.nativeEnv, globalThis.process.env)
        )
          return {
            kind: "not-run",
            reason: "changed",
            detail: "The editor environment changed. Try again.",
            revisions: [],
            refreshed: { kind: "refused", reason: "The editor environment changed. Try again." },
          };
        const commandStartedAt = Date.now();
        const nativeProcess = await execution.run({
          executable: jjExecutable,
          args: [
            // A handed-over command keeps the user's pager and colors; a captured one must stay plain text.
            ...(terminal === "captured" ? ["--no-pager", "--color", "never"] : []),
            ...(running.recovery
              ? [
                  // Without an explicit @, jj merges heads that diverged since the check above.
                  "--at-op",
                  "@",
                  "--config",
                  "ui.quiet=false",
                  "--config",
                  "ui.log-word-wrap=false",
                ]
              : []),
            // jj accepts an unknown config key silently and records the command line on each operation it writes.
            "--config",
            `hunk.attempt=${token}`,
            ...(isEditor ? ["--at-op", "@"] : []),
            ...args,
          ],
          cwd: context.cwd,
          ...(plan.stdin
            ? { terminal: "captured" as const, stdin: { ...plan.stdin } }
            : { terminal }),
        });
        const commandEndedAt = Date.now();
        const process = isDescribe
          ? {
              ...nativeProcess,
              text:
                nativeProcess.started && nativeProcess.exitCode === 0
                  ? ""
                  : "The description command did not finish cleanly.",
            }
          : nativeProcess;
        if (!process.started) {
          if (process.startFailure)
            return {
              kind: "not-run",
              reason: "input-invalid",
              code: process.startFailure.code,
              text: process.text,
            };
          if (execution.signal.aborted) return { kind: "not-run", reason: "cancelled" };
          return {
            kind: "not-run",
            reason: "start-failed",
            text: process.text,
            ...(process.stdin ? { stdin: process.stdin } : {}),
          };
        }

        // The read-back and the stale check run on their own clock: a command that was interrupted, or
        // stopped at the host's bound, may still have written, and the result must say what it wrote.
        const readbackSignal = AbortSignal.timeout(READ_BACK_TIMEOUT_MS);
        readbackWork = isDescribe
          ? descriptionWorks.create(`readback:${randomUUID()}`, canonical, readbackSignal)
          : undefined;
        const readingBack: JjSession = {
          ...openSession(canonical, readbackWork?.abort.signal ?? readbackSignal),
          ...(readbackWork ? { descriptionWork: readbackWork } : {}),
          ...(isEditor ? { env: running.descriptionOriginal!.nativeEnv } : {}),
          preserveOperationHeads: running.recovery !== undefined || isDescribe,
        };
        let change: Extract<ExtensionVcsMutationResult, { kind: "ran" }>["change"];
        let headOperationId = prepared.facts.operationId;
        // Keep aggregate effects even if the extra exact-source attestation cannot be read.
        let abandonVerificationDiagnostic: string | undefined;
        /** Read what changed, and for Abandon the proof that builds on it. */
        const readEffects = async () => {
          const value = await readChange(
            readingBack,
            prepared.facts.operationId,
            headOperationId,
            token,
            commandWord,
          );
          if (commandWord !== "abandon") return { value, abandonCommand: null };
          const abandonCommand = await readAbandonCommand(
            readingBack,
            value,
            prepared.facts.revisions[0]!,
            token,
          ).catch((error) => {
            abandonVerificationDiagnostic =
              error instanceof JjReadError
                ? [error.message, error.providerText].filter(Boolean).join("\n")
                : String(error);
            return null;
          });
          return { value, abandonCommand };
        };
        let abandonCommand: Awaited<ReturnType<typeof readAbandonCommand>> = null;
        // The effects, the files and the new `@` are judged by themselves: a failed read says
        // nothing about the others. All of them share one time limit, so nothing that belongs to
        // the effects may wait for the files.
        let filesRead: PromiseSettledResult<PendingRead | undefined> | undefined;
        let copyRead: PromiseSettledResult<ExtensionVcsMutationRevision | null> | undefined;
        try {
          headOperationId = await readCurrentOperation(readingBack);
          const [effects, files, copy] = await Promise.allSettled([
            readEffects(),
            isDescribe ? undefined : readPendingFiles(readingBack, headOperationId),
            commandWord === "edit" ? readWorkingCopy(readingBack, headOperationId) : null,
          ]);
          filesRead = files;
          copyRead = copy;
          const { value, abandonCommand: proof } = answerOf(effects);
          change = { kind: "read", value };
          abandonCommand = proof;
        } catch (error) {
          change = {
            kind: "unread",
            reason: isDescribe
              ? "The description effects could not be read safely."
              : error instanceof JjReadError
                ? [...new Set([error.message, error.providerText].filter(Boolean))].join("\n")
                : String(error),
          };
        }
        const workingCopy =
          change.kind === "read" && copyRead?.status === "fulfilled" ? copyRead.value : null;
        // Two rewriting commands that collide both exit 0, so only a second working-copy read shows a stale one.
        let workingCopyDiagnostic: string | undefined;
        const readFilesAfter = async () =>
          (filesRead && answerOf(filesRead)) ??
          (await readPendingFiles(readingBack, headOperationId));
        const after = await readFilesAfter().catch((error) => {
          workingCopyDiagnostic =
            commandWord === "split" && error instanceof JjReadError
              ? [...new Set([error.message, error.providerText].filter(Boolean))].join("\n")
              : String(error);
          return null;
        });
        let recoveryVerificationDiagnostic: string | undefined;
        const actualRecovery =
          running.recovery && change.kind === "read"
            ? await readRecoveryProof(readingBack, commandWord, process.text, change.value).catch(
                (error) => {
                  recoveryVerificationDiagnostic =
                    error instanceof JjReadError
                      ? [error.message, error.providerText].join("\n")
                      : String(error);
                  return null;
                },
              )
            : null;
        let describeEvidence: JjDescribeJudgmentEvidence | undefined;
        if (isDescribe) {
          let description: ExtensionVcsDescribeReadback = {
            kind: "unread",
            reason: "The actual description could not be read safely.",
          };
          let content: JjDescribeJudgmentEvidence["content"] = "unknown";
          let consistent = false;
          let unexpectedTargetVersions: boolean | undefined;
          let branches: JjDescribeJudgmentEvidence["branches"] = null;
          try {
            const logicalId = prepared.facts.revisions[0]!.logicalId!;
            const targets = await readRevisions(
              readingBack,
              headOperationId,
              `change_id(${logicalId})`,
            );
            const contentPlan = running.descriptionContent;
            if (!contentPlan || change.kind !== "read") throw new JjDescribeContentError();
            const expectedCount = contentPlan.expected.witnesses.filter(
              (witness) => witness.logicalId === logicalId,
            ).length;
            unexpectedTargetVersions =
              targets.filter((target) => !target.isHidden).length > expectedCount;
            const sourceId = prepared.facts.revisions[0]!.revisionId;
            const actual = await readDescriptionContent(
              readingBack,
              headOperationId,
              sourceId,
              contentPlan.before,
            );
            const ownCommands = change.value.operations.filter(
              (operation) => operation.isOwn && !operation.isSnapshot,
            );
            const actualReadback = await readDescribeBranchReadback(
              (args) => readJj(readingBack, args),
              headOperationId,
              contentPlan.before,
              actual,
              change.value.operations.map((operation) => operation.operationId),
              {
                originalRevisionId: sourceId,
                commandOperationId:
                  ownCommands.length === 1 ? ownCommands[0]!.operationId : undefined,
              },
            );
            const actualBranches = actualReadback.correspondence;
            if (actualBranches)
              branches = { expected: contentPlan.expectedBranches, actual: actualBranches };
            const selectedId = actualReadback.revisionId;
            const selected = await readRevisionById(readingBack, headOperationId, selectedId);
            if (!selected || selected.isHidden) throw new JjDescribeContentError();
            const revision = toPublicRevision(selected);
            if (!describeRevisionMatchesWitness(actual, headOperationId, revision, selectedId))
              throw new JjDescribeContentError();
            const submitted = prepared.description!;
            const comparison = isEditor
              ? ("editor-authored" as const)
              : revision.description === submitted
                ? ("exact" as const)
                : submitted !== "" &&
                    !submitted.endsWith("\n") &&
                    revision.description === `${submitted}\n`
                  ? ("native-normalized" as const)
                  : ("different" as const);
            // Preserve proved selected text when only admission/effect metadata is unavailable.
            try {
              // A raw-only branch observation never supplies successful effect evidence.
              if (!actualBranches) throw new JjDescribeContentError();
              content =
                describeContentShape(actual, actualBranches, isEditor ? sourceId : undefined) ===
                describeContentShape(
                  contentPlan.expected,
                  contentPlan.expectedBranches,
                  isEditor ? sourceId : undefined,
                )
                  ? "matches"
                  : "different";
              if (isEditor || running.descriptionMetadata) {
                const admission = running.descriptionMetadata;
                const metadata = await readEditorMetadata(
                  (args) => readJj(readingBack, args),
                  headOperationId,
                  actual,
                );
                let metadataBefore = admission?.metadata;
                let metadataCorrespondence = actualBranches;
                let discardable = discardableRevisions(contentPlan.before);
                // Attest JJ's snapshot separately: it can reset an author time before the editor opens.
                const snapshots = change.value.operations.filter(
                  (operation) => operation.isOwn && operation.isSnapshot,
                );
                if (admission && snapshots.length === 1) {
                  const snapshotOperation = snapshots[0]!.operationId;
                  const snapshotContent = await readDescriptionContent(
                    readingBack,
                    snapshotOperation,
                    sourceId,
                    contentPlan.before,
                  );
                  const snapshotMetadata = await readEditorMetadata(
                    (args) => readJj(readingBack, args),
                    snapshotOperation,
                    snapshotContent,
                  );
                  const snapshotBranches = await readDescribeBranchCorrespondence(
                    (args) => readJj(readingBack, args),
                    snapshotOperation,
                    contentPlan.before,
                    snapshotContent,
                    [snapshotOperation],
                  );
                  if (
                    !(await editorMetadataMatches(
                      (args) => readJj(readingBack, args),
                      snapshotOperation,
                      admission.metadata,
                      snapshotMetadata,
                      admission.policy,
                      commandStartedAt,
                      commandEndedAt,
                      snapshotBranches,
                      discardable,
                    ))
                  )
                    throw new JjDescribeContentError();
                  metadataBefore = snapshotMetadata;
                  const snapshotByOrigin = new Map(
                    [...snapshotBranches].map(([revision, origin]) => [origin, revision]),
                  );
                  metadataCorrespondence = new Map(
                    [...actualBranches].map(([revision, origin]) => {
                      const previous = snapshotByOrigin.get(origin);
                      if (!previous) throw new JjDescribeContentError();
                      return [revision, previous];
                    }),
                  );
                  discardable = discardableRevisions(snapshotContent);
                }
                if (
                  !admission ||
                  !metadataBefore ||
                  !(await editorMetadataMatches(
                    (args) => readJj(readingBack, args),
                    headOperationId,
                    metadataBefore,
                    metadata,
                    admission.policy,
                    commandStartedAt,
                    commandEndedAt,
                    metadataCorrespondence,
                    discardable,
                  )) ||
                  (await editorBookmarkShape(readingBack, headOperationId, actualBranches)) !==
                    admission.bookmarks ||
                  !after ||
                  after.isStale ||
                  after.isImportWaiting ||
                  after.files.kind !== "clean"
                )
                  content = "different";
                // Files that couldn't be read are no proof that something else changed. A stale
                // checkout can't be read either, but its reason is known.
                const isUnread = !after || (after.files.kind === "unknown" && !after.isStale);
                if (
                  isUnread ||
                  !(await editorOperationChainMatches(
                    readingBack,
                    prepared.facts.operationId,
                    headOperationId,
                    change.value.operations,
                  ))
                )
                  content = "unknown";
              }
              const allowed = new Set(
                [...contentPlan.before.witnesses, ...contentPlan.expected.witnesses].map(
                  (witness) => witness.logicalId,
                ),
              );
              if (
                change.kind === "read" &&
                change.value.revisions.some(
                  (entry) => !entry.logicalId || !allowed.has(entry.logicalId),
                )
              )
                content = "different";
              if (change.value.operations.some((operation) => !operation.isOwn))
                content = "unknown";
            } catch {
              content = "unknown";
            }
            consistent =
              (await readCurrentOperation(readingBack)) === headOperationId &&
              (await readDescriptionConfiguration(readingBack)) === contentPlan.configuration;
            if (consistent)
              description = {
                kind: "read",
                operationId: headOperationId,
                revision,
                comparison,
                ...(comparison === "native-normalized"
                  ? { normalization: "trailing-newline-added" as const }
                  : {}),
              };
          } catch {
            /* Preserve unread evidence; never turn a matching exit or empty diff into success. */
          }
          describeEvidence = {
            description,
            content,
            consistent,
            isWorkingCopyUnchanged:
              after !== null &&
              !after.isImportWaiting &&
              samePending(after, {
                files: running.prepared.facts.files,
                isStale: false,
                fingerprint: running.fingerprint,
                isImportWaiting: false,
              }),
            branches,
            ...(unexpectedTargetVersions === undefined ? {} : { unexpectedTargetVersions }),
          };
        }
        // A failed read here never hides what the command did: the kind then says it's unproven.
        let changedFilesDiagnostic: string | undefined;
        const changedFiles =
          change.kind === "read"
            ? await readKindFiles(
                readingBack,
                kind,
                prepared.request,
                prepared.facts,
                change.value,
                headOperationId,
              ).catch((error) => {
                changedFilesDiagnostic =
                  error instanceof JjReadError
                    ? [error.message, error.providerText].filter(Boolean).join("\n")
                    : String(error);
                return null;
              })
            : undefined;
        const verdict = kind.judge({
          request: prepared.request,
          facts: prepared.facts,
          plan,
          process,
          preview: prepared.preview ?? null,
          change: change.kind === "read" ? change.value : null,
          ...(commandWord === "abandon" ? { abandonCommand } : {}),
          ...(changedFiles === undefined ? {} : { changedFiles }),
          ...(commandWord === "edit" ? { workingCopy } : {}),
          ...(describeEvidence ? { describeEvidence } : {}),
          ...(running.recovery
            ? { recovery: { confirmed: running.recovery, actual: actualRecovery } }
            : {}),
        });
        if (recoveryVerificationDiagnostic)
          verdict.notes.push(`Recovery verification: ${recoveryVerificationDiagnostic}`);
        if (changedFilesDiagnostic) verdict.notes.push(`File check: ${changedFilesDiagnostic}`);
        if (abandonVerificationDiagnostic)
          verdict.notes.push(`Abandon verification: ${abandonVerificationDiagnostic}`);
        if (
          (commandWord === "abandon" ||
            commandWord === "split" ||
            commandWord === "edit" ||
            running.recovery !== undefined) &&
          (!after || (after.files.kind === "unknown" && !after.isStale))
        ) {
          verdict.warnings.push("Hunk couldn’t check whether the working copy is current.");
          const diagnostic =
            after?.files.kind === "unknown" ? after.files.reason : workingCopyDiagnostic;
          if (diagnostic) verdict.notes.push(`Working-copy check: ${diagnostic}`);
        }
        return {
          kind: "ran",
          process,
          change,
          verdict,
          isWorkingCopyStale: after?.isStale ?? false,
          ...(describeEvidence ? { description: describeEvidence.description } : {}),
        };
      } finally {
        if (checkWork) await descriptionWorks.finishAndSettle(checkWork);
        if (readbackWork) await descriptionWorks.finishAndSettle(readbackWork);
        applying = false;
      }
    },

    dispose(handleId) {
      handles.delete(handleId);
    },
  };
}
