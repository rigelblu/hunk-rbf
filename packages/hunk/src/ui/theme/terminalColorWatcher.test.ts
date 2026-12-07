import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { TerminalColors } from "../../core/theme/terminalColors";
import {
  createTerminalProbeGate,
  sameTerminalColors,
  watchTerminalColors,
} from "./terminalColorWatcher";

const DARK_REPORT = {
  palette: ["#000000", "#f7768e", "#9ece6a"],
  defaultForeground: "#c0caf5",
  defaultBackground: "#1a1b26",
};
const LIGHT_REPORT = {
  palette: ["#000000", "#d20f39", "#40a02b"],
  defaultForeground: "#4c4f69",
  defaultBackground: "#eff1f5",
};

/** Build a fake renderer whose palette probe answers with whatever report is current. */
function createTestPaletteRenderer(report: { current: typeof DARK_REPORT }) {
  const handlers: ((sequence: string) => boolean)[] = [];
  const renderer = {
    probes: 0,
    cacheClears: 0,
    clearPaletteCache() {
      renderer.cacheClears += 1;
    },
    async getPalette() {
      renderer.probes += 1;
      return report.current as never;
    },
    prependInputHandler(handler: (sequence: string) => boolean) {
      handlers.unshift(handler);
    },
    removeInputHandler(handler: (sequence: string) => boolean) {
      handlers.splice(handlers.indexOf(handler), 1);
    },
    feed(sequence: string) {
      return handlers.some((handler) => handler(sequence));
    },
    handlers,
  };
  return renderer;
}

