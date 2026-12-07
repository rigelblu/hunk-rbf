import type { CliRenderer } from "@opentui/core";
import { ANSI_PALETTE_SIZE, type TerminalColors } from "../../core/theme/terminalColors";

/** Color-scheme change notification a terminal sends after `CSI ? 2031 h` (dark or light). */
const COLOR_SCHEME_NOTIFICATION_PATTERN = /^\x1b\[\?997;[12]n$/;

// Multiplexers write fresh OSC colors and then signal, and terminals can report a scheme change
// before their reloaded palette settles, so collapse bursts into one probe.
const REFRESH_DEBOUNCE_MS = 100;

type PaletteSource = Pick<
  CliRenderer,
  "clearPaletteCache" | "getPalette" | "prependInputHandler" | "removeInputHandler"
>;

interface SignalSource {
  on(event: "SIGWINCH", listener: () => void): unknown;
  removeListener(event: "SIGWINCH", listener: () => void): unknown;
}

/** Convert OpenTUI's palette report into Hunk's terminal colors, or undefined when it is empty. */
export function terminalColorsFromPalette(report: {
  palette: (string | null)[];
  defaultForeground: string | null;
  defaultBackground: string | null;
}): TerminalColors | undefined {
  const colors: TerminalColors = {
    foreground: report.defaultForeground ?? undefined,
    background: report.defaultBackground ?? undefined,
    palette: report.palette.slice(0, ANSI_PALETTE_SIZE).map((color) => color ?? undefined),
  };
  const answered =
    colors.foreground !== undefined ||
    colors.background !== undefined ||
    colors.palette.some((color) => color !== undefined);
  return answered ? colors : undefined;
}

/** Return whether two terminal color reports describe the same colors. */
export function sameTerminalColors(left: TerminalColors | undefined, right: TerminalColors) {
  return (
    left !== undefined &&
    left.foreground === right.foreground &&
    left.background === right.background &&
    Array.from({ length: ANSI_PALETTE_SIZE }).every(
      (_, index) => left.palette[index] === right.palette[index],
    )
  );
}

/**
 * Longest wait for an in-flight probe before the terminal is lent anyway. A terminal that never
 * answers would otherwise stall every handoff for OpenTUI's full 5 s palette timeout, and a reply
 * slower than this is rare.
 */
const LEND_PROBE_WAIT_MS = 2_000;

/** How long OpenTUI waits for its own theme colour query (`RendererThemeMode.QUERY_TIMEOUT_MS`). */
const OPENTUI_THEME_QUERY_WINDOW_MS = 250;

/** Lending state shared by the colour watcher and the command that borrows the terminal. */
export interface TerminalProbeGate {
  /** Whether a handed-over command owns the terminal, so no probe may go out. */
  isLent(): boolean;
  /** Record a query whose replies are still on their way. */
  track(probe: Promise<unknown>): void;
  /** Stop new probes, then wait for an in-flight probe's replies before the terminal is lent. */
  lend(): Promise<void>;
  /** Let probes go out again once the command has handed the terminal back. */
  reclaim(): void;
}

/**
 * Create the gate a handed-over command and the colour watcher share. A reply to a probe sent
 * just before the handoff would otherwise reach the borrowing command's input as typed bytes.
 */
export function createTerminalProbeGate(): TerminalProbeGate {
  let lent = false;
  const probes = new Set<Promise<unknown>>();
  return {
    isLent: () => lent,
    track(next) {
      probes.add(next);
      const forget = () => probes.delete(next);
      void next.then(forget, forget);
    },
    async lend() {
      lent = true;
      if (!probes.size) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(probes),
        new Promise((resolve) => {
          timer = setTimeout(resolve, LEND_PROBE_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
    },
    reclaim() {
      lent = false;
    },
  };
}

/**
 * Re-probe the terminal's colors whenever something says they may have changed, and report
 * reports that differ from the last one.
 *
 * Two triggers cover how theme switches reach a running Hunk: terminals and multiplexers such as
 * herdr send a mode 2031 color-scheme notification to panes, and tmux has no such notification so
 * theme tooling rewrites each pane's OSC colors and then sends the pane SIGWINCH. SIGWINCH also
 * fires on ordinary resizes; those probes simply find unchanged colors.
 *
 * Startup only probes when the configured theme follows the terminal. When it did not, probe once
 * right away so selecting the `terminal` theme later shows the real palette, not the fallback.
 */
export function watchTerminalColors({
  renderer,
  current,
  onChange,
  signals = process,
  gate,
}: {
  renderer: PaletteSource;
  current: () => TerminalColors | undefined;
  /** `signalOnly`: only SIGWINCH asked for this probe, so OpenTUI never re-read light/dark. */
  onChange: (colors: TerminalColors, trigger: { signalOnly: boolean }) => void;
  signals?: SignalSource;
  /** Withholds probes while a handed-over command owns the terminal. */
  gate?: TerminalProbeGate;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let signalOnly = false;

  const refresh = async () => {
    timer = undefined;
    const trigger = { signalOnly };
    // The borrowing command would read the terminal's reply as typed input.
    if (gate?.isLent()) return;
    try {
      // OpenTUI caches the palette and only invalidates it when light/dark flips, which misses
      // a switch between two dark themes.
      renderer.clearPaletteCache();
      const probe = renderer.getPalette({ size: ANSI_PALETTE_SIZE });
      gate?.track(probe);
      const colors = terminalColorsFromPalette(await probe);
      if (!disposed && colors && !sameTerminalColors(current(), colors)) {
        onChange(colors, trigger);
      }
    } catch {
      // A suspended renderer (for example while an editor owns the terminal) cannot probe; the
      // next notification or resize after it resumes will.
    }
  };

  const schedule = (fromSignal: boolean) => {
    if (disposed) return;
    signalOnly = fromSignal && (timer === undefined || signalOnly);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void refresh(), REFRESH_DEBOUNCE_MS);
  };

  const onSequence = (sequence: string) => {
    if (COLOR_SCHEME_NOTIFICATION_PATTERN.test(sequence)) {
      // OpenTUI answers the notice with its own colour query, whose replies are also on their way.
      gate?.track(new Promise((resolve) => setTimeout(resolve, OPENTUI_THEME_QUERY_WINDOW_MS)));
      schedule(false);
    }
    // Leave the notification for OpenTUI, which tracks light/dark from it too.
    return false;
  };

  const onSignal = () => schedule(true);

  renderer.prependInputHandler(onSequence);
  signals.on("SIGWINCH", onSignal);
  if (current() === undefined) {
    schedule(false);
  }

  return () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    renderer.removeInputHandler(onSequence);
    signals.removeListener("SIGWINCH", onSignal);
  };
}
