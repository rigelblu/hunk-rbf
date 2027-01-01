import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import {
  HunkExtensionUserError,
  type ExtensionVcsHistoryChangedFile,
  type ExtensionVcsHistoryChangedFiles,
  type ExtensionVcsHistoryCommit,
  type ExtensionVcsHistoryDecoration,
  type ExtensionVcsHistoryGraphStyle,
  type ExtensionVcsHistoryInput,
  type ExtensionVcsLegacyHistoryInput,
  type ExtensionVcsHistoryRangeReviewAction,
  type ExtensionVcsHistoryRangeSelection,
  type ExtensionVcsHistoryReviewOptions,
  type ExtensionVcsHistorySource,
  type ExtensionVcsHistoryScope,
} from "hunkdiff/extension";
import { runAbortableCommand } from "@hunk/vcs/async-process";
import { normalizePathForOS } from "@hunk/vcs/path";
import { firstJjErrorLine } from "./commands";
import { NativeHistoryParser } from "./nativeHistoryParser";
import { joinStoppedChecks, type WorkingCopyEmptiness } from "./workingCopyEmptiness";

const HISTORY_FIELDS_PER_COMMIT = 19;
const REF_SEPARATOR = "\x1f";
const REF_MARKER_SEPARATOR = "\x1d";
/** Markers every bookmark or tag label, local or remote, may carry: none, or `??` for a conflict. */
const REF_MARKERS: readonly string[] = ["", "??"];
/** Markers a local bookmark or tag label may carry: `REF_MARKERS`, or `*` when out of sync. */
const LOCAL_REF_MARKERS: readonly string[] = [...REF_MARKERS, "*"];
const FULL_COMMIT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DISPLAY_ID_PATTERN = /^[a-z0-9]{4,64}(?:\/[0-9]+)?$/;
const ROOT_COMMIT_ID_PATTERN = /^0+$/;

/**
 * Answers `unknown` for the emptiness of every workspace's `@`. This query reads with
 * --ignore-working-copy, so jj's answer misses edits it hasn't recorded; `WorkingCopyEmptiness`
 * finds those out beside it. Ask the revset: `working_copies` names nothing once one workspace is left,
 * even when that workspace isn't the one Hunk runs in.
 */
const WORKING_COPY_SAFE_EMPTY_FIELD =
  'if(self.contained_in("working_copies()"), "unknown", if(empty, "true", "false"))';

/**
 * Builds the four ref-list template expressions (local bookmarks, remote bookmarks, local tags,
 * remote tags) shared by both history templates, which differ only in escaping.
 *
 * Reproduces jj's own `bookmarks` and `tags` keywords: names keep jj's quoting (`"a@b"`), a remote
 * copy is listed only when it is untracked or out of sync with its local ref, and each entry is
 * `name`, `\x1d`, then a marker. A remote copy takes a marker from `REF_MARKERS` (`??` when
 * conflicted); a local name takes one from `LOCAL_REF_MARKERS`: `??` wins, else `*` when it differs
 * from a tracked remote copy, as jj prints it.
 */
function buildJjRefFields(escaped: boolean): [string, string, string, string] {
  // `++ ""` keeps the quoting jj applies to a name; `stringify` alone returns the raw name.
  const entry = (name: string, marker: string) =>
    `${escaped ? `stringify(${name} ++ "").escape_json()` : name} ++ "\\x1d" ++ ${marker}`;
  const localMarker = 'if(r.conflict(), "??", if(!r.synced(), "*", ""))';
  const remoteMarker = 'if(r.conflict(), "??", "")';
  const local = (refs: string) =>
    `${refs}.map(|r| ${entry("r.name()", localMarker)}).join("\\x1f")`;
  const remote = (refs: string) =>
    `${refs}.filter(|r| !r.tracked() || !r.synced()).map(|r| ${entry('r.name() ++ "@" ++ r.remote()', remoteMarker)}).join("\\x1f")`;
  return [
    local("local_bookmarks"),
    remote("remote_bookmarks"),
    local("local_tags"),
    remote("remote_tags"),
  ];
}

/** Emits stable machine fields without consulting a user's log template. */
const JJ_HISTORY_TEMPLATE =
  [
    "commit_id",
    'change_id.short(8) ++ if(divergent, "/" ++ change_offset)',
    "change_id",
    'parents.map(|p| p.commit_id()).join(" ")',
    "author.name()",
    "author.email()",
    'author.timestamp().format("%Y-%m-%dT%H:%M:%S%:z")',
    "description",
    'if(current_working_copy, "1", "0")',
    ...buildJjRefFields(false),
    WORKING_COPY_SAFE_EMPTY_FIELD,
    'working_copies.map(|w| w.name().escape_json()).join("\\x1f")',
    'if(immutable, "true", "false")',
    // A hidden old version isn't the one its change id finds, though JJ calls it not divergent.
    'if(divergent, "true", if(hidden, "", "false"))',
    "change_id.shortest()",
    'if(conflict, "true", "false")',
  ].join(' ++ "\\0" ++ ') + ' ++ "\\0"';

