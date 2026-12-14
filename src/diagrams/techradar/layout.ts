/**
 * Tech radar layout for 1–8 sectors (see sectors.ts); each legend sits beside its sector. Ring k has
 * outer radius R·(k+1)/N, i.e. equal-width bands. Blips are placed per
 * (quadrant, ring) cell by deterministic farthest-point sampling over a polar
 * lattice, so markers never overlap; the radar grows until every cell fits.
 */

import { estimateTextWidth, wrapTextToWidth } from "../../core/text-metrics";
import { FONT_SIZE, TITLE } from "../../core/theme";
import { dividerAngles, legendSlots, sectorGeometry, type SectorGeometry } from "./sectors";
import type {
  BlipTooltip,
  LegendBlock,
  LegendRing,
  PlacedBlip,
  RadarItem,
  RadarMovement,
  ShapeKeyEntry,
  TechRadarAst,
  TechRadarLayout,
} from "./types";

const BLIP_R = 9;

export const RADAR = {
  BLIP_R,
  /** Largest reach of any blip shape (the star's points). */
  BLIP_EXTENT: BLIP_R * 1.3,
  SPACING_R: 12,
  PAD: 24,
  MIN_RADIUS: 280,
  RADIUS_GROWTH: 1.1,
  EPS: 1e-6,
  RING_LABEL_DY: 4,
  KEY_GAP: 20,
  KEY_ENTRY_GAP: 24,
  KEY_SAMPLE_GAP: 8,
  KEY_H: 24,
  KEY_LABEL_DY: 4,
  TIP_MAX_W: 320,
  TIP_PAD: 8,
  TIP_LINE_H: 16,
  TIP_GAP: 6,
  TIP_MARGIN: 4,
  TIP_TEXT_DY: 12,
  RING_LABEL_FONT: 12,
  RING_LABEL_HALF_H: 8,
  LEGEND_W_MIN: 180,
  LEGEND_GAP: 28,
  LEGEND_HEAD_FONT: 14,
  LEGEND_HEAD_H: 26,
  LEGEND_HEAD_BASELINE: 16,
  LEGEND_RULE_Y: 21,
  LEGEND_RULE_W: 28,
  LEGEND_RING_H: 20,
  LEGEND_RING_BASELINE: 14,
  LEGEND_ROW_H: 16,
  LEGEND_ROW_BASELINE: 12,
  LEGEND_ROW_INDENT: 8,
  LEGEND_RING_DOT_R: 4,
  LEGEND_RING_TEXT_INDENT: 14,
  LEGEND_BLOCK_GAP: 12,
  /** Blank line before each ring section after the first in a legend column. */
  LEGEND_RING_GAP: 8,
  /** A legend block never flows below this many rows before starting another column. */
  LEGEND_MIN_FLOW_ROWS: 8,
  LEGEND_TEXT_PAD: 16,
  LEGEND_HEAD_PAD: 24,
} as const;

const EDGE_CLEARANCE = 4;
const EDGE_MARGIN = RADAR.BLIP_R + EDGE_CLEARANCE;
const MIN_BLIP_DISTANCE = 2 * RADAR.SPACING_R;
const MOVEMENT_GLYPH: Record<RadarMovement, string> = { up: " ▲", down: " ▼", new: " (new)", none: "" };

export const MOVEMENT_LABEL: Record<RadarMovement, string> = {
  none: "unchanged",
  up: "moved in",
  down: "moved out",
  new: "new",
};
const KEY_ORDER: readonly RadarMovement[] = ["none", "up", "down", "new"];

type Point = { x: number; y: number };

/** Keep-out rectangle (centre-relative) around a ring name, so blips never sit on it. */
interface Keepout {
  x: number;
  y: number;
  halfW: number;
  halfH: number;
}

export function cellItems(ast: TechRadarAst, quadrantId: string, ringId: string): RadarItem[] {
  return ast.items.filter((it) => it.quadrant === quadrantId && it.ring === ringId);
}

