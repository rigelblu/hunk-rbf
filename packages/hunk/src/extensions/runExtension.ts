import { dirname, isAbsolute, resolve } from "node:path";
import {
  HUNK_EXTENSION_API_VERSION,
  HUNK_RBF_EXTENSION_API_VERSION,
  type ChangesetTransform,
  type ExtensionCliCommand,
  type ExtensionCliCommandHandler,
  type ExtensionEventHandler,
  type ExtensionEventName,
  type ExtensionFactory,
  type ExtensionFileLanguageMatcher,
  type ExtensionLoadIssue,
  type ExtensionCommand,
  type ExtensionCommandHandler,
  type ExtensionCustomEventHandler,
  type ExtensionEventBus,
  type ExtensionMetadata,
  type ExtensionRegistry,
  type ExtensionPane,
  type ExtensionSidebarView,
  type ExtensionSessionOptions,
  type ExtensionFileView,
  type ExtensionKeyboardMode,
  type ExtensionLineHighlighter,
  type ExtensionThemeConfig,
  type ExtensionVcsAdapter,
  type HunkExtensionAPI,
} from "./types";
import type { ExtensionPaneProps, ExtensionSidebarComponent } from "../extension-api/types";
import { parseKeyChord, toKeyChordList } from "../lib/commandKeys";
import { toUserFacingError } from "../core/run/errors";
import { deferVcsStatusCapability } from "./deferredVcsStatus";
import type {
  ExtensionVcsFileChangeType,
  ExtensionVcsHistoryChangedFiles,
  ExtensionVcsHistoryCommit,
  ExtensionVcsHistoryGraphStyle,
  ExtensionVcsHistoryInput,
  ExtensionVcsHistoryRangeSelection,
  ExtensionVcsHistoryScope,
  ExtensionVcsMutationCapability,
  ExtensionVcsHistoryReviewAction,
  ExtensionVcsHistorySource,
  ExtensionVcsLoadContext,
  ExtensionVcsWatchPlan,
  ExtensionVcsWatchTarget,
  ExtensionVcsWatchTargetSource,
  ExtensionVcsOperation,
} from "../extension-api/types";
import type { VcsAdapter, VcsHistorySource, VcsOperation, VcsReviewInput } from "../core/vcs/types";
import { sanitizeTerminalLine, sanitizeTerminalText } from "../lib/terminalText";
import { defaultExtensionPaneSize, extensionPaneSize, isVerticalPanePlacement } from "./panes";
import {
  isReservedExtensionCliCommandName,
  isValidExtensionCliCommandName,
} from "../core/run/cliCommandNames";
import { copyExtensionCliCommand } from "./cliCommands";

/**
 * Running one extension factory into the shared registry.
 *
 * This module deliberately imports nothing from `packages/hunk/src/core/vcs` beyond its
 * types: it is what the bundled tier (`./bundled`) uses, and that tier is
 * loaded *from* VCS adapter resolution. Keeping the dependency one-way means
 * bundled loading cannot deadlock on a half-initialized module.
 */

/** Read an error's message without assuming extensions throw `Error` instances. */
export function describeError(error: unknown) {
  if (error instanceof Error) {
    return error.message || error.name;
  }

  return String(error);
}

/** Normalize a registered file extension to a dotless, lowercased selector. */
function normalizeFileExtension(extension: unknown): string {
  const value = assertNonEmptyString(
    extension,
    "registerFileLanguage requires a non-empty file extension.",
  );
  const normalized = value.trim().replace(/^\.+/, "").toLowerCase();
  if (normalized.length === 0) {
    throw new Error("registerFileLanguage requires a non-empty file extension.");
  }

  return normalized;
}

/** Validate and copy one public file-language matcher into its canonical shape. */
function normalizeFileLanguageMatcher(matcher: unknown): ExtensionFileLanguageMatcher {
  if (typeof matcher === "string") {
    return { kind: "extension", value: normalizeFileExtension(matcher) };
  }
  if (!isPlainObject(matcher)) {
    throw new Error("registerFileLanguage requires an extension string or matcher object.");
  }

  if (typeof matcher.value !== "string" || matcher.value.length === 0) {
    throw new Error("registerFileLanguage matcher value must be a non-empty string.");
  }
  const value = matcher.value;

  if (matcher.kind === "extension") {
    return { kind: "extension", value: normalizeFileExtension(value) };
  }
  if (matcher.kind === "filename") {
    if (value.includes("/")) {
      throw new Error("registerFileLanguage filename matchers cannot contain `/`.");
    }
    return { kind: "filename", value };
  }
  if (matcher.kind === "glob") {
    if (matcher.target !== "basename" && matcher.target !== "path") {
      throw new Error('registerFileLanguage glob target must be "basename" or "path".');
    }
    if (value.includes("\0")) {
      throw new Error("registerFileLanguage glob matchers cannot contain NUL.");
    }
    // Construct once during loading so any runtime rejection still rolls the factory back cleanly.
    new Bun.Glob(value);
    return { kind: "glob", value, target: matcher.target };
  }

  throw new Error('registerFileLanguage matcher kind must be "extension", "filename", or "glob".');
}

/** Reject registrations that would leave the registry holding unusable entries. */
function assertNonEmptyString(value: unknown, message: string) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(message);
  }

  return value;
}

/** Report whether one value is a plain object rather than an array or null. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Mount a deprecated sidebar view through the pane contract. Legacy views were
 * promised a mutable `files` array, so each render gets a shallow copy rather
 * than the host's frozen projection; pane-only fields are intentionally omitted.
 */
function legacySidebarPaneComponent(
  component: ExtensionSidebarComponent,
): ExtensionPane["component"] {
  return function LegacySidebarView(props: ExtensionPaneProps) {
    return component({
      files: [...props.files],
      selectedFileId: props.selectedFileId,
      selectedHunkIndex: props.selectedHunkIndex,
      width: props.width,
      theme: props.theme,
      keybindings: props.keybindings,
      actions: props.actions,
    });
  };
}

/** Report whether one value is promise-like, so async factories can be awaited. */
function isThenable(value: unknown): value is Promise<void> {
  return typeof (value as Promise<void> | undefined)?.then === "function";
}

/**
 * Wrap one published operation so everything it produces arrives internal.
 *
 * Two translations happen here and nowhere else. The published patch result is
 * converted into the diff model Hunk reviews, so an adapter describes files
 * instead of assembling them. And whatever the operation threw is normalized,
 * so an adapter that raises the published user-facing error reaches the user as
 * a clean message with suggestions rather than a stack trace.
 */
function toInternalVcsOperation(
  operation: ExtensionVcsOperation<VcsReviewInput>,
): VcsOperation<VcsReviewInput> {
  const { watchSignature, watchPlan } = operation;

  return {
    async load(input, context) {
      try {
        const result = await operation.load(input, context);
        // The conversion reaches the diff engine, so it loads only once there is a result to parse.
        const { toInternalVcsPatchResult } = await import("./vcsPatchResult");
        return toInternalVcsPatchResult(result);
      } catch (error) {
        throw toUserFacingError(error);
      }
    },
    // Watch support stays optional inward as well as outward: an absent hook is
    // what tells planning to fall back to signature polling.
    ...(watchSignature && {
      watchSignature(input, context) {
        try {
          const signature = watchSignature(input, context);
          return typeof signature === "string"
            ? signature
            : signature.catch((error) => {
                throw toUserFacingError(error);
              });
        } catch (error) {
          throw toUserFacingError(error);
        }
      },
    }),
    ...(watchPlan && {
      watchPlan(input, context) {
        try {
          return watchPlan(input, context);
        } catch (error) {
          throw toUserFacingError(error);
        }
      },
    }),
  };
}

/** Snapshot named properties once so accessors cannot change values after validation. */
function snapshotProperties(value: Record<string, unknown>, keys: readonly string[]) {
  const snapshot: Record<string, unknown> = {};
  for (const key of keys) snapshot[key] = value[key];
  return snapshot;
}

/** Snapshot an array's length and each accepted element once, including for proxied arrays. */
function snapshotArray(value: unknown[], maximum = Number.MAX_SAFE_INTEGER) {
  const length = value.length;
  if (!Number.isSafeInteger(length) || length < 0 || length > maximum) {
    throw new Error("VCS history returned more values than allowed.");
  }
  const snapshot: unknown[] = [];
  for (let index = 0; index < length; index += 1) snapshot.push(value[index]);
  return snapshot;
}

/** Copy terminal-safe identity without trusting extension accessors twice. */
function safeHistoryRevision(value: unknown, label: string) {
  const text = assertNonEmptyString(value, `${label} must be a non-empty string.`);
  if (text.includes("\t") || sanitizeTerminalLine(text) !== text) {
    throw new Error(`${label} must be a terminal-safe immutable revision id.`);
  }
  return text;
}

function normalizeHistoryScope(value: unknown): ExtensionVcsHistoryScope | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new Error("VCS history scope must be an object.");
  const fields = snapshotProperties(value, ["kind", "boundaryRevisionId", "reason"]);
  if (fields.kind === "bounded")
    return Object.freeze({
      kind: "bounded",
      boundaryRevisionId: safeHistoryRevision(
        fields.boundaryRevisionId,
        "VCS history boundary revision id",
      ),
    });
  if (
    fields.kind === "fallback" &&
    (fields.reason === "unavailable" || fields.reason === "ambiguous")
  )
    return Object.freeze({ kind: "fallback", reason: fields.reason });
  throw new Error("VCS history returned an invalid scope kind or fallback reason.");
}

