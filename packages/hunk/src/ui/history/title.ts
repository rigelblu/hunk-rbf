import type { HistoryCommit } from "../../core/history/types";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import { fitText } from "../lib/text";

/** The subject a provider gives a revision that has no description. */
export const HISTORY_NO_DESCRIPTION = "(no description set)";
type StateCommit = Pick<HistoryCommit, "isEmpty" | "isDivergent" | "hasConflict">;
export type TitleCommit = StateCommit & Pick<HistoryCommit, "subject">;
export type HistoryTitleRole = "empty" | "divergent" | "conflict" | "undescribed" | "text";
export interface HistoryTitleSpan {
  text: string;
  role: HistoryTitleRole;
}

/** Plan generated ASCII state markers without modifying the semantic subject or editor value. */
export function planHistoryTitlePrefix(commit: StateCommit) {
  const markers: HistoryTitleSpan[] = [];
  if (commit.isEmpty === true) markers.push({ text: "(empty)", role: "empty" });
  if (commit.isDivergent === true) markers.push({ text: "(divergent)", role: "divergent" });
  if (commit.hasConflict === true) markers.push({ text: "(conflict)", role: "conflict" });
  const spans = markers.flatMap((marker, index) =>
    index ? [{ text: " ", role: "text" as const }, marker] : [marker],
  );
  const text = spans.map((span) => span.text).join("");
  return {
    markers,
    spans,
    text,
    width: text.length,
    minimumTitleWidth: text.length ? text.length + 1 + 12 : 12,
  };
}

/** Split a fitted title into marker, undescribed and text spans without changing its text or width. */
export function splitHistoryTitle(commit: TitleCommit, title: string): HistoryTitleSpan[] {
  const spans: HistoryTitleSpan[] = [];
  let offset = 0;
  for (const marker of planHistoryTitlePrefix(commit).markers) {
    const length = Math.min(marker.text.length, title.length - offset);
    spans.push({ text: title.slice(offset, offset + length), role: marker.role });
    offset += length;
    if (title[offset] === " ") {
      spans.push({ text: " ", role: "text" });
      offset += 1;
    }
  }
  if (commit.subject === HISTORY_NO_DESCRIPTION && offset < title.length) {
    const length = Math.min(HISTORY_NO_DESCRIPTION.length, title.length - offset);
    spans.push({ text: title.slice(offset, offset + length), role: "undescribed" });
    offset += length;
  }
  if (offset < title.length) spans.push({ text: title.slice(offset), role: "text" });
  return spans;
}

/**
 * Fit titles while retaining each complete leading marker whenever its cells fit. A marker that
 * found no cell at all leaves the overflow marker behind, at the cost of a closing parenthesis.
 */
export function formatHistoryTitle(commit: TitleCommit, width?: number, overflowMarker = ".") {
  const subject = sanitizeTerminalLine(commit.subject).replaceAll("\t", " ");
  const prefix = planHistoryTitlePrefix(commit);
  const title = prefix.width ? `${prefix.text} ${subject}` : subject;
  if (width === undefined) return title;
  if (!prefix.markers.length || width < prefix.markers[0]!.text.length) {
    return fitText(title, width, overflowMarker);
  }
  let fitted = "";
  let remaining = width;
  for (const [index, marker] of prefix.markers.entries()) {
    const gap = fitted ? 1 : 0;
    if (remaining <= gap)
      return `${remaining ? fitted : fitted.slice(0, -overflowMarker.length)}${overflowMarker}`;
    if (remaining < gap + marker.text.length) {
      const rest = [...prefix.markers.slice(index).map((entry) => entry.text), subject].join(" ");
      return `${fitted}${gap ? " " : ""}${fitText(rest, remaining - gap, overflowMarker)}`;
    }
    fitted += `${gap ? " " : ""}${marker.text}`;
    remaining -= gap + marker.text.length;
  }
  return remaining <= 1 ? fitted : `${fitted} ${fitText(subject, remaining - 1, overflowMarker)}`;
}