export function layoutTechRadar(ast: TechRadarAst): TechRadarLayout {
  const sectors = sectorGeometry(ast.quadrants.length);
  let radius: number = RADAR.MIN_RADIUS;
  let ringRadii = ringRadiiFor(ast, radius);
  let placed = placeBlips(ast, ringRadii, sectors);
  while (!placed) {
    radius = Math.ceil(radius * RADAR.RADIUS_GROWTH);
    ringRadii = ringRadiiFor(ast, radius);
    placed = placeBlips(ast, ringRadii, sectors);
  }

  const bodyTop = RADAR.PAD + (ast.title ? TITLE.bandH : 0);
  const columnW = legendWidth(ast);
  // A block that would be taller than its share of the radar flows into more columns.
  const flowH = Math.max(
    (radius * 2) / Math.ceil(ast.quadrants.length / 2) - RADAR.LEGEND_HEAD_H - RADAR.LEGEND_BLOCK_GAP,
    RADAR.LEGEND_MIN_FLOW_ROWS * RADAR.LEGEND_ROW_H,
  );
  const flows = ast.quadrants.map((q) => legendFlow(ast, q.id, flowH));
  const legendW = columnW * Math.max(...flows.map((f) => f.length));
  const cx = RADAR.PAD + legendW + RADAR.LEGEND_GAP + radius;
  const heights = flows.map(legendBlockHeight);
  const slots = legendSlots(sectors, heights);
  const columnHeight = (column: "left" | "right"): number =>
    heights.reduce((sum, h, i) => sum + (slots[i]?.column === column ? h : 0), 0);
  const bodyH = Math.max(radius * 2, columnHeight("left"), columnHeight("right"));
  const legend = placeLegends(ast, flows, columnW, slots, heights, { left: RADAR.PAD, right: cx + radius + RADAR.LEGEND_GAP }, bodyTop, bodyH);
  const cy = bodyTop + bodyH / 2;
  const keyY = bodyTop + bodyH + RADAR.KEY_GAP;

  const width = cx + radius + RADAR.LEGEND_GAP + legendW + RADAR.PAD;
  const height = keyY + RADAR.KEY_H + RADAR.PAD;
  const blips = placed.map((b) => ({ ...b, x: b.x + cx, y: b.y + cy }));

  return {
    ast,
    width,
    height,
    cx,
    cy,
    radius,
    ringRadii,
    sectors,
    dividers: dividerAngles(sectors),
    blips,
    legend,
    shapeKey: layoutShapeKey(cx, keyY),
    tooltips: blips.map((b) => layoutTooltip(ast, b, width)),
  };
}

/** Top-band legends stack from the top, bottom-band from the bottom, middle-band ones sit centred between. */
function placeLegends(
  ast: TechRadarAst,
  flows: LegendFlow[],
  columnW: number,
  slots: ReturnType<typeof legendSlots>,
  heights: number[],
  columnX: { left: number; right: number },
  bodyTop: number,
  bodyH: number,
): LegendBlock[] {
  const blocks: LegendBlock[] = [];
  for (const column of ["left", "right"] as const) {
    const inBand = (band: "top" | "middle" | "bottom"): number[] =>
      slots.flatMap((s, i) => (s.column === column && s.band === band ? [i] : []));
    const sum = (indices: number[]): number => indices.reduce((total, i) => total + heights[i]!, 0);
    const [top, middle, bottom] = [inBand("top"), inBand("middle"), inBand("bottom")];

    let y = bodyTop;
    for (const i of top) {
      blocks[i] = layoutLegendBlock(ast, flows[i]!, i, columnW, columnX[column], y);
      y += heights[i]!;
    }
    const bottomStart = bodyTop + bodyH - sum(bottom);
    y = bottomStart;
    for (const i of bottom) {
      blocks[i] = layoutLegendBlock(ast, flows[i]!, i, columnW, columnX[column], y);
      y += heights[i]!;
    }
    y = Math.min(Math.max(bodyTop + (bodyH - sum(middle)) / 2, bodyTop + sum(top)), bottomStart - sum(middle));
    for (const i of middle) {
      blocks[i] = layoutLegendBlock(ast, flows[i]!, i, columnW, columnX[column], y);
      y += heights[i]!;
    }
  }
  return blocks;
}

