import type { KeyEvent } from "@opentui/core";

/** Presses of one key closer together than this read as the terminal repeating a held key. */
export const HELD_KEY_GAP_MS = 150;

/**
 * Return a detector that says whether a key press is the terminal repeating a held key.
 *
 * Terminals send a held letter as plain presses, the same bytes as a tap, usually under 100 ms
 * apart. Pass every press, handled or not, so each one moves the gap on and a hold stays held
 * however long it lasts. Unless the terminal marks repeats, the first one reads as a new press,
 * because the system waits longer before it.
 */
export function createHeldKeyDetector(now: () => number = () => performance.now()) {
  let last: { identity: string; at: number } | null = null;
  return (key: KeyEvent): boolean => {
    const identity = [
      key.name,
      key.sequence,
      key.ctrl,
      key.meta,
      key.shift,
      key.option,
      key.super,
      key.hyper,
    ].join(":");
    const at = now();
    const held =
      key.repeated === true ||
      key.eventType === "repeat" ||
      (last !== null && last.identity === identity && at - last.at < HELD_KEY_GAP_MS);
    last = { identity, at };
    return held;
  };
}