/** Longest accepted `input.expression` or `source.expression`, in UTF-16 units. */
const MAX_HISTORY_EXPRESSION_UNITS = 65_536;

const historyExpressionForbiddenCharacters = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

const legacyHistorySelectorKeys = [
  "revision",
  "all",
  "firstParent",
  "author",
  "grep",
  "since",
  "until",
  "pathspecs",
] as const;

/** Check one expression against the executable-text rule, length first so a long value is never scanned. */
function historyExpressionProblem(value: string): string | undefined {
  if (value.length > MAX_HISTORY_EXPRESSION_UNITS) {
    return `VCS history expression must be at most ${MAX_HISTORY_EXPRESSION_UNITS} UTF-16 units.`;
  }
  if (historyExpressionForbiddenCharacters.test(value)) {
    return "VCS history expression must not contain control characters or line breaks.";
  }
  return undefined;
}

/** The history input a wrapper forwards, and the expression text a source must echo for it. */
interface ParsedHistoryInput {
  input: ExtensionVcsHistoryInput;
  expectedExpression?: string;
}

/**
 * Validate and rebuild one history input before any provider callback sees it, for open,
 * watchSignature and watchPlan alike. Every field is read once, and the wrappers forward only
 * the rebuilt object. Expression input must come from a provider that registered
 * `acceptsExpression`, carry no legacy selector, hold a safe-integer `maxCount` if any, and hold
 * an executable expression that is not blank; the forwarded text is trimmed.
 */
function parseHistoryInput(
  input: ExtensionVcsHistoryInput,
  acceptsExpression: boolean,
): ParsedHistoryInput {
  if (typeof input !== "object" || input === null) {
    throw new Error("VCS history input must be an object.");
  }
  const fields = snapshotProperties(input as Record<string, unknown>, [
    "kind",
    "expression",
    "maxCount",
    ...legacyHistorySelectorKeys,
  ]);
  if (fields.kind === undefined) {
    if (fields.expression !== undefined) {
      throw new Error('VCS history input carries an expression without kind "expression".');
    }
    const legacy: Record<string, unknown> = {};
    for (const key of ["maxCount", ...legacyHistorySelectorKeys] as const) {
      const value = fields[key];
      if (value === undefined) continue;
      legacy[key] = key === "pathspecs" && Array.isArray(value) ? [...value] : value;
    }
    return { input: legacy as ExtensionVcsHistoryInput };
  }
  if (fields.kind !== "expression") {
    throw new Error("VCS history input has an unsupported kind.");
  }
  if (!acceptsExpression) {
    throw new Error("This VCS adapter does not accept expression history input.");
  }
  if (legacyHistorySelectorKeys.some((key) => fields[key] !== undefined)) {
    throw new Error("VCS history expression input cannot combine with other selectors.");
  }
  const draft = fields.expression;
  if (typeof draft !== "string") {
    throw new Error("VCS history expression input requires an expression string.");
  }
  const problem = historyExpressionProblem(draft);
  if (problem) throw new Error(problem);
  const expression = draft.trim();
  if (!expression) {
    throw new Error("VCS history expression input requires a non-empty expression.");
  }
  const maxCount = fields.maxCount;
  if (maxCount !== undefined && (!Number.isSafeInteger(maxCount) || (maxCount as number) < 0)) {
    throw new Error("VCS history expression input maxCount must be a non-negative integer.");
  }
  return {
    input: {
      kind: "expression",
      expression,
      ...(maxCount !== undefined ? { maxCount: maxCount as number } : {}),
    },
    expectedExpression: expression,
  };
}

/**
 * Read a source's `expression` once and decide what the host keeps. A source opened for
 * expression input must echo the trimmed input text exactly or the open is rejected. Any other
 * source keeps a non-blank executable expression as given and silently loses anything else,
 * including a value whose getter throws.
 */
function normalizeHistorySourceExpression(
  source: ExtensionVcsHistorySource,
  expectedExpression: string | undefined,
): string | undefined {
  let value: unknown;
  let readFailed = false;
  try {
    value = source.expression;
  } catch {
    readFailed = true;
  }
  if (expectedExpression !== undefined) {
    if (readFailed || value !== expectedExpression) {
      throw new Error("VCS history source must echo the exact expression it was opened with.");
    }
    return value;
  }
  // Length is checked inside the problem test before any scan, so test it before the trim.
  return !readFailed &&
    typeof value === "string" &&
    !historyExpressionProblem(value) &&
    value.trim()
    ? value
    : undefined;
}

