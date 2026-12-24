/** Netlist layout uses one schematic placement and routing pipeline. */
import type { CircuitAST } from "../../core/types";
import type { RouteDegradation } from "../../core/layout/orthogonal-router";
import type { PinAnchor } from "./symbols";
import type { CircuitLayoutResult } from "./layout";
import { schematicNetlistLayout } from "./schematic-layout";

export interface RoutedWire {
  netId: string;
  /** Polyline points in world coords. */
  points: PinAnchor[];
  /** Junction dot positions (3+ pin nets have these). */
  junctions?: PinAnchor[];
}

/**
 * A local supply flag — the Vcc bar or ground rake drawn beside a pin instead
 * of routing that pin to a shared rail. It is a mark on the drawing, not a
 * part: it carries no component identity, so it never appears in `items`,
 * never reaches the scene graph as something selectable, and never shows up
 * in an export that enumerates components.
 */
/** Painted rail annotation geometry, shared with layout measurements. */
export const RAIL_LABEL = { x: 22, y: -10, fontSize: 11 };

export interface SupplyFlagMark {
  purpose?: "group" | "local" | "net";
  kind: "ground" | "vcc" | "label" | "port";
  /** Where the glyph's connection point sits, in world coordinates. */
  at: PinAnchor;
  /** Author-given rail name, net port name, or section caption. */
  label?: string;
  /** Outward direction for local/port marks. */
  dir?: "up" | "down" | "left" | "right";
  /** Optional horizontal rule width for functional section headers. */
  dividerWidth?: number;
}

export interface AutoLayoutResult extends CircuitLayoutResult {
  routes: RoutedWire[];
  /** All clean placements failed or exhausted their shared search budget. */
  degradation?: RouteDegradation;
  /** Local supply marks; absent for layouts that draw rails instead. */
  flags?: SupplyFlagMark[];
}

export function layoutCircuitNetlist(ast: CircuitAST): AutoLayoutResult {
  const layout = schematicNetlistLayout(ast);
  if (!layout) throw new Error("Netlist layout requires component pin connections");
  return layout;
}