describe("terminal color watcher", () => {
  test("re-probes after a color-scheme notification and reports only changed colors", async () => {
    const report = { current: DARK_REPORT };
    const renderer = createTestPaletteRenderer(report);
    const signals = new EventEmitter();
    let current: TerminalColors | undefined;
    const changes: TerminalColors[] = [];
    const signalOnly: boolean[] = [];
    const dispose = watchTerminalColors({
      renderer,
      current: () => current,
      onChange: (colors, trigger) => {
        current = colors;
        changes.push(colors);
        signalOnly.push(trigger.signalOnly);
      },
      signals,
    });

    // The notification stays unhandled so OpenTUI can still track light/dark from it.
    expect(renderer.feed("\x1b[?997;1n")).toBe(false);
    expect(renderer.feed("\x1b[?997;1n")).toBe(false);
    await Bun.sleep(150);
    expect(renderer.probes).toBe(1);
    expect(renderer.cacheClears).toBe(1);
    expect(changes).toEqual([
      { foreground: "#c0caf5", background: "#1a1b26", palette: ["#000000", "#f7768e", "#9ece6a"] },
    ]);

    // A resize with unchanged colors probes but reports nothing.
    signals.emit("SIGWINCH");
    await Bun.sleep(150);
    expect(renderer.probes).toBe(2);
    expect(changes).toHaveLength(1);

    // tmux-style: new OSC colors land in the pane, then SIGWINCH arrives.
    report.current = LIGHT_REPORT;
    signals.emit("SIGWINCH");
    await Bun.sleep(150);
    expect(changes.at(-1)).toMatchObject({ background: "#eff1f5", foreground: "#4c4f69" });
    expect(signalOnly).toEqual([false, true]);

    report.current = DARK_REPORT;
    signals.emit("SIGWINCH");
    expect(renderer.feed("\x1b[?997;1n")).toBe(false);
    await Bun.sleep(150);
    expect(signalOnly).toEqual([false, true, false]);

    report.current = LIGHT_REPORT;
    expect(renderer.feed("\x1b[?997;2n")).toBe(false);
    signals.emit("SIGWINCH");
    await Bun.sleep(150);
    expect(signalOnly).toEqual([false, true, false, false]);

    dispose();
    expect(renderer.handlers).toHaveLength(0);
    expect(signals.listenerCount("SIGWINCH")).toBe(0);
  });

  test("probes once at mount when startup never learned the terminal colors", async () => {
    const renderer = createTestPaletteRenderer({ current: DARK_REPORT });
    const changes: TerminalColors[] = [];
    const triggers: Array<{ signalOnly: boolean }> = [];
    const dispose = watchTerminalColors({
      renderer,
      current: () => undefined,
      onChange: (colors, trigger) => {
        changes.push(colors);
        triggers.push(trigger);
      },
      signals: new EventEmitter(),
    });
    await Bun.sleep(150);
    dispose();

    expect(renderer.probes).toBe(1);
    expect(changes).toHaveLength(1);
    expect(triggers).toEqual([{ signalOnly: false }]);
  });

  test("sends no probe while the terminal is lent, and lending waits for one in flight", async () => {
    const report = { current: DARK_REPORT };
    const renderer = createTestPaletteRenderer(report);
    let answer!: () => void;
    const getPalette = renderer.getPalette;
    renderer.getPalette = async () => {
      const result = await getPalette();
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return result;
    };
    const signals = new EventEmitter();
    const gate = createTerminalProbeGate();
    const dispose = watchTerminalColors({
      renderer,
      current: () => DARK_REPORT as unknown as TerminalColors,
      onChange: () => {},
      signals,
      gate,
    });

    signals.emit("SIGWINCH");
    await Bun.sleep(150);
    expect(renderer.probes).toBe(1);
    let lent = false;
    const lending = gate.lend().then(() => {
      lent = true;
    });
    await Bun.sleep(20);
    // The terminal's reply is still owed to Hunk, so the borrowing command must not start yet.
    expect(lent).toBe(false);
    answer();
    await lending;
    expect(gate.isLent()).toBe(true);

    signals.emit("SIGWINCH");
    expect(renderer.feed("\x1b[?997;2n")).toBe(false);
    await Bun.sleep(150);
    expect(renderer.probes).toBe(1);

    gate.reclaim();
    signals.emit("SIGWINCH");
    await Bun.sleep(150);
    expect(renderer.probes).toBe(2);
    answer();
    dispose();
  });

  test("lending waits out OpenTUI's theme query after a notice, beside a probe in flight", async () => {
    const report = { current: DARK_REPORT };
    const renderer = createTestPaletteRenderer(report);
    let answer!: () => void;
    const getPalette = renderer.getPalette;
    renderer.getPalette = async () => {
      const result = await getPalette();
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return result;
    };
    const signals = new EventEmitter();
    const gate = createTerminalProbeGate();
    const dispose = watchTerminalColors({
      renderer,
      current: () => DARK_REPORT as unknown as TerminalColors,
      onChange: () => {},
      signals,
      gate,
    });

    // A notice alone: OpenTUI's own query is owed replies for its 250 ms window.
    expect(renderer.feed("\x1b[?997;2n")).toBe(false);
    let lent = false;
    const first = gate.lend().then(() => {
      lent = true;
    });
    await Bun.sleep(150);
    expect(lent).toBe(false);
    await first;
    expect(renderer.probes).toBe(0);
    gate.reclaim();

    // A notice during a palette probe must not cut the wait for that probe short.
    signals.emit("SIGWINCH");
    await Bun.sleep(150);
    expect(renderer.probes).toBe(1);
    expect(renderer.feed("\x1b[?997;1n")).toBe(false);
    lent = false;
    const second = gate.lend().then(() => {
      lent = true;
    });
    await Bun.sleep(400);
    expect(lent).toBe(false);
    answer();
    await second;
    expect(lent).toBe(true);
    dispose();
  });

  test("ignores unrelated input and compares reports by value", () => {
    const renderer = createTestPaletteRenderer({ current: DARK_REPORT });
    const dispose = watchTerminalColors({
      renderer,
      current: () => undefined,
      onChange: () => undefined,
      signals: new EventEmitter(),
    });
    expect(renderer.feed("\x1b[A")).toBe(false);
    dispose();

    const colors = { foreground: "#ffffff", background: "#000000", palette: ["#111111"] };
    expect(sameTerminalColors(colors, { ...colors, palette: ["#111111"] })).toBe(true);
    expect(sameTerminalColors(colors, { ...colors, palette: ["#222222"] })).toBe(false);
    expect(sameTerminalColors(undefined, colors)).toBe(false);
  });
});