/** Copy and validate one extension-provided history commit before it reaches core or UI. */
function normalizeHistoryCommit(value: unknown): ExtensionVcsHistoryCommit {
  if (!isPlainObject(value)) {
    throw new Error("VCS history returned a commit that is not an object.");
  }
  const snapshot = snapshotProperties(value, [
    "revisionId",
    "displayId",
    "displayIdUniqueLength",
    "parentRevisionIds",
    "graphParentRevisionIds",
    "graphCutoffParentRevisionIds",
    "subject",
    "body",
    "authorName",
    "authorEmail",
    "authoredAt",
    "decorations",
    "logicalId",
    "isEmpty",
    "isDivergent",
    "hasConflict",
    "isImmutable",
    "nativeGraph",
  ]);
  const required = (key: string) =>
    assertNonEmptyString(snapshot[key], `VCS history commit ${key} must be a non-empty string.`);
  const safeDisplay = (key: "displayId" | "subject" | "authorName") => {
    const text = sanitizeTerminalLine(required(key)).replaceAll("\t", " ");
    if (text.trim().length === 0) {
      throw new Error(`VCS history commit ${key} must remain non-empty after sanitization.`);
    }
    return text;
  };
  const safeRevision = safeHistoryRevision;
  const revisionId = safeRevision(snapshot.revisionId, "VCS history commit revisionId");
  const displayId = safeDisplay("displayId");
  const authoredAt = required("authoredAt");
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(authoredAt) ||
    Number.isNaN(Date.parse(authoredAt))
  ) {
    throw new Error("VCS history commit authoredAt must be an ISO timestamp.");
  }
  if (!Array.isArray(snapshot.parentRevisionIds)) {
    throw new Error("VCS history commit parentRevisionIds must be an array.");
  }
  if (
    snapshot.graphParentRevisionIds !== undefined &&
    !Array.isArray(snapshot.graphParentRevisionIds)
  ) {
    throw new Error("VCS history commit graphParentRevisionIds must be an array when present.");
  }
  if (!Array.isArray(snapshot.decorations)) {
    throw new Error("VCS history commit decorations must be an array.");
  }
  if (snapshot.isEmpty !== undefined && typeof snapshot.isEmpty !== "boolean") {
    throw new Error("VCS history commit isEmpty must be a boolean when present.");
  }
  if (snapshot.isDivergent !== undefined && typeof snapshot.isDivergent !== "boolean") {
    throw new Error("VCS history commit isDivergent must be a boolean when present.");
  }
  if (snapshot.hasConflict !== undefined && typeof snapshot.hasConflict !== "boolean") {
    throw new Error("VCS history commit hasConflict must be a boolean when present.");
  }
  if (snapshot.isImmutable !== undefined && typeof snapshot.isImmutable !== "boolean") {
    throw new Error("VCS history commit isImmutable must be a boolean when present.");
  }

  const parentValues = snapshotArray(snapshot.parentRevisionIds, 256);
  const graphParentValues = Array.isArray(snapshot.graphParentRevisionIds)
    ? snapshotArray(snapshot.graphParentRevisionIds, 256)
    : undefined;
  const decorationValues = snapshotArray(snapshot.decorations, 256);
  const parentRevisionIds = parentValues.map((parent) =>
    safeRevision(parent, "VCS history parent revision id"),
  );
  const graphParentRevisionIds = graphParentValues?.map((parent) =>
    safeRevision(parent, "VCS history graph parent revision id"),
  );
  let graphCutoffParentRevisionIds: string[] | undefined;
  if (snapshot.graphCutoffParentRevisionIds !== undefined) {
    if (!Array.isArray(snapshot.graphCutoffParentRevisionIds))
      throw new Error("VCS history cutoff parents must be an array.");
    graphCutoffParentRevisionIds = snapshotArray(snapshot.graphCutoffParentRevisionIds, 256).map(
      (parent) => safeRevision(parent, "VCS history cutoff parent id"),
    );
    let prior = -1;
    for (const parent of graphCutoffParentRevisionIds) {
      const index = parentRevisionIds.indexOf(parent);
      if (index <= prior || graphParentRevisionIds?.includes(parent))
        throw new Error(
          "VCS history cutoff parents must be unique real parents in order and disjoint from graph parents.",
        );
      prior = index;
    }
  }
  const decorationKinds = new Set(["head", "local-branch", "remote-branch", "tag", "ref"]);
  const decorations = decorationValues.map((decoration) => {
    if (!isPlainObject(decoration)) {
      throw new Error("VCS history returned an invalid decoration.");
    }
    const fields = snapshotProperties(decoration, [
      "kind",
      "label",
      "attachedLocalBranch",
      "workspaceName",
    ]);
    if (typeof fields.kind !== "string" || !decorationKinds.has(fields.kind)) {
      throw new Error("VCS history returned an invalid decoration.");
    }
    const kind = fields.kind as ExtensionVcsHistoryCommit["decorations"][number]["kind"];
    const label = sanitizeTerminalLine(
      assertNonEmptyString(fields.label, "VCS history decoration labels must be non-empty."),
    ).replaceAll("\t", " ");
    if (fields.workspaceName !== undefined && kind !== "ref") {
      throw new Error("Only a VCS history ref decoration may name a workspace.");
    }
    if (kind === "head") {
      const attachedLocalBranch =
        fields.attachedLocalBranch === undefined
          ? undefined
          : sanitizeTerminalLine(
              assertNonEmptyString(
                fields.attachedLocalBranch,
                "VCS history attached local branch must be non-empty.",
              ),
            ).replaceAll("\t", " ");
      return { kind, label, ...(attachedLocalBranch ? { attachedLocalBranch } : {}) };
    }
    if (fields.attachedLocalBranch !== undefined) {
      throw new Error("Only a VCS history HEAD decoration may name an attached local branch.");
    }
    if (kind === "ref" && fields.workspaceName !== undefined) {
      // A filter key, never trimmed: jj accepts names of only whitespace and refuses only "".
      if (typeof fields.workspaceName !== "string" || fields.workspaceName.length === 0) {
        throw new Error("VCS history workspace name must be non-empty.");
      }
      return { kind, label, workspaceName: fields.workspaceName };
    }
    return { kind, label };
  });

  const uniqueLength = snapshot.displayIdUniqueLength;

  return {
    revisionId,
    displayId,
    // Marking is decoration, so a bad count costs the marking and not the commit.
    ...(typeof uniqueLength === "number" &&
    Number.isInteger(uniqueLength) &&
    uniqueLength >= 1 &&
    uniqueLength <= displayId.length
      ? { displayIdUniqueLength: uniqueLength }
      : {}),
    parentRevisionIds,
    ...(graphParentRevisionIds ? { graphParentRevisionIds } : {}),
    ...(graphCutoffParentRevisionIds ? { graphCutoffParentRevisionIds } : {}),
    subject: safeDisplay("subject"),
    ...(typeof snapshot.body === "string"
      ? {
          body: sanitizeTerminalText(snapshot.body, {
            preserveNewlines: true,
            preserveTabs: false,
          }),
        }
      : {}),
    authorName: safeDisplay("authorName"),
    ...(typeof snapshot.authorEmail === "string"
      ? { authorEmail: sanitizeTerminalLine(snapshot.authorEmail).replaceAll("\t", " ") }
      : {}),
    authoredAt,
    decorations,
    ...(typeof snapshot.logicalId === "string"
      ? { logicalId: sanitizeTerminalLine(snapshot.logicalId).replaceAll("\t", " ") }
      : {}),
    ...(typeof snapshot.isEmpty === "boolean" ? { isEmpty: snapshot.isEmpty } : {}),
    ...(typeof snapshot.isDivergent === "boolean" ? { isDivergent: snapshot.isDivergent } : {}),
    ...(typeof snapshot.hasConflict === "boolean" ? { hasConflict: snapshot.hasConflict } : {}),
    ...(typeof snapshot.isImmutable === "boolean" ? { isImmutable: snapshot.isImmutable } : {}),
    ...(() => {
      if (snapshot.nativeGraph === undefined) return {};
      if (!isPlainObject(snapshot.nativeGraph)) {
        throw new Error("VCS history commit nativeGraph must be an object.");
      }
      const graphFields = snapshotProperties(snapshot.nativeGraph, ["body", "after"]);
      if (!Array.isArray(graphFields.body) || graphFields.body.length !== 3) {
        throw new Error("VCS history commit nativeGraph body must be an array of three lines.");
      }
      if (!Array.isArray(graphFields.after)) {
        throw new Error("VCS history commit nativeGraph after must be an array.");
      }
      const bodyValues = snapshotArray(graphFields.body, 3);
      const afterValues = snapshotArray(graphFields.after, 128);
      const validateGraphLine = (line: unknown, context: string): string => {
        if (typeof line !== "string") {
          throw new Error(`VCS history commit nativeGraph ${context} must be a string.`);
        }
        if (line.length > 4096) {
          throw new Error(`VCS history commit nativeGraph ${context} exceeds line limit.`);
        }
        if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(line)) {
          throw new Error(
            `VCS history commit nativeGraph ${context} contains unsafe control characters.`,
          );
        }
        return line;
      };
      const body = [
        validateGraphLine(bodyValues[0], "body row 1"),
        validateGraphLine(bodyValues[1], "body row 2"),
        validateGraphLine(bodyValues[2], "body row 3"),
      ] as [string, string, string];
      const after = afterValues.map((line, idx) => validateGraphLine(line, `after row ${idx + 1}`));
      const totalUnits =
        body.reduce((sum, s) => sum + s.length, 0) + after.reduce((sum, s) => sum + s.length, 0);
      if (totalUnits * 2 > 256 * 1024) {
        throw new Error("VCS history commit nativeGraph total text exceeds entry budget.");
      }
      return { nativeGraph: { body, after } };
    })(),
  };
}

/** Copy and validate both immutable endpoints in one history range selection. */
function normalizeHistoryRangeSelection(value: unknown): ExtensionVcsHistoryRangeSelection {
  if (!isPlainObject(value)) {
    throw new Error("VCS history range selection must be an object.");
  }
  const fields = snapshotProperties(value, ["newestCommit", "oldestCommit"]);
  return {
    newestCommit: normalizeHistoryCommit(fields.newestCommit),
    oldestCommit: normalizeHistoryCommit(fields.oldestCommit),
  };
}

/** Copy and validate a provider-owned plan for opening one opaque history item. */
function normalizeHistoryReviewAction(value: unknown): ExtensionVcsHistoryReviewAction {
  if (!isPlainObject(value)) {
    throw new Error("VCS history planReview() must return an action object.");
  }
  const fields = snapshotProperties(value, [
    "kind",
    "revisionId",
    "fromRevisionId",
    "toRevisionId",
    "followsLogicalChange",
  ]);
  if (fields.kind === "revision-show") {
    if (fields.followsLogicalChange !== undefined && fields.followsLogicalChange !== true) {
      throw new Error("VCS history planReview() followsLogicalChange must be true or left out.");
    }
    return {
      kind: "revision-show",
      revisionId: safeHistoryRevision(fields.revisionId, "revisionId"),
      ...(fields.followsLogicalChange ? { followsLogicalChange: true } : {}),
    };
  }
  if (fields.kind === "revision-range") {
    return {
      kind: "revision-range",
      fromRevisionId: safeHistoryRevision(fields.fromRevisionId, "fromRevisionId"),
      toRevisionId: safeHistoryRevision(fields.toRevisionId, "toRevisionId"),
    };
  }
  throw new Error("VCS history planReview() returned an unsupported action kind.");
}

/** Snapshot an optional graph presentation style. */
function normalizeHistoryGraphStyle(value: unknown): ExtensionVcsHistoryGraphStyle {
  if (value === "default" || value === "native") return value;
  throw new Error("VCS history graphStyle must be 'default' or 'native'.");
}

/** Snapshot and validate an immutable graph snapshot token. */
function normalizeHistoryGraphSnapshotId(value: unknown): string {
  const text = assertNonEmptyString(
    value,
    "VCS history graphSnapshotId must be a non-empty string.",
  );
  if (
    text.length > 256 ||
    text !== sanitizeTerminalLine(text) ||
    text.includes("\t") ||
    !text.trim()
  ) {
    throw new Error("VCS history graphSnapshotId must be a safe string of at most 256 characters.");
  }
  return text;
}

const MAX_HISTORY_WATCH_TARGETS = 64;
const WATCH_TARGET_SOURCES: ReadonlySet<unknown> = new Set<ExtensionVcsWatchTargetSource>([
  "content",
  "sidecar",
  "worktree",
  "vcs-metadata",
]);

/**
 * Copy a provider's history watch plan, or name the first rule it breaks.
 *
 * Hunk opens a file watcher on what comes out of here, so a relative path would watch whatever
 * folder Hunk happens to run in.
 */
