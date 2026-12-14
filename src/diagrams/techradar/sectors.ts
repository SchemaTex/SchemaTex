/**
 * Sector geometry for a radar with 1–8 sectors. Slots run clockwise from 9
 * o'clock; sectors are then numbered in reading order (top to bottom, left to
 * right), so four sectors read top-left, top-right, bottom-left, bottom-right
 * and two read top, bottom. A single sector is a full circle whose invisible
 * seam sits at 12 o'clock.
 */

export const MAX_SECTORS = 8;

export interface SectorGeometry {
  /** Angle (SVG convention, y down, clockwise) where the sector begins. */
  start: number;
  span: number;
  /** Direction used to decide where the legend goes. */
  mid: number;
}

export interface LegendSlot {
  column: "left" | "right";
  band: "top" | "middle" | "bottom";
}

const TOP = -Math.PI / 2;
/** Directions closer to an axis than this count as on it. */
const AXIS_TOLERANCE = 0.1;

function roundHundredths(n: number): number {
  return Math.round(n * 100) / 100;
}

export function sectorGeometry(count: number): SectorGeometry[] {
  if (count === 1) return [{ start: TOP, span: 2 * Math.PI, mid: 0 }];
  const span = (2 * Math.PI) / count;
  const slots = Array.from({ length: count }, (_, k) => {
    const start = Math.PI + k * span;
    const mid = start + span / 2;
    return { start, span, mid, x: roundHundredths(Math.cos(mid)), y: roundHundredths(Math.sin(mid)) };
  });
  return slots.sort((a, b) => a.y - b.y || a.x - b.x).map(({ start, span: s, mid }) => ({ start, span: s, mid }));
}

/** Boundary angles between sectors; none for a single sector. */
export function dividerAngles(sectors: SectorGeometry[]): number[] {
  return sectors.length < 2 ? [] : sectors.map((s) => s.start);
}

/** Left or right column by the sector's side; sectors on the vertical axis go to the shorter column. */
export function legendSlots(sectors: SectorGeometry[], heights: number[]): LegendSlot[] {
  const columnHeight = { left: 0, right: 0 };
  return sectors.map((s, i) => {
    const x = Math.cos(s.mid);
    const y = Math.sin(s.mid);
    const column: LegendSlot["column"] =
      x < -AXIS_TOLERANCE ? "left" : x > AXIS_TOLERANCE ? "right" : columnHeight.left <= columnHeight.right ? "left" : "right";
    columnHeight[column] += heights[i] ?? 0;
    const band: LegendSlot["band"] = y < -AXIS_TOLERANCE ? "top" : y > AXIS_TOLERANCE ? "bottom" : "middle";
    return { column, band };
  });
}

export function inSector(angle: number, sector: SectorGeometry): boolean {
  const full = 2 * Math.PI;
  const offset = (((angle - sector.start) % full) + full) % full;
  return offset <= sector.span + 1e-9;
}
