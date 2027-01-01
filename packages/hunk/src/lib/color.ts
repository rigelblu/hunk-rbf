/** One parsed RGB triplet from a #rrggbb hex color. */
interface RgbColor {
  r: number;
  g: number;
  b: number;
}

interface RgbaColor extends RgbColor {
  a: number;
}

const HEX_COLOR_PATTERN = /^#?[0-9a-f]{6}$/i;
const STRICT_HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;
const HEX_COLOR_WITH_ALPHA_PATTERN = /^#[0-9a-f]{8}$/i;
const MAX_MINIMUM_CONTRAST_CACHE_ENTRIES = 2_048;
const minimumContrastCache = new Map<string, string | null>();

/** Keep foreground-pair memoization bounded for long-lived review sessions. */
function cacheMinimumContrast(key: string, value: string | null) {
  minimumContrastCache.set(key, value);
  while (minimumContrastCache.size > MAX_MINIMUM_CONTRAST_CACHE_ENTRIES) {
    const oldest = minimumContrastCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    minimumContrastCache.delete(oldest);
  }
}

/** Parse a #rrggbb color into RGB components. Falls back to black for invalid input. */
function hexToRgb(hex: string): RgbColor {
  const normalized = HEX_COLOR_PATTERN.test(hex) ? hex.replace(/^#/, "") : "000000";
  const value = parseInt(normalized, 16);
  return {
    r: (value >> 16) & 0xff,
    g: (value >> 8) & 0xff,
    b: value & 0xff,
  };
}

/** Parse one alpha-last #rrggbbaa color without silently coercing invalid input. */
function hexToRgba(hex: string): RgbaColor | undefined {
  if (!HEX_COLOR_WITH_ALPHA_PATTERN.test(hex)) {
    return undefined;
  }

  const normalized = hex.replace(/^#/, "");
  return {
    r: Number.parseInt(normalized.slice(0, 2), 16),
    g: Number.parseInt(normalized.slice(2, 4), 16),
    b: Number.parseInt(normalized.slice(4, 6), 16),
    a: Number.parseInt(normalized.slice(6, 8), 16),
  };
}

/** Composite one alpha-last overlay over an opaque background using sRGB channel math. */
export function compositeHexOverlay(overlay: string, background: string) {
  const foreground = hexToRgba(overlay);
  if (!foreground || !STRICT_HEX_COLOR_PATTERN.test(background)) {
    return undefined;
  }

  const backdrop = hexToRgb(background);
  const alpha = foreground.a / 255;
  const composite = (front: number, back: number) => Math.round(front * alpha + back * (1 - alpha));

  return `#${(
    (composite(foreground.r, backdrop.r) << 16) |
    (composite(foreground.g, backdrop.g) << 8) |
    composite(foreground.b, backdrop.b)
  )
    .toString(16)
    .padStart(6, "0")}`;
}

/** Blend one foreground color toward a background color at a fixed ratio. */
export function blendHex(fg: string, bg: string, ratio: number) {
  const foreground = hexToRgb(fg);
  const background = hexToRgb(bg);
  const mix = (front: number, back: number) =>
    Math.max(0, Math.min(255, Math.round(back + (front - back) * ratio)));

  return `#${(
    (mix(foreground.r, background.r) << 16) |
    (mix(foreground.g, background.g) << 8) |
    mix(foreground.b, background.b)
  )
    .toString(16)
    .padStart(6, "0")}`;
}

/** Convert one sRGB channel into linear-light space for WCAG contrast math. */
function linearizedChannel(channel: number) {
  const value = channel / 255;
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** Return the WCAG relative luminance for a #rrggbb color. */
export function relativeLuminance(hex: string) {
  const color = hexToRgb(hex);
  return (
    0.2126 * linearizedChannel(color.r) +
    0.7152 * linearizedChannel(color.g) +
    0.0722 * linearizedChannel(color.b)
  );
}

/** Return the WCAG contrast ratio between two #rrggbb colors. */
export function contrastRatio(foreground: string, background: string) {
  const foregroundLuminance = relativeLuminance(foreground);
  const backgroundLuminance = relativeLuminance(background);
  const lighter = Math.max(foregroundLuminance, backgroundLuminance);
  const darker = Math.min(foregroundLuminance, backgroundLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Minimally blend a foreground toward black or white until it reaches a WCAG contrast target.
 *
 * Passing colors stay byte-for-byte unchanged. Failing pairs use deterministic one-percent sRGB
 * steps. A null cache entry records that the caller's original spelling already passes.
 */
export function ensureMinimumContrast(foreground: string, background: string, minimum = 4.5) {
  if (
    !HEX_COLOR_PATTERN.test(foreground) ||
    !HEX_COLOR_PATTERN.test(background) ||
    !Number.isFinite(minimum) ||
    minimum <= 1
  ) {
    return foreground;
  }

  const cacheKey = `${foreground.toLowerCase()}:${background.toLowerCase()}:${minimum}`;
  const cached = minimumContrastCache.get(cacheKey);
  if (cached !== undefined || minimumContrastCache.has(cacheKey)) {
    return cached ?? foreground;
  }

  const initialRatio = contrastRatio(foreground, background);
  if (initialRatio >= minimum) {
    cacheMinimumContrast(cacheKey, null);
    return foreground;
  }

  let strongest = foreground;
  let strongestRatio = initialRatio;

  for (let step = 1; step <= 100; step += 1) {
    const amount = step / 100;
    const towardBlack = blendHex("#000000", foreground, amount);
    const towardWhite = blendHex("#ffffff", foreground, amount);
    const blackRatio = contrastRatio(towardBlack, background);
    const whiteRatio = contrastRatio(towardWhite, background);

    if (blackRatio >= minimum || whiteRatio >= minimum) {
      const adjusted =
        blackRatio >= minimum && blackRatio >= whiteRatio ? towardBlack : towardWhite;
      cacheMinimumContrast(cacheKey, adjusted);
      return adjusted;
    }

    if (blackRatio > strongestRatio) {
      strongest = towardBlack;
      strongestRatio = blackRatio;
    }
    if (whiteRatio > strongestRatio) {
      strongest = towardWhite;
      strongestRatio = whiteRatio;
    }
  }

  cacheMinimumContrast(cacheKey, strongest);
  return strongest;
}

/** Measure how visually separated two #rrggbb colors are using channel deltas. */
export function hexColorDistance(left: string, right: string) {
  const a = hexToRgb(left);
  const b = hexToRgb(right);
  return Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b);
}

/** One color in OKLCH: perceived lightness 0–1, color strength, and hue in degrees. */
export interface OklchColor {
  lightness: number;
  chroma: number;
  hue: number;
}

/** Read a #rrggbb color in OKLCH, where equal steps look equal. */
export function toOklch(hex: string): OklchColor {
  const color = hexToRgb(hex);
  const red = linearizedChannel(color.r);
  const green = linearizedChannel(color.g);
  const blue = linearizedChannel(color.b);
  const l = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
  const m = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
  const s = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const b = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return {
    lightness: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    chroma: Math.hypot(a, b),
    hue: ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360,
  };
}

/** Return an OKLCH color's linear sRGB channels. A channel outside 0–1 can't be shown. */
function oklchToLinearRgb({ lightness, chroma, hue }: OklchColor) {
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

/** Write an OKLCH color as #rrggbb, giving up only as much color strength as the screen needs. */
function fromOklch(color: OklchColor) {
  const encode = (channel: number) =>
    channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055;
  /** Give the 8-bit channels at a share of the color's strength. */
  const at = (percent: number) =>
    oklchToLinearRgb({ ...color, chroma: (color.chroma * percent) / 100 }).map(
      (channel) => encode(channel) * 255,
    );
  let channels = at(100);
  // Half a step is what rounding does anyway; more would turn the hue.
  const fits = () => channels.every((channel) => channel >= -0.5 && channel <= 255.5);
  for (let percent = 98; percent >= 0 && !fits(); percent -= 2) channels = at(percent);
  return `#${channels
    .map((channel) =>
      Math.min(255, Math.max(0, Math.round(channel)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

const HUE_CACHE_PREFIX = "hue:";
/** Small enough that no one sees a color overshoot its ratio. */
const LIGHTNESS_STEP = 0.005;

/**
 * Make a foreground lighter or darker until it reaches a WCAG contrast target, and keep its hue.
 *
 * Blending toward black or white, as `ensureMinimumContrast` does, also turns a color gray. This
 * moves its lightness alone, so a theme's green stays that green. Passing colors stay byte-for-byte
 * unchanged. When lightness alone can't reach the target, `ensureMinimumContrast` decides.
 */
export function raiseContrastInHue(foreground: string, background: string, minimum = 4.5) {
  if (
    !HEX_COLOR_PATTERN.test(foreground) ||
    !HEX_COLOR_PATTERN.test(background) ||
    !Number.isFinite(minimum) ||
    contrastRatio(foreground, background) >= minimum
  )
    return foreground;

  const cacheKey = `${HUE_CACHE_PREFIX}${foreground.toLowerCase()}:${background.toLowerCase()}:${minimum}`;
  const cached = minimumContrastCache.get(cacheKey);
  if (cached) return cached;

  const start = toOklch(foreground);
  /** Move the lightness one way until the color reads, or the scale ends. */
  const towards = (direction: 1 | -1) => {
    const end = direction > 0 ? 1 : 0;
    const steps = Math.ceil(Math.abs(end - start.lightness) / LIGHTNESS_STEP);
    for (let step = 1; step <= steps; step++) {
      // The last step lands on white or black itself, which may be the only one that reads.
      const lightness = step === steps ? end : start.lightness + direction * step * LIGHTNESS_STEP;
      const color = fromOklch({ ...start, lightness });
      if (contrastRatio(color, background) >= minimum) return color;
    }
  };
  // A color stays on its side of the background: light on dark, dark on light. Only when that side
  // ends too soon does it cross over.
  const isLighter = relativeLuminance(foreground) > relativeLuminance(background);
  const raised = isLighter ? (towards(1) ?? towards(-1)) : (towards(-1) ?? towards(1));
  const result = raised ?? ensureMinimumContrast(foreground, background, minimum);
  cacheMinimumContrast(cacheKey, result);
  return result;
}