function normalizeHistoryWatchPlan(value: unknown): ExtensionVcsWatchPlan {
  const refuse = (reason: string): never => {
    throw new Error(`VCS history watchPlan returned an invalid plan: ${reason}.`);
  };
  if (!isPlainObject(value)) return refuse("it must be an object");
  const { coverage, targets } = snapshotProperties(value, ["coverage", "targets"]);
  if (coverage !== "hybrid" && coverage !== "poll-only")
    return refuse("coverage must be hybrid or poll-only");
  if (!Array.isArray(targets) || targets.length > MAX_HISTORY_WATCH_TARGETS)
    return refuse(`targets must be an array of at most ${MAX_HISTORY_WATCH_TARGETS}`);
  const normalizeTarget = (value: unknown, index: number): ExtensionVcsWatchTarget => {
    const target = `target ${index + 1}`;
    if (!isPlainObject(value)) return refuse(`${target} must be an object`);
    const { kind, directory, entries, ignoredRoots, sources } = snapshotProperties(value, [
      "kind",
      "directory",
      "entries",
      "ignoredRoots",
      "sources",
    ]);
    /** Copy a list of paths that must hold for one rule. */
    const paths = (name: string, list: unknown, rule: string, holds: (path: string) => boolean) =>
      Array.isArray(list) && list.every((path) => typeof path === "string" && holds(path))
        ? ([...list] as string[])
        : refuse(`${target} ${name} must be ${rule}`);
    if (kind !== "directory-entries" && kind !== "directory-tree")
      return refuse(`${target} kind must be directory-entries or directory-tree`);
    if (typeof directory !== "string" || !isAbsolute(directory))
      return refuse(`${target} directory must be an absolute path`);
    if (!Array.isArray(sources) || !sources.every((source) => WATCH_TARGET_SOURCES.has(source)))
      return refuse(`${target} sources must be known watch sources`);
    const shared = { directory, sources: [...sources] as ExtensionVcsWatchTargetSource[] };
    return kind === "directory-entries"
      ? {
          kind,
          ...shared,
          entries: paths(
            "entries",
            entries,
            "absolute paths directly inside its directory",
            (path) => isAbsolute(path) && resolve(dirname(path)) === resolve(directory),
          ),
        }
      : {
          kind,
          ...shared,
          ignoredRoots: paths("ignoredRoots", ignoredRoots, "absolute paths", isAbsolute),
        };
  };
  return { coverage, targets: targets.map(normalizeTarget) };
}

/** Every way a file in history's list can have changed. */
const HISTORY_FILE_CHANGE_TYPES: readonly ExtensionVcsFileChangeType[] = [
  "change",
  "rename-pure",
  "rename-changed",
  "new",
  "deleted",
];

/** Copy a provider's file lists, and refuse one that can't be drawn or counted. */
function normalizeHistoryChangedFiles(
  value: unknown,
  requested: readonly string[],
  limit: number,
): ExtensionVcsHistoryChangedFiles[] {
  const invalid = (reason: string) => new Error(`VCS history changed files ${reason}.`);
  if (!Array.isArray(value)) throw invalid("must be an array");
  const open = new Set(requested);
  const count = (entry: unknown, label: string, minimum: number) => {
    if (!Number.isSafeInteger(entry) || (entry as number) < minimum)
      throw invalid(`${label} must count every file it names`);
    return entry as number;
  };
  // A file may be named with spaces alone, so only an empty name is refused.
  const path = (entry: unknown, label: string) => {
    if (typeof entry !== "string" || !entry) throw invalid(`${label} must be a non-empty string`);
    return entry;
  };
  const list = (entry: unknown, label: string) => {
    if (!Array.isArray(entry)) throw invalid(`${label} must be an array`);
    return snapshotArray(entry, limit);
  };
  return snapshotArray(value, requested.length).map((entry) => {
    if (!isPlainObject(entry)) throw invalid("must be objects");
    const fields = snapshotProperties(entry, [
      "revisionId",
      "total",
      "files",
      "conflictTotal",
      "inheritedConflicts",
    ]);
    const revisionId = fields.revisionId;
    if (typeof revisionId !== "string" || !open.delete(revisionId))
      throw invalid("must answer each requested revision at most once");
    const files = list(fields.files, "files").map((file) => {
      if (!isPlainObject(file)) throw invalid("files must be objects");
      const { hasConflict, ...named } = snapshotProperties(file, [
        "path",
        "previousPath",
        "changeType",
        "hasConflict",
      ]);
      const changeType = HISTORY_FILE_CHANGE_TYPES.find((type) => type === named.changeType);
      if (!changeType) throw invalid("changeType must be one Hunk knows");
      if (hasConflict !== undefined && typeof hasConflict !== "boolean")
        throw invalid("hasConflict must be a boolean when present");
      return {
        path: path(named.path, "path"),
        ...(named.previousPath === undefined
          ? {}
          : { previousPath: path(named.previousPath, "previousPath") }),
        changeType,
        ...(hasConflict ? { hasConflict } : {}),
      };
    });
    const total = count(fields.total, "total", files.length);
    const conflicts = files.filter((file) => file.hasConflict).length;
    const conflictTotal =
      fields.conflictTotal === undefined
        ? conflicts
        : count(fields.conflictTotal, "conflictTotal", conflicts);
    if (conflictTotal - conflicts > total - files.length)
      throw invalid("conflictTotal must not count more files than there are");
    const inherited = fields.inheritedConflicts;
    if (inherited !== undefined && !isPlainObject(inherited))
      throw invalid("inheritedConflicts must be an object when present");
    const inheritedFields = inherited && snapshotProperties(inherited, ["total", "paths"]);
    const inheritedPaths =
      inheritedFields &&
      list(inheritedFields.paths, "inheritedConflicts paths").map((entry) =>
        path(entry, "inheritedConflicts path"),
      );
    return {
      revisionId,
      total,
      files,
      conflictTotal,
      ...(inheritedFields && inheritedPaths
        ? {
            inheritedConflicts: {
              total: count(
                inheritedFields.total,
                "inheritedConflicts total",
                inheritedPaths.length,
              ),
              paths: inheritedPaths,
            },
          }
        : {}),
    };
  });
}

