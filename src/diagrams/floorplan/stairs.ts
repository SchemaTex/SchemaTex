/**
 * Floor plan — stair symbols (spec §2.1 stairs, §2.2 Stairs / structural).
 *
 * A plan is a horizontal section about 1.2 m above its own floor
 * (Architectural Graphic Standards; DIN 1356-1 uses 1.0 m). Every stair is
 * drawn from that floor's point of view:
 *
 *  - `up`   (lowest floor) — the flight is solid up to a 45° zigzag break line
 *           at the cut plane and dashed beyond it.
 *  - `down` (top floor) — nothing is cut, the whole flight is visible below:
 *           all treads solid, no break line.
 *  - `both` (a middle floor) — the upward flight ends at the break line; beyond
 *           a second, parallel break line the flight from the floor below is
 *           seen from above (a double break line, as in stacked and switchback
 *           stair plans).
 *
 * The walking line starts with a small circle where the reader stands on this
 * floor and ends in an arrowhead in the direction of travel (DIN 1356-1
 * circle-and-arrow); its start is labelled UP or DN (AGS). Labels sit in the
 * first tread or on a landing — never across tread lines — and stay upright
 * and unmirrored under any `rotate` / `mirror`.
 *
 * Tread depth is 0.28 m (11″, safe under IRC and IBC). Landings are blank.
 */

import { circle, line, path, polygon, rect, text as textEl } from "../../core/svg";
import { estimateTextWidth } from "../../core/text-metrics";
import type { FurnitureType, StairDirection, SymbolDrawCtx } from "./types";

/** Every stair symbol; they share cross-floor registration and view words. */
export const STAIR_TYPES: ReadonlySet<FurnitureType> = new Set<FurnitureType>([
  "stairs",
  "stairs-l",
  "stairs-u",
  "spiral-stairs",
  "stairs-split",
  "stairs-t",
  "stairs-imperial",
]);

/** Authored view words (`dn` is the drafting abbreviation). */
export const STAIR_VIEW_WORDS: Readonly<Record<string, StairDirection>> = {
  up: "up",
  down: "down",
  dn: "down",
  both: "both",
};

const TREAD = 0.28;
/** Stair UP/DN type size, meters. */
const LABEL_FS = 0.18;
/** Walking-line start circle radius, meters. */
const START_R = 0.05;
/** Gap between the two lines of a double break line, meters. */
const BREAK_GAP = 0.1;

type Pt = [number, number];