function layoutShapeKey(cx: number, y: number): ShapeKeyEntry[] {
  const widths = KEY_ORDER.map(
    (m) => 2 * RADAR.BLIP_EXTENT + RADAR.KEY_SAMPLE_GAP + estimateTextWidth(MOVEMENT_LABEL[m], FONT_SIZE.label),
  );
  const total = widths.reduce((s, w) => s + w, 0) + RADAR.KEY_ENTRY_GAP * (KEY_ORDER.length - 1);
  let x = cx - total / 2;
  return KEY_ORDER.map((movement, i) => {
    const entry = {
      movement,
      label: MOVEMENT_LABEL[movement],
      shapeX: x + RADAR.BLIP_EXTENT,
      labelX: x + 2 * RADAR.BLIP_EXTENT + RADAR.KEY_SAMPLE_GAP,
      y,
    };
    x += widths[i]! + RADAR.KEY_ENTRY_GAP;
    return entry;
  });
}

/** Name, ring · quadrant (change) and wrapped description, kept inside the canvas and clear of the blip. */
function layoutTooltip(ast: TechRadarAst, b: PlacedBlip, canvasW: number): BlipTooltip {
  const { item } = b;
  const ring = ast.rings[b.ringIndex]?.label ?? item.ring;
  const quadrant = ast.quadrants[b.quadrantIndex]?.label ?? item.quadrant;
  const change = item.movement === "none" ? "" : ` (${MOVEMENT_LABEL[item.movement]})`;
  const maxTextW = RADAR.TIP_MAX_W - 2 * RADAR.TIP_PAD;
  const texts = [
    ...wrapTextToWidth(item.name, FONT_SIZE.label, maxTextW, { fontWeight: 700 }).map((text) => ({ text, bold: true })),
    ...wrapTextToWidth(`${ring} · ${quadrant}${change}`, FONT_SIZE.label, maxTextW).map((text) => ({ text, bold: false })),
    ...(item.description ? wrapTextToWidth(item.description, FONT_SIZE.label, maxTextW).map((text) => ({ text, bold: false })) : []),
  ];
  const textW = Math.max(...texts.map((t) => estimateTextWidth(t.text, FONT_SIZE.label, { fontWeight: t.bold ? 700 : 400 })));
  const width = Math.ceil(textW) + 2 * RADAR.TIP_PAD;
  const height = texts.length * RADAR.TIP_LINE_H + 2 * RADAR.TIP_PAD;
  const x = Math.min(Math.max(b.x - width / 2, RADAR.TIP_MARGIN), canvasW - width - RADAR.TIP_MARGIN);
  const above = b.y - RADAR.BLIP_EXTENT - RADAR.TIP_GAP - height;
  const y = above >= RADAR.TIP_MARGIN ? above : b.y + RADAR.BLIP_EXTENT + RADAR.TIP_GAP;
  return {
    x,
    y,
    width,
    height,
    lines: texts.map((t, i) => ({ ...t, y: y + RADAR.TIP_PAD + RADAR.TIP_TEXT_DY + i * RADAR.TIP_LINE_H })),
  };
}

function ringRadiiFor(ast: TechRadarAst, radius: number): number[] {
  return ast.rings.map((_, k) => (radius * (k + 1)) / ast.rings.length);
}

/** Blip positions relative to the radar centre, or undefined when a cell does not fit. */
function placeBlips(ast: TechRadarAst, ringRadii: number[], sectors: SectorGeometry[]): PlacedBlip[] | undefined {
  const keepouts = ringLabelKeepouts(ast, ringRadii);
  const placed: PlacedBlip[] = [];
  for (const [qi, quadrant] of ast.quadrants.entries()) {
    const sector = sectors[qi]!;
    for (const [ri, ring] of ast.rings.entries()) {
      const items = cellItems(ast, quadrant.id, ring.id);
      if (items.length === 0) continue;
      const cell = placeCell(items, qi, ri, ringRadii[ri - 1] ?? 0, ringRadii[ri]!, sector, keepouts);
      if (!cell) return undefined;
      placed.push(...cell);
    }
  }
  return placed;
}