/** Wrap an extension history source with bounded reads, copying, cleanup, and error translation. */
async function toInternalHistorySource(
  source: ExtensionVcsHistorySource,
  /** The text of the expression input the source was opened for, when it was. */
  expectedExpression?: string,
): Promise<VcsHistorySource> {
  if (!isPlainObject(source)) {
    throw new Error("VCS history open() must return a source object.");
  }
  let sourceFields: Record<string, unknown>;
  let sourceClose: unknown;
  try {
    sourceClose = source.close;
    sourceFields = snapshotProperties(source, [
      "read",
      "graphStyle",
      "graphSnapshotId",
      "openGraph",
      "readChangedFiles",
    ]);
  } catch (error) {
    if (typeof sourceClose === "function")
      try {
        await sourceClose.call(source);
      } catch {
        /* Preserve the invalid accessor error. */
      }
    throw error;
  }
  const sourceRead = sourceFields.read;
  if (typeof sourceRead !== "function" || typeof sourceClose !== "function") {
    if (typeof sourceClose === "function") {
      try {
        await sourceClose.call(source);
      } catch {
        // The malformed shape remains the primary failure.
      }
    }
    throw new Error("VCS history open() must return a source with read() and close().");
  }
  let releasePromise: Promise<void> | undefined;
  let disposed = false;
  let done = false;
  const acceptedIds = new Set<string>();
  const release = () => {
    releasePromise ??= Promise.resolve()
      .then(() => sourceClose.call(source))
      .catch((error) => {
        throw toUserFacingError(error);
      });
    return releasePromise;
  };

  const close = () => {
    disposed = true;
    return release();
  };

  let scope: ReturnType<typeof normalizeHistoryScope>;
  let expression: string | undefined;
  let graphStyle: ExtensionVcsHistoryGraphStyle | undefined;
  let graphSnapshotId: string | undefined;
  const sourceOpenGraph = sourceFields.openGraph;
  const sourceReadChangedFiles = sourceFields.readChangedFiles;

  try {
    if (sourceReadChangedFiles !== undefined && typeof sourceReadChangedFiles !== "function")
      throw new Error("VCS history readChangedFiles must be a function.");
    // A source opened for expression input makes no mainline claim, so its scope is not read.
    scope = expectedExpression === undefined ? normalizeHistoryScope(source.scope) : undefined;
    expression = normalizeHistorySourceExpression(source, expectedExpression);

    if (sourceOpenGraph !== undefined) {
      if (typeof sourceOpenGraph !== "function") {
        throw new Error("VCS history openGraph must be a function.");
      }
      if (sourceFields.graphStyle === undefined) {
        throw new Error("VCS history source with openGraph must declare graphStyle.");
      }
      graphStyle = normalizeHistoryGraphStyle(sourceFields.graphStyle);
      if (sourceFields.graphSnapshotId === undefined) {
        throw new Error("VCS history source with openGraph must declare graphSnapshotId.");
      }
      graphSnapshotId = normalizeHistoryGraphSnapshotId(sourceFields.graphSnapshotId);
    } else {
      if (sourceFields.graphStyle !== undefined) {
        graphStyle = normalizeHistoryGraphStyle(sourceFields.graphStyle);
      }
      if (sourceFields.graphSnapshotId !== undefined) {
        graphSnapshotId = normalizeHistoryGraphSnapshotId(sourceFields.graphSnapshotId);
      }
    }
  } catch (error) {
    try {
      await close();
    } catch {}
    throw error;
  }

  return {
    ...(scope ? { scope } : {}),
    ...(expression !== undefined ? { expression } : {}),
    ...(sourceOpenGraph && graphSnapshotId
      ? {
          graphStyle,
          graphSnapshotId,
          async openGraph(
            style: ExtensionVcsHistoryGraphStyle,
            options: { signal?: AbortSignal } = {},
          ): Promise<VcsHistorySource> {
            if (disposed) {
              throw new Error("Cannot open graph from a closed history source.");
            }
            const requestedStyle = normalizeHistoryGraphStyle(style);
            if (options.signal?.aborted) {
              throw options.signal.reason ?? new Error("History openGraph aborted.");
            }
            let candidate: ExtensionVcsHistorySource;
            try {
              candidate = await sourceOpenGraph.call(source, requestedStyle, options);
            } catch (error) {
              throw toUserFacingError(error);
            }
            if (!isPlainObject(candidate)) {
              throw new Error("VCS history openGraph must return a source object.");
            }
            const candidateInternal = await toInternalHistorySource(candidate, expectedExpression);
            try {
              if (candidateInternal.graphSnapshotId !== graphSnapshotId)
                throw new Error("VCS history replacement source graphSnapshotId did not match.");
              if (candidateInternal.graphStyle !== requestedStyle)
                throw new Error(
                  "VCS history replacement source graphStyle did not match requested style.",
                );
              if (options.signal?.aborted || disposed)
                throw new Error("History graph request is no longer active.");
              if (candidateInternal.expression !== expression) {
                throw new Error("VCS history replacement source expression did not match.");
              }
              const candidateScope = candidateInternal.scope;
              const matchesScope =
                scope === undefined
                  ? candidateScope === undefined
                  : candidateScope !== undefined &&
                    ((scope.kind === "bounded" &&
                      candidateScope.kind === "bounded" &&
                      candidateScope.boundaryRevisionId === scope.boundaryRevisionId) ||
                      (scope.kind === "fallback" &&
                        candidateScope.kind === "fallback" &&
                        candidateScope.reason === scope.reason));
              if (!matchesScope) {
                throw new Error("VCS history replacement source scope did not match.");
              }
            } catch (err) {
              try {
                await candidateInternal.close();
              } catch {
                // Retire the rejected cursor without replacing the attestation failure.
              }
              throw err;
            }
            return candidateInternal;
          },
        }
      : {
          ...(graphStyle ? { graphStyle } : {}),
          ...(graphSnapshotId ? { graphSnapshotId } : {}),
        }),
    async read({ limit, signal }) {
      if (disposed || done) return { commits: [], done: true };
      if (!Number.isSafeInteger(limit) || limit <= 0) {
        throw new Error("VCS history reads require a positive integer limit.");
      }
      try {
        if (signal?.aborted) throw signal.reason ?? new Error("History read aborted.");
        const page = await sourceRead.call(source, { limit, signal });
        if (!isPlainObject(page)) {
          throw new Error("VCS history returned an invalid page.");
        }
        const pageFields = snapshotProperties(page, ["commits", "done"]);
        if (!Array.isArray(pageFields.commits) || typeof pageFields.done !== "boolean") {
          throw new Error("VCS history returned an invalid page.");
        }
        let commitValues: unknown[];
        try {
          commitValues = snapshotArray(pageFields.commits, limit);
        } catch {
          throw new Error("VCS history returned more commits than the requested page limit.");
        }
        const commits = commitValues.map((commit) => normalizeHistoryCommit(commit));
        for (const commit of commits) {
          if (graphStyle === "native" && !commit.nativeGraph) {
            throw new Error(
              `VCS history native source returned commit ${commit.revisionId} without nativeGraph fragment.`,
            );
          }
          if (graphStyle === "default" && commit.nativeGraph) {
            throw new Error(
              `VCS history default source returned commit ${commit.revisionId} with unexpected nativeGraph fragment.`,
            );
          }
          if (acceptedIds.has(commit.revisionId)) {
            throw new Error(`VCS history returned duplicate revision ${commit.revisionId}.`);
          }
          const emittedParent = commit.parentRevisionIds.find((parent) => acceptedIds.has(parent));
          if (emittedParent) {
            throw new Error(
              `VCS history returned parent ${emittedParent} before child ${commit.revisionId}.`,
            );
          }
          acceptedIds.add(commit.revisionId);
        }
        done = pageFields.done;
        if (done) await release();
        return { commits, done };
      } catch (error) {
        try {
          done = true;
          await release();
        } catch {
          // Preserve the read/validation failure as the primary error.
        }
        throw toUserFacingError(error);
      }
    },
    ...(typeof sourceReadChangedFiles === "function"
      ? {
          // Independent of paging: it also answers once the last page has released the source.
          async readChangedFiles(
            revisionIds: readonly string[],
            options: { limitPerRevision: number; signal?: AbortSignal },
          ) {
            if (disposed) throw new Error("Cannot list files from a closed history source.");
            const requested = [...revisionIds];
            const { limitPerRevision, signal } = options;
            if (!Number.isSafeInteger(limitPerRevision) || limitPerRevision <= 0)
              throw new Error("VCS history file lists require a positive integer limit.");
            try {
              signal?.throwIfAborted();
              // The provider gets copies, so it can't raise the limit its answer is checked against.
              return normalizeHistoryChangedFiles(
                await sourceReadChangedFiles.call(source, [...requested], {
                  limitPerRevision,
                  signal,
                }),
                requested,
                limitPerRevision,
              );
            } catch (error) {
              throw toUserFacingError(error);
            }
          },
        }
      : {}),
    close,
  };
}

/**
 * Accept the public adapter shape as the internal one.
 *
 * The published surface leaves `operations` optional, and Hunk's internal
 * adapter type requires it, so an adapter registered without operations gets an
 * empty map here. That is the conversion boundary: everything downstream —
 * detection, operation lookup, the unsupported-operation error — can then rely
 * on the map existing instead of guarding a value only a JS extension can omit.
 *
 * An entry whose `load` is not callable is dropped rather than wrapped: only an
 * untyped extension can produce one, and leaving it out makes the command
 * report "not supported" instead of failing with a TypeError mid-review.
 *
 * Detection results are normalized to the registered id. Nothing else forces
 * `detect()` to return the id the adapter registered under, and a mismatch does
 * not fail locally: the foreign id flows out of detection, into the session's
 * `vcs` option, and finally into `getVcsAdapter`, which finds no adapter and
 * throws `Unsupported VCS: <id>` from startup — aborting the session over a typo
 * in third-party code. The registered id is the one every lookup keys off, so it
 * wins here, and the mismatch is recorded as a diagnostic for the author.
 *
 * `detectionPriority` needs no conversion: the published watch-plan shape is
 * the same declaration core planning consumes, so it flows inward whole.
 */
