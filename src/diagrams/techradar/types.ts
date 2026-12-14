import type { SourceRange } from "../../core/types";
import type { SectorGeometry } from "./sectors";

/** up/down: moved toward/away from the centre since the last release; new: first appearance. */
export type RadarMovement = "none" | "up" | "down" | "new";

export interface RadarRing {
  id: string;
  label: string;
  color?: string;
  /** Authored `label:` value in `rings:`; absent for default or derived labels. */
  labelSourceRange?: SourceRange;
}

/** A quadrant (sector) exists because items name it; its id is its label. */
export interface RadarQuadrant {
  id: string;
  label: string;
  /** Every authored `Quadrant:` prefix that names this quadrant, in source order. */
  sourceRanges?: SourceRange[];
}

export interface RadarItem {
  name: string;
  quadrant: string;
  ring: string;
  movement: RadarMovement;
  link?: string;
  description?: string;
  /** Exact span of the authored item name. */
  sourceRange?: SourceRange;
  /** 1-based blip number, assigned by quadrant → ring → declaration order. */
  number: number;
}

export interface TechRadarAst {
  type: "techradar";
  title?: string;
  titleSourceRange?: SourceRange;
  rings: RadarRing[];
  quadrants: RadarQuadrant[];
  items: RadarItem[];
  warnings: string[];
}

export interface PlacedBlip {
  item: RadarItem;
  quadrantIndex: number;
  ringIndex: number;
  x: number;
  y: number;
}

export interface LegendRow {
  number: number;
  text: string;
  textY: number;
  link?: string;
}

export interface LegendRing {
  label: string;
  ringIndex: number;
  /** Left edge of the legend column this section sits in. */
  x: number;
  labelY: number;
  rows: LegendRow[];
}

export interface LegendBlock {
  quadrantId: string;
  quadrantIndex: number;
  label: string;
  x: number;
  headingY: number;
  ruleY: number;
  rings: LegendRing[];
}

export interface ShapeKeyEntry {
  movement: RadarMovement;
  label: string;
  shapeX: number;
  labelX: number;
  y: number;
}

export interface BlipTooltip {
  x: number;
  y: number;
  width: number;
  height: number;
  lines: { text: string; bold: boolean; y: number }[];
}

export interface TechRadarLayout {
  ast: TechRadarAst;
  width: number;
  height: number;
  cx: number;
  cy: number;
  radius: number;
  /** Outer radius of each ring, innermost first. */
  ringRadii: number[];
  sectors: SectorGeometry[];
  /** Angles of the radial lines between sectors (none for a single sector). */
  dividers: number[];
  /** Blip positions are absolute canvas coordinates. */
  blips: PlacedBlip[];
  legend: LegendBlock[];
  shapeKey: ShapeKeyEntry[];
  /** One per blip, in blip order. */
  tooltips: BlipTooltip[];
}
