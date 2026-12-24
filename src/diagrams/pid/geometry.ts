import type { PidBox, PidEquipType, PidPoint } from "./types";
import { GEOMETRY } from "./symbols";

export type Side = "left" | "right" | "top" | "bottom";

export const SIDES: readonly Side[] = ["top", "bottom", "left", "right"];

/** A contact on a symbol together with the direction a pipe leaves it. */
export interface PortRef extends PidPoint {
  side: Side;
}

export const OUTWARD: Record<Side, PidPoint> = {
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
  top: { x: 0, y: -1 },
  bottom: { x: 0, y: 1 },
};

/**
 * The edge a named port sits on. Read from the geometry rather than the name:
 * `shell_in` is on top of an exchanger, while `out` leaves a CSTR downwards.
 * Ports named after an edge are the author's explicit choice of direction.
 */
export function portRef(type: PidEquipType, port: string): PortRef {
  const { width, height, ports } = GEOMETRY[type];
  const p = ports[port]!;
  if (port === "left" || port === "right" || port === "top" || port === "bottom") {
    return { ...p, side: port };
  }
  const distance: Record<Side, number> = {
    left: p.x + width / 2,
    right: width / 2 - p.x,
    top: p.y + height / 2,
    bottom: height / 2 - p.y,
  };
  const side = SIDES.reduce((best, s) => (distance[s] < distance[best] ? s : best), "left" as Side);
  return { ...p, side };
}

/**
 * Where the painted body stops at the middle of an edge, for symbols that
 * have no nozzle there. Signals land on the drawn outline, not on the
 * invisible bounding box.
 */
const BODY_EDGE: Partial<Record<PidEquipType, Partial<Record<Side, number>>>> = {
  column_tray: { right: 26 },
  column_packed: { right: 26 },
  hx_air_cooled: { top: 39, bottom: 39 },
  reboiler: { top: 27 },
  condenser: { top: 24, bottom: 24 },
  pump_general: { top: 29, bottom: 29 },
  pump_centrifugal: { top: 29, bottom: 29 },
  pump_diaphragm: { top: 29, bottom: 29 },
  pump_pd: { top: 29, bottom: 29 },
  compressor: { top: 29, bottom: 29 },
  blower: { top: 29, bottom: 29 },
  reactor_cstr: { left: 34, right: 34 },
  reactor_pfr: { top: 24, bottom: 24 },
  cyclone: { left: 23, right: 23 },
  flare: { left: 13, right: 13 },
  cooling_tower: { bottom: 44 },
  boiler: { left: 39, right: 39 },
  burner: { top: 15, bottom: 15 },
  valve_gate: { top: 0, bottom: 0 },
  valve_ball: { top: 7, bottom: 7 },
  valve_globe: { top: 3, bottom: 3 },
  valve_butterfly: { top: 0, bottom: 0 },
  valve_check: { top: 0, bottom: 0 },
  valve_control: { bottom: 12 },
  valve_psv: { top: 29, bottom: 12 },
};

/** Flat undersides wide enough to tap beside the central nozzle: [y, half width]. */
const FLAT_BOTTOM: Partial<Record<PidEquipType, [number, number]>> = {
  tank_atm: [35, 40],
  tank_cone_roof: [40, 40],
  vessel_h: [25, 44],
  hx_shell_tube: [25, 59],
  hx_air_cooled: [39, 55],
  reactor_pfr: [24, 44],
  reboiler: [27, 28],
  boiler: [45, 39],
  filter: [28, 25],
};

/** A tap straight up into the underside, `dx` from the centre line. */
export function undersideContact(type: PidEquipType, dx: number): PortRef | undefined {
  const flat = FLAT_BOTTOM[type];
  return flat && Math.abs(dx) <= flat[1] ? { x: dx, y: flat[0], side: "bottom" } : undefined;
}

/** Crown header of symbols drawn with paired top nozzles: [half spacing, y]. */
const CROWN: Partial<Record<PidEquipType, [number, number]>> = {
  vessel_v: [14.5, -62],
  column_tray: [13, -87],
  column_packed: [13, -87],
  reactor_cstr: [14, -50],
};

/**
 * When vapour leaves and reflux returns through the same `top` port, give each
 * its own crown nozzle; one shared stub would read as a short circuit.
 */
export function crownNozzle(type: PidEquipType, role: "from" | "to"): PortRef | undefined {
  const crown = CROWN[type];
  return crown && { x: role === "to" ? -crown[0] : crown[0], y: crown[1], side: "top" };
}

/** True for a pipe drawn on one of the paired crown nozzles instead of the shared `top` port. */
export function onCrownNozzle(type: PidEquipType, port: PortRef): boolean {
  const crown = CROWN[type];
  return crown !== undefined && port.y === crown[1] && Math.abs(port.x) === crown[0];
}

/** Bubble offset from a centred lower nozzle that still taps straight up into the body. */
export function tapOffset(type: PidEquipType, preferred: number, least: number): number | undefined {
  const flat = FLAT_BOTTOM[type];
  if (!flat || flat[1] - 1 < least) return undefined;
  return Math.min(preferred, flat[1] - 1);
}

export function bodyContact(type: PidEquipType, side: Side): PortRef {
  const { width, height } = GEOMETRY[type];
  const horizontal = side === "left" || side === "right";
  const reach = BODY_EDGE[type]?.[side] ?? (horizontal ? width : height) / 2;
  return { x: OUTWARD[side].x * reach, y: OUTWARD[side].y * reach, side };
}

export function padBox(box: PidBox, pad: number): PidBox {
  return { left: box.left - pad, right: box.right + pad, top: box.top - pad, bottom: box.bottom + pad };
}

export function boxAround(x: number, y: number, halfWidth: number, halfHeight = halfWidth): PidBox {
  return { left: x - halfWidth, right: x + halfWidth, top: y - halfHeight, bottom: y + halfHeight };
}

export function boxesOverlap(a: PidBox, b: PidBox): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/** The thin box covered by one orthogonal segment. */
export function segmentBox(a: PidPoint, b: PidPoint, half = 0): PidBox {
  return {
    left: Math.min(a.x, b.x) - half,
    right: Math.max(a.x, b.x) + half,
    top: Math.min(a.y, b.y) - half,
    bottom: Math.max(a.y, b.y) + half,
  };
}

export function runLength(a: PidPoint, b: PidPoint): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

export function segmentsOf(points: PidPoint[]): Array<[PidPoint, PidPoint]> {
  return points.slice(1).map((b, i) => [points[i]!, b]);
}

export function unionBoxes(boxes: PidBox[]): PidBox {
  return {
    left: Math.min(...boxes.map((b) => b.left)),
    right: Math.max(...boxes.map((b) => b.right)),
    top: Math.min(...boxes.map((b) => b.top)),
    bottom: Math.max(...boxes.map((b) => b.bottom)),
  };
}