export function toInternalVcsAdapter(
  adapter: ExtensionVcsAdapter,
  /** Diagnostic sink for a `detect()` result whose id was rewritten. */
  reportDetectionIdMismatch?: (returnedId: string) => void,
): VcsAdapter {
  const adapterFields = snapshotProperties(adapter as unknown as Record<string, unknown>, [
    "id",
    "name",
    "operations",
    "history",
    "mutations",
    "status",
    "detect",
    "detectionPriority",
  ]);
  const adapterId = assertNonEmptyString(adapterFields.id, "registerVcsAdapter requires an id.");
  if (sanitizeTerminalLine(adapterId) !== adapterId) {
    throw new Error("registerVcsAdapter requires a terminal-safe id.");
  }
  const adapterName = sanitizeTerminalLine(
    assertNonEmptyString(adapterFields.name, "registerVcsAdapter requires a name."),
  ).replaceAll("\t", " ");
  const operations = adapterFields.operations;
  if (operations !== undefined && !isPlainObject(operations)) {
    throw new Error("registerVcsAdapter requires operations to be an object of review operations.");
  }

  const internalOperations: Record<string, VcsOperation<VcsReviewInput>> = {};
  for (const [kind, operation] of Object.entries(operations ?? {})) {
    if (
      isPlainObject(operation) &&
      typeof operation.load === "function" &&
      (operation.watchSignature === undefined || typeof operation.watchSignature === "function") &&
      (operation.watchPlan === undefined || typeof operation.watchPlan === "function")
    ) {
      internalOperations[kind] = toInternalVcsOperation(
        operation as unknown as ExtensionVcsOperation<VcsReviewInput>,
      );
    }
  }

  const history = adapterFields.history;
  const historyFields = isPlainObject(history)
    ? snapshotProperties(history, [
        "open",
        "planReview",
        "planRangeReview",
        "watchSignature",
        "watchPlan",
        "recordWorkingCopy",
        "acceptsExpression",
      ])
    : undefined;
  const historyOpen = historyFields?.open;
  const historyPlanReview = historyFields?.planReview;
  const historyPlanRangeReview = historyFields?.planRangeReview;
  const historyWatchSignature = historyFields?.watchSignature;
  const historyWatchPlan = historyFields?.watchPlan;
  const historyRecordWorkingCopy = historyFields?.recordWorkingCopy;
  for (const [name, hook] of [
    ["watchSignature", historyWatchSignature],
    ["watchPlan", historyWatchPlan],
  ] as const)
    if (hook !== undefined && typeof hook !== "function")
      throw new Error(`registerVcsAdapter history ${name} must be a function.`);
  const historyAcceptsExpression = historyFields?.acceptsExpression;
  if (historyAcceptsExpression !== undefined && typeof historyAcceptsExpression !== "boolean") {
    throw new Error("registerVcsAdapter history acceptsExpression must be a boolean.");
  }
  const acceptsExpression = historyAcceptsExpression === true;
  if (
    history !== undefined &&
    (!isPlainObject(history) ||
      typeof historyOpen !== "function" ||
      typeof historyPlanReview !== "function" ||
      (historyPlanRangeReview !== undefined && typeof historyPlanRangeReview !== "function") ||
      (historyRecordWorkingCopy !== undefined && typeof historyRecordWorkingCopy !== "function"))
  ) {
    throw new Error("registerVcsAdapter history must provide open() and planReview() functions.");
  }

  const openHistory = historyOpen as NonNullable<ExtensionVcsAdapter["history"]>["open"];
  const planHistoryReview = historyPlanReview as NonNullable<
    ExtensionVcsAdapter["history"]
  >["planReview"];
  const planHistoryRangeReview = historyPlanRangeReview as NonNullable<
    ExtensionVcsAdapter["history"]
  >["planRangeReview"];
  const historyGetWatchSignature = historyWatchSignature as NonNullable<
    ExtensionVcsAdapter["history"]
  >["watchSignature"];
  const historyGetWatchPlan = historyWatchPlan as NonNullable<
    ExtensionVcsAdapter["history"]
  >["watchPlan"];
  const mutations = toInternalMutationCapability(adapterFields.mutations);
  const detect = adapterFields.detect;
  if (typeof detect !== "function") {
    throw new Error("registerVcsAdapter requires a detect() function.");
  }
  // Report once per adapter: detection runs on every session and reload, and a
  // repeated diagnostic for one authoring mistake is noise, not information.
  let reportedMismatch = false;

  return {
    id: adapterId,
    name: adapterName,
    detectionPriority:
      typeof adapterFields.detectionPriority === "number"
        ? adapterFields.detectionPriority
        : undefined,
    detect(cwd: string) {
      const detected = detect(cwd);
      if (!detected || !isPlainObject(detected)) {
        return null;
      }

      // Snapshot detection metadata before validation so accessors cannot change it later.
      const detectionFields = snapshotProperties(detected, ["id", "repoRoot"]);
      if (typeof detectionFields.repoRoot !== "string" || detectionFields.repoRoot.length === 0) {
        return null;
      }

      if (detectionFields.id !== adapterId && !reportedMismatch) {
        reportedMismatch = true;
        reportDetectionIdMismatch?.(sanitizeTerminalLine(String(detectionFields.id)));
      }

      return { id: adapterId, repoRoot: detectionFields.repoRoot };
    },
    operations: internalOperations,
    ...(mutations && { mutations }),
    status: deferVcsStatusCapability(adapterFields.status),
    ...(history && {
      history: {
        ...(acceptsExpression && { acceptsExpression: true as const }),
        async open(input, context) {
          try {
            const parsed = parseHistoryInput(input, acceptsExpression);
            const source = await openHistory.call(history, parsed.input, context);
            return await toInternalHistorySource(source, parsed.expectedExpression);
          } catch (error) {
            throw toUserFacingError(error);
          }
        },
        async planReview(commit, context, options) {
          try {
            const normalizedCommit = normalizeHistoryCommit(commit);
            const parentRevisionId = options?.parentRevisionId;
            if (
              parentRevisionId !== undefined &&
              !normalizedCommit.parentRevisionIds.includes(parentRevisionId)
            ) {
              throw new Error(
                "VCS history parent selection must name one of the commit's parents.",
              );
            }
            return normalizeHistoryReviewAction(
              await planHistoryReview.call(
                history,
                normalizedCommit,
                context,
                parentRevisionId === undefined ? undefined : { parentRevisionId },
              ),
            );
          } catch (error) {
            throw toUserFacingError(error);
          }
        },
        ...(typeof planHistoryRangeReview === "function" && {
          async planRangeReview(
            selection: ExtensionVcsHistoryRangeSelection,
            context: Parameters<NonNullable<typeof planHistoryRangeReview>>[1],
            options?: Parameters<NonNullable<typeof planHistoryRangeReview>>[2],
          ) {
            try {
              const normalizedSelection = normalizeHistoryRangeSelection(selection);
              const parentRevisionId = options?.parentRevisionId;
              if (
                parentRevisionId !== undefined &&
                !normalizedSelection.oldestCommit.parentRevisionIds.includes(parentRevisionId)
              ) {
                throw new Error(
                  "VCS history range parent selection must name one of the oldest commit's parents.",
                );
              }
              const action = normalizeHistoryReviewAction(
                await planHistoryRangeReview.call(
                  history,
                  normalizedSelection,
                  context,
                  parentRevisionId === undefined ? undefined : { parentRevisionId },
                ),
              );
              if (action.kind !== "revision-range") {
                throw new Error(
                  "VCS history planRangeReview() must return a revision-range action.",
                );
              }
              return action;
            } catch (error) {
              throw toUserFacingError(error);
            }
          },
        }),
        ...(typeof historyRecordWorkingCopy === "function" && {
          async recordWorkingCopy(context: ExtensionVcsLoadContext) {
            try {
              await historyRecordWorkingCopy.call(history, context);
            } catch (error) {
              throw toUserFacingError(error);
            }
          },
        }),
        ...(typeof historyGetWatchSignature === "function" && {
          async watchSignature(input, context) {
            try {
              const signature: unknown = await historyGetWatchSignature.call(
                history,
                parseHistoryInput(input, acceptsExpression).input,
                context,
              );
              if (typeof signature !== "string")
                throw new Error("VCS history watchSignature must return a string.");
              return signature;
            } catch (error) {
              throw toUserFacingError(error);
            }
          },
        }),
        ...(typeof historyGetWatchPlan === "function" && {
          watchPlan(input, context) {
            try {
              return normalizeHistoryWatchPlan(
                historyGetWatchPlan.call(
                  history,
                  parseHistoryInput(input, acceptsExpression).input,
                  context,
                ),
              );
            } catch (error) {
              throw toUserFacingError(error);
            }
          },
        }),
      },
    }),
  };
}

/**
 * Wraps an extension's mutation capability so its failures reach the user as plain errors.
 *
 * The four functions are captured once, so an accessor cannot swap one later.
 * The values they return are the provider's words and facts; the history view
 * sanitizes each text where it draws it.
 */
function toInternalMutationCapability(value: unknown): ExtensionVcsMutationCapability | undefined {
  if (value === undefined) return undefined;
  const fields = isPlainObject(value)
    ? snapshotProperties(value, ["availability", "prepare", "apply", "dispose", "descriptions"])
    : undefined;
  if (
    !fields ||
    typeof fields.availability !== "function" ||
    typeof fields.prepare !== "function" ||
    typeof fields.apply !== "function" ||
    typeof fields.dispose !== "function"
  ) {
    throw new Error(
      "registerVcsAdapter mutations must provide availability(), prepare(), apply() and dispose() functions.",
    );
  }
  const readerValue = fields.descriptions;
  const readerFields =
    readerValue === undefined
      ? undefined
      : isPlainObject(readerValue)
        ? snapshotProperties(readerValue, ["read", "settle", "dispose"])
        : undefined;
  if (
    readerValue !== undefined &&
    (!readerFields ||
      typeof readerFields.read !== "function" ||
      typeof readerFields.settle !== "function" ||
      typeof readerFields.dispose !== "function")
  ) {
    throw new Error(
      "registerVcsAdapter mutations.descriptions must provide read(), settle() and dispose() functions.",
    );
  }
  const capability = fields as unknown as ExtensionVcsMutationCapability;
  /** Runs one capability call and translates what it throws or rejects with. */
  const guarded = async <Result>(call: () => Result | Promise<Result>): Promise<Result> => {
    try {
      return await call();
    } catch (error) {
      throw toUserFacingError(error);
    }
  };
  const reader = readerFields as unknown as NonNullable<
    ExtensionVcsMutationCapability["descriptions"]
  >;
  const describeHandles = new Set<string>();
  /** Keeps content-bearing capability errors out of generic extension diagnostics. */
  const guardedDescription = async <Result>(
    call: () => Result | Promise<Result>,
  ): Promise<Result> => {
    try {
      return await call();
    } catch {
      throw new Error("The description operation could not be completed safely.");
    }
  };
  return {
    ...(readerFields
      ? {
          descriptions: {
            read: (source, context) =>
              guardedDescription(() => reader.read.call(readerValue, source, context)),
            settle: (readId, context) =>
              guardedDescription(() => reader.settle.call(readerValue, readId, context)),
            dispose: (observationId) =>
              guardedDescription(() => reader.dispose.call(readerValue, observationId)),
          } as NonNullable<ExtensionVcsMutationCapability["descriptions"]>,
        }
      : {}),
    availability: (context) => guarded(() => capability.availability.call(value, context)),
    prepare: async (request, context) => {
      const description = request.kind === "describe" || request.kind === "describe-editor";
      const result = await (description ? guardedDescription : guarded)(() =>
        capability.prepare.call(value, request, context),
      );
      if (description && result.kind === "ready") describeHandles.add(result.prepared.handleId);
      return result;
    },
    apply: async (handleId, execution, context) => {
      const describe = describeHandles.delete(handleId);
      const result = await (describe ? guardedDescription : guarded)(() =>
        capability.apply.call(value, handleId, execution, context),
      );
      if (
        describe &&
        result.kind === "not-run" &&
        result.reason === "changed" &&
        result.refreshed.kind === "ready"
      ) {
        describeHandles.add(result.refreshed.prepared.handleId);
      }
      return result;
    },
    dispose: (handleId) =>
      (describeHandles.delete(handleId) ? guardedDescription : guarded)(() =>
        capability.dispose.call(value, handleId),
      ),
  };
}

/** Pull the default export factory out of an imported extension module. */
export function readExtensionFactory(module: unknown): ExtensionFactory {
  const candidate = (module as { default?: unknown } | null)?.default;
  if (typeof candidate !== "function") {
    throw new Error("Extension must default-export a function that receives the Hunk API.");
  }

  return candidate as ExtensionFactory;
}

interface ExtensionApiHandle {
  api: HunkExtensionAPI;
  /** Invalidate the API so deferred callbacks cannot mutate the registry later. */
  seal: () => void;
}

