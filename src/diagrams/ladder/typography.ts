import { estimateTextWidth, isFullWidth, wrapTextToWidth } from "../../core/text-metrics";

const SANS = "system-ui, -apple-system, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";

interface TextStyle {
  className: string;
  size: number;
  weight: number;
  family: string;
  anchor: "start" | "middle" | "end";
  color: "text" | "textMuted" | "accent";
}

/**
 * One table drives both measurement (layout) and CSS (renderer), so a label can
 * never be painted in a different size than the one its space was reserved for.
 */
export const TEXT_STYLES = {
  title: { className: "lt-ladder-title", size: 17, weight: 700, family: SANS, anchor: "middle", color: "text" },
  rungNumber: { className: "lt-ladder-rung-num", size: 10, weight: 400, family: SANS, anchor: "end", color: "textMuted" },
  comment: { className: "lt-ladder-comment", size: 11.5, weight: 400, family: SANS, anchor: "start", color: "textMuted" },
  name: { className: "lt-ladder-name", size: 10.5, weight: 400, family: SANS, anchor: "middle", color: "text" },
  tag: { className: "lt-ladder-tag", size: 10.5, weight: 600, family: MONO, anchor: "middle", color: "accent" },
  address: { className: "lt-ladder-addr", size: 9.5, weight: 400, family: MONO, anchor: "middle", color: "textMuted" },
  blockType: { className: "lt-ladder-fb-name", size: 11.5, weight: 700, family: SANS, anchor: "start", color: "text" },
  pinIn: { className: "lt-ladder-pin", size: 9.5, weight: 400, family: SANS, anchor: "start", color: "textMuted" },
  pinOut: { className: "lt-ladder-pin-out", size: 9.5, weight: 400, family: SANS, anchor: "end", color: "textMuted" },
  paramName: { className: "lt-ladder-param-name", size: 9.5, weight: 400, family: SANS, anchor: "start", color: "textMuted" },
  paramValue: { className: "lt-ladder-param-value", size: 10, weight: 600, family: SANS, anchor: "end", color: "text" },
  expression: { className: "lt-ladder-expression", size: 10, weight: 400, family: MONO, anchor: "start", color: "text" },
  operand: { className: "lt-ladder-operand", size: 10, weight: 600, family: SANS, anchor: "middle", color: "text" },
} as const satisfies Record<string, TextStyle>;

export type TextRole = keyof typeof TEXT_STYLES;

export function textWidth(role: TextRole, text: string): number {
  const style: TextStyle = TEXT_STYLES[role];
  return estimateTextWidth(text, style.size, {
    fontWeight: style.weight,
    monospace: style.family === MONO,
  });
}

/** Punctuation that must not open a line in CJK typesetting. */
const NO_LINE_START = /^[，。、；：！？）」』】》〉]+/;

export function wrapText(role: TextRole, text: string, maxWidth: number): string[] {
  if (!text.includes("\n") && textWidth(role, text.trim()) <= maxWidth) return text.trim() ? [text.trim()] : [];
  const style: TextStyle = TEXT_STYLES[role];
  const hangs = [...text].some(isFullWidth) ? style.size : 0;
  const lines = wrapTextToWidth(text.trim(), style.size, Math.max(style.size, maxWidth - hangs), {
    fontWeight: style.weight,
    monospace: style.family === MONO,
  });
  for (let i = 1; i < lines.length; i++) {
    const stray = lines[i]!.match(NO_LINE_START)?.[0].charAt(0);
    if (!stray) continue;
    lines[i - 1] += stray;
    lines[i] = lines[i]!.slice(1).trimStart();
  }
  return lines.filter((line) => line !== "");
}

function longestWord(role: TextRole, text: string): number {
  const words = text.split(/\s+/).filter((word) => ![...word].some(isFullWidth));
  return Math.max(0, ...words.map((word) => textWidth(role, word)));
}

/** Wrap centred text into lines of similar length instead of leaving an orphan. */
export function wrapBalanced(role: TextRole, text: string, maxWidth: number): string[] {
  let best = wrapText(role, text, maxWidth);
  if (best.length < 2) return best;
  const step = TEXT_STYLES[role].size / 2;
  const floor = longestWord(role, text) + 1;
  for (let measure = maxWidth - step; measure >= floor; measure -= step) {
    const lines = wrapText(role, text, measure);
    if (lines.length > best.length) break;
    best = lines;
  }
  return best;
}

/**
 * Wrap a description into a compact caption over a symbol. Tries narrow
 * measures first and widens until the caption is at most two lines, then three.
 * Nothing is ever truncated.
 */
export function wrapCaption(text: string, minWidth: number): string[] {
  const floor = Math.max(minWidth, longestWord("name", text) + 1);
  for (const [measure, maxLines] of [[88, 2], [112, 2], [140, 2], [170, 3]] as const) {
    const lines = wrapBalanced("name", text, Math.max(floor, measure));
    if (lines.length <= maxLines) return lines;
  }
  return wrapBalanced("name", text, Math.max(floor, 210));
}

export function typographyCss(colors: Record<TextStyle["color"], string>): string {
  return Object.values<TextStyle>(TEXT_STYLES)
    .map((s) => `.${s.className} { font: ${s.weight} ${s.size}px ${s.family}; fill: ${colors[s.color]}; text-anchor: ${s.anchor}; }`)
    .join("\n");
}
