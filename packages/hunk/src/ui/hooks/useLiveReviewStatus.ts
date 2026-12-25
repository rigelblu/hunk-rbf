/**
 * Says at the right of the status row whether a review opened from history is being kept current.
 *
 * The review is live from its first frame. A load that brought something new shows its time. A change
 * that has to wait for a note, a prompt, a dialog or a menu says so. A check or a reload that fails
 * shows the provider's own reason until the screen is known to be current again. The refresh controller owns the checks and calls in
 * here; this hook owns only what the row says.
 */
import { useEffect, useMemo, useRef } from "react";
import type { AppBootstrap } from "../../core/bootstrap";
import { sanitizeTerminalLine } from "../../lib/terminalText";
import type { StatusLineStore } from "../statusLine/store";
import type { StatusSpan } from "../statusLine/types";
import type { WatchedInputObserver } from "./useWatchedInput";

const LIVE_STATUS_ITEM = "hunk.review.live";

type LiveReviewState =
  | { phase: "live" }
  | { phase: "waiting" }
  | { phase: "failed"; message: string };

/** What the refresh controller reports; a review that replaced the last one speaks for itself. */
export interface LiveReviewStatus extends WatchedInputObserver {
  /** A newer version exists, and something the user is doing holds it back. */
  waiting(): void;
}

/** The parts of a loaded review that show on screen. */
type LiveReviewContent = Pick<AppBootstrap, "changeset" | "review">;

/** Compare two loads by what they show, because every load makes new objects. */
function showsSameReview(previous: LiveReviewContent, next: LiveReviewContent) {
  const [before, after] = [previous.changeset, next.changeset];
  return (
    before.title === after.title &&
    before.files.length === after.files.length &&
    before.files.every((file, index) => {
      const other = after.files[index]!;
      return file.path === other.path && file.patch === other.patch;
    }) &&
    JSON.stringify(previous.review) === JSON.stringify(next.review)
  );
}

/** Take the part of an error that fits a status row: its first line, without the last period. */
function statusReason(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return sanitizeTerminalLine(message.split("\n", 1)[0]!).trim().replace(/\.$/, "");
}

/** Word one live state; the time is the local one, as the user's own clock shows it. */
export function liveReviewSpans(state: LiveReviewState, updatedAt?: Date): StatusSpan[] {
  if (state.phase === "failed")
    return [
      { text: "○", tone: "removed" },
      { text: ` live · can't update: ${state.message}`, tone: "muted" },
    ];
  const detail =
    state.phase === "waiting"
      ? " · update waiting"
      : updatedAt
        ? ` · updated ${updatedAt.toTimeString().slice(0, 8)}`
        : "";
  return [
    { text: "●", tone: "accent" },
    { text: ` live${detail}`, tone: "muted" },
  ];
}

/** Own the status item for one review; returns nothing for a review that isn't live. */
export function useLiveReviewStatus({
  enabled,
  content,
  store,
  now = () => new Date(),
}: {
  enabled: boolean;
  content: LiveReviewContent;
  store: Pick<StatusLineStore, "setItem" | "clearItem">;
  now?: () => Date;
}): LiveReviewStatus | undefined {
  const nowRef = useRef(now);
  nowRef.current = now;
  const shownRef = useRef(content);
  const live = useMemo(() => {
    if (!enabled) return undefined;
    let state: LiveReviewState = { phase: "live" };
    let updatedAt: Date | undefined;
    const show = (next: LiveReviewState) => {
      state = next;
      store.setItem({
        id: LIVE_STATUS_ITEM,
        alignment: "right",
        // What an extension shows can wait; whether this diff is current can't.
        priority: Number.MAX_SAFE_INTEGER,
        spans: liveReviewSpans(state, updatedAt),
      });
    };
    return {
      /** Say what a load that just reached the screen means. Whoever asked for it doesn't matter. */
      loaded(changed: boolean) {
        if (changed) updatedAt = nowRef.current();
        show({ phase: "live" });
      },
      status: {
        waiting: () => show({ phase: "waiting" }),
        unchanged() {
          if (state.phase !== "live") show({ phase: "live" });
        },
        failed: (error) => show({ phase: "failed", message: statusReason(error) }),
      } satisfies LiveReviewStatus,
    };
  }, [enabled, store]);

  useEffect(() => {
    live?.loaded(!showsSameReview(shownRef.current, content));
    shownRef.current = content;
  }, [content.changeset, live]);
  useEffect(() => (live ? () => store.clearItem(LIVE_STATUS_ITEM) : undefined), [live, store]);
  return live?.status;
}