/** Registration counts captured before one extension runs, for failure rollback. */
interface RegistrySnapshot {
  sessionOptions: number;
  themes: number;
  fileLanguages: number;
  vcsAdapters: number;
  changesetTransforms: number;
  panes: number;
  fileViews: number;
  lineHighlighters: number;
  keyboardModes: number;
  cliCommands: number;
  commands: number;
  eventHandlers: Record<string, number>;
  customEventHandlers: number;
  pendingCustomEvents: number;
}

/** Capture how much each registration list already holds. */
function snapshotRegistry(registry: ExtensionRegistry): RegistrySnapshot {
  const eventHandlers: Record<string, number> = {};
  for (const [event, handlers] of Object.entries(registry.eventHandlers)) {
    eventHandlers[event] = handlers.length;
  }

  return {
    sessionOptions: registry.sessionOptions.length,
    themes: registry.themes.length,
    fileLanguages: registry.fileLanguages.length,
    vcsAdapters: registry.vcsAdapters.length,
    changesetTransforms: registry.changesetTransforms.length,
    panes: registry.panes.length,
    fileViews: registry.fileViews.length,
    lineHighlighters: registry.lineHighlighters.length,
    keyboardModes: registry.keyboardModes.length,
    cliCommands: registry.cliCommands.length,
    commands: registry.commands.length,
    eventHandlers,
    customEventHandlers: registry.customEventHandlers.length,
    pendingCustomEvents: registry.pendingCustomEvents.length,
  };
}

/**
 * Drop registrations made before an extension threw.
 *
 * A factory that fails halfway is not loaded, so its partial contributions must
 * not stay in the registry. Collected logs are kept as failure diagnostics.
 */
function rollbackRegistry(registry: ExtensionRegistry, snapshot: RegistrySnapshot) {
  registry.sessionOptions.length = snapshot.sessionOptions;
  registry.themes.length = snapshot.themes;
  registry.fileLanguages.length = snapshot.fileLanguages;
  registry.vcsAdapters.length = snapshot.vcsAdapters;
  registry.changesetTransforms.length = snapshot.changesetTransforms;
  registry.panes.length = snapshot.panes;
  registry.fileViews.length = snapshot.fileViews;
  registry.lineHighlighters.length = snapshot.lineHighlighters;
  registry.keyboardModes.length = snapshot.keyboardModes;
  registry.cliCommands.length = snapshot.cliCommands;
  registry.commands.length = snapshot.commands;
  registry.customEventHandlers.length = snapshot.customEventHandlers;
  registry.pendingCustomEvents.length = snapshot.pendingCustomEvents;
  for (const [event, handlers] of Object.entries(registry.eventHandlers)) {
    handlers.length = snapshot.eventHandlers[event] ?? 0;
  }
}

/**
 * Build the capability object for one extension.
 *
 * Every registration writes straight into the shared registry, tagged with the
 * owning extension id, and stops working once the factory has returned.
 */
