/** Format observed mutation facts for confirmation and current-attempt diagnostics. */
import type {
  ExtensionVcsMutationChange,
  ExtensionVcsMutationPrepared,
  ExtensionVcsMutationResult,
  ExtensionVcsMutationRevision,
  ExtensionVcsMutationRevisionRef,
} from "../../extension-api/types";
import { formatTerminalPath, sanitizeTerminalLine } from "../../lib/terminalText";

export const MUTATION_OTHER_TOOLS_NOTICE =
  "Other tools can still change files or history after the last check.";
/** Refusal for starting a history change while another one holds the footer. */
export const HISTORY_BUSY_NOTICE = "Another history change is still active.";
export const MUTATION_STALE_NOTICE =
  "The working copy is behind the repository.\nHunk will not change history until it is brought forward.\njj workspace update-stale brings it forward. It first records unsaved edits into another version of the working-copy revision, so they leave the files.";

export const HISTORY_REFRESH_FAILURE =
  "History refresh failed. Retry refresh before another action.";
const MUTATION_START_FAILURE = "The command could not be started. Nothing ran.";
const MUTATION_CLEANUP_FAILURE = "Action cleanup failed.";
const MUTATION_INTERRUPTED = "The action was interrupted.";

/** Name one exact observed version without assuming logical identity is unique. */
function identity(ref: ExtensionVcsMutationRevisionRef, full: boolean) {
  const shorten = (id: string) => (full ? id : id.slice(0, 8));
  return `${ref.logicalId ? `${shorten(ref.logicalId)} · ` : ""}${shorten(ref.revisionId)}`;
}
/** Preserve multiline provider text while removing terminal controls from every line. */
export function mutationSafeLines(lines: readonly string[]): string[] {
  return lines.flatMap((line) => line.split(/\r?\n/).map(sanitizeTerminalLine));
}
/** Omit native stale-reference details from the standard Abandon refusal. */
export function abandonStaleRefusalText(text: string): string {
  return mutationSafeLines([text])
    .filter(
      (line) =>
        line.trim() !==
        "See https://docs.jj-vcs.dev/latest/working-copy/#stale-working-copy for more information.",
    )
    .map((line) =>
      line.replace(
        /^(Error: The working copy is stale) \(not updated since operation [0-9a-f]+\)(\.?)$/i,
        "$1$2",
      ),
    )
    .join("\n")
    .trim();
}
/** Remove the legacy private Details direction only from the built-in Rebase refusal copy. */
export function inlineRebaseRefusalText(reason: string) {
  return reason === "JJ refused this rebase. Read its message under Details."
    ? "JJ refused this rebase."
    : reason;
}
/** Include the revision properties that determine whether the action is acceptable. */
function revisionLines(label: string, revision: ExtensionVcsMutationRevision, full: boolean) {
  return [
    `${label}: ${identity(revision, full)} · ${revision.description.split("\n")[0] || "(no description)"}`,
    ...(full ? ["Full description:", revision.description || "(no description)"] : []),
    `Parents: ${revision.parents.map((parent) => identity(parent, full)).join(", ") || "none"}`,
    `Bookmarks: ${revision.bookmarks.map((bookmark) => (bookmark.remote ? `${bookmark.name}@${bookmark.remote}` : bookmark.name)).join(", ") || "none"}`,
    `Empty: ${revision.isEmpty ? "yes" : "no"} · Conflict: ${revision.hasConflict ? "yes" : "no"} · Divergent: ${revision.isDivergent ? "yes" : "no"} · Working copy: ${revision.isWorkingCopy ? "yes" : "no"}`,
  ];
}
/** Project actual changed revisions and bookmark moves, excluding bookmarks that only follow. */
function changeLines(change: ExtensionVcsMutationChange, full: boolean) {
  return [
    ...change.revisions.flatMap((entry) => [
      `Change ${entry.logicalId ?? entry.before[0]?.revisionId ?? entry.after[0]?.revisionId ?? "unknown"}:`,
      ...entry.before.map(
        (revision) =>
          `Before ${identity(revision, full)} · parents ${revision.parents.map((parent) => identity(parent, full)).join(", ") || "none"} · empty ${revision.isEmpty} · conflict ${revision.hasConflict}`,
      ),
      ...entry.after.map(
        (revision) =>
          `After ${identity(revision, full)} · parents ${revision.parents.map((parent) => identity(parent, full)).join(", ") || "none"} · empty ${revision.isEmpty} · conflict ${revision.hasConflict}`,
      ),
      ...(entry.after.length ? [] : ["Left history"]),
    ]),
    ...change.bookmarks
      .filter((bookmark) => !bookmark.followsRevision)
      .map(
        (bookmark) =>
          `Bookmark ${bookmark.name}${bookmark.remote ? `@${bookmark.remote}` : ""}: ${bookmark.before.map((ref) => identity(ref, full)).join(", ") || "none"} → ${bookmark.after.map((ref) => identity(ref, full)).join(", ") || "none"}${bookmark.isConflicted ? " (conflicted)" : ""}`,
      ),
    ...(full
      ? change.operations.map(
          (operation) =>
            `Operation ${operation.operationId}: ${operation.description}${operation.isSnapshot ? " (snapshot)" : ""}${operation.isOwn ? " (this action)" : " (another writer)"}`,
        )
      : []),
  ];
}
/** Compare semantic preview effects without treating different rewritten commit ids as differences. */
export function mutationEffectKey(change: ExtensionVcsMutationChange) {
  const ref = (r: ExtensionVcsMutationRevisionRef) => r.logicalId ?? r.revisionId;
  const shape = (r: ExtensionVcsMutationRevision) => ({
    parents: r.parents.map(ref).sort(),
    empty: r.isEmpty,
    conflict: r.hasConflict,
    workingCopy: r.isWorkingCopy,
  });
  return JSON.stringify({
    revisions: change.revisions
      .map((entry) =>
        entry.before.length
          ? {
              id: entry.logicalId ?? entry.before[0]?.revisionId,
              before: entry.before.map(shape),
              after: entry.after.map(shape),
            }
          : {
              // JJ creates a fresh working-copy change id in each dry run and actual run.
              created: entry.after.map((r) => ({ ...shape(r), description: r.description })),
            },
      )
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    bookmarks: change.bookmarks
      .filter((b) => !b.followsRevision)
      .map((b) => ({
        name: b.name,
        remote: b.remote,
        before: b.before.map(ref).sort(),
        after: b.after.map(ref).sort(),
        conflict: b.isConflicted,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  });
}
/** Build confirmation body in the shared mutation contract's reading order. */
export function mutationConfirmationLines(
  prepared: ExtensionVcsMutationPrepared,
  full = false,
  toggleLines?: readonly string[],
  splitSentence?: string,
) {
  if (prepared.request.kind === "split")
    return mutationSafeLines([
      ...prepared.projection.warnings,
      ...(splitSentence === undefined ? prepared.projection.notes : [splitSentence]),
      ...(prepared.facts.files.kind === "pending"
        ? ["Pending changes:", ...prepared.facts.files.paths]
        : prepared.facts.files.kind === "unknown"
          ? [`Pending changes could not be read: ${prepared.facts.files.reason}`]
          : []),
    ]);
  const isCreation = prepared.request.kind === "create";
  const lines = [
    prepared.projection.headline,
    ...(isCreation ? prepared.projection.notes.slice(0, 1) : []),
  ];
  for (const named of prepared.projection.named) {
    const revision = prepared.facts.revisions.find(
      (revision) => revision.revisionId === named.revision.revisionId,
    );
    if (revision) lines.push(...revisionLines(named.label, revision, full));
    else lines.push(`${named.label}: ${identity(named.revision, full)}`);
  }
  lines.push(...prepared.projection.warnings.map((warning) => `Warning: ${warning}`));
  const files = prepared.facts.files;
  lines.push(
    files.kind === "clean"
      ? "No pending changes detected."
      : files.kind === "unknown"
        ? `Pending changes could not be read: ${files.reason}`
        : "Pending changes:",
  );
  if (files.kind === "pending") lines.push(...files.paths);
  if (prepared.preview) lines.push(...changeLines(prepared.preview, full));
  lines.push(...prepared.projection.notes.slice(isCreation ? 1 : 0));
  if (prepared.description !== undefined)
    lines.push(
      prepared.request.kind === "squash"
        ? "Preview description only; the editor chooses the final description."
        : "Composed description:",
      prepared.description || "(no description)",
    );
  if (toggleLines) lines.push(...toggleLines);
  lines.push(MUTATION_OTHER_TOOLS_NOTICE);
  if (prepared.isInteractive)
    lines.push("JJ opens your editor when a combined description is needed.");
  if (full)
    lines.push(
      `Observed operation: ${prepared.facts.operationId}`,
      ...(prepared.previewText ? ["Provider preview:", prepared.previewText] : []),
    );
  return mutationSafeLines(lines);
}
/** Tell whether an Undo or Redo finished with nothing the user needs to read. */
export function isCleanRecoveryResult(result: ExtensionVcsMutationResult | null): boolean {
  return (
    result?.kind === "ran" &&
    result.verdict.outcome === "completed" &&
    result.change.kind === "read" &&
    !result.isWorkingCopyStale &&
    result.process.started &&
    result.process.exitCode === 0 &&
    !result.process.signal &&
    !result.process.wasInterrupted &&
    result.process.terminalRestored &&
    result.verdict.warnings.length === 0 &&
    result.change.value.operations.length === 1 &&
    result.change.value.operations.every((op) => op.isOwn && !op.isSnapshot)
  );
}

/** Admit the ordinary Split notice only after actual native effects settle cleanly. */
export function cleanSplitResultNotice(
  result: ExtensionVcsMutationResult | null,
  prepared: ExtensionVcsMutationPrepared | null,
): string | null {
  if (
    prepared?.request.kind !== "split" ||
    result?.kind !== "ran" ||
    result.verdict.outcome !== "completed" ||
    result.change.kind !== "read" ||
    result.isWorkingCopyStale ||
    !result.process.started ||
    result.process.exitCode !== 0 ||
    result.process.signal ||
    result.process.wasInterrupted ||
    !result.process.terminalRestored ||
    result.verdict.warnings.length ||
    prepared.projection.warnings.length ||
    !result.verdict.selectAfter
  )
    return null;
  const filesWereChosen = prepared.request.files !== undefined;
  const change = result.change.value;
  if (
    !change.operations.some((op) => op.isOwn && !op.isSnapshot) ||
    change.operations.some((op) => !op.isOwn) ||
    change.revisions.some((entry) =>
      (["hasConflict", "isDivergent"] as const).some(
        (trouble) =>
          entry.after.some((r) => r[trouble]) &&
          // Files were chosen, so the question said all there is to say: old trouble is no news.
          !(filesWereChosen && entry.before.some((r) => r[trouble])),
      ),
    ) ||
    change.bookmarks.some((bookmark) => bookmark.isConflicted) ||
    result.verdict.named.some((named) =>
      change.revisions.some((entry) =>
        entry.after.some(
          (revision) => revision.revisionId === named.revision.revisionId && revision.isEmpty,
        ),
      ),
    ) ||
    result.verdict.notes.some(
      (note) =>
        note !== "Second is a child of first." &&
        note !== "The working copy is now the second part." &&
        !/^(?:No descendants|\d+ descendants?) rebased; .+\.$/.test(note),
    )
  )
    return null;
  return "1 revision was split.";
}
/** Present Split's actual effect and diagnostics without exposing internal inventories. */
export function splitOutcomeLines(
  result: ExtensionVcsMutationResult | null,
  diagnostics: readonly string[] = [],
  refreshFailed = false,
) {
  if (result?.kind !== "ran") return mutationOutcomeLines(result, diagnostics);
  const unread = result.change.kind === "unread";
  const commandError = result.process.exitCode !== 0 || Boolean(result.process.signal);
  const headline = unread
    ? "Hunk couldn’t verify the result."
    : result.verdict.outcome === "completed"
      ? refreshFailed
        ? "1 revision was split. History couldn’t be refreshed."
        : commandError
          ? "1 revision was split, but JJ reported an error."
          : "1 revision was split."
      : result.verdict.outcome === "failed"
        ? "Split failed."
        : result.verdict.headline;
  const lines = mutationOutcomeLines(result, diagnostics).filter(
    (line, index) =>
      index !== 0 &&
      !(unread && line === "Check history before starting another mutation.") &&
      line !== "Second is a child of first." &&
      line !== "The working copy is now the second part." &&
      line !== "The revision was not split." &&
      line !== "JJ did not exit cleanly after it recorded the split." &&
      !/^(?:No descendants|\d+ descendants?) rebased;/.test(line),
  );
  if (result.verdict.warnings.includes("The source revision was empty.")) {
    const index = lines.indexOf("The source revision was empty.");
    if (index >= 0) lines[index] = "The source revision was empty. Both parts are empty.";
  }
  if (result.change.kind === "read") {
    if (result.change.value.revisions.some((entry) => entry.after.some((r) => r.hasConflict)))
      lines.push("The result contains conflicts. Splitting does not resolve them.");
    if (result.change.value.revisions.some((entry) => entry.after.some((r) => r.isDivergent)))
      lines.push(
        "The result contains divergent revisions. Check history before starting another mutation.",
      );
  }
  if (/permission denied/i.test(result.process.text) && /working.copy/i.test(result.process.text))
    lines.push("Fix the working-copy permission error before changing history again.");
  if (unread) lines.push("Check history before starting another mutation.");
  return mutationSafeLines([...new Set([headline, ...lines].filter(Boolean))]);
}
/** Summarize only a fully observed clean Squash; the controller separately settles refresh and cleanup. */
export function cleanSquashResultNotice(
  result: ExtensionVcsMutationResult | null,
  prepared: ExtensionVcsMutationPrepared | null,
): string | null {
  if (
    !prepared ||
    prepared.request.kind !== "squash" ||
    result?.kind !== "ran" ||
    result.verdict.outcome !== "completed" ||
    result.change.kind !== "read" ||
    result.isWorkingCopyStale ||
    !result.process.started ||
    result.process.exitCode !== 0 ||
    result.process.signal ||
    result.process.wasInterrupted ||
    !result.process.terminalRestored ||
    result.verdict.warnings.length ||
    result.verdict.notes.some((note) => !/^\d+ other revisions? rebased\.$/.test(note)) ||
    prepared.projection.warnings.length
  )
    return null;
  const change = result.change.value;
  if (
    !change.operations.some((op) => op.isOwn && !op.isSnapshot) ||
    change.operations.some((op) => !op.isOwn) ||
    change.revisions.some((entry) => entry.after.some((r) => r.hasConflict || r.isDivergent)) ||
    change.bookmarks.some((bookmark) => bookmark.isConflicted) ||
    (prepared.preview && mutationEffectKey(prepared.preview) !== mutationEffectKey(change))
  )
    return null;
  const request = prepared.request;
  const sources = request.sources.filter(
    (source) => source.revisionId !== request.destination.revisionId,
  );
  if (
    !sources.length ||
    new Set(sources.map((source) => source.revisionId)).size !== sources.length ||
    sources.some((source) => {
      const entries = change.revisions.filter((entry) =>
        entry.before.some((r) => r.revisionId === source.revisionId),
      );
      return (
        entries.length !== 1 ||
        entries[0]!.after.length > 1 ||
        entries[0]!.after.some((r) => !r.isEmpty || r.revisionId === source.revisionId)
      );
    })
  )
    return null;
  const destinations = change.revisions.filter((entry) =>
    entry.before.some((r) => r.revisionId === request.destination.revisionId),
  );
  if (destinations.length !== 1 || destinations[0]!.after.length !== 1) return null;
  const destination = destinations[0]!.after[0]!;
  if (destination.revisionId === request.destination.revisionId) return null;
  const id = destination.logicalId ?? destination.revisionId;
  if (!id || /[^a-zA-Z0-9-]/.test(id)) return null;
  return `${sources.length} ${sources.length === 1 ? "revision was" : "revisions were"} squashed.`;
}

/** How many unsaved files Abandon's question names before it counts the rest. */
const NAMED_UNSAVED_FILES = 3;

/** Say what else an Abandon takes or leaves: unsaved edits of the working copy, and new conflicts. */
export function abandonConsequenceLines(prepared: ExtensionVcsMutationPrepared): string[] {
  const { files, revisions } = prepared.facts;
  const paths = files.kind === "pending" && revisions[0]?.isWorkingCopy ? files.paths : [];
  const rest = paths.length - NAMED_UNSAVED_FILES;
  const named = paths.slice(0, NAMED_UNSAVED_FILES).map(formatTerminalPath).join(", ");
  return mutationSafeLines([
    ...(named
      ? [
          `Unsaved edits go with it: ${named}${rest > 0 ? ` and ${rest} more file${rest === 1 ? "" : "s"}` : ""}`,
        ]
      : []),
    ...prepared.projection.warnings,
  ]);
}

/** Retain material preview consequences without repeating the selected identities or raw reports. */
export function rebasePreviewLines(prepared: ExtensionVcsMutationPrepared): string[] {
  const files = prepared.facts.files;
  return mutationSafeLines([
    ...prepared.projection.warnings.map((warning) => `Warning: ${warning}`),
    ...prepared.projection.notes,
    ...(files.kind === "pending"
      ? ["Pending changes:", ...files.paths]
      : files.kind === "unknown"
        ? [`Pending changes could not be read: ${files.reason}`]
        : []),
  ]);
}

/** Admit a quiet Rebase notice only after the native judge and complete exact effect readback agree. */
export function cleanRebaseResultNotice(
  result: ExtensionVcsMutationResult | null,
  prepared: ExtensionVcsMutationPrepared | null,
): string | null {
  if (
    !prepared ||
    prepared.request.kind !== "rebase" ||
    !prepared.preview ||
    result?.kind !== "ran" ||
    result.verdict.outcome !== "completed" ||
    result.change.kind !== "read" ||
    result.isWorkingCopyStale ||
    !result.process.started ||
    result.process.exitCode !== 0 ||
    result.process.signal ||
    result.process.wasInterrupted ||
    !result.process.terminalRestored ||
    result.verdict.warnings.length ||
    prepared.projection.warnings.length
  )
    return null;
  const change = result.change.value;
  const { facts, request } = prepared;
  const moved = facts.moved ?? request.sources;
  const endpoints = new Set([...moved, request.destination].map((endpoint) => endpoint.revisionId));
  const entries = change.revisions.filter((entry) =>
    entry.before.some((r) => endpoints.has(r.revisionId)),
  );
  // Before may leave the source byte-for-byte unchanged while inserting it above a rewritten destination.
  // The native judge proves placement; require an observed endpoint rewrite matching the complete preview.
  if (
    !entries.some(
      (entry) =>
        entry.before.length === 1 &&
        entry.after.length === 1 &&
        entry.after[0]!.revisionId !== entry.before[0]!.revisionId,
    ) ||
    [...facts.revisions, ...(facts.moved ?? [])].some(
      (r) => endpoints.has(r.revisionId) && r.isDivergent,
    ) ||
    change.revisions.some(
      (entry) =>
        entry.before.length > 1 ||
        entry.after.length !== 1 ||
        entry.before.some((r) => r.isDivergent) ||
        entry.after.some((r) => r.isEmpty || r.hasConflict || r.isDivergent),
    ) ||
    change.bookmarks.some((b) => !b.followsRevision || b.isConflicted) ||
    change.operations.some((op) => !op.isOwn || op.isSnapshot) ||
    change.operations.filter((op) => op.isOwn && !op.isSnapshot).length !== 1 ||
    mutationEffectKey(prepared.preview) !== mutationEffectKey(change)
  )
    return null;
  return moved.length === 1 ? "Rebased." : `${moved.length} revisions rebased.`;
}

/** Trust the Abandon provider's command-edge verdict after native settlement, including unrelated writers. */
export function cleanAbandonResultNotice(
  result: ExtensionVcsMutationResult | null,
  prepared: ExtensionVcsMutationPrepared | null,
): string | null {
  if (
    prepared?.request.kind !== "abandon" ||
    prepared.request.sources.length !== 1 ||
    result?.kind !== "ran" ||
    result.verdict.outcome !== "completed" ||
    result.change.kind !== "read" ||
    !result.change.value.operations.some((op) => op.isOwn && !op.isSnapshot) ||
    result.isWorkingCopyStale ||
    !result.process.started ||
    result.process.exitCode !== 0 ||
    result.process.signal ||
    result.process.wasInterrupted ||
    !result.process.terminalRestored ||
    result.verdict.warnings.length
  )
    return null;
  return headlineWithUnsavedEdits(result, "abandon");
}
/**
 * Name unsaved edits in the headline when an Abandon took this workspace's working copy. Name them only
 * when this run's own snapshot recorded them: those are the edits history wasn't showing yet.
 */
function headlineWithUnsavedEdits(
  result: Extract<ExtensionVcsMutationResult, { kind: "ran" }>,
  operation: string | null | undefined,
) {
  const { headline } = result.verdict;
  if (operation !== "abandon" || !result.verdict.sourceWasWorkingCopy) return headline;
  if (result.change.kind !== "read") return headline;
  if (!result.change.value.operations.some((op) => op.isOwn && op.isSnapshot)) return headline;
  return headline.replace(/\babandoned\b/, "abandoned (including unsaved edits)");
}
/** Recognize only the provider's routine creation recap, leaving unfamiliar headlines visible. */
function isRoutineCreationHeadline(headline: string) {
  return /^Created revision .+\.$/.test(headline);
}

/**
 * Resume browsing only after the provider proves a clean actual creation and checkout. Every
 * reason to stay instead has a line in `creationOutcomeLines`.
 */
export function isCleanCreationResult(result: ExtensionVcsMutationResult | null): boolean {
  return (
    result?.kind === "ran" &&
    hasCleanProcessAndChange(result) &&
    isRoutineCreationHeadline(result.verdict.headline) &&
    !result.verdict.warnings.length &&
    result.verdict.notes.every(isRoutineActionNote)
  );
}

/**
 * Whether an action that moves the working copy completed, was read back whole and was the only
 * writer. What its verdict says beyond that is for each action to judge.
 */
export function hasCleanProcessAndChange(
  result: Extract<ExtensionVcsMutationResult, { kind: "ran" }>,
): boolean {
  const { process, verdict, change } = result;
  return (
    verdict.outcome === "completed" &&
    Boolean(verdict.selectAfter) &&
    change.kind === "read" &&
    !result.isWorkingCopyStale &&
    process.started &&
    process.exitCode === 0 &&
    !process.signal &&
    !process.wasInterrupted &&
    process.terminalRestored &&
    change.value.operations.some((op) => op.isOwn && !op.isSnapshot) &&
    change.value.operations.every((op) => op.isOwn) &&
    change.value.bookmarks.every((bookmark) => bookmark.followsRevision)
  );
}

/** Recognize what New and Edit always do, which history shows anyway. */
export function isRoutineActionNote(note: string): boolean {
  return (
    note === "Started editing the new revision." ||
    note === "Kept your current logical working copy." ||
    note === "JJ recorded your file changes in the revision you left." ||
    note === "JJ discarded the revision you left, because it was empty and had no description." ||
    /^\d+ existing revisions? rewritten\.$/.test(note)
  );
}

/** Retain creation problems and necessary consequences without narrating completed work. */
export function creationOutcomeLines(
  result: ExtensionVcsMutationResult | null,
  diagnostics: readonly string[] = [],
) {
  if (
    result?.kind !== "ran" ||
    result.verdict.outcome !== "completed" ||
    !result.verdict.selectAfter ||
    result.change.kind !== "read" ||
    !result.process.started ||
    result.process.exitCode !== 0 ||
    result.process.signal ||
    result.process.wasInterrupted
  )
    return mutationOutcomeLines(result, diagnostics);
  const notes = result.verdict.notes.filter((note) => !isRoutineActionNote(note));
  const said = [...notes, ...result.verdict.warnings];
  // A bookmark the provider moved without a word about it would leave the result without a line.
  const unsaid = result.change.value.bookmarks.filter(
    (bookmark) => !bookmark.followsRevision && !said.some((line) => line.includes(bookmark.name)),
  );
  const presentation = {
    ...result,
    verdict: {
      ...result.verdict,
      headline: isRoutineCreationHeadline(result.verdict.headline) ? "" : result.verdict.headline,
      notes: [...notes, ...unsaid.map((bookmark) => `Bookmark ${bookmark.name} changed.`)],
    },
  };
  const lines = mutationOutcomeLines(presentation, diagnostics).filter(
    (line) => line !== "JJ recorded your pending file changes first.",
  );
  // A result that isn't clean stays on screen, so then even the routine words beat an empty one.
  return lines.length || isCleanCreationResult(result)
    ? lines
    : mutationOutcomeLines(result, diagnostics);
}

/** Show the current outcome and actual errors without constructing an operation report. */
export function mutationOutcomeLines(
  result: ExtensionVcsMutationResult | null,
  diagnostics: readonly string[] = [],
  operation?: string | null,
) {
  if (!result) return mutationSafeLines([...new Set(diagnostics.filter(Boolean))]);
  if (result.kind === "not-run")
    return mutationSafeLines([
      ...new Set(
        [
          result.reason === "start-failed" ? MUTATION_START_FAILURE : "The command did not run.",
          ...(result.reason === "start-failed"
            ? [result.text]
            : result.reason === "changed"
              ? [result.detail]
              : [result.reason]),
          ...diagnostics,
        ].filter(Boolean),
      ),
    ]);
  const lines = [
    headlineWithUnsavedEdits(result, operation),
    ...result.verdict.warnings,
    ...result.verdict.notes,
  ];
  if (result.change.kind === "unread") lines.push(result.change.reason);
  else {
    if (result.change.value.operations.some((op) => !op.isOwn))
      lines.push("Another writer recorded changes while this action ran.");
  }
  if (!result.process.terminalRestored) lines.push(MUTATION_CLEANUP_FAILURE);
  if (result.process.wasInterrupted) lines.push(MUTATION_INTERRUPTED);
  if (result.isWorkingCopyStale) lines.push(MUTATION_STALE_NOTICE);
  if (
    result.verdict.outcome === "failed" ||
    result.verdict.outcome === "unexpected" ||
    result.change.kind === "unread" ||
    result.process.exitCode !== 0 ||
    result.process.signal ||
    result.process.wasInterrupted ||
    !result.process.terminalRestored
  )
    lines.push(result.process.text);
  return mutationSafeLines([...new Set([...lines, ...diagnostics].filter(Boolean))]);
}
/** Label the actual Rebase error while keeping known outcomes and distinct native attention readable. */
export function rebaseOutcomePresentation(
  result: ExtensionVcsMutationResult | null,
  diagnostics: readonly string[],
  recoveryError: string | null,
) {
  const error = mutationErrorMessage(result, recoveryError, "Rebase");
  const lines = mutationOutcomeLines(result, diagnostics);
  if (!error) return { lines, errorPrefix: false };
  const safe = mutationSafeLines([error]);
  // Remove only the error's complete block from the ordinary outcome, preserving repetitions inside it.
  const start = lines.findIndex((_, index) =>
    safe.every((line, offset) => lines[index + offset] === line),
  );
  if (start >= 0) lines.splice(start, safe.length);
  return {
    lines: [`Error: ${safe[0]!.replace(/^Error:\s*/, "")}`, ...safe.slice(1), ...lines],
    errorPrefix: true,
  };
}

/** Choose the actual mutation error from structured result facts rather than message wording. */
function mutationErrorMessage(
  result: ExtensionVcsMutationResult | null,
  recoveryError: string | null,
  operation = "Squash",
) {
  if (result?.kind === "not-run" && result.reason === "start-failed") return MUTATION_START_FAILURE;
  if (result?.kind === "ran") {
    if (result.verdict.outcome === "failed" || result.verdict.outcome === "unexpected")
      return result.verdict.headline;
    if (result.change.kind === "unread") return result.change.reason;
    if (!result.process.terminalRestored) return MUTATION_CLEANUP_FAILURE;
    if (result.process.wasInterrupted) return MUTATION_INTERRUPTED;
    if (result.isWorkingCopyStale) return MUTATION_STALE_NOTICE;
    if (!result.process.started || result.process.exitCode !== 0 || result.process.signal)
      return result.process.text || `${operation} did not complete.`;
  }
  return recoveryError;
}

/** Condense an unverified Squash result and retain distinct errors and truthful known outcomes. */
export function squashOutcomePresentation(
  result: ExtensionVcsMutationResult | null,
  diagnostics: readonly string[] = [],
  recoveryError: string | null = null,
  hasSettlementError = false,
) {
  if (
    result?.kind === "ran" &&
    result.verdict.outcome === "unexpected" &&
    result.change.kind === "unread" &&
    result.process.started &&
    result.process.exitCode === 0 &&
    !result.process.signal &&
    result.process.terminalRestored &&
    !result.process.wasInterrupted &&
    !result.isWorkingCopyStale &&
    result.verdict.warnings.length === 0 &&
    result.verdict.notes.length === 0 &&
    !hasSettlementError
  )
    return { lines: ["Error: Couldn’t verify squash."], errorPrefix: true };
  const lines = mutationOutcomeLines(result, [
    ...diagnostics,
    ...(recoveryError ? [recoveryError] : []),
  ]);
  const error = mutationErrorMessage(result, recoveryError);
  const first = error && mutationSafeLines([error]).find((line) => line.trim().length > 0);
  if (!first) return { lines, errorPrefix: false };
  const index = lines.indexOf(first);
  if (index >= 0) lines.splice(index, 1);
  return {
    lines: [first.startsWith("Error:") ? first : `Error: ${first}`, ...lines],
    errorPrefix: true,
  };
}

/** Keep the shared Rebase/custom Details projection outside Squash and Abandon outcomes. */
export function mutationResultLines(
  result: ExtensionVcsMutationResult | null,
  prepared: ExtensionVcsMutationPrepared | null,
  full = false,
) {
  if (prepared?.request.kind === "split") return splitOutcomeLines(result);
  if (!prepared || prepared.request.kind === "squash" || prepared.request.kind === "abandon")
    return mutationOutcomeLines(result, [], prepared?.request.kind);
  if (!result || result.kind === "not-run") return mutationOutcomeLines(result);
  const lines = [result.verdict.headline];
  lines.push(
    ...result.verdict.named.map((named) => `${named.label}: ${identity(named.revision, full)}`),
    ...result.verdict.warnings.map((warning) => `Warning: ${warning}`),
    ...result.verdict.notes,
  );
  if (result.change.kind === "unread")
    lines.push(`The result could not be read back: ${result.change.reason}`);
  else {
    const operation = result.change.value.operations.findLast(
      (operation) => operation.isOwn && !operation.isSnapshot,
    );
    lines.push(...changeLines(result.change.value, full));
    if (
      prepared.preview &&
      mutationEffectKey(prepared.preview) !== mutationEffectKey(result.change.value)
    )
      lines.push("The actual changes differ from the preview. Read the actual result above.");
    if (result.change.value.operations.some((operation) => !operation.isOwn))
      lines.push(
        "Another writer recorded changes while this action ran.",
        "The changes shown may include theirs.",
      );
    if (operation)
      lines.push(
        `Recorded as operation ${operation.operationId}.`,
        `To reverse this operation, run: jj op revert ${operation.operationId}`,
        "That stays clean only while nothing since has rewritten a revision this operation moved. After that it leaves that revision in two versions.",
      );
  }
  if (result.isWorkingCopyStale) lines.push(MUTATION_STALE_NOTICE);
  if (full || result.verdict.outcome === "failed" || result.verdict.outcome === "unexpected")
    lines.push("Provider output:", result.process.text || "(no output)");
  return mutationSafeLines(lines);
}
