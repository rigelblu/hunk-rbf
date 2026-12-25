/**
 * Mark which characters of the Undo, Redo and Abandon questions and of Abandon's caption are drawn
 * apart: the question's verb, and each change id's unique letters and remainder. Roles follow the
 * text through wrapping and truncation, so styling never changes what either one says.
 */
import type { ExtensionVcsMutationProjection } from "../../extension-api/types";
import { sanitizedTextPositions } from "../../lib/terminalText";

export type QuestionRole = "verb" | "idUnique" | "idRest";
/** One role, or none, for each code unit of a drawn line. */
export type QuestionRoles = ReadonlyArray<QuestionRole | undefined>;

/**
 * Give each position of `headline` its role. The verb is the first word among the `survivors` of
 * sanitizing. A provider sends `changeIds`, so entries that are not finite, are empty, start before
 * the previous one ends or fall outside the headline are skipped, and the rest are cut to fit.
 */
function headlineRoles(
  headline: string,
  changeIds: NonNullable<ExtensionVcsMutationProjection["changeIds"]>,
  survivors: readonly number[],
) {
  const roles = Array.from<QuestionRole | undefined>({ length: headline.length });
  let end = 0;
  for (const at of survivors) {
    if (!/\s/.test(headline[at]!)) {
      roles[at] = "verb";
      end = at + 1;
    } else if (end > 0) break;
  }
  for (const id of changeIds) {
    if (![id.start, id.length, id.uniqueLength].every(Number.isFinite)) continue;
    const start = Math.trunc(id.start);
    const length = Math.trunc(id.length);
    if (start < end || start >= headline.length || length <= 0) continue;
    end = Math.min(headline.length, start + length);
    const unique = Math.min(end, start + Math.max(0, Math.trunc(id.uniqueLength)));
    roles.fill("idUnique", start, unique);
    roles.fill("idRest", unique, end);
  }
  return roles;
}

/**
 * Give each wrapped line of `headline` its roles. Sanitizing and wrapping only drop characters and
 * rearrange blanks, so each drawn character takes the role of the next surviving one that matches.
 */
export function questionLineRoles(
  { headline, changeIds = [] }: Pick<ExtensionVcsMutationProjection, "headline" | "changeIds">,
  lines: readonly string[],
): QuestionRoles[] {
  const survivors = sanitizedTextPositions(headline);
  const roles = headlineRoles(headline, changeIds, survivors);
  const kept = survivors.filter((at) => !/\s/.test(headline[at]!));
  let next = 0;
  return lines.map((line) =>
    Array.from({ length: line.length }, (_, i) => {
      if (/\s/.test(line[i]!)) return undefined;
      while (next < kept.length && headline[kept[next]!] !== line[i]) next++;
      return roles[kept[next++] ?? -1];
    }),
  );
}

/** Give the change id that starts at `start` of a caption its two roles, or none without a count. */
export function changeIdCaptionRoles(
  start: number,
  length: number,
  uniqueLength?: number,
): QuestionRoles {
  if (!uniqueLength) return [];
  return Array.from({ length: start + length }, (_, at) =>
    at < start ? undefined : at < start + uniqueLength ? "idUnique" : "idRest",
  );
}

/**
 * Split the drawn form of `line` into runs of one role. A truncated line keeps the roles of what
 * survives, and its truncation mark takes none.
 */
export function questionRuns(drawn: string, line: string, roles: QuestionRoles = []) {
  const runs: Array<{ text: string; role?: QuestionRole }> = [];
  // A shortened line ends in the mark, even where the original had the same character there.
  const styled = drawn === line ? drawn.length : drawn.length - 1;
  for (let i = 0; i < drawn.length; i++) {
    const role = i < styled ? roles[i] : undefined;
    const last = runs.at(-1);
    if (last && last.role === role) last.text += drawn[i];
    else runs.push({ text: drawn[i]!, role });
  }
  return runs;
}