/** Emits distinguished native graph body records and escaped machine fields. */
function buildNativeHistoryTemplate(
  fieldsPerCommit: number,
  scope?: ExtensionVcsHistoryScope,
  input?: ExtensionVcsHistoryInput,
): string {
  const fields = [
    "commit_id",
    'change_id.short(8) ++ if(divergent, "/" ++ change_offset)',
    "change_id",
    'parents.map(|p| p.commit_id()).join(" ")',
    "author.name().escape_json()",
    "stringify(author.email()).escape_json()",
    'author.timestamp().format("%Y-%m-%dT%H:%M:%S%:z")',
    "description.escape_json()",
    'if(current_working_copy, "1", "0")',
    ...buildJjRefFields(true),
    WORKING_COPY_SAFE_EMPTY_FIELD,
    'working_copies.map(|w| w.name().escape_json()).join("\\x1f")',
    'if(immutable, "true", "false")',
    // A hidden old version isn't the one its change id finds, though JJ calls it not divergent.
    'if(divergent, "true", if(hidden, "", "false"))',
    "change_id.shortest()",
    'if(conflict, "true", "false")',
  ];
  if (input?.kind === "expression" && fieldsPerCommit > HISTORY_FIELDS_PER_COMMIT) {
    const selected = `(${input.expression}) | root()`;
    fields.push(
      `parents.filter(|p| !p.contained_in(${JSON.stringify(selected)})).map(|p| p.commit_id()).join(" ")`,
    );
  } else if (scope?.kind === "bounded") {
    const boundaryRevisionId = scope.boundaryRevisionId;
    const excluded = `ancestors(${boundaryRevisionId}) ~ (${boundaryRevisionId} | root())`;
    fields.push(
      `parents.filter(|p| p.contained_in(${JSON.stringify(excluded)})).map(|p| p.commit_id()).join(" ")`,
    );
  }
  if (fields.length !== fieldsPerCommit)
    throw new Error("Jujutsu native history template field count does not match its parser.");
  const machineFields = fields.join(' ++ "\\0" ++ ');
  return (
    `"\\x02HUNK:B1\\x1e" ++ ${machineFields} ++ "\\x1eHUNK:E1\\x03\\n" ++ ` +
    `"\\x02HUNK:B2\\x1e\\x1eHUNK:E2\\x03\\n" ++ ` +
    `"\\x02HUNK:B3\\x1e\\x1eHUNK:E3\\x03\\n"`
  );
}

/** Decode an escaped JSON string field. */
function decodeEscapedJsonField(field: string): string {
  try {
    const value: unknown = JSON.parse(field);
    if (typeof value === "string") return value;
  } catch {
    /* Reject malformed private data without including its contents. */
  }
  throw new Error("Jujutsu returned an invalid escaped history field.");
}

export interface JjHistoryOptions {
  cwd: string;
  jjExecutable?: string;
  signal?: AbortSignal;
}

/** Return one safely quoted Jujutsu string literal for a generated revset. */
export function quoteRevsetString(value: string) {
  return JSON.stringify(value);
}

/** Reject a positional revset that the CLI could reinterpret as an option. */
function requireHistoryRevision(value: string) {
  if (!value || value.startsWith("-")) {
    throw new HunkExtensionUserError(`Refused Jujutsu history revision \`${value}\`.`, {
      suggestions: ["Pass a revision or revset such as `@`, `main`, or `main..@`."],
    });
  }
  return value;
}

/** Compose the legacy revset around a boundary written either as a commit id or as `trunk()`. */
function composeJjHistoryRevset(
  input: ExtensionVcsLegacyHistoryInput,
  scope: ExtensionVcsHistoryScope | undefined,
  boundary: string | undefined,
) {
  const start = input.revision
    ? `(${requireHistoryRevision(input.revision)})`
    : input.all
      ? "visible_heads()"
      : "@";
  const traversal = input.firstParent ? `first_ancestors(${start})` : `ancestors(${start})`;
  const hasExplicitScope = Boolean(input.revision) || Boolean(input.all);
  const selection =
    !hasExplicitScope && scope?.kind === "bounded"
      ? input.firstParent
        ? `((first_ancestors(visible_heads()) ~ ancestors(${boundary})) | ${boundary})`
        : `((${boundary}..visible_heads()) | ${boundary})`
      : !hasExplicitScope && scope?.kind === "fallback"
        ? `${input.firstParent ? "first_ancestors" : "ancestors"}(visible_heads())`
        : traversal;
  const filters = [`(${selection} ~ root())`];
  if (input.author !== undefined) {
    filters.push(`author(substring:${quoteRevsetString(input.author)})`);
  }
  if (input.grep !== undefined) {
    filters.push(`description(substring:${quoteRevsetString(input.grep)})`);
  }
  if (input.since !== undefined) {
    filters.push(`author_date(after:${quoteRevsetString(input.since)})`);
  }
  if (input.until !== undefined) {
    filters.push(`author_date(before:${quoteRevsetString(input.until)})`);
  }
  return filters;
}

/** Build the provider-owned revset while preserving honest Jujutsu semantics. */
export function buildJjHistoryRevset(
  input: ExtensionVcsHistoryInput,
  scope?: ExtensionVcsHistoryScope,
) {
  // Expression input is the complete revset; nothing is added around it.
  if (input.kind === "expression") return input.expression;
  return composeJjHistoryRevset(
    input,
    scope,
    scope?.kind === "bounded" ? scope.boundaryRevisionId : undefined,
  ).join(" & ");
}

/** Longest expression text a source may report, matching the host's executable-text rule. */
const MAX_EXPRESSION_UNITS = 65_536;
const EXPRESSION_FORBIDDEN_CHARACTERS = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
/** Pathspecs that mean the same bare path as a `jj log` fileset argument and a `files()` string. */
const PLAIN_PATHSPEC_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;

/**
 * Describe the complete revset a legacy launch selected, so the editor can show and edit it.
 *
 * The text uses symbolic `trunk()` and `visible_heads()` for the default policy instead of the
 * commit ids the cursor was pinned to. Returns undefined when the launch cannot be stated
 * exactly: a pathspec that is not a plain path (the CLI parses each as a fileset expression,
 * which `files()` does not repeat), or text the executable-text rule would reject.
 */
export function buildJjHistoryExpression(
  input: ExtensionVcsLegacyHistoryInput,
  scope?: ExtensionVcsHistoryScope,
): string | undefined {
  let filters: string[];
  try {
    filters = composeJjHistoryRevset(input, scope, "trunk()");
  } catch {
    return undefined;
  }
  if (input.pathspecs?.length) {
    if (!input.pathspecs.every((path) => PLAIN_PATHSPEC_PATTERN.test(path))) return undefined;
    filters.push(`files(${input.pathspecs.map(quoteRevsetString).join(" | ")})`);
  }
  const text = filters.join(" & ");
  return text.length <= MAX_EXPRESSION_UNITS && !EXPRESSION_FORBIDDEN_CHARACTERS.test(text)
    ? text
    : undefined;
}

/** Pass a revset as the `--revisions` value; a leading hyphen needs the joined form to stay a value. */
function buildJjRevisionArgs(revset: string) {
  return revset.startsWith("-") ? [`--revisions=${revset}`] : ["--revisions", revset];
}

