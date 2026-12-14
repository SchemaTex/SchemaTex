/** Hex colours with optional alpha (#rgb, #rgba, #rrggbb, #rrggbbaa), split into SVG-friendly parts. */

export const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}(?:[0-9a-f]{2})?)$/i;

const DEFAULT_TOOLTIP_OPACITY = 0.80;
const DARK_TEXT = "#1f2933";
const LIGHT_TEXT = "#ffffff";

export interface ParsedColor {
  r: number;
  g: number;
  b: number;
  alpha: number;
  /** False when the colour was written without alpha digits. */
  hasAlpha: boolean;
}

export function parseHexColor(color: string): ParsedColor | undefined {
  if (!HEX_COLOR.test(color)) return undefined;
  const digits = color.slice(1);
  const full = digits.length <= 4 ? [...digits].map((d) => d + d).join("") : digits;
  const [r, g, b, a] = [0, 2, 4, 6].map((i) => (full.length > i ? parseInt(full.slice(i, i + 2), 16) : 255));
  return { r: r!, g: g!, b: b!, alpha: a! / 255, hasAlpha: full.length === 8 };
}

/** The colour without its alpha, as #rrggbb. */
export function opaqueHex(color: string): string {
  const parsed = parseHexColor(color);
  return parsed ? `#${[parsed.r, parsed.g, parsed.b].map((c) => c.toString(16).padStart(2, "0")).join("")}` : color;
}

export function alphaOf(color: string): number {
  return round(parseHexColor(color)?.alpha ?? 1);
}

/** Opacity of a tooltip box: the colour's own alpha, or a light see-through default when it has none. */
export function tooltipOpacity(color: string): number {
  return parseHexColor(color)?.hasAlpha ? alphaOf(color) : DEFAULT_TOOLTIP_OPACITY;
}

/** `fill` plus `fill-opacity` when the colour is translucent (older SVG renderers ignore #rrggbbaa). */
export function fillPaint(color: string): Record<string, string | number> {
  const alpha = alphaOf(color);
  return alpha < 1 ? { fill: opaqueHex(color), "fill-opacity": alpha } : { fill: opaqueHex(color) };
}

/** For elements whose class already sets `fill-opacity`: translucency goes on `opacity` instead. */
export function tintPaint(color: string, alpha = alphaOf(color)): Record<string, string | number> {
  return alpha < 1 ? { fill: opaqueHex(color), opacity: alpha } : { fill: opaqueHex(color) };
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function relativeLuminance({ r, g, b }: Pick<ParsedColor, "r" | "g" | "b">): number {
  const [lr, lg, lb] = [r, g, b].map((v) => {
    const channel = v / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lr! + 0.7152 * lg! + 0.0722 * lb!;
}

/** Light or dark text, whichever has the higher WCAG contrast on `color` composited over `background`. */
export function readableOn(color: string, background: string): string {
  const fill = parseHexColor(color);
  if (!fill) return LIGHT_TEXT;
  const back = parseHexColor(background) ?? { r: 255, g: 255, b: 255, alpha: 1, hasAlpha: false };
  const blend = (f: number, b: number): number => f * fill.alpha + b * (1 - fill.alpha);
  const fillLuminance = relativeLuminance({ r: blend(fill.r, back.r), g: blend(fill.g, back.g), b: blend(fill.b, back.b) });
  const contrast = (text: string): number => {
    const other = relativeLuminance(parseHexColor(text)!);
    return (Math.max(fillLuminance, other) + 0.05) / (Math.min(fillLuminance, other) + 0.05);
  };
  return contrast(DARK_TEXT) > contrast(LIGHT_TEXT) ? DARK_TEXT : LIGHT_TEXT;
}