function placeCell(
  items: RadarItem[],
  quadrantIndex: number,
  ringIndex: number,
  rIn: number,
  rOut: number,
  sector: SectorGeometry,
  keepouts: Keepout[],
): PlacedBlip[] | undefined {
  const lo = rIn === 0 ? MIN_BLIP_DISTANCE : rIn + EDGE_MARGIN;
  const hi = rOut - EDGE_MARGIN;
  const candidates = candidatePoints(lo, hi, sector).filter((p) => !keepouts.some((k) => inKeepout(p, k)));
  if (candidates.length < items.length) return undefined;

  const centreRadius = (lo + hi) / 2;
  const centreAngle = sector.start + sector.span / 2;
  const cellCentre = { x: centreRadius * Math.cos(centreAngle), y: centreRadius * Math.sin(centreAngle) };

  // Distance from each candidate to its nearest placed blip; -Infinity marks a used candidate.
  const nearest = candidates.map(() => Infinity);
  const chosen: Point[] = [];
  for (let i = 0; i < items.length; i++) {
    let best = -1;
    let bestScore = -Infinity;
    for (const [c, p] of candidates.entries()) {
      if (nearest[c] === -Infinity) continue;
      const score = i === 0 ? -distance(p, cellCentre) : nearest[c]!;
      if (score > bestScore + RADAR.EPS) { bestScore = score; best = c; }
    }
    if (best < 0 || (i > 0 && bestScore < MIN_BLIP_DISTANCE - RADAR.EPS)) return undefined;
    const pick = candidates[best]!;
    chosen.push(pick);
    nearest[best] = -Infinity;
    for (const [c, p] of candidates.entries()) {
      if (nearest[c] !== -Infinity) nearest[c] = Math.min(nearest[c]!, distance(p, pick));
    }
  }
  return items.map((item, i) => {
    const p = chosen[i]!;
    return { item, quadrantIndex, ringIndex, x: p.x, y: p.y };
  });
}

function ringLabelKeepouts(ast: TechRadarAst, ringRadii: number[]): Keepout[] {
  return ast.rings.map((ring, ri) => ({
    x: 0,
    y: -((ringRadii[ri - 1] ?? 0) + ringRadii[ri]!) / 2,
    halfW: estimateTextWidth(ring.label.toUpperCase(), RADAR.RING_LABEL_FONT, { fontWeight: 800 }) / 2 + RADAR.BLIP_EXTENT,
    halfH: RADAR.RING_LABEL_HALF_H + RADAR.BLIP_EXTENT,
  }));
}

function inKeepout(p: Point, k: Keepout): boolean {
  return Math.abs(p.x - k.x) < k.halfW && Math.abs(p.y - k.y) < k.halfH;
}

/**
 * Polar lattice inside one cell, kept clear of the sector's two bounding
 * dividers. A single sector has only the invisible seam at 12 o'clock, so the
 * lattice runs around the full circle with the seam margin on both ends.
 */