/** Fingerprint the effective Jujutsu configuration. */
export async function getJjConfigFingerprint(options: JjHistoryOptions): Promise<string> {
  try {
    const output = await runJjHistoryQuery(["config", "list"], options);
    return createHash("sha256").update(output).digest("hex");
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new HunkExtensionUserError(
      "Could not attest JJ configuration. Refresh history before switching graph.",
    );
  }
}

/** Build one deterministic, non-mutating `jj log` invocation. */
export function buildJjHistoryArgs(
  input: ExtensionVcsHistoryInput,
  prepared?: PreparedJjHistory,
  graphStyle: ExtensionVcsHistoryGraphStyle = "default",
) {
  const isNative = graphStyle === "native";
  const args = [
    "--ignore-working-copy",
    ...(prepared ? ["--at-op", prepared.operationId] : []),
    "--no-pager",
    "--color",
    "never",
    // Word wrap would put a newline inside machine records (names, authors, parent lists).
    "--config",
    "ui.log-word-wrap=false",
  ];
  args.push("log");
  if (!isNative) {
    args.push("--no-graph");
  }
  args.push(...buildJjRevisionArgs(buildJjHistoryRevset(input, prepared?.scope)));
  args.push(
    "--template",
    isNative
      ? (prepared?.nativeTemplate ??
          buildNativeHistoryTemplate(
            prepared?.fieldsPerCommit ?? HISTORY_FIELDS_PER_COMMIT,
            prepared?.scope,
            input,
          ))
      : (prepared?.template ?? JJ_HISTORY_TEMPLATE),
  );
  if (input.maxCount !== undefined) args.push("--limit", String(input.maxCount));
  if (input.kind !== "expression" && input.pathspecs?.length) args.push("--", ...input.pathspecs);
  return args;
}

/** One immutable operation and boundary shared by selection and cutoff classification. */
export interface PreparedJjHistory {
  operationId: string;
  configFingerprint: string;
  graphSnapshotId: string;
  scope?: ExtensionVcsHistoryScope;
  template: string;
  nativeTemplate: string;
  fieldsPerCommit: number;
}

/** Resolve configured mainline once and keep all subsequent queries on that repository operation. */
export async function prepareJjHistory(
  input: ExtensionVcsHistoryInput,
  options: JjHistoryOptions,
): Promise<PreparedJjHistory> {
  options.signal?.throwIfAborted();
  // Neither answer needs the other one. Both reads end before either failure is reported, and a
  // failed operation read is reported first.
  const [operation, fingerprint] = await Promise.allSettled([
    runJjHistoryQuery(
      ["op", "log", "--no-graph", "--limit", "1", "--template", 'id ++ "\\n"'],
      options,
      input.kind === "expression",
    ),
    getJjConfigFingerprint(options),
  ]);
  if (operation.status === "rejected") throw operation.reason;
  const operationId = operation.value.trim();
  if (!/^[0-9a-f]{128}$/.test(operationId))
    throw new Error("Jujutsu returned an invalid operation identity.");
  if (fingerprint.status === "rejected") throw fingerprint.reason;
  const configFingerprint = fingerprint.value;
  const plan: PreparedJjHistory = {
    operationId,
    configFingerprint,
    graphSnapshotId: "",
    template: JJ_HISTORY_TEMPLATE,
    nativeTemplate: "",
    fieldsPerCommit: HISTORY_FIELDS_PER_COMMIT,
  };
  // Custom membership is independent of loaded pages and row caps. Pin it to the same operation
  // as the rows, so a selected direct parent continues normally even on a later page.
  if (input.kind === "expression") {
    const selected = `(${input.expression}) | root()`;
    plan.template += ` ++ parents.filter(|p| !p.contained_in(${JSON.stringify(selected)})).map(|p| p.commit_id()).join(" ") ++ "\\0"`;
    plan.fieldsPerCommit += 1;
  }
  if (input.kind === "expression" || input.revision || input.all) {
    plan.nativeTemplate = buildNativeHistoryTemplate(plan.fieldsPerCommit, plan.scope, input);
    plan.graphSnapshotId = createHash("sha256")
      .update(
        JSON.stringify({
          operationId,
          configFingerprint,
          input,
          scope: plan.scope,
        }),
      )
      .digest("hex");
    return plan;
  }
  const output = await runJjHistoryQuery(
    [
      "--at-op",
      operationId,
      "log",
      "--no-graph",
      "--revisions",
      "present(trunk())",
      "--limit",
      "2",
      "--template",
      'commit_id ++ "\\n"',
    ],
    options,
  );
  const boundaries = output.trim() ? output.trim().split(/\r?\n/) : [];
  if (boundaries.some((id) => !FULL_COMMIT_ID_PATTERN.test(id)))
    throw new Error("Jujutsu returned an invalid mainline identity.");
  if (boundaries.length !== 1 || ROOT_COMMIT_ID_PATTERN.test(boundaries[0]!)) {
    plan.scope = Object.freeze({
      kind: "fallback",
      reason: boundaries.length > 1 ? "ambiguous" : "unavailable",
    });
    plan.nativeTemplate = buildNativeHistoryTemplate(plan.fieldsPerCommit, plan.scope, input);
    plan.graphSnapshotId = createHash("sha256")
      .update(
        JSON.stringify({
          operationId,
          configFingerprint,
          input,
          scope: plan.scope,
        }),
      )
      .digest("hex");
    return plan;
  }
  const boundaryRevisionId = boundaries[0]!;
  plan.scope = Object.freeze({ kind: "bounded", boundaryRevisionId });
  const excluded = `ancestors(${boundaryRevisionId}) ~ (${boundaryRevisionId} | root())`;
  plan.template += ` ++ parents.filter(|p| p.contained_in(${JSON.stringify(excluded)})).map(|p| p.commit_id()).join(" ") ++ "\\0"`;
  plan.fieldsPerCommit += 1;
  plan.nativeTemplate = buildNativeHistoryTemplate(plan.fieldsPerCommit, plan.scope, input);
  plan.graphSnapshotId = createHash("sha256")
    .update(
      JSON.stringify({
        operationId,
        configFingerprint,
        input,
        scope: plan.scope,
      }),
    )
    .digest("hex");
  return plan;
}