export function createExtensionApi(
  metadata: ExtensionMetadata,
  registry: ExtensionRegistry,
  config: Record<string, unknown>,
): ExtensionApiHandle {
  let sealed = false;

  /** Guard one registration call against use after the load pass finished or retired. */
  const assertOpen = (method: string) => {
    if (sealed || registry.eventBusPhase === "closed") {
      throw new Error(
        `${metadata.id}: hunk.${method}() can only be called while the extension is loading.`,
      );
    }
  };

  const events: ExtensionEventBus = {
    on<Payload = unknown>(event: string, handler: ExtensionCustomEventHandler<Payload>) {
      assertOpen("events.on");
      assertNonEmptyString(event, "events.on requires a non-empty event name.");
      if (typeof handler !== "function") {
        throw new Error(`events.on("${event}") requires a handler function.`);
      }

      registry.customEventHandlers.push({
        extensionId: metadata.id,
        event,
        handler: handler as ExtensionCustomEventHandler,
      });
    },
    emit(event: string, payload: unknown) {
      assertNonEmptyString(event, "events.emit requires a non-empty event name.");
      if (registry.emitCustomEvent) {
        registry.emitCustomEvent(event, payload);
      } else if (registry.eventBusPhase === "loading") {
        // Factories load sequentially, before the runtime dispatcher has its
        // notification context. Preserve their events until it is available.
        registry.pendingCustomEvents.push({ extensionId: metadata.id, event, payload });
      }
    },
  };

  const api: HunkExtensionAPI = {
    apiVersion: HUNK_EXTENSION_API_VERSION,
    rbfApiVersion: HUNK_RBF_EXTENSION_API_VERSION,
    config,
    events,
    configureSession(options: ExtensionSessionOptions) {
      assertOpen("configureSession");
      if (!isPlainObject(options)) {
        throw new Error("configureSession requires an options object.");
      }
      if (
        options.viewPreferences !== undefined &&
        options.viewPreferences !== "default" &&
        options.viewPreferences !== "transient"
      ) {
        throw new Error('configureSession viewPreferences must be "default" or "transient".');
      }

      registry.sessionOptions.push({ extensionId: metadata.id, options: { ...options } });
    },
    registerTheme(theme: ExtensionThemeConfig) {
      assertOpen("registerTheme");
      assertNonEmptyString(theme?.id, "registerTheme requires a theme with a non-empty id.");
      registry.themes.push({ extensionId: metadata.id, theme });
    },
    registerFileLanguage(matcher: string | ExtensionFileLanguageMatcher, language: string) {
      assertOpen("registerFileLanguage");
      assertNonEmptyString(language, "registerFileLanguage requires a non-empty language.");
      registry.fileLanguages.push({
        extensionId: metadata.id,
        matcher: normalizeFileLanguageMatcher(matcher),
        language,
      });
    },
    registerVcsAdapter(adapter: ExtensionVcsAdapter) {
      assertOpen("registerVcsAdapter");
      assertNonEmptyString(adapter?.id, "registerVcsAdapter requires an adapter with an id.");
      assertNonEmptyString(adapter?.name, "registerVcsAdapter requires an adapter with a name.");
      if (typeof adapter.detect !== "function") {
        throw new Error("registerVcsAdapter requires an adapter with a detect() function.");
      }

      registry.vcsAdapters.push({
        extensionId: metadata.id,
        adapter: toInternalVcsAdapter(adapter, (returnedId) => {
          registry.logs.push({
            extensionId: metadata.id,
            message:
              `VCS adapter "${adapter.id}" returned detection id "${returnedId}" • ` +
              "using the registered id instead",
          });
        }),
      });
    },
    registerPane(pane: ExtensionPane) {
      assertOpen("registerPane");
      assertNonEmptyString(pane?.id, "registerPane requires a pane with a non-empty id.");
      if (typeof pane.component !== "function") {
        throw new Error("registerPane requires a pane with a component function.");
      }
      const placement = pane.placement ?? "left";
      if (!(["left", "right", "top", "bottom"] as const).includes(placement)) {
        throw new Error(
          `registerPane placement must be "left", "right", "top", or "bottom", got "${String(placement)}".`,
        );
      }
      const dimension = isVerticalPanePlacement(placement) ? "width" : "height";
      const wrongDimension = dimension === "width" ? "height" : "width";
      if (pane[wrongDimension] !== undefined) {
        throw new Error(`registerPane ${placement} panes use ${dimension}, not ${wrongDimension}.`);
      }
      const size = extensionPaneSize(pane, placement);
      const min = size.min ?? 1;
      const max = size.max ?? Number.MAX_SAFE_INTEGER;
      for (const [name, value] of Object.entries({ preferred: size.preferred, min, max })) {
        if (!Number.isSafeInteger(value) || value <= 0) {
          throw new Error(`registerPane ${dimension}.${name} must be a positive safe integer.`);
        }
      }
      if (
        size.fraction !== undefined &&
        (typeof size.fraction !== "number" ||
          !Number.isFinite(size.fraction) ||
          size.fraction <= 0 ||
          size.fraction > 1)
      ) {
        throw new Error(`registerPane ${dimension}.fraction must be greater than 0 and at most 1.`);
      }
      if (min > size.preferred || size.preferred > max) {
        throw new Error(`registerPane ${dimension} must satisfy min <= preferred <= max.`);
      }
      if (pane.available !== undefined && typeof pane.available !== "function") {
        throw new Error("registerPane available must be a function.");
      }
      if (pane.preferredSize !== undefined && typeof pane.preferredSize !== "function") {
        throw new Error("registerPane preferredSize must be a function.");
      }
      if (pane.resizable !== undefined && typeof pane.resizable !== "boolean") {
        throw new Error("registerPane resizable must be a boolean.");
      }
      if (pane.onActivate !== undefined && typeof pane.onActivate !== "function") {
        throw new Error("registerPane onActivate must be a function.");
      }
      if (pane.currentLine !== undefined && typeof pane.currentLine !== "boolean") {
        throw new Error("registerPane currentLine must be a boolean.");
      }
      if (pane.replaces !== undefined) {
        assertNonEmptyString(pane.replaces, "registerPane replaces must be a non-empty pane key.");
        if (pane.replaces === `${metadata.id}:${pane.id}`) {
          throw new Error("registerPane cannot replace itself.");
        }
      }

      const normalizedSize = {
        preferred: size.preferred,
        min,
        max,
        ...(size.fraction === undefined ? {} : { fraction: size.fraction }),
      };
      registry.panes.push({
        extensionId: metadata.id,
        pane: {
          ...pane,
          placement,
          ...(dimension === "width"
            ? { width: normalizedSize, height: undefined }
            : { height: normalizedSize, width: undefined }),
        } as ExtensionPane,
      });
    },
    registerSidebarView(view: ExtensionSidebarView) {
      assertOpen("registerSidebarView");
      assertNonEmptyString(view?.id, "registerSidebarView requires a view with a non-empty id.");
      if (view.placement !== undefined && view.placement !== "left" && view.placement !== "right") {
        throw new Error(
          `registerSidebarView placement must be "left" or "right", got "${String(view.placement)}".`,
        );
      }
      if (typeof view.component !== "function") {
        throw new Error("registerSidebarView requires a view with a component function.");
      }
      api.registerPane({
        id: view.id,
        ...(view.title ? { title: view.title } : {}),
        placement: view.placement ?? "left",
        width: defaultExtensionPaneSize("left"),
        defaultOpen: view.defaultOpen,
        replaces: view.replacesDefault ? "hunk:files" : undefined,
        component: legacySidebarPaneComponent(view.component),
      });
    },
    registerFileView(view: ExtensionFileView) {
      assertOpen("registerFileView");
      assertNonEmptyString(view?.id, "registerFileView requires a view with a non-empty id.");
      assertNonEmptyString(view?.title, "registerFileView requires a view with a non-empty title.");
      if (typeof view.matches !== "function") {
        throw new Error("registerFileView requires a matches() function.");
      }
      if (typeof view.layout !== "function") {
        throw new Error("registerFileView requires a layout() function.");
      }
      // A mode is optional, but one declared without a key handler could never
      // be entered — fail the registration rather than the first `enterMode`.
      if (view.mode !== undefined && typeof view.mode?.onKey !== "function") {
        throw new Error("registerFileView mode requires an onKey() function.");
      }

      registry.fileViews.push({ extensionId: metadata.id, view });
    },
    registerLineHighlighter(highlighter: ExtensionLineHighlighter) {
      assertOpen("registerLineHighlighter");
      assertNonEmptyString(
        highlighter?.id,
        "registerLineHighlighter requires a highlighter with a non-empty id.",
      );
      if (typeof highlighter.highlight !== "function") {
        throw new Error("registerLineHighlighter requires a highlight() function.");
      }

      registry.lineHighlighters.push({ extensionId: metadata.id, highlighter });
    },
    registerKeyboardMode(mode: ExtensionKeyboardMode) {
      assertOpen("registerKeyboardMode");
      assertNonEmptyString(mode?.id, "registerKeyboardMode requires a mode with a non-empty id.");
      assertNonEmptyString(
        mode?.title,
        "registerKeyboardMode requires a mode with a non-empty title.",
      );
      if (typeof mode.onKey !== "function") {
        throw new Error("registerKeyboardMode requires an onKey() function.");
      }
      if (mode.onEnter !== undefined && typeof mode.onEnter !== "function") {
        throw new Error("registerKeyboardMode onEnter must be a function when provided.");
      }
      if (mode.onExit !== undefined && typeof mode.onExit !== "function") {
        throw new Error("registerKeyboardMode onExit must be a function when provided.");
      }

      registry.keyboardModes.push({ extensionId: metadata.id, mode });
    },
    registerCliCommand(command: ExtensionCliCommand, handler: ExtensionCliCommandHandler) {
      assertOpen("registerCliCommand");
      if (!isPlainObject(command)) {
        throw new Error("registerCliCommand requires a command metadata object.");
      }
      assertNonEmptyString(
        command.name,
        "registerCliCommand requires a command with a non-empty name.",
      );
      if (!isValidExtensionCliCommandName(command.name)) {
        throw new Error(
          "registerCliCommand name must use lowercase kebab case and start with a letter.",
        );
      }
      if (isReservedExtensionCliCommandName(command.name)) {
        throw new Error(`registerCliCommand cannot replace built-in command "${command.name}".`);
      }
      assertNonEmptyString(
        command.summary,
        "registerCliCommand requires a command with a non-empty summary.",
      );
      if (command.usage !== undefined) {
        assertNonEmptyString(
          command.usage,
          "registerCliCommand usage must be a non-empty string when provided.",
        );
      }
      if (typeof handler !== "function") {
        throw new Error("registerCliCommand requires a handler function.");
      }

      registry.cliCommands.push({
        extensionId: metadata.id,
        command: copyExtensionCliCommand(command),
        handler,
      });
    },
    registerCommand(command: ExtensionCommand, handler: ExtensionCommandHandler) {
      assertOpen("registerCommand");
      assertNonEmptyString(command?.id, "registerCommand requires a command with a non-empty id.");
      assertNonEmptyString(
        command?.title,
        "registerCommand requires a command with a non-empty title.",
      );
      if (typeof handler !== "function") {
        throw new Error("registerCommand requires a handler function.");
      }

      // Parse every chord at registration so a typo fails the author loudly
      // here, instead of registering a binding that silently never fires. An
      // array binds the command to each chord it lists, so one bad entry is
      // still a bad registration rather than a partially applied one.
      if (command.key !== undefined) {
        const chords =
          typeof command.key === "string" || Array.isArray(command.key)
            ? toKeyChordList(command.key)
            : undefined;
        if (chords === undefined || chords.length === 0) {
          throw new Error(
            "registerCommand key must be a non-empty chord string or array of chords.",
          );
        }

        for (const chord of chords) {
          assertNonEmptyString(
            chord,
            "registerCommand key must be a non-empty chord string or array of chords.",
          );
          const parsed = parseKeyChord(chord);
          if ("error" in parsed) {
            throw new Error(`registerCommand: ${parsed.error}`);
          }
        }
      }

      registry.commands.push({ extensionId: metadata.id, command, handler });
    },
    transformChangeset(fn: ChangesetTransform) {
      assertOpen("transformChangeset");
      if (typeof fn !== "function") {
        throw new Error("transformChangeset requires a function.");
      }

      registry.changesetTransforms.push({ extensionId: metadata.id, transform: fn });
    },
    on<Event extends ExtensionEventName>(event: Event, handler: ExtensionEventHandler<Event>) {
      assertOpen("on");
      const handlers = registry.eventHandlers[event];
      if (!handlers) {
        throw new Error(`Unknown Hunk extension event: ${String(event)}`);
      }
      if (typeof handler !== "function") {
        throw new Error(`on("${String(event)}") requires a handler function.`);
      }

      handlers.push({ extensionId: metadata.id, handler });
    },
    log(message: string) {
      // Logs are collected rather than printed: the TUI owns the terminal.
      registry.logs.push({ extensionId: metadata.id, message: String(message) });
    },
  };

  return {
    api,
    seal: () => {
      sealed = true;
    },
  };
}

export interface RunExtensionFactoryOptions {
  metadata: ExtensionMetadata;
  registry: ExtensionRegistry;
  /** Failure sink; a factory that throws appends here instead of propagating. */
  issues: ExtensionLoadIssue[];
  factory: ExtensionFactory;
  /** The extension's own `[extension.<id>]` table, empty when it has none. */
  config?: Record<string, unknown>;
}

/**
 * Run one extension factory into the registry, isolated from every other one.
 *
 * A factory that throws is rolled back to its pre-run registration counts and
 * reported as a load issue, so a broken extension costs a notice rather than
 * the session.
 *
 * The return type is the seam between the two tiers: a *synchronous* factory is
 * fully applied — success recorded, or failure rolled back and reported —
 * before this returns, and nothing is handed back to await. Only a factory that
 * returns a promise produces one. That is what lets the bundled tier load its
 * synchronous factories from a synchronous call site while sharing this exact
 * policy with user extensions, instead of reimplementing it.
 */
export function runExtensionFactory({
  metadata,
  registry,
  issues,
  factory,
  config = {},
}: RunExtensionFactoryOptions): void | Promise<void> {
  const snapshot = snapshotRegistry(registry);
  const { api, seal } = createExtensionApi(metadata, registry, config);

  /** Record one failure and drop whatever the factory registered before it. */
  const fail = (error: unknown) => {
    rollbackRegistry(registry, snapshot);
    issues.push({
      extensionId: metadata.id,
      path: metadata.sourcePath,
      origin: metadata.origin,
      message: describeError(error),
    });
  };

  let pending: void | Promise<void>;
  try {
    pending = factory(api);
  } catch (error) {
    seal();
    fail(error);
    return;
  }

  let thenable: boolean;
  try {
    thenable = isThenable(pending);
  } catch (error) {
    seal();
    fail(error);
    return;
  }

  if (!thenable) {
    seal();
    if (registry.eventBusPhase !== "closed") registry.extensions.push(metadata);
    return;
  }

  // Promise assimilation turns a throwing or otherwise hostile `then` access
  // into the ordinary rejection path instead of leaking out of the load pass.
  return Promise.resolve(pending).then(
    () => {
      seal();
      if (registry.eventBusPhase === "closed") {
        rollbackRegistry(registry, snapshot);
        return;
      }
      registry.extensions.push(metadata);
    },
    (error: unknown) => {
      seal();
      if (registry.eventBusPhase === "closed") {
        rollbackRegistry(registry, snapshot);
        return;
      }
      fail(error);
    },
  );
}