function candidatePoints(lo: number, hi: number, sector: SectorGeometry): Point[] {
  const points: Point[] = [];
  for (let r = lo; r <= hi; r += RADAR.SPACING_R) {
    const margin = Math.asin(Math.min(1, EDGE_MARGIN / r));
    const span = sector.span - 2 * margin;
    if (span <= 0) continue;
    const count = Math.max(1, Math.floor((span * r) / RADAR.SPACING_R) + 1);
    for (let k = 0; k < count; k++) {
      const a = sector.start + margin + (count === 1 ? span / 2 : (span * k) / (count - 1));
      points.push({ x: r * Math.cos(a), y: r * Math.sin(a) });
    }
  }
  return points;
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function legendText(it: RadarItem): string {
  return `${it.number}. ${it.name}${MOVEMENT_GLYPH[it.movement]}`;
}

function legendWidth(ast: TechRadarAst): number {
  let w: number = RADAR.LEGEND_W_MIN;
  for (const it of ast.items) {
    w = Math.max(w, estimateTextWidth(legendText(it), FONT_SIZE.label) + RADAR.LEGEND_TEXT_PAD);
  }
  for (const q of ast.quadrants) {
    w = Math.max(w, estimateTextWidth(q.label, RADAR.LEGEND_HEAD_FONT, { fontWeight: 700 }) + RADAR.LEGEND_HEAD_PAD);
  }
  return Math.ceil(w);
}

interface FlowSection {
  ringIndex: number;
  label: string;
  items: RadarItem[];
}
interface FlowColumn {
  sections: FlowSection[];
  height: number;
}
type LegendFlow = FlowColumn[];

/**
 * Splits a quadrant's legend into columns no taller than `maxH`. Ring sections
 * stay whole: a new column starts at a ring boundary. Only a ring that is taller
 * than a column by itself is split, and then its heading is repeated.
 */
function legendFlow(ast: TechRadarAst, quadrantId: string, maxH: number): LegendFlow {
  const columns: FlowColumn[] = [{ sections: [], height: 0 }];
  const sectionH = (count: number): number => RADAR.LEGEND_RING_H + count * RADAR.LEGEND_ROW_H;
  for (const [ringIndex, ring] of ast.rings.entries()) {
    const items = cellItems(ast, quadrantId, ring.id);
    if (items.length === 0) continue;
    const gap = (column: FlowColumn): number => (column.sections.length > 0 ? RADAR.LEGEND_RING_GAP : 0);
    let column = columns[columns.length - 1]!;
    if (column.height > 0 && column.height + gap(column) + sectionH(items.length) > maxH && sectionH(items.length) <= maxH) {
      column = { sections: [], height: 0 };
      columns.push(column);
    }
    let section: FlowSection | undefined;
    for (const it of items) {
      // Only an oversized ring gets here with a full column: start its continuation.
      if (column.height > 0 && column.height + (section ? 0 : gap(column) + RADAR.LEGEND_RING_H) + RADAR.LEGEND_ROW_H > maxH) {
        column = { sections: [], height: 0 };
        columns.push(column);
        section = undefined;
      }
      if (!section) {
        column.height += gap(column) + RADAR.LEGEND_RING_H;
        section = { ringIndex, label: ring.label, items: [] };
        column.sections.push(section);
      }
      section.items.push(it);
      column.height += RADAR.LEGEND_ROW_H;
    }
  }
  return columns;
}

function legendBlockHeight(flow: LegendFlow): number {
  return RADAR.LEGEND_HEAD_H + Math.max(...flow.map((c) => c.height)) + RADAR.LEGEND_BLOCK_GAP;
}

function layoutLegendBlock(ast: TechRadarAst, flow: LegendFlow, quadrantIndex: number, columnW: number, x: number, top: number): LegendBlock {
  const quadrant = ast.quadrants[quadrantIndex]!;
  const rings: LegendRing[] = [];
  for (const [columnIndex, column] of flow.entries()) {
    let rowY = top + RADAR.LEGEND_HEAD_H;
    for (const [sectionIndex, section] of column.sections.entries()) {
      if (sectionIndex > 0) rowY += RADAR.LEGEND_RING_GAP;
      const labelY = rowY + RADAR.LEGEND_RING_BASELINE;
      rowY += RADAR.LEGEND_RING_H;
      const rows = section.items.map((it) => {
        const row = {
          number: it.number,
          text: legendText(it),
          textY: rowY + RADAR.LEGEND_ROW_BASELINE,
          ...(it.link ? { link: it.link } : {}),
        };
        rowY += RADAR.LEGEND_ROW_H;
        return row;
      });
      rings.push({ label: section.label, ringIndex: section.ringIndex, x: x + columnIndex * columnW, labelY, rows });
    }
  }
  return {
    quadrantId: quadrant.id,
    quadrantIndex,
    label: quadrant.label,
    x,
    headingY: top + RADAR.LEGEND_HEAD_BASELINE,
    ruleY: top + RADAR.LEGEND_RULE_Y,
    rings,
  };
}