/** Split a Jujutsu description into the medium-format subject and body fields. */
function splitDescription(description: string) {
  const normalized = description.endsWith("\n") ? description.slice(0, -1) : description;
  const boundary = normalized.indexOf("\n");
  if (boundary < 0) {
    return { subject: normalized || "(no description set)" };
  }
  const subject = normalized.slice(0, boundary) || "(no description set)";
  const body = normalized.slice(boundary + 1).replace(/^\n/, "");
  return { subject, ...(body ? { body } : {}) };
}

/**
 * Convert one ref-list field into typed, provider-neutral decorations.
 *
 * Each entry is `name`, `\x1d`, marker: the entry splits at its last `\x1d`, the marker must be in
 * `markers`, the decoded name must be non-empty, and the label is the decoded name plus the
 * marker. An escaped name is a JSON string, so a name like `""` is judged empty after decoding.
 */
function appendDecorations(
  target: ExtensionVcsHistoryDecoration[],
  field: string,
  kind: ExtensionVcsHistoryDecoration["kind"],
  escaped: boolean,
  markers: readonly string[],
) {
  for (const entry of field.split(REF_SEPARATOR)) {
    if (!entry) continue;
    const split = entry.lastIndexOf(REF_MARKER_SEPARATOR);
    const marker = entry.slice(split + 1);
    if (split <= 0 || !markers.includes(marker)) {
      throw new Error("Jujutsu returned an invalid history record.");
    }
    const name = entry.slice(0, split);
    const label = escaped ? decodeEscapedJsonField(name) : name;
    if (!label) throw new Error("Jujutsu returned an invalid history record.");
    target.push({ kind, label: label + marker });
  }
}

/** The host rejects a commit with more decorations than this (`normalizeHistoryCommit`). */
const MAX_HISTORY_DECORATIONS = 256;

/**
 * Emit one ref per workspace within `slots`. When the names don't fit, the last slot counts the
 * rest as `+N workspaces`, keyed by the first omitted name so hiding names hides the count too.
 */
function workspaceDecorations(names: string[], slots: number): ExtensionVcsHistoryDecoration[] {
  const shown = names.length <= slots ? names : names.slice(0, Math.max(0, slots - 1));
  const decorations: ExtensionVcsHistoryDecoration[] = shown.map((name) => ({
    kind: "ref",
    label: `@${name}`,
    workspaceName: name,
  }));
  const omitted = names.length - shown.length;
  if (slots > 0 && omitted > 0) {
    decorations.push({
      kind: "ref",
      label: `+${omitted} workspace${omitted === 1 ? "" : "s"}`,
      workspaceName: names[shown.length]!,
    });
  }
  return decorations;
}

/** Decode JSON strings before sorting names; legal workspace names can contain the list separator. */
function decodeWorkspaceNames(field: string) {
  const names = field
    ? field.split(REF_SEPARATOR).map((encoded) => {
        let name: unknown;
        try {
          name = JSON.parse(encoded);
        } catch {
          throw new Error("Jujutsu returned an invalid workspace name.");
        }
        if (typeof name !== "string")
          throw new Error("Jujutsu returned an invalid workspace name.");
        return name;
      })
    : [];
  return [...new Set(names.filter(Boolean))].sort();
}