interface Zone {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function directionOf(c: SymbolDrawCtx): StairDirection {
  return c.stair ?? "up";
}

const BREAK_OFFSETS: ReadonlyArray<[number, number]> = [[0, 0.18], [0.42, 0.03], [0.46, -0.10], [0.52, 0.13], [0.56, -0.01], [1, -0.18]];

/** Break-line vertices as [across, along] for a run spanning lo..hi, cut at `at`. */
function zigzag(lo: number, hi: number, at: number): Pt[] {
  const span = hi - lo;
  return BREAK_OFFSETS.map(([fraction, offset]): Pt => [lo + fraction * span, at + offset * span]);
}

/** Consecutive vertex pairs of a polyline. */
function segments(points: Pt[]): Array<[Pt, Pt]> {
  return points.slice(1).map((q, i): [Pt, Pt] => [points[i] ?? q, q]);
}

/** First point, and the last two (for the arrowhead) of a walking line. */
function ends(points: Pt[]): { first: Pt; before: Pt; last: Pt } {
  const first = points[0];
  const before = points[points.length - 2];
  const last = points[points.length - 1];
  if (!first || !before || !last) throw new Error("a walking line needs at least two points");
  return { first, before, last };
}

function alongAt(zz: Pt[], a: number): number {
  const pairs = segments(zz);
  for (const [index, [p, q]] of pairs.entries()) {
    if (a <= q[0] || index === pairs.length - 1) {
      const f = q[0] === p[0] ? 0 : (a - p[0]) / (q[0] - p[0]);
      return p[1] + Math.min(1, Math.max(0, f)) * (q[1] - p[1]);
    }
  }
  return 0;
}

/** Split a tread at along-coordinate `d` (across a0..a1) by the zigzag; side = sign(d − cut). */
function sideSpans(zz: Pt[], d: number, a0: number, a1: number): Array<[number, number, number]> {
  const xs = [a0, a1];
  for (const [p, q] of segments(zz)) {
    const dp = d - p[1];
    const dq = d - q[1];
    if (dp * dq < 0) xs.push(p[0] + (dp / (dp - dq)) * (q[0] - p[0]));
  }
  xs.sort((m, n) => m - n);
  const spans: Array<[number, number, number]> = [];
  for (const [[lo], [hi]] of segments(xs.map((x): Pt => [x, 0]))) {
    if (hi - lo < 1e-6) continue;
    const side = Math.sign(d - alongAt(zz, (lo + hi) / 2));
    const last = spans[spans.length - 1];
    if (last && last[2] === side && Math.abs(last[1] - lo) < 1e-9) last[1] = hi;
    else spans.push([lo, hi, side]);
  }
  return spans;
}

/**
 * Perpendicular tread lines along a straight run, stepping from `from`
 * toward `to`. With a `cut`, each tread is split exactly where it meets that
 * break line: the part on the `from` side is solid, the part beyond is dashed
 * (above the cut plane) or dropped (another flight is drawn there).
 */
function treadLines(
  c: SymbolDrawCtx,
  vert: boolean,
  fixed0: number,
  fixed1: number,
  from: number,
  to: number,
  cut?: { at: number; beyond: "dash" | "drop" }
): string {
  const parts: string[] = [];
  const dir = to >= from ? 1 : -1;
  const zz = cut ? zigzag(fixed0, fixed1, cut.at) : undefined;
  const near = cut ? Math.sign(from - cut.at) : 0;
  const seg = (cls: string, d: number, a0: number, a1: number): string => vert
    ? line({ class: cls, x1: c.px(a0), y1: c.px(d), x2: c.px(a1), y2: c.px(d) })
    : line({ class: cls, x1: c.px(d), y1: c.px(a0), x2: c.px(d), y2: c.px(a1) });
  for (let d = from; dir > 0 ? d <= to : d >= to; d += TREAD * dir) {
    if (!zz || !cut) {
      parts.push(seg("sx-fp-furn-line", d, fixed0, fixed1));
      continue;
    }
    for (const [a0, a1, side] of sideSpans(zz, d, fixed0, fixed1)) {
      if (side === near || side === 0) parts.push(seg("sx-fp-furn-line", d, a0, a1));
      else if (cut.beyond === "dash") parts.push(seg("sx-fp-furn-dash", d, a0, a1));
    }
  }
  return parts.join("");
}

/** 45° zigzag break line across a run (the drafting cut-plane symbol). */
function breakLine(c: SymbolDrawCtx, vert: boolean, lo: number, hi: number, at: number): string {
  const d = zigzag(lo, hi, at)
    .map(([a, b], i) => `${i === 0 ? "M" : "L"} ${c.px(vert ? a : b)} ${c.px(vert ? b : a)}`)
    .join(" ");
  return path({ class: "sx-fp-stair-break", d });
}

/** Break line along an arbitrary cross segment p→q, slanting toward `n`. */
function breakLineAcross(c: SymbolDrawCtx, p: Pt, q: Pt, n: Pt): string {
  const span = Math.hypot(q[0] - p[0], q[1] - p[1]);
  const d = BREAK_OFFSETS.map(([fraction, offset], i) => {
    const x = p[0] + fraction * (q[0] - p[0]) + offset * span * n[0];
    const y = p[1] + fraction * (q[1] - p[1]) + offset * span * n[1];
    return `${i === 0 ? "M" : "L"} ${c.px(x)} ${c.px(y)}`;
  }).join(" ");
  return path({ class: "sx-fp-stair-break", d });
}

function arrowHead(c: SymbolDrawCtx, from: Pt, tip: Pt): string {
  const [ex, ey] = tip;
  const ang = Math.atan2(ey - from[1], ex - from[0]);
  const hs = 0.11;
  const a1 = ang + Math.PI - 0.5;
  const a2 = ang + Math.PI + 0.5;
  return polygon({
    class: "sx-fp-furn-dot",
    points: `${c.px(ex)},${c.px(ey)} ${c.px(ex + hs * Math.cos(a1))},${c.px(ey + hs * Math.sin(a1))} ${c.px(ex + hs * Math.cos(a2))},${c.px(ey + hs * Math.sin(a2))}`,
  });
}

function polyline(c: SymbolDrawCtx, points: Pt[]): string {
  return points.map(([x, y], i) => `${i === 0 ? "M" : "L"} ${c.px(x)} ${c.px(y)}`).join(" ");
}

/** Walking line: start circle, shaft, solid arrowhead at the last point. */
function walkLine(c: SymbolDrawCtx, points: Pt[]): string {
  const { first, before, last } = ends(points);
  return [
    circle({ class: "sx-fp-furn-line", cx: c.px(first[0]), cy: c.px(first[1]), r: c.px(START_R) }),
    path({ class: "sx-fp-furn-line", d: polyline(c, points) }),
    arrowHead(c, before, last),
  ].join("");
}

/** One walking line that forks: trunk from `start` to `fork`, then one head per branch. */
function forkedWalkLine(c: SymbolDrawCtx, trunk: Pt[], branches: Pt[][]): string {
  const { first, last: fork } = ends(trunk);
  const parts = [circle({ class: "sx-fp-furn-line", cx: c.px(first[0]), cy: c.px(first[1]), r: c.px(START_R) })];
  const d = [polyline(c, trunk), ...branches.map((branch) => polyline(c, [fork, ...branch]))].join(" ");
  parts.push(path({ class: "sx-fp-furn-line", d }));
  for (const branch of branches) {
    const { before, last } = ends([fork, ...branch]);
    parts.push(arrowHead(c, before, last));
  }
  return parts.join("");
}

/** Walking lines that start apart and merge into one trunk with a single head. */
function mergingWalkLine(c: SymbolDrawCtx, feeders: Pt[][], trunk: Pt[]): string {
  const parts: string[] = [];
  const { first: merge, before, last } = ends(trunk);
  for (const feeder of feeders) {
    const { first } = ends([...feeder, merge]);
    parts.push(circle({ class: "sx-fp-furn-line", cx: c.px(first[0]), cy: c.px(first[1]), r: c.px(START_R) }));
  }
  const d = [...feeders.map((feeder) => polyline(c, [...feeder, merge])), polyline(c, trunk)].join(" ");
  parts.push(path({ class: "sx-fp-furn-line", d }));
  parts.push(arrowHead(c, before, last));
  return parts.join("");
}

/**
 * Text that stays upright and unmirrored on the sheet: the item group applies
 * rotate·mirror, so the text applies mirror·rotate⁻¹ around its own anchor.
 */
function uprightText(c: SymbolDrawCtx, label: string, x: number, y: number): string {
  const attrs = {
    class: "sx-fp-furn-text",
    "text-anchor": "middle",
    "dominant-baseline": "central",
    "font-size": c.px(LABEL_FS),
  };
  const rot = Math.round((c.rotate ?? 0) * 10) / 10;
  if (!rot && !c.mirror) return textEl({ ...attrs, x: c.px(x), y: c.px(y) }, label);
  const transform = [
    `translate(${c.px(x)} ${c.px(y)})`,
    c.mirror ? `scale(${c.mirror === "x" ? -1 : 1} ${c.mirror === "y" ? -1 : 1})` : "",
    rot ? `rotate(${-rot})` : "",
  ].filter(Boolean).join(" ");
  return textEl({ ...attrs, x: 0, y: 0, transform }, label);
}

/** Local-frame footprint (w, h) of an upright label after the item rotation. */
function labelFootprint(c: SymbolDrawCtx, label: string): Pt {
  const tw = estimateTextWidth(label, LABEL_FS, { fontWeight: 600 });
  const th = LABEL_FS;
  const rad = ((c.rotate ?? 0) * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  return [tw * cos + th * sin, tw * sin + th * cos];
}

interface LabelSpec {
  text: string;
  /** Walking-line start circle. */
  start: Pt;
  /** The first tread, used when the floor in front of the stair is taken. */
  zone: Zone;
  /** The zone's long axis. */
  across: "x" | "y";
  /** Where the walking line crosses the first riser, and the way out of the stair. */
  edge?: Pt;
  outward?: Pt;
}

/** Inside fallback: beside the start circle within the first tread. */
function insideLabel(c: SymbolDrawCtx, spec: LabelSpec): string {
  const { text: label, start, zone, across } = spec;
  const [fw, fh] = labelFootprint(c, label);
  const half = across === "x" ? fw / 2 : fh / 2;
  const s = across === "x" ? start[0] : start[1];
  const lo = across === "x" ? zone.x0 : zone.y0;
  const hi = across === "x" ? zone.x1 : zone.y1;
  const reach = START_R + 0.05 + half;
  const after = s + reach;
  const before = s - reach;
  let at: number;
  if (after + half <= hi + 1e-9) at = after;
  else if (before - half >= lo - 1e-9) at = before;
  else at = hi - s >= s - lo ? Math.min(after, hi - half) : Math.max(before, lo + half);
  const mid = across === "x" ? (zone.y0 + zone.y1) / 2 : (zone.x0 + zone.x1) / 2;
  return across === "x" ? uprightText(c, label, at, mid) : uprightText(c, label, mid, at);
}

function outsidePoint(c: SymbolDrawCtx, spec: LabelSpec): Pt | undefined {
  if (!spec.edge || !spec.outward) return undefined;
  const [fw, fh] = labelFootprint(c, spec.text);
  const extent = Math.abs(spec.outward[0]) * fw + Math.abs(spec.outward[1]) * fh;
  const reach = 0.07 + extent / 2;
  return [spec.edge[0] + spec.outward[0] * reach, spec.edge[1] + spec.outward[1] * reach];
}

/**
 * UP/DN labels go where the reader stands: on the floor just beyond the
 * first riser, centred on the walking line. When any of a stair's labels
 * would land on a wall, furniture, a door swing or a room name, all of them
 * move inside instead, beside their start circles in the first tread.
 */
function drawLabels(c: SymbolDrawCtx, specs: LabelSpec[]): string {
  const outside = specs.map((spec) => outsidePoint(c, spec));
  const spot = c.freeSpot;
  const free = spot !== undefined && specs.every((spec, i) => {
    const at = outside[i];
    return !at || spot(at, estimateTextWidth(spec.text, LABEL_FS, { fontWeight: 600 }), LABEL_FS);
  });
  return specs.map((spec, i) => {
    const at = outside[i];
    return free && at ? uprightText(c, spec.text, at[0], at[1]) : insideLabel(c, spec);
  }).join("");
}

/** Label centered across a landing strip, just past the edge it borders. */
function landingLabel(c: SymbolDrawCtx, label: string, x: number, edgeY: number, sign: 1 | -1): string {
  const [, fh] = labelFootprint(c, label);
  return uprightText(c, label, x, edgeY + sign * (0.07 + fh / 2));
}

function box(c: SymbolDrawCtx): string {
  return rect({ class: "sx-fp-furn-nofill", x: 0, y: 0, width: c.px(c.w), height: c.px(c.h) });
}

// ─── Straight run ────────────────────────────────────────────────

export function straightStairs(c: SymbolDrawCtx): string {
  const view = directionOf(c);
  const vert = c.h >= c.w;
  const len = vert ? c.h : c.w;
  const across = vert ? c.w : c.h;
  // t = distance from the bottom tread edge along the run; a = across
  const at = (t: number): number => (vert ? c.h - t : t);
  const pt = (t: number): Pt => (vert ? [c.w / 2, c.h - t] : [t, c.h / 2]);
  const startZone: Zone = vert ? { x0: 0, y0: c.h - TREAD, x1: c.w, y1: c.h } : { x0: 0, y0: 0, x1: TREAD, y1: c.h };
  const endZone: Zone = vert ? { x0: 0, y0: 0, x1: c.w, y1: TREAD } : { x0: c.w - TREAD, y0: 0, x1: c.w, y1: c.h };
  const axis = vert ? "x" : "y";
  const parts: string[] = [box(c)];
  const bottom = { start: pt(0.18), zone: startZone, across: axis, edge: pt(0), outward: (vert ? [0, 1] : [-1, 0]) as Pt } as const;
  const top = { start: pt(len - 0.18), zone: endZone, across: axis, edge: pt(len), outward: (vert ? [0, -1] : [1, 0]) as Pt } as const;

  if (view === "up") {
    const breakAt = Math.min(7 * TREAD, len * 0.62);
    if (vert) parts.push(treadLines(c, true, 0, c.w, c.h - TREAD, 0.02, { at: c.h - breakAt, beyond: "dash" }));
    else parts.push(treadLines(c, false, 0, c.h, TREAD, c.w - 0.02, { at: breakAt, beyond: "dash" }));
    parts.push(breakLine(c, vert, 0, across, at(breakAt)));
    parts.push(walkLine(c, [pt(0.18), pt(breakAt - 0.28)]));
    parts.push(drawLabels(c, [{ ...bottom, text: c.label ?? "UP" }]));
  } else if (view === "down") {
    // anchored at the top edge so the DN start keeps a full tread
    if (vert) parts.push(treadLines(c, true, 0, c.w, TREAD, c.h - 0.02));
    else parts.push(treadLines(c, false, 0, c.h, c.w - TREAD, 0.02));
    parts.push(walkLine(c, [pt(len - 0.18), pt(0.25)]));
    parts.push(drawLabels(c, [{ ...top, text: c.label ?? "DN" }]));
  } else {
    const b1 = Math.min(7 * TREAD, len / 2);
    const b2 = b1 + BREAK_GAP;
    if (vert) {
      parts.push(treadLines(c, true, 0, c.w, c.h - TREAD, 0.02, { at: c.h - b1, beyond: "drop" }));
      parts.push(treadLines(c, true, 0, c.w, TREAD, c.h - 0.02, { at: c.h - b2, beyond: "drop" }));
    } else {
      parts.push(treadLines(c, false, 0, c.h, TREAD, c.w - 0.02, { at: b1, beyond: "drop" }));
      parts.push(treadLines(c, false, 0, c.h, c.w - TREAD, 0.02, { at: b2, beyond: "drop" }));
    }
    parts.push(breakLine(c, vert, 0, across, at(b1)));
    parts.push(breakLine(c, vert, 0, across, at(b2)));
    parts.push(walkLine(c, [pt(0.18), pt(b1 - 0.28)]));
    parts.push(walkLine(c, [pt(len - 0.18), pt(b2 + 0.28)]));
    parts.push(drawLabels(c, [{ ...bottom, text: "UP" }, { ...top, text: "DN" }]));
  }
  return parts.join("");
}

// ─── L (quarter-turn) ────────────────────────────────────────────

export function lStairs(c: SymbolDrawCtx): string {
  // vertical run up the left edge to a top-left landing, then right —
  // the symbol's outline is the L itself, not the bounding box
  const view = directionOf(c);
  const rw = Math.min(c.w, c.h) * 0.45;
  const parts: string[] = [
    path({
      class: "sx-fp-furn-nofill",
      d: `M 0 0 L ${c.px(c.w)} 0 L ${c.px(c.w)} ${c.px(rw)} L ${c.px(rw)} ${c.px(rw)} L ${c.px(rw)} ${c.px(c.h)} L 0 ${c.px(c.h)} Z`,
    }),
  ];
  // landing divider
  parts.push(line({ class: "sx-fp-furn-line", x1: c.px(rw), y1: 0, x2: c.px(rw), y2: c.px(rw) }));
  // run 1 (vertical, below landing): solid treads in every view
  parts.push(treadLines(c, true, 0, rw, c.h - TREAD, rw + 0.05));
  const bottom: Pt = [rw / 2, c.h - 0.18];
  const top: Pt = [c.w - 0.18, rw / 2];
  const corner: Pt = [rw / 2, rw / 2];
  const bottomZone: Zone = { x0: 0, y0: c.h - TREAD, x1: rw, y1: c.h };
  const topZone: Zone = { x0: c.w - TREAD, y0: 0, x1: c.w, y1: rw };
  const upAt = { start: bottom, zone: bottomZone, across: "x", edge: [rw / 2, c.h] as Pt, outward: [0, 1] as Pt } as const;
  const dnAt = { start: top, zone: topZone, across: "y", edge: [c.w, rw / 2] as Pt, outward: [1, 0] as Pt } as const;

  if (view === "up") {
    // run 2 (horizontal, right of landing): treads to the break, dashed beyond
    const breakAt = rw + (c.w - rw) * 0.55;
    parts.push(treadLines(c, false, 0, rw, rw + TREAD, c.w - 0.02, { at: breakAt, beyond: "dash" }));
    parts.push(breakLine(c, false, 0, rw, breakAt));
    parts.push(walkLine(c, [bottom, corner, [breakAt - 0.24, rw / 2]]));
    parts.push(drawLabels(c, [{ ...upAt, text: c.label ?? "UP" }]));
  } else if (view === "down") {
    parts.push(treadLines(c, false, 0, rw, c.w - TREAD, rw + 0.05));
    parts.push(walkLine(c, [top, corner, [rw / 2, c.h - 0.25]]));
    parts.push(drawLabels(c, [{ ...dnAt, text: c.label ?? "DN" }]));
  } else {
    const b1 = rw + (c.w - rw) * 0.25;
    const b2 = b1 + BREAK_GAP;
    parts.push(treadLines(c, false, 0, rw, rw + TREAD, c.w - 0.02, { at: b1, beyond: "drop" }));
    parts.push(treadLines(c, false, 0, rw, c.w - TREAD, rw + 0.05, { at: b2, beyond: "drop" }));
    parts.push(breakLine(c, false, 0, rw, b1));
    parts.push(breakLine(c, false, 0, rw, b2));
    parts.push(walkLine(c, [bottom, corner, [b1 - 0.2, rw / 2]]));
    parts.push(walkLine(c, [top, [b2 + 0.2, rw / 2]]));
    parts.push(drawLabels(c, [{ ...upAt, text: "UP" }, { ...dnAt, text: "DN" }]));
  }
  return parts.join("");
}

// ─── U (half-turn / switchback) ──────────────────────────────────

export function uStairs(c: SymbolDrawCtx): string {
  // two parallel vertical runs + a full-width landing at the top
  const view = directionOf(c);
  const lh = Math.min(c.h * 0.3, Math.max(0.9, c.w / 2));
  const mid = c.w / 2;
  const parts: string[] = [box(c)];
  parts.push(line({ class: "sx-fp-furn-line", x1: 0, y1: c.px(lh), x2: c.px(c.w), y2: c.px(lh) }));
  parts.push(line({ class: "sx-fp-furn-line", x1: c.px(mid), y1: c.px(lh), x2: c.px(mid), y2: c.px(c.h) }));
  // first run (right): solid treads up to the landing in every view
  parts.push(treadLines(c, true, mid, c.w, c.h - TREAD, lh + 0.05));
  const right: Pt = [mid + mid / 2, c.h - 0.18];
  const left: Pt = [mid / 2, c.h - 0.18];
  const rightZone: Zone = { x0: mid, y0: c.h - TREAD, x1: c.w, y1: c.h };
  const leftZone: Zone = { x0: 0, y0: c.h - TREAD, x1: mid, y1: c.h };
  const breakAt = lh + (c.h - lh) * 0.4;
  const rightAt = { start: right, zone: rightZone, across: "x", edge: [right[0], c.h] as Pt, outward: [0, 1] as Pt } as const;
  const leftAt = { start: left, zone: leftZone, across: "x", edge: [left[0], c.h] as Pt, outward: [0, 1] as Pt } as const;

  if (view === "up") {
    // second run (left, above the cut plane): break early, dashed beyond
    parts.push(treadLines(c, true, 0, mid, lh + TREAD, c.h - 0.02, { at: breakAt, beyond: "dash" }));
    parts.push(breakLine(c, true, 0, mid, breakAt));
    parts.push(walkLine(c, [right, [mid + mid / 2, lh / 2], [mid / 2, lh / 2], [mid / 2, breakAt - 0.24]]));
    parts.push(drawLabels(c, [{ ...rightAt, text: c.label ?? "UP" }]));
  } else if (view === "down") {
    parts.push(treadLines(c, true, 0, mid, c.h - TREAD, lh + 0.05));
    parts.push(walkLine(c, [left, [mid / 2, lh / 2], [mid + mid / 2, lh / 2], [mid + mid / 2, c.h - 0.25]]));
    parts.push(drawLabels(c, [{ ...leftAt, text: c.label ?? "DN" }]));
  } else {
    const b2 = breakAt + BREAK_GAP;
    parts.push(treadLines(c, true, 0, mid, lh + TREAD, c.h - 0.02, { at: breakAt, beyond: "drop" }));
    parts.push(treadLines(c, true, 0, mid, c.h - TREAD, lh + 0.05, { at: b2, beyond: "drop" }));
    parts.push(breakLine(c, true, 0, mid, breakAt));
    parts.push(breakLine(c, true, 0, mid, b2));
    parts.push(walkLine(c, [right, [mid + mid / 2, lh / 2], [mid / 2, lh / 2], [mid / 2, breakAt - 0.24]]));
    parts.push(walkLine(c, [left, [mid / 2, b2 + 0.24]]));
    parts.push(drawLabels(c, [{ ...rightAt, text: "UP" }, { ...leftAt, text: "DN" }]));
  }
  return parts.join("");
}

// ─── Spiral ──────────────────────────────────────────────────────

const SPIRAL_TREADS = 12;

export function spiralStairs(c: SymbolDrawCtx): string {
  const view = directionOf(c);
  const r = Math.min(c.w, c.h) / 2 - 0.02;
  const cx = c.w / 2;
  const cy = c.h / 2;
  const parts: string[] = [
    circle({ class: "sx-fp-furn", cx: c.px(cx), cy: c.px(cy), r: c.px(r) }),
    circle({ class: "sx-fp-furn-line", cx: c.px(cx), cy: c.px(cy), r: c.px(0.08) }),
  ];
  for (let i = 0; i < SPIRAL_TREADS; i++) {
    const a = (i / SPIRAL_TREADS) * 2 * Math.PI;
    parts.push(
      line({
        class: "sx-fp-furn-line",
        x1: c.px(cx + 0.08 * Math.cos(a)),
        y1: c.px(cy + 0.08 * Math.sin(a)),
        x2: c.px(cx + r * Math.cos(a)),
        y2: c.px(cy + r * Math.sin(a)),
      })
    );
  }
  // ascending sweep on the walking line, clockwise on the sheet
  const wr = r * 0.62;
  const a0 = Math.PI * 0.75;
  const a1 = Math.PI * 1.9;
  const sweep = (from: number, to: number): Pt[] => {
    const steps = Math.max(2, Math.round(Math.abs(to - from) / (Math.PI * 0.23)));
    return Array.from({ length: steps + 1 }, (_, i): Pt => {
      const a = from + ((to - from) * i) / steps;
      return [cx + wr * Math.cos(a), cy + wr * Math.sin(a)];
    });
  };
  /**
   * Label in the tread wedge just before the walking line starts (the free
   * wedge on the far side of the start circle from the direction of travel),
   * as far out as the rim allows so the wedge is widest.
   */
  const wedgeLabel = (label: string, start: number, travel: 1 | -1): string => {
    const step = (2 * Math.PI) / SPIRAL_TREADS;
    const mid = (Math.floor(start / step) - travel + 0.5) * step;
    const [fw, fh] = labelFootprint(c, label);
    const radial = Math.abs(fw * Math.cos(mid)) + Math.abs(fh * Math.sin(mid));
    const rl = Math.max(wr, r - radial / 2 - 0.03);
    return uprightText(c, label, cx + rl * Math.cos(mid), cy + rl * Math.sin(mid));
  };

  if (view === "up") {
    const steps = 5;
    const pts: Pt[] = [];
    for (let i = 0; i <= steps; i++) {
      const a = a0 + ((a1 - a0) * i) / steps;
      pts.push([cx + wr * Math.cos(a), cy + wr * Math.sin(a)]);
    }
    parts.push(walkLine(c, pts));
    parts.push(wedgeLabel(c.label ?? "UP", a0, 1));
  } else if (view === "down") {
    const steps = 5;
    const pts: Pt[] = [];
    for (let i = 0; i <= steps; i++) {
      const a = a1 + ((a0 - a1) * i) / steps;
      pts.push([cx + wr * Math.cos(a), cy + wr * Math.sin(a)]);
    }
    parts.push(walkLine(c, pts));
    parts.push(wedgeLabel(c.label ?? "DN", a1, -1));
  } else {
    // cut plane on the radius halfway round: UP sweeps to it, the flight
    // below is seen beyond it with DN sweeping back. A spiral's treads are
    // too narrow for a double break, so one radial break line divides them.
    const am = (a0 + a1) / 2;
    parts.push(breakLineAcross(
      c,
      [cx + 0.08 * Math.cos(am), cy + 0.08 * Math.sin(am)],
      [cx + r * Math.cos(am), cy + r * Math.sin(am)],
      [-Math.sin(am), Math.cos(am)]
    ));
    const clear = 0.2 / wr;
    parts.push(walkLine(c, sweep(a0, am - clear)));
    parts.push(walkLine(c, sweep(a1, am + clear)));
    parts.push(wedgeLabel("UP", a0, 1));
    parts.push(wedgeLabel("DN", a1, -1));
  }
  return parts.join("");
}

// ─── Split-level (one landing, one flight up and one down) ───────

/**
 * Split-level / split-foyer entry: a landing at the entry edge with two
 * parallel flights leaving it side by side, the left one rising (UP, broken
 * at the cut plane) and the right one descending (DN, wholly visible, no
 * break). `mirror x` swaps the sides; `rotate` turns the landing to any wall.
 */
export function splitStairs(c: SymbolDrawCtx): string {
  const lh = Math.min(1.1, Math.max(0.6, c.h * 0.36));
  const run = c.h - lh;
  const mid = c.w / 2;
  const parts: string[] = [box(c)];
  // landing edge (first riser of both flights) and the central divider
  parts.push(line({ class: "sx-fp-furn-line", x1: 0, y1: c.px(run), x2: c.px(c.w), y2: c.px(run) }));
  parts.push(line({ class: "sx-fp-furn-line", x1: c.px(mid), y1: 0, x2: c.px(mid), y2: c.px(run) }));
  // UP flight (left)
  const breakAt = Math.min(7 * TREAD, run * 0.62);
  parts.push(treadLines(c, true, 0, mid, run - TREAD, 0.02, { at: run - breakAt, beyond: "dash" }));
  parts.push(breakLine(c, true, 0, mid, run - breakAt));
  parts.push(walkLine(c, [[mid / 2, run - 0.18], [mid / 2, run - breakAt + 0.28]]));
  // DN flight (right): seen below the cut, solid to its end
  parts.push(treadLines(c, true, mid, c.w, run - TREAD, 0.02));
  parts.push(walkLine(c, [[mid + mid / 2, run - 0.18], [mid + mid / 2, 0.25]]));
  // labels stand on the landing, where the reader stands
  parts.push(landingLabel(c, "UP", mid / 2, run, 1));
  parts.push(landingLabel(c, "DN", mid + mid / 2, run, 1));
  return parts.join("");
}

// ─── Bifurcated T ────────────────────────────────────────────────

/**
 * T-shaped bifurcated stair: one wide central flight rises to a landing,
 * where it divides into two narrower flights continuing left and right.
 */
export function tStairs(c: SymbolDrawCtx): string {
  const view = directionOf(c);
  const sw = Math.min(1.2, Math.max(0.8, c.h * 0.33));
  const mw = Math.min(2.0, Math.max(0.9, c.w * 0.4));
  const xl = (c.w - mw) / 2;
  const xr = (c.w + mw) / 2;
  const side = xl;
  const parts: string[] = [
    path({
      class: "sx-fp-furn-nofill",
      d: `M 0 0 L ${c.px(c.w)} 0 L ${c.px(c.w)} ${c.px(sw)} L ${c.px(xr)} ${c.px(sw)} L ${c.px(xr)} ${c.px(c.h)} L ${c.px(xl)} ${c.px(c.h)} L ${c.px(xl)} ${c.px(sw)} L 0 ${c.px(sw)} Z`,
    }),
    // landing edges: first risers of the side flights, top of the main flight
    line({ class: "sx-fp-furn-line", x1: c.px(xl), y1: 0, x2: c.px(xl), y2: c.px(sw) }),
    line({ class: "sx-fp-furn-line", x1: c.px(xr), y1: 0, x2: c.px(xr), y2: c.px(sw) }),
    line({ class: "sx-fp-furn-line", x1: c.px(xl), y1: c.px(sw), x2: c.px(xr), y2: c.px(sw) }),
  ];
  // central flight: solid in every view
  parts.push(treadLines(c, true, xl, xr, c.h - TREAD, sw + 0.05));
  const base: Pt = [c.w / 2, c.h - 0.18];
  const fork: Pt = [c.w / 2, sw / 2];
  const leftEnd: Pt = [0.18, sw / 2];
  const rightEnd: Pt = [c.w - 0.18, sw / 2];
  const baseZone: Zone = { x0: xl, y0: c.h - TREAD, x1: xr, y1: c.h };
  const leftZone: Zone = { x0: 0, y0: 0, x1: TREAD, y1: sw };
  const rightZone: Zone = { x0: c.w - TREAD, y0: 0, x1: c.w, y1: sw };
  const baseAt = { start: base, zone: baseZone, across: "x", edge: [c.w / 2, c.h] as Pt, outward: [0, 1] as Pt } as const;
  const leftAt = { start: leftEnd, zone: leftZone, across: "y", edge: [0, sw / 2] as Pt, outward: [-1, 0] as Pt } as const;
  const rightAt = { start: rightEnd, zone: rightZone, across: "y", edge: [c.w, sw / 2] as Pt, outward: [1, 0] as Pt } as const;

  if (view === "up") {
    const sb = side * 0.55;
    parts.push(treadLines(c, false, 0, sw, xl - TREAD, 0.02, { at: xl - sb, beyond: "dash" }));
    parts.push(treadLines(c, false, 0, sw, xr + TREAD, c.w - 0.02, { at: xr + sb, beyond: "dash" }));
    parts.push(breakLine(c, false, 0, sw, xl - sb));
    parts.push(breakLine(c, false, 0, sw, xr + sb));
    parts.push(forkedWalkLine(c, [base, fork], [[[xl - sb + 0.24, sw / 2]], [[xr + sb - 0.24, sw / 2]]]));
    parts.push(drawLabels(c, [{ ...baseAt, text: c.label ?? "UP" }]));
  } else if (view === "down") {
    parts.push(treadLines(c, false, 0, sw, TREAD, xl - 0.05));
    parts.push(treadLines(c, false, 0, sw, c.w - TREAD, xr + 0.05));
    parts.push(mergingWalkLine(c, [[leftEnd], [rightEnd]], [fork, [c.w / 2, c.h - 0.25]]));
    parts.push(drawLabels(c, [{ ...leftAt, text: c.label ?? "DN" }, { ...rightAt, text: c.label ?? "DN" }]));
  } else {
    const sb = side * 0.3;
    parts.push(treadLines(c, false, 0, sw, xl - TREAD, 0.02, { at: xl - sb, beyond: "drop" }));
    parts.push(treadLines(c, false, 0, sw, xr + TREAD, c.w - 0.02, { at: xr + sb, beyond: "drop" }));
    parts.push(treadLines(c, false, 0, sw, TREAD, xl - 0.05, { at: xl - sb - BREAK_GAP, beyond: "drop" }));
    parts.push(treadLines(c, false, 0, sw, c.w - TREAD, xr + 0.05, { at: xr + sb + BREAK_GAP, beyond: "drop" }));
    for (const at of [xl - sb, xl - sb - BREAK_GAP, xr + sb, xr + sb + BREAK_GAP]) {
      parts.push(breakLine(c, false, 0, sw, at));
    }
    parts.push(forkedWalkLine(c, [base, fork], [[[xl - sb + 0.2, sw / 2]], [[xr + sb - 0.2, sw / 2]]]));
    parts.push(walkLine(c, [leftEnd, [xl - sb - BREAK_GAP - 0.2, sw / 2]]));
    parts.push(walkLine(c, [rightEnd, [xr + sb + BREAK_GAP + 0.2, sw / 2]]));
    parts.push(drawLabels(c, [{ ...baseAt, text: "UP" }, { ...leftAt, text: "DN" }, { ...rightAt, text: "DN" }]));
  }
  return parts.join("");
}

// ─── Imperial (bifurcated, double return) ────────────────────────

/**
 * Imperial staircase: one central flight rises to a full-width landing, then
 * two flights return alongside it, one on each side, in the opposite
 * direction.
 */
export function imperialStairs(c: SymbolDrawCtx): string {
  const view = directionOf(c);
  const lh = Math.min(1.3, Math.max(0.9, c.h * 0.3));
  const cw = Math.min(1.2, Math.max(0.8, c.w * 0.28));
  const xl = cw;
  const xr = c.w - cw;
  const parts: string[] = [
    box(c),
    line({ class: "sx-fp-furn-line", x1: 0, y1: c.px(lh), x2: c.px(c.w), y2: c.px(lh) }),
    line({ class: "sx-fp-furn-line", x1: c.px(xl), y1: c.px(lh), x2: c.px(xl), y2: c.px(c.h) }),
    line({ class: "sx-fp-furn-line", x1: c.px(xr), y1: c.px(lh), x2: c.px(xr), y2: c.px(c.h) }),
  ];
  // central flight: solid in every view
  parts.push(treadLines(c, true, xl, xr, c.h - TREAD, lh + 0.05));
  const base: Pt = [c.w / 2, c.h - 0.18];
  const fork: Pt = [c.w / 2, lh / 2];
  const lx = cw / 2;
  const rx = xr + cw / 2;
  const leftStart: Pt = [lx, c.h - 0.18];
  const rightStart: Pt = [rx, c.h - 0.18];
  const baseZone: Zone = { x0: xl, y0: c.h - TREAD, x1: xr, y1: c.h };
  const leftZone: Zone = { x0: 0, y0: c.h - TREAD, x1: xl, y1: c.h };
  const rightZone: Zone = { x0: xr, y0: c.h - TREAD, x1: c.w, y1: c.h };
  const breakAt = lh + (c.h - lh) * 0.4;
  const baseAt = { start: base, zone: baseZone, across: "x", edge: [c.w / 2, c.h] as Pt, outward: [0, 1] as Pt } as const;
  const leftAt = { start: leftStart, zone: leftZone, across: "x", edge: [lx, c.h] as Pt, outward: [0, 1] as Pt } as const;
  const rightAt = { start: rightStart, zone: rightZone, across: "x", edge: [rx, c.h] as Pt, outward: [0, 1] as Pt } as const;

  if (view === "up") {
    for (const [x0, x1] of [[0, xl], [xr, c.w]] as const) {
      parts.push(treadLines(c, true, x0, x1, lh + TREAD, c.h - 0.02, { at: breakAt, beyond: "dash" }));
      parts.push(breakLine(c, true, x0, x1, breakAt));
    }
    parts.push(forkedWalkLine(c, [base, fork], [
      [[lx, lh / 2], [lx, breakAt - 0.24]],
      [[rx, lh / 2], [rx, breakAt - 0.24]],
    ]));
    parts.push(drawLabels(c, [{ ...baseAt, text: c.label ?? "UP" }]));
  } else if (view === "down") {
    for (const [x0, x1] of [[0, xl], [xr, c.w]] as const) {
      parts.push(treadLines(c, true, x0, x1, c.h - TREAD, lh + 0.05));
    }
    parts.push(mergingWalkLine(c, [[leftStart, [lx, lh / 2]], [rightStart, [rx, lh / 2]]], [fork, [c.w / 2, c.h - 0.25]]));
    parts.push(drawLabels(c, [{ ...leftAt, text: c.label ?? "DN" }, { ...rightAt, text: c.label ?? "DN" }]));
  } else {
    const b2 = breakAt + BREAK_GAP;
    for (const [x0, x1] of [[0, xl], [xr, c.w]] as const) {
      parts.push(treadLines(c, true, x0, x1, lh + TREAD, c.h - 0.02, { at: breakAt, beyond: "drop" }));
      parts.push(treadLines(c, true, x0, x1, c.h - TREAD, lh + 0.05, { at: b2, beyond: "drop" }));
      parts.push(breakLine(c, true, x0, x1, breakAt));
      parts.push(breakLine(c, true, x0, x1, b2));
    }
    parts.push(forkedWalkLine(c, [base, fork], [
      [[lx, lh / 2], [lx, breakAt - 0.24]],
      [[rx, lh / 2], [rx, breakAt - 0.24]],
    ]));
    parts.push(walkLine(c, [leftStart, [lx, b2 + 0.24]]));
    parts.push(walkLine(c, [rightStart, [rx, b2 + 0.24]]));
    parts.push(drawLabels(c, [{ ...baseAt, text: "UP" }, { ...leftAt, text: "DN" }, { ...rightAt, text: "DN" }]));
  }
  return parts.join("");
}

/** Views that print both UP and DN, so a single custom label cannot apply. */
export function stairPrintsTwoDirections(type: string, view: StairDirection | undefined): boolean {
  return type === "stairs-split" || view === "both";
}
