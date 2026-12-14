import { describe, expect, test } from "bun:test";
import type { KeyEvent } from "@opentui/core";
import { createHeldKeyDetector, HELD_KEY_GAP_MS } from "./heldKey";

/** Build one minimal OpenTUI key event for held-key tests. */
function testKey(name: string, options: Partial<KeyEvent> = {}): KeyEvent {
  return {
    name,
    sequence: name,
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    eventType: "press",
    repeated: false,
    ...options,
  } as KeyEvent;
}

/** Feed presses at the given milliseconds and return which ones read as held. */
function heldAtTest(presses: readonly [number, KeyEvent][]) {
  let now = 0;
  const isHeld = createHeldKeyDetector(() => now);
  return presses.map(([at, key]) => {
    now = at;
    return isHeld(key);
  });
}

describe("held key detector", () => {
  test("reads a second press of the same key as held only inside the gap", () => {
    const u = testKey("u");
    expect(
      heldAtTest([
        [0, u],
        [HELD_KEY_GAP_MS - 1, u],
      ]),
    ).toEqual([false, true]);
    expect(
      heldAtTest([
        [0, u],
        [HELD_KEY_GAP_MS, u],
      ]),
    ).toEqual([false, false]);
  });

  test("keeps a long hold held, because every press moves the gap on", () => {
    const u = testKey("u");
    const hold = Array.from({ length: 80 }, (_, index) => [index * 30, u] as [number, KeyEvent]);
    expect(heldAtTest(hold)).toEqual([false, ...Array(79).fill(true)]);
  });

  test("reads taps a person makes as separate presses", () => {
    const u = testKey("u");
    expect(
      heldAtTest([
        [0, u],
        [200, u],
        [400, u],
        [600, u],
      ]),
    ).toEqual([false, false, false, false]);
  });

  test("starts over when another key or chord comes between", () => {
    const u = testKey("u");
    expect(
      heldAtTest([
        [0, u],
        [40, testKey("down")],
        [80, u],
      ]),
    ).toEqual([false, false, false]);
    expect(
      heldAtTest([
        [0, u],
        [40, testKey("u", { ctrl: true, sequence: "\u0015" })],
      ]),
    ).toEqual([false, false]);
    expect(
      heldAtTest([
        [0, u],
        [40, testKey("u", { shift: true, sequence: "U" })],
      ]),
    ).toEqual([false, false]);
  });

  test("trusts a terminal that marks the press as a repeat", () => {
    expect(
      heldAtTest([
        [0, testKey("u")],
        [900, testKey("u", { repeated: true })],
      ]),
    ).toEqual([false, true]);
    expect(
      heldAtTest([
        [0, testKey("u")],
        [900, testKey("u", { eventType: "repeat" })],
      ]),
    ).toEqual([false, true]);
  });
});