/** Parse fixed NUL-delimited Jujutsu template records. */
export function parseJjHistory(
  text: string,
  firstParent = false,
  omitGraphParents = false,
  fieldsPerCommit = HISTORY_FIELDS_PER_COMMIT,
  decodeEscapedJson = false,
): ExtensionVcsHistoryCommit[] {
  if (!text) return [];
  const fields = text.split("\0");
  if (fields.length % fieldsPerCommit === 1 && fields.at(-1) === "") fields.pop();
  if (fields.length % fieldsPerCommit !== 0) {
    throw new Error("Jujutsu returned a truncated history record.");
  }

  const commits: ExtensionVcsHistoryCommit[] = [];
  for (let offset = 0; offset < fields.length; offset += fieldsPerCommit) {
    const revisionId = fields[offset]!;
    const displayId = fields[offset + 1]!;
    const logicalId = fields[offset + 2]!;
    const parents = fields[offset + 3]!;
    const rawAuthorName = fields[offset + 4]!;
    const authorName = decodeEscapedJson ? decodeEscapedJsonField(rawAuthorName) : rawAuthorName;
    const authorEmail = decodeEscapedJson
      ? decodeEscapedJsonField(fields[offset + 5]!)
      : fields[offset + 5]!;
    const authoredAt = fields[offset + 6]!;
    const rawDescription = fields[offset + 7]!;
    const description = decodeEscapedJson ? decodeEscapedJsonField(rawDescription) : rawDescription;
    const currentWorkingCopy = fields[offset + 8]!;
    const localBookmarks = fields[offset + 9]!;
    const remoteBookmarks = fields[offset + 10]!;
    const localTags = fields[offset + 11]!;
    const remoteTags = fields[offset + 12]!;
    const emptyField = fields[offset + 13]!;
    const workspaceNames = fields[offset + 14]!;
    const immutableField = fields[offset + 15]!;
    const divergentField = fields[offset + 16]!;
    const shortestChangeId = fields[offset + 17]!;
    const conflictField = fields[offset + 18]!;

    if (
      !FULL_COMMIT_ID_PATTERN.test(revisionId) ||
      !DISPLAY_ID_PATTERN.test(displayId) ||
      !logicalId ||
      !authoredAt ||
      (emptyField !== "true" && emptyField !== "false" && emptyField !== "unknown") ||
      (immutableField !== "true" && immutableField !== "false") ||
      (conflictField !== "true" && conflictField !== "false") ||
      !["true", "false", ""].includes(divergentField) ||
      displayId.includes("/") !== (divergentField === "true")
    ) {
      throw new Error("Jujutsu returned an invalid history record.");
    }
    const allParents = parents
      ? parents.split(" ").filter((parent) => parent && !ROOT_COMMIT_ID_PATTERN.test(parent))
      : [];
    if (allParents.some((parent) => !FULL_COMMIT_ID_PATTERN.test(parent))) {
      throw new Error("Jujutsu returned an invalid history parent commit id.");
    }

    const permittedParents = firstParent ? allParents.slice(0, 1) : allParents;
    const cutoffParents =
      fieldsPerCommit > HISTORY_FIELDS_PER_COMMIT
        ? fields[offset + HISTORY_FIELDS_PER_COMMIT]!.split(" ").filter(Boolean)
        : [];
    if (
      cutoffParents.some(
        (parent) => !FULL_COMMIT_ID_PATTERN.test(parent) || !allParents.includes(parent),
      ) ||
      new Set(cutoffParents).size !== cutoffParents.length
    ) {
      throw new Error("Jujutsu returned an invalid history cutoff parent id.");
    }
    const graphCutoffParentRevisionIds = cutoffParents.filter((parent) =>
      permittedParents.includes(parent),
    );
    const decorations: ExtensionVcsHistoryDecoration[] = [];
    if (currentWorkingCopy === "1") decorations.push({ kind: "head", label: "@" });
    const refs: ExtensionVcsHistoryDecoration[] = [];
    appendDecorations(refs, localBookmarks, "local-branch", decodeEscapedJson, LOCAL_REF_MARKERS);
    appendDecorations(refs, remoteBookmarks, "remote-branch", decodeEscapedJson, REF_MARKERS);
    appendDecorations(refs, localTags, "tag", decodeEscapedJson, LOCAL_REF_MARKERS);
    appendDecorations(refs, remoteTags, "tag", decodeEscapedJson, REF_MARKERS);
    // JJ suppresses this field in singleton repositories; no inventory query is needed.
    decorations.push(
      ...workspaceDecorations(
        decodeWorkspaceNames(workspaceNames),
        MAX_HISTORY_DECORATIONS - decorations.length - refs.length,
      ),
      ...refs,
    );

    commits.push({
      revisionId,
      displayId,
      // A prefix longer than the drawn letters marks all of them, never a divergent row's `/n`.
      displayIdUniqueLength: Math.min(shortestChangeId.length, displayId.split("/")[0]!.length),
      parentRevisionIds: permittedParents,
      ...(graphCutoffParentRevisionIds.length ? { graphCutoffParentRevisionIds } : {}),
      ...(omitGraphParents ? { graphParentRevisionIds: [] } : {}),
      ...splitDescription(description),
      authorName: authorName || "Unknown author",
      ...(authorEmail ? { authorEmail } : {}),
      authoredAt,
      decorations,
      logicalId,
      ...(emptyField === "unknown" ? {} : { isEmpty: emptyField === "true" }),
      isImmutable: immutableField === "true",
      ...(divergentField ? { isDivergent: divergentField === "true" } : {}),
      hasConflict: conflictField === "true",
    });
  }
  return commits;
}

/** Load a bounded newest-first commit list for direct review metadata. */
export async function loadJjReviewCommits(revset: string, options: JjHistoryOptions, limit = 8) {
  const output = await runJjHistoryQuery(
    [
      "log",
      "--no-graph",
      "-r",
      requireHistoryRevision(revset),
      "--limit",
      String(limit),
      "-T",
      JJ_HISTORY_TEMPLATE,
    ],
    options,
  );
  return parseJjHistory(output);
}

/** Count commits in one provider-owned revset without loading their descriptions. */
export async function countJjReviewCommits(revset: string, options: JjHistoryOptions) {
  const output = await runJjHistoryQuery(
    ["log", "-r", requireHistoryRevision(revset), "--count"],
    options,
  );
  const count = Number.parseInt(output.trim(), 10);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error("Jujutsu returned an invalid review commit count.");
  }
  return count;
}

/**
 * Reduce JJ's stderr for a revset the user typed to the text that explains the fault.
 *
 * Drops a leading `Error: `, then the `Failed to parse revset: ` preamble behind it, then every
 * source-diagram row (an optional line number followed by `|`), whose carets point at the wrong
 * text once the host wraps the message. Position lines, `=` detail lines and JJ's hint keep their
 * line breaks. Text in a shape this does not know stays whole.
 */
export function filterJjExpressionError(stderr: string) {
  let text = stderr.trim();
  if (text.startsWith("Error: ")) {
    text = text.slice("Error: ".length);
    if (text.startsWith("Failed to parse revset: ")) {
      text = text.slice("Failed to parse revset: ".length);
    }
  }
  return text
    .split("\n")
    .filter((line) => !/^\s*\d*\s*\|/.test(line))
    .join("\n")
    .trim();
}

/** Run one cancellable JJ query used while preparing a history range. */
async function runJjHistoryQuery(
  args: string[],
  { cwd, jjExecutable = "jj", signal }: JjHistoryOptions,
  /** Report a failure with the expression-input error text instead of today's first line. */
  expressionErrors = false,
) {
  let result: Awaited<ReturnType<typeof runAbortableCommand>>;
  try {
    result = await runAbortableCommand(
      [
        jjExecutable,
        "--ignore-working-copy",
        "--no-pager",
        "--color",
        "never",
        "--config",
        "ui.log-word-wrap=false",
        ...args,
      ],
      { cwd, signal, env: { ...process.env } },
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new HunkExtensionUserError(`Could not run ${jjExecutable}.`, {
      suggestions: ["Install Jujutsu or configure Hunk to use another VCS backend."],
    });
  }
  if (result.exitCode !== 0) {
    if (expressionErrors) {
      throw new HunkExtensionUserError(
        filterJjExpressionError(result.stderr) || "Jujutsu could not read this repository.",
      );
    }
    throw new HunkExtensionUserError(
      result.stderr.trim().split("\n")[0] || "Jujutsu could not read this repository.",
      { suggestions: ["Check the revision and repository, then try again."] },
    );
  }
  return result.stdout;
}

/** What JJ calls a change to one file, in the words of Hunk's file list. */
const JJ_FILE_CHANGE_TYPES: Record<string, ExtensionVcsHistoryChangedFile["changeType"]> = {
  added: "new",
  copied: "new",
  removed: "deleted",
  renamed: "rename-changed",
  modified: "change",
};

/**
 * Builds the template that prints one JSON line per revision with its changed files.
 *
 * A conflict a revision changed and one it only has from its parents come from two lists: the diff
 * and `conflicted_files`. The second is read as far as it takes to name `limit` inherited ones.
 */
function buildJjChangedFilesTemplate(limit: number) {
  const files = "self.diff().files()";
  const changedConflicts = `${files}.filter(|f| f.target().conflict())`;
  const json = (path: string) => `stringify(${path}).escape_json()`;
  const file = [
    "stringify(f.status()).escape_json()",
    json("f.source().path()"),
    json("f.path()"),
    'if(f.target().conflict(), "true", "false")',
  ].join(' ++ "," ++ ');
  const paths = (list: string) => `${list}.map(|f| ${json("f.path()")}).join(",")`;
  return [
    '"[\\"" ++ self.commit_id() ++ "\\","',
    `${files}.len()`,
    `",[" ++ ${files}.take(${limit}).map(|f| "[" ++ ${file} ++ "]").join(",") ++ "]"`,
    `if(self.conflict(), "," ++ self.conflicted_files().len() ++ ",[" ++ ${paths(changedConflicts)} ++ "],[" ++ ${paths(`self.conflicted_files().take(${limit} + ${changedConflicts}.len())`)} ++ "]")`,
    '"]\\n"',
  ].join(" ++ ");
}

/**
 * Names the files each revision changed, in one JJ query at the operation history was read from.
 * A revision that operation doesn't have is left out. Nothing is recorded.
 */
export async function readJjChangedFiles(
  revisionIds: readonly string[],
  operationId: string,
  options: JjHistoryOptions & { limitPerRevision: number },
): Promise<ExtensionVcsHistoryChangedFiles[]> {
  const ids = revisionIds.filter((id) => FULL_COMMIT_ID_PATTERN.test(id));
  if (ids.length === 0) return [];
  const limit = options.limitPerRevision;
  const output = await runJjHistoryQuery(
    [
      "--at-op",
      operationId,
      "log",
      "--no-graph",
      "-r",
      ids.map((id) => `commit_id("${id}")`).join(" | "),
      "-T",
      buildJjChangedFilesTemplate(limit),
    ],
    options,
  );
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [revisionId, total, files, conflictCount = 0, changed = [], conflicted = []] =
        JSON.parse(line) as [
          string,
          number,
          [string, string, string, boolean][],
          number?,
          string[]?,
          string[]?,
        ];
      const changedConflicts = new Set(changed);
      const inherited = conflictCount - changedConflicts.size;
      return {
        revisionId,
        total,
        files: files.map(([status, previousPath, path, hasConflict]) => ({
          path,
          ...(status === "renamed" ? { previousPath } : {}),
          changeType: JJ_FILE_CHANGE_TYPES[status] ?? "change",
          ...(hasConflict ? { hasConflict } : {}),
        })),
        conflictTotal: changedConflicts.size,
        ...(inherited > 0
          ? {
              inheritedConflicts: {
                total: inherited,
                paths: conflicted.filter((path) => !changedConflicts.has(path)).slice(0, limit),
              },
            }
          : {}),
      };
    });
}

/** Plan an inclusive ancestry range without exposing JJ revsets to Hunk core. */
export async function planJjHistoryRangeReview(
  selection: ExtensionVcsHistoryRangeSelection,
  options: JjHistoryOptions,
  reviewOptions?: ExtensionVcsHistoryReviewOptions,
): Promise<ExtensionVcsHistoryRangeReviewAction> {
  const newest = selection.newestCommit.revisionId;
  const oldest = selection.oldestCommit.revisionId;
  if (!FULL_COMMIT_ID_PATTERN.test(newest) || !FULL_COMMIT_ID_PATTERN.test(oldest)) {
    throw new Error("Jujutsu history range endpoints must be full immutable commit ids.");
  }
  const ancestor = (
    await runJjHistoryQuery(
      ["log", "--no-graph", "-r", `${oldest} & ancestors(${newest})`, "-T", "self.commit_id()"],
      options,
    )
  ).trim();
  if (ancestor !== oldest) {
    throw new HunkExtensionUserError("The selected commits are not on one Jujutsu ancestry path.", {
      suggestions: ["Choose a contiguous range whose oldest commit is an ancestor of the newest."],
    });
  }
  const parent = reviewOptions?.parentRevisionId ?? selection.oldestCommit.parentRevisionIds[0];
  if (parent && !selection.oldestCommit.parentRevisionIds.includes(parent)) {
    throw new Error("The selected revision is not a parent of the oldest Jujutsu commit.");
  }
  const fromRevisionId =
    parent ??
    (
      await runJjHistoryQuery(
        ["log", "--no-graph", "-r", "root()", "-T", "self.commit_id()"],
        options,
      )
    ).trim();
  if (!FULL_COMMIT_ID_PATTERN.test(fromRevisionId)) {
    throw new Error("Jujutsu returned an invalid root comparison identity.");
  }
  return { kind: "revision-range", fromRevisionId, toRevisionId: newest };
}

/** Run a small JJ query used only to establish the repository root. */
async function resolveHistoryRepoRoot(
  { cwd, jjExecutable = "jj", signal }: JjHistoryOptions,
  /** Report a failure with the expression-input error text instead of today's first line. */
  expressionErrors = false,
) {
  let result: Awaited<ReturnType<typeof runAbortableCommand>>;
  try {
    result = await runAbortableCommand(
      [jjExecutable, "--ignore-working-copy", "--no-pager", "--color", "never", "root"],
      { cwd, signal, env: { ...process.env } },
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new HunkExtensionUserError(`Could not run ${jjExecutable}.`, {
      suggestions: ["Install Jujutsu or configure Hunk to use another VCS backend."],
    });
  }
  if (result.exitCode !== 0) {
    if (expressionErrors) {
      throw new HunkExtensionUserError(
        filterJjExpressionError(result.stderr) || "Jujutsu could not read this repository.",
      );
    }
    const message = result.stderr.trim().split("\n")[0];
    throw new HunkExtensionUserError(message || "Jujutsu could not read this repository.", {
      suggestions: ["Run `hunk log --vcs jj` from a Jujutsu workspace."],
    });
  }
  const repoRoot = result.stdout.trim();
  if (!repoRoot) throw new Error("Jujutsu returned an empty repository root.");
  return normalizePathForOS(repoRoot);
}

/** Return whether legacy filters require suppressing topology without parent-membership facts. */
export function jjHistoryUsesBoundaryTopology(input: ExtensionVcsHistoryInput) {
  // Custom expressions classify omitted parents in the pinned template instead.
  return Boolean(
    input.kind !== "expression" &&
    (input.author !== undefined ||
      input.grep !== undefined ||
      input.since !== undefined ||
      input.until !== undefined ||
      input.pathspecs?.length),
  );
}

/** Let JJ record the working copy, as any of its own commands would. */
export async function recordJjWorkingCopy({ cwd, jjExecutable = "jj", signal }: JjHistoryOptions) {
  // `util snapshot` says the same, but came in later than the oldest JJ Hunk works with.
  const result = await runAbortableCommand(
    [jjExecutable, "--no-pager", "--color", "never", "log", "--no-graph", "-r", "none()"],
    { cwd, signal, env: { ...process.env } },
  );
  if (result.exitCode !== 0) throw new HunkExtensionUserError(firstJjErrorLine(result.stderr));
}

/** Tell whether JJ's log left a commit's emptiness open, which it does for working copies alone. */
const isUnknownWorkingCopy = (commit: ExtensionVcsHistoryCommit) => commit.isEmpty === undefined;

/**
 * Open a bounded, cancellable cursor over one long-lived `jj log` process.
 *
 * With `existingPrepared` it opens another view of what a first one prepared, at the repository
 * root that one found as its `cwd`. Every view checks JJ's settings while its rows load, and
 * refuses to open when they changed. A view opened from another one, and any in JJ's own style,
 * checks them again before it hands over a page.
 */
export async function openJjHistory(
  input: ExtensionVcsHistoryInput,
  options: JjHistoryOptions & {
    graphStyle?: ExtensionVcsHistoryGraphStyle;
    /** Keep relative filesets anchored when reopening a prepared graph from its root. */
    logCwd?: string;
    /** Finds out which working copies are empty; without it none is called so. */
    emptiness?: WorkingCopyEmptiness;
  },
  existingPrepared?: PreparedJjHistory,
  requestedGraphStyle?: ExtensionVcsHistoryGraphStyle,
): Promise<ExtensionVcsHistorySource & { repoRoot: string }> {
  const { cwd, jjExecutable = "jj", signal } = options;
  signal?.throwIfAborted();
  const graphStyle: ExtensionVcsHistoryGraphStyle =
    requestedGraphStyle ?? options.graphStyle ?? "default";
  let repoRoot = cwd;
  let prepared = existingPrepared;
  if (!prepared) {
    // The same rule as in `prepareJjHistory`: a missing repository is reported first.
    const [root, plan] = await Promise.allSettled([
      resolveHistoryRepoRoot({ cwd, jjExecutable, signal }, input.kind === "expression"),
      prepareJjHistory(input, options),
    ]);
    if (root.status === "rejected") throw root.reason;
    if (plan.status === "rejected") throw plan.reason;
    repoRoot = root.value;
    prepared = plan.value;
  }
  signal?.throwIfAborted();
  const expression =
    input.kind === "expression"
      ? input.expression
      : buildJjHistoryExpression(input, prepared.scope);

  /** Refuse configuration drift without exposing the captured private configuration. */
  const assertContext = async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const fingerprint = await getJjConfigFingerprint({ ...options, cwd: repoRoot, signal });
    if (fingerprint !== prepared.configFingerprint)
      throw new HunkExtensionUserError(
        "JJ configuration changed. Refresh history before switching graph.",
      );
    signal?.throwIfAborted();
  };

  const reopener = async (
    targetStyle: ExtensionVcsHistoryGraphStyle,
    reopenerOptions: { signal?: AbortSignal } = {},
  ) => {
    reopenerOptions.signal?.throwIfAborted();
    return openJjHistory(
      input,
      { ...options, cwd: repoRoot, logCwd: options.logCwd ?? cwd, signal: reopenerOptions.signal },
      prepared,
      targetStyle,
    );
  };

  // Reads the captured operation and nothing of this source, so it outlives the log below.
  const readChangedFiles: NonNullable<ExtensionVcsHistorySource["readChangedFiles"]> = (
    revisionIds,
    { limitPerRevision, signal: filesSignal },
  ) =>
    readJjChangedFiles(revisionIds, prepared.operationId, {
      ...options,
      cwd: repoRoot,
      signal: filesSignal,
      limitPerRevision,
    });

  if (input.maxCount === 0) {
    // No rows load here, so nothing below checks the settings of another view.
    if (existingPrepared) await assertContext(signal);
    if (input.kind === "expression") {
      await runJjHistoryQuery(
        [
          "--at-op",
          prepared.operationId,
          "log",
          "--no-graph",
          ...buildJjRevisionArgs(input.expression),
          "--limit",
          "0",
          "--template",
          'commit_id ++ "\\n"',
        ],
        { ...options, cwd: options.logCwd ?? cwd },
        true,
      );
    }
    return {
      repoRoot,
      graphStyle,
      graphSnapshotId: prepared.graphSnapshotId,
      ...(prepared.scope ? { scope: prepared.scope } : {}),
      ...(expression !== undefined ? { expression } : {}),
      openGraph: reopener,
      readChangedFiles,
      async read({ signal }) {
        await assertContext(signal);
        return { commits: [], done: true };
      },
      close() {},
    };
  }

  const omitGraphParents = jjHistoryUsesBoundaryTopology(input);
  const isNative = graphStyle === "native";

  // Ask beside the log, so that a page waits only for what is still open when it has its rows.
  const closing = new AbortController();
  const running = new Set<Promise<unknown>>();
  const emptyWorkingCopies: Promise<ReadonlySet<string>> = options.emptiness
    ? options.emptiness
        .readEmpty(prepared.operationId, { cwd: repoRoot, signal: closing.signal, running })
        .catch(() => new Set<string>())
    : Promise.resolve(new Set<string>());

  // Use the same explicit environment as preparation and configuration attestation.
  const child = spawn(jjExecutable, buildJjHistoryArgs(input, prepared, graphStyle), {
    cwd: options.logCwd ?? cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env },
  });
  const decoder = new StringDecoder("utf8");
  const queue: ExtensionVcsHistoryCommit[] = [];
  const nativeParser = isNative
    ? new NativeHistoryParser((record) => {
        const commits = parseJjHistory(
          `${record}\0`,
          input.firstParent,
          omitGraphParents,
          prepared.fieldsPerCommit,
          true,
        );
        if (commits.length !== 1) throw new Error("Jujutsu returned an invalid history record.");
        return commits[0]!;
      })
    : undefined;
  const fields: string[] = [];
  const waiters = new Set<() => void>();
  let buffered = "";
  let stderr = "";
  let completed = false;
  let closed = false;
  let reading = false;
  let failure: unknown;
  let resolveReaped!: () => void;
  const reaped = new Promise<void>((resolve) => {
    resolveReaped = resolve;
  });

  const wake = () => {
    for (const waiter of waiters) waiter();
    waiters.clear();
  };
  /** Terminate the cursor and join process cleanup, including paused output. */
  const stop = () => {
    if (!closed) {
      closed = true;
      closing.abort();
      if (!completed) child.kill();
      child.stdout!.resume();
      wake();
    }
    return Promise.all([reaped, joinStoppedChecks(running)]).then(() => undefined);
  };

  const consume = (text: string) => {
    buffered += text;
    for (;;) {
      const delimiter = buffered.indexOf("\0");
      if (delimiter < 0) break;
      fields.push(buffered.slice(0, delimiter));
      buffered = buffered.slice(delimiter + 1);
      if (fields.length === prepared.fieldsPerCommit) {
        queue.push(
          ...parseJjHistory(
            `${fields.join("\0")}\0`,
            input.firstParent,
            omitGraphParents,
            prepared.fieldsPerCommit,
          ),
        );
        fields.length = 0;
      }
    }
    wake();
  };

  child.stdout!.on("data", (chunk: Buffer) => {
    if (closed) return;
    try {
      if (nativeParser) {
        nativeParser.push(chunk);
        if (nativeParser.pressured) child.stdout!.pause();
        wake();
      } else {
        consume(decoder.write(chunk));
        if (queue.length >= 512) child.stdout!.pause();
      }
    } catch (error) {
      failure = error;
      completed = true;
      child.kill();
      wake();
    }
  });
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.once("error", () => {
    failure = new HunkExtensionUserError(`Could not run ${jjExecutable}.`, {
      suggestions: ["Install Jujutsu or configure Hunk to use another VCS backend."],
    });
    completed = true;
    wake();
  });
  child.once("close", (code) => {
    resolveReaped();
    if (!failure && !closed) {
      try {
        if (nativeParser) nativeParser.finish();
        else consume(decoder.end());
      } catch (error) {
        failure = error;
      }
    }
    if (!failure && !nativeParser && (fields.length > 0 || buffered.length > 0)) {
      failure = new Error("Jujutsu returned a truncated history record.");
    } else if (!failure && code !== 0 && !closed) {
      failure = isNative
        ? new HunkExtensionUserError(
            "Jujutsu could not read native history. Refresh history or switch to Hunk graph.",
          )
        : input.kind === "expression"
          ? new HunkExtensionUserError(
              filterJjExpressionError(stderr) || "Jujutsu could not read this history.",
            )
          : new HunkExtensionUserError(
              stderr.trim().split("\n")[0] || "Jujutsu could not read this history.",
              { suggestions: ["Check the revset, filters, and filesets, then try again."] },
            );
    }
    completed = true;
    wake();
  });

  const waitForData = (signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        stop();
        reject(signal.reason ?? new Error("History read aborted."));
        return;
      }
      const ready = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        waiters.delete(ready);
        stop();
        reject(signal?.reason ?? new Error("History read aborted."));
      };
      waiters.add(ready);
      signal?.addEventListener("abort", abort, { once: true });
    });

  try {
    await assertContext(signal);
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    repoRoot,
    graphStyle,
    graphSnapshotId: prepared.graphSnapshotId,
    ...(prepared.scope ? { scope: prepared.scope } : {}),
    ...(expression !== undefined ? { expression } : {}),
    openGraph: reopener,
    readChangedFiles,
    async read({ limit, signal }) {
      if (reading) throw new Error("Concurrent Jujutsu history reads are not supported.");
      if (signal?.aborted) {
        stop();
        throw signal.reason ?? new Error("History read aborted.");
      }
      reading = true;
      try {
        const target = Math.min(Math.max(1, limit), 256);
        while (
          (nativeParser?.count ?? queue.length) < target &&
          !completed &&
          !closed &&
          !nativeParser?.pressured
        )
          await waitForData(signal);
        if (signal?.aborted) throw signal.reason ?? new Error("History read aborted.");
        // A setting that changed meanwhile can be why JJ failed, so it's named first.
        if (existingPrepared || nativeParser) await assertContext(signal);
        if (failure) throw failure;
        const commits = nativeParser ? nativeParser.read(target) : queue.splice(0, target);
        if (!completed && !closed && (nativeParser ? !nativeParser.pressured : queue.length < 256))
          child.stdout!.resume();
        const empty = commits.some(isUnknownWorkingCopy) ? await emptyWorkingCopies : undefined;
        return {
          commits: empty
            ? commits.map((commit) =>
                empty.has(commit.revisionId) ? { ...commit, isEmpty: true } : commit,
              )
            : commits,
          done:
            (completed || closed) && (nativeParser ? nativeParser.exhausted : queue.length === 0),
        };
      } finally {
        reading = false;
      }
    },
    close: stop,
  };
}
