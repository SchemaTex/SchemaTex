/**
 * Schematic-convention layout for netlist-mode circuits.
 *
 * The previous auto-layout was a graph drawing: components were placed in
 * declaration order along a single row (`x = i * COL_W`) across three fixed
 * vertical bands, and power/ground were drawn as full-width rails that every
 * pin dropped onto. That is a legitimate way to draw a graph, but a schematic
 * is not a graph drawing — it is a document with conventions that dominate
 * aesthetics, and ignoring them produces the "clothesline": canvas height
 * stayed constant while width grew 96px per component, so a 20-component
 * circuit came out at 6.7:1 and nothing about the picture said what the
 * circuit does.
 *
 * Three conventions drive this module:
 *
 *   1. POWER AND GROUND ARE NOT SIGNAL ADJACENCY. Shared top and bottom
 *      buses expose supply connections without making every powered component
 *      a neighbour in the signal graph. Buses do not require the old single-row
 *      placement: the signal-flow layers still determine component positions.
 *
 *   2. SIGNAL FLOWS LEFT TO RIGHT. X comes from topological depth along the
 *      signal path, not from the order the author happened to type components.
 *      Feedback nets are edges that point backwards; they are excluded from
 *      the layering pass and routed around afterwards instead of being allowed
 *      to distort placement.
 *
 *   3. PINS HAVE FIXED POSITIONS, SO THEY CONSTRAIN PLACEMENT. A two-terminal
 *      part bridging two layers lies horizontally; one that hangs off a node
 *      down to ground stands vertically. The engine already knew every pin
 *      coordinate — it simply had not been using them to decide anything.
 *
 * Crossing reduction is the standard barycenter sweep. Label placement is a
 * separate pass over candidate offsets, because label collisions are a
 * different problem from component placement and solving them together solves
 * neither well.
 */
import { labelLeader } from "../../core/label-placement";
import type { CircuitAST, CircuitComponent } from "../../core/types";
import { effectiveSymbolDef, normalizePinName, type PinAnchor } from "./symbols";
import { componentCaption, type LaidOutComponent } from "./layout";
import type {
  AutoLayoutResult,
  RoutedWire,
  SupplyFlagMark,
} from "./autolayout";
import { RAIL_LABEL } from "./autolayout";
import { measureRouting, isBetterRouting, routeSegments } from "./layout-quality";
import { estimateTextWidth, wrapTextToWidth } from "../../core/text-metrics";
import { compactRoute, intersectsBox, segmentEntersBox, obstacleFreeRoute, orthogonalRoute, routeBudget, type RouteBudget } from "../../core/layout/orthogonal-router";

/** Horizontal distance between adjacent signal-flow layers. */
const LAYER_W = 104;
/** Vertical distance between adjacent slots inside one layer. */
const SLOT_H = 88;
const LEFT_MARGIN = 78;
const TOP_MARGIN = 64;
/** Barycenter sweeps. Three is where the standard heuristic stops improving. */
const SWEEPS = 4;
const TERMINAL_LEAD = 18;
const BODY_CLEARANCE = 8;
const LABEL_GUTTER = 6;
const BRANCH_GAP = 24;
const BUS_CLEARANCE = 32;
const MAX_ASPECT = 2;

const GROUND_NET_NAMES = new Set(["gnd", "0", "ground", "agnd", "dgnd", "vss"]);

export interface SchematicLayoutOptions {
  /** Emitted for callers that want to explain the drawing (docs, tests). */
  collectStats?: boolean;
}

export interface SchematicLayoutStats {
  layers: number;
  maxSlots: number;
  implicitFlags: number;
  routedNets: number;
  labelsMoved: number;
  banded?: boolean;
  optimization?: { candidates: number; before: ReturnType<typeof measureRouting>; after: ReturnType<typeof measureRouting> };
}

interface PinRef {
  compId: string;
  pinName: string;
  net: string;
}

function isSource(c: CircuitComponent): boolean {
  return (
    c.componentType === "voltage_source" ||
    c.componentType === "current_source" ||
    c.componentType === "ac_source" ||
    c.componentType === "battery" ||
    c.componentType === "solar_cell" ||
    c.componentType === "vcc"
  );
}

/** Signed rail potentials relative to the return; unknown values use terminal polarity. */
function supplyLevels(
  sources: CircuitComponent[],
  pinMap: NonNullable<CircuitAST["pinMap"]>,
  groundNets: Set<string>
): Map<string, number> {
  // SI voltage prefixes, expressed in volts.
  const voltageScale: Record<string, number> = { "": 1, m: 1e-3, u: 1e-6, "µ": 1e-6, k: 1e3, M: 1e6 };
  const levels = new Map(Array.from(groundNets, (net) => [net, 0]));
  const polarity = new Map<string, number>();
  const supplies = sources.filter((source) =>
    ["voltage_source", "battery", "solar_cell"].includes(source.componentType)
  ).map((source) => {
    const { plus, minus } = pinMap[source.id] ?? {};
    polarity.set(plus, 1);
    polarity.set(minus, -1);
    const match = /^(?:[dD][cC]\s+)?([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*([muµkM]?)[Vv]?$/.exec(source.value?.trim() ?? "");
    return { plus, minus, voltage: match ? Number(match[1]) * voltageScale[match[2]]! : undefined };
  });
  // Propagate through series supplies as well as supplies connected directly to return.
  for (let pass = 0; pass < supplies.length; pass++) {
    for (const { plus, minus, voltage } of supplies) {
      if (voltage === undefined) continue;
      if (levels.has(minus) && !levels.has(plus)) levels.set(plus, levels.get(minus)! + voltage);
      if (levels.has(plus) && !levels.has(minus)) levels.set(minus, levels.get(plus)! - voltage);
    }
  }
  return new Map([...polarity, ...levels]);
}

function isGroundType(c: CircuitComponent): boolean {
  return (
    c.componentType === "ground" ||
    c.componentType === "gnd_signal" ||
    c.componentType === "gnd_chassis" ||
    c.componentType === "gnd_digital"
  );
}

function rotatePt(p: PinAnchor, angleDeg: number): PinAnchor {
  const r = (angleDeg * Math.PI) / 180;
  const c = Math.round(Math.cos(r));
  const s = Math.round(Math.sin(r));
  return { x: p.x * c - p.y * s, y: p.x * s + p.y * c };
}

function rotationOf(dir: "right" | "left" | "up" | "down"): number {
  return dir === "right" ? 0 : dir === "down" ? 90 : dir === "left" ? 180 : 270;
}

/**
 * Place one component and resolve every anchor into world coordinates.
 *
 * `mirror` flips the glyph horizontally about its own cell rather than
 * rotating it. That distinction matters for polarised parts: a diode whose
 * upstream pin sits on the right must have its anode drawn on the right, and
 * mirroring moves the glyph's geometry to match while leaving the part
 * occupying the same slot. Flipping a polarised part merely to make the
 * drawing look tidier would change what the drawing claims, so the caller
 * only ever mirrors when the netlist itself puts the upstream pin on the
 * right — the flip preserves the circuit, it does not restyle it.
 */
function placeAt(
  comp: CircuitComponent,
  x: number,
  y: number,
  dir: "right" | "left" | "up" | "down",
  mirror = false
): LaidOutComponent {
  const sym = effectiveSymbolDef(comp.componentType, comp.attrs);
  // Named boxes keep their text upright; other symbols honor authored orientation.
  const direction =
    sym.keepUpright ? "right" : comp.attrs?.dirExplicit === "true" ? comp.direction : sym.defaultDirection ?? dir;
  comp.direction = direction;
  const rot = rotationOf(direction);
  const anchors: Record<string, PinAnchor> = {};
  if (mirror && !sym.keepUpright && direction === "right") {
    for (const [name, pt] of Object.entries(sym.anchors)) {
      anchors[name] = { x: x + sym.length - pt.x, y: y + pt.y };
    }
    return {
      component: comp,
      x,
      y,
      rotation: 0,
      mirrorX: true,
      length: sym.length,
      anchors,
    };
  }
  for (const [name, pt] of Object.entries(sym.anchors)) {
    const rp = rotatePt(pt, rot);
    anchors[name] = { x: x + rp.x, y: y + rp.y };
  }
  return { component: comp, x, y, rotation: rot, length: sym.length, anchors };
}

function pinEntriesOf(
  ast: CircuitAST,
  comp: CircuitComponent
): Array<[string, string]> {
  const pins = ast.pinMap?.[comp.id];
  if (!pins) return [];
  return Object.entries(pins);
}

interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Bounds of the primitives used by the symbol library, before its transform.
 * Curves use their control hull; circular arcs reserve their endpoint envelopes.
 * This deliberately includes polarity marks and text painted inside ICs.
 */
/**
 * Measuring a symbol means rendering its SVG and reading the geometry back out,
 * which the router asks for thousands of times per drawing. The answer only
 * depends on the part, so it is kept until the part's attributes are replaced —
 * placement rewrites `attrs` wholesale, so comparing identity is enough.
 */
type Segment = { a: PinAnchor; b: PinAnchor };
const symbolGeometryCache = new WeakMap<CircuitComponent, {
  attrs: CircuitComponent["attrs"]; box: Box; edges: Segment[];
}>();

function symbolGeometry(comp: CircuitComponent) {
  const cached = symbolGeometryCache.get(comp);
  if (cached && cached.attrs === comp.attrs) return cached;
  const geometry = { attrs: comp.attrs, ...measureSymbol(comp) };
  symbolGeometryCache.set(comp, geometry);
  return geometry;
}

function measureSymbol(comp: CircuitComponent): { box: Box; edges: Segment[] } {
  const sym = effectiveSymbolDef(comp.componentType, comp.attrs);
  const points: PinAnchor[] = [];
  const edges: Segment[] = [];
  const outline = (vertices: PinAnchor[]) => {
    vertices.forEach((a, i) => {
      const b = vertices[(i + 1) % vertices.length]!;
      if (a.x === b.x || a.y === b.y) edges.push({ a, b });
    });
  };
  const add = (x: number, y: number) => points.push({ x, y });
  const svg = sym.svg(comp.label, comp.value, comp.attrs);
  for (const tag of svg.matchAll(/<(line|rect|circle|polygon|polyline|path|text)\b([^>]*)(?:>([^<]*)<\/text>)?/g)) {
    const attrs = Object.fromEntries([...tag[2]!.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    const n = (key: string) => Number(attrs[key] ?? 0);
    if (tag[1] === "line") {
      add(n("x1"), n("y1")); add(n("x2"), n("y2"));
    } else if (tag[1] === "rect") {
      const x = n("x"), y = n("y"), right = x + n("width"), bottom = y + n("height");
      add(x, y); add(right, bottom);
      if (attrs.class === "schematex-circuit-body" && !attrs.rx && !attrs.ry) {
        outline([{ x, y }, { x: right, y }, { x: right, y: bottom }, { x, y: bottom }]);
      }
    } else if (tag[1] === "circle") {
      add(n("cx") - n("r"), n("cy") - n("r"));
      add(n("cx") + n("r"), n("cy") + n("r"));
    } else if (tag[1] === "text") {
      const cls = attrs.class ?? "";
      const size = cls.endsWith("meter") ? 12 : cls.endsWith("panel-label") ? 11 : 9;
      const width = estimateTextWidth(tag[3] ?? "", size, { fontWeight: size === 9 ? 400 : 700 });
      const x = n("x") - (attrs["text-anchor"] === "middle" ? width / 2 : attrs["text-anchor"] === "end" ? width : 0);
      add(x, n("y") - size); add(x + width, n("y") + size * 0.25);
    } else if (tag[1] === "path") {
      let x = 0, y = 0;
      for (const command of (attrs.d ?? "").matchAll(/([MLHVQCAZ])([^MLHVQCAZ]*)/g)) {
        const values = (command[2]!.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi) ?? []).map(Number);
        if (command[1] === "H" || command[1] === "V") {
          for (const value of values) {
            if (command[1] === "H") x = value;
            else y = value;
            add(x, y);
          }
        } else if (command[1] === "A") {
          for (let i = 0; i + 6 < values.length; i += 7) {
            const rx = values[i]!, ry = values[i + 1]!;
            const nx = values[i + 5]!, ny = values[i + 6]!;
            add(Math.min(x, nx) - rx, Math.min(y, ny) - ry);
            add(Math.max(x, nx) + rx, Math.max(y, ny) + ry);
            x = nx; y = ny;
          }
        } else {
          for (let i = 0; i + 1 < values.length; i += 2) {
            x = values[i]!; y = values[i + 1]!; add(x, y);
          }
        }
      }
    } else {
      const values = (attrs.points ?? "").trim().split(/[ ,]+/).map(Number);
      const vertices: PinAnchor[] = [];
      for (let i = 0; i + 1 < values.length; i += 2) vertices.push({ x: values[i]!, y: values[i + 1]! });
      points.push(...vertices);
      if (tag[1] === "polygon" && attrs.class === "schematex-circuit-body") outline(vertices);
    }
  }
  if (!points.length) points.push(...Object.values(sym.anchors));
  return {
    edges,
    box: {
      minX: Math.min(...points.map((p) => p.x)) - 1,
      minY: Math.min(...points.map((p) => p.y)) - 1,
      maxX: Math.max(...points.map((p) => p.x)) + 1,
      maxY: Math.max(...points.map((p) => p.y)) + 1,
    },
  };
}

function transformSymbolPoint(it: LaidOutComponent, p: PinAnchor): PinAnchor {
  const local = it.mirrorX ? { x: it.length - p.x, y: p.y } : rotatePt(p, it.rotation);
  return { x: it.x + local.x, y: it.y + local.y };
}

/** Does this wire share ink with an outline rather than just meeting it? */
function followsOutline(item: LaidOutComponent, from: PinAnchor, to: PinAnchor): boolean {
  const vertical = from.x === to.x;
  if (!vertical && from.y !== to.y) return false;
  const axis = vertical ? "x" : "y";
  const along = vertical ? "y" : "x";
  return symbolGeometry(item.component).edges.some(edge => {
    const a = transformSymbolPoint(item, edge.a);
    const b = transformSymbolPoint(item, edge.b);
    return a[axis] === from[axis] && b[axis] === from[axis] &&
      Math.min(Math.max(a[along], b[along]), Math.max(from[along], to[along])) >
      Math.max(Math.min(a[along], b[along]), Math.min(from[along], to[along]));
  });
}

export function boxOf(it: LaidOutComponent, pad = 10): Box {
  const b = symbolGeometry(it.component).box;
  const corners = [
    { x: b.minX, y: b.minY }, { x: b.maxX, y: b.minY },
    { x: b.minX, y: b.maxY }, { x: b.maxX, y: b.maxY },
  ].map((p) => it.mirrorX ? { x: it.length - p.x, y: p.y } : rotatePt(p, it.rotation));
  return {
    minX: it.x + (Math.min(...corners.map((p) => p.x)) - pad),
    minY: it.y + (Math.min(...corners.map((p) => p.y)) - pad),
    maxX: it.x + (Math.max(...corners.map((p) => p.x)) + pad),
    maxY: it.y + (Math.max(...corners.map((p) => p.y)) + pad),
  };
}

export const CAPTION_LINE_HEIGHT = 13;

export function labelBox(comp: CircuitComponent, at: PinAnchor & { lines?: string[] }): Box {
  const width = Math.max(
    ...(at.lines ?? [componentCaption(comp) ?? ""]).map(line => estimateTextWidth(line, 11, { fontWeight: 600 })),
    estimateTextWidth(comp.value ?? "", 10)
  );
  // renderItem always puts the value baseline at labelY + 12, even without a ref.
  return {
    minX: at.x - width / 2 - 2, maxX: at.x + width / 2 + 2,
    minY: at.y + (componentCaption(comp) ? -11 : 2) - ((at.lines?.length ?? 1) - 1) * CAPTION_LINE_HEIGHT,
    maxY: at.y + (comp.value ? 15 : 3),
  };
}

export function flagBoxes(flags: SupplyFlagMark[], topOff: number): Box[] {
  return flags.flatMap((flag) => {
    const at = { x: flag.at.x, y: flag.at.y + topOff };
    if (flag.kind === "port") {
      const dir = flag.dir ?? "up";
      const glyphBox: Box =
        dir === "up"
          ? { minX: at.x - 6, maxX: at.x + 6, minY: at.y - 12, maxY: at.y + 1 }
          : dir === "down"
            ? { minX: at.x - 6, maxX: at.x + 6, minY: at.y - 1, maxY: at.y + 12 }
            : dir === "left"
              ? { minX: at.x - 12, maxX: at.x + 1, minY: at.y - 6, maxY: at.y + 6 }
              : { minX: at.x - 1, maxX: at.x + 12, minY: at.y - 6, maxY: at.y + 6 };
      if (!flag.label) return [glyphBox];
      const w = estimateTextWidth(flag.label, RAIL_LABEL.fontSize, { fontWeight: 600 });
      const textBox: Box =
        dir === "up"
          ? { minX: at.x - w / 2 - 2, maxX: at.x + w / 2 + 2, minY: at.y - 15 - RAIL_LABEL.fontSize, maxY: at.y - 12 }
          : dir === "down"
            ? { minX: at.x - w / 2 - 2, maxX: at.x + w / 2 + 2, minY: at.y + 23 - RAIL_LABEL.fontSize, maxY: at.y + 26 }
            : dir === "left"
              ? { minX: at.x - 14 - w - 2, maxX: at.x - 12, minY: at.y - 8, maxY: at.y + 6 }
              : { minX: at.x + 12, maxX: at.x + 14 + w + 2, minY: at.y - 8, maxY: at.y + 6 };
      return [glyphBox, textBox];
    }
    const component = { componentType: flag.kind } as CircuitComponent;
    const glyph = flag.kind === "label" ? [] : [boxOf(placeAt(component, at.x, at.y, flag.kind === "ground" ? "down" : "up"), 2)];
    if (flag.purpose === "local") {
      if (!flag.label) return glyph;
      const w = estimateTextWidth(flag.label, RAIL_LABEL.fontSize, { fontWeight: 600 });
      const ty = flag.kind === "ground" ? at.y + 30 : at.y - 15;
      return [...glyph, {
        minX: at.x - w / 2 - 2, maxX: at.x + w / 2 + 2,
        minY: ty - RAIL_LABEL.fontSize, maxY: ty + 3,
      }];
    }
    const boxes: Box[] = [...glyph];
    if (flag.label) {
      boxes.push({
        minX: at.x + RAIL_LABEL.x - 2, minY: at.y + RAIL_LABEL.y - RAIL_LABEL.fontSize,
        maxX: at.x + RAIL_LABEL.x + 2 + estimateTextWidth(flag.label, RAIL_LABEL.fontSize, { fontWeight: 600 }),
        maxY: at.y + RAIL_LABEL.y + 3,
      });
    }
    if (flag.kind === "label" && flag.purpose === "group" && flag.dividerWidth && flag.dividerWidth > 0) {
      boxes.push({
        minX: at.x + RAIL_LABEL.x,
        maxX: at.x + RAIL_LABEL.x + flag.dividerWidth,
        minY: at.y + RAIL_LABEL.y - 18,
        maxY: at.y + RAIL_LABEL.y - 14,
      });
    }
    return boxes;
  });
}

function boxesOverlap(a: Box, b: Box): boolean {
  return !(
    a.maxX <= b.minX ||
    b.maxX <= a.minX ||
    a.maxY <= b.minY ||
    b.maxY <= a.minY
  );
}

/** Branch IDs append component/pin suffixes; a net itself may contain dots. */
export function routeNet(id: string, nets: Iterable<string>): string {
  return [...nets].filter(net => id === net || id.startsWith(`${net}.`))
    .sort((a, b) => b.length - a.length)[0] ?? id;
}

function terminalLeads(items: LaidOutComponent[], pinMap: NonNullable<CircuitAST["pinMap"]>) {
  const bounds = new Map(items.map(item => [item, boxOf(item, BODY_CLEARANCE)]));
  return items.flatMap(item => {
    const b = boxOf(item, 0);
    return Object.entries(pinMap[item.component.id] ?? {}).filter(([pin]) => item.anchors[pin]).map(([pin, net]) => {
      const at = item.anchors[pin]!;
      const end = [
        { x: b.minX - TERMINAL_LEAD, y: at.y }, { x: b.maxX + TERMINAL_LEAD, y: at.y },
        { x: at.x, y: b.minY - TERMINAL_LEAD }, { x: at.x, y: b.maxY + TERMINAL_LEAD },
      ].sort((a, b) => Math.abs(a.x - at.x) + Math.abs(a.y - at.y) -
        Math.abs(b.x - at.x) - Math.abs(b.y - at.y))[0]!;
      // Escape only as far as the available channel permits. A fixed lead
      // can overshoot a narrow but valid gap and end inside a neighbour.
      const vertical = at.x === end.x;
      const sign = Math.sign(vertical ? end.y - at.y : end.x - at.x);
      for (const [other, obstacle] of bounds) {
        if (other === item || !(vertical
          ? at.x > obstacle.minX && at.x < obstacle.maxX
          : at.y > obstacle.minY && at.y < obstacle.maxY)) continue;
        const edge = vertical ? (sign > 0 ? obstacle.minY : obstacle.maxY)
          : (sign > 0 ? obstacle.minX : obstacle.maxX);
        const distance = sign * (edge - (vertical ? at.y : at.x));
        if (distance <= 0) continue;
        if (vertical && sign * (end.y - at.y) >= distance) end.y = edge - sign;
        if (!vertical && sign * (end.x - at.x) >= distance) end.x = edge - sign;
      }
      return { net, points: [at, end] };
    });
  });
}

/** Reserve terminal leads as well as bodies, so an earlier net cannot fence in a pin. */
function routerFor(items: LaidOutComponent[], pinMap: NonNullable<CircuitAST["pinMap"]>, budget: RouteBudget, bestEffort: boolean) {
  const bodies = items.map(item => ({ item, box: boxOf(item, 0) }));
  const boxes = bodies.filter(({ item }) => item.component.componentType !== "wire").map(({ box: b }) =>
    ({ left: b.minX - BODY_CLEARANCE, right: b.maxX + BODY_CLEARANCE,
      top: b.minY - BODY_CLEARANCE, bottom: b.maxY + BODY_CLEARANCE, padding: BODY_CLEARANCE }));
  const leads = terminalLeads(items, pinMap);
  const nets = new Set(Object.values(pinMap).flatMap(pins => Object.values(pins)));
  const escape = (point: PinAnchor, net: string) => leads.find((lead) => lead.net === net && lead.points[0]!.x === point.x && lead.points[0]!.y === point.y)?.points[1] ?? point;
  return (from: PinAnchor, to: PinAnchor, routes: RoutedWire[], net: string): PinAnchor[] => {
    const junctionBoxes = routes.filter(r => routeNet(r.netId, nets) !== net)
      .flatMap(r => (r.junctions ?? []).map(dot => ({
        left: dot.x - LABEL_GUTTER, right: dot.x + LABEL_GUTTER,
        top: dot.y - LABEL_GUTTER, bottom: dot.y + LABEL_GUTTER,
      })));
    const routingBoxes = [...boxes, ...junctionBoxes];
    const safeEscape = (point: PinAnchor) => {
      const end = escape(point, net);
      if (!clearsWires(point, end) || junctionBoxes.some(box => intersectsBox(point, end, box))) return point;
      // Leave room for a turn before an existing crossing in a narrow gap.
      if (segments.some(s => end.x >= s.minX - 2 && end.x <= s.maxX + 2 &&
          end.y >= s.minY - 2 && end.y <= s.maxY + 2)) {
        return { x: (point.x + end.x) / 2, y: (point.y + end.y) / 2 };
      }
      return end;
    };
    const occupied = [...routes.map((r) => ({ net: routeNet(r.netId, nets), points: r.points })), ...leads];
    const segments = occupied.filter((r) => r.net !== net).flatMap((r) => r.points.slice(1).map((b, i) => {
      const a = r.points[i]!;
      return { a, b, minX: Math.min(a.x, b.x), maxX: Math.max(a.x, b.x),
        minY: Math.min(a.y, b.y), maxY: Math.max(a.y, b.y) };
    }));
    // Check crossings separately from shared runs. A clean crossing need not
    // trigger a visibility search, especially when a chain folds to another row.
    const clearsWires = (from: PinAnchor, to: PinAnchor) => !segments.some(({ a, b, minX, maxX, minY, maxY }) => from.x === to.x
        ? a.x === b.x && Math.abs(a.x - from.x) < LABEL_GUTTER && Math.min(Math.max(from.y, to.y), maxY) > Math.max(Math.min(from.y, to.y), minY)
        : a.y === b.y && Math.abs(a.y - from.y) < LABEL_GUTTER && Math.min(Math.max(from.x, to.x), maxX) > Math.max(Math.min(from.x, to.x), minX));
    const clear = (a: PinAnchor, b: PinAnchor) =>
      !routingBoxes.some(box => intersectsBox(a, b, box)) && clearsWires(a, b);
    const candidates: PinAnchor[][] = [];
    // A straight connection may leave its own terminal without an artificial
    // dogleg. Only its endpoint bodies get this exception, and the wire must
    // still stay outside the actual symbol on both ends. Bounds include pin
    // leads: crossing an exterior lead is distinct from sharing a body stroke.
    const hasEndpoint = (item: LaidOutComponent) => Object.entries(pinMap[item.component.id] ?? {})
      .some(([pin, owner]) => owner === net && [from, to].some(p =>
        item.anchors[pin]?.x === p.x && item.anchors[pin]?.y === p.y));
    if ((from.x === to.x || from.y === to.y) && clearsWires(from, to) &&
      !junctionBoxes.some(box => intersectsBox(from, to, box)) &&
      bodies.every(({item, box: b}) => {
        const endpoint = hasEndpoint(item);
        if (endpoint && followsOutline(item, from, to)) return false;
        const pad = endpoint ? -1 : BODY_CLEARANCE;
        return !intersectsBox(from, to, {left: b.minX - pad, right: b.maxX + pad,
          top: b.minY - pad, bottom: b.maxY + pad});
      })) candidates.push([from, to]);
    const start = safeEscape(from), end = safeEscape(to), x = (start.x + end.x) / 2, y = (start.y + end.y) / 2;
    // Only terminal leads may enter a body's clearance envelope. Route the
    // space between their outward ends; never grant a whole net/body exemption.
    const accept = (points: PinAnchor[]) => {
      if (points.slice(1).every((point, i) => clear(points[i]!, point))) {
        candidates.push(compactRoute([from, ...points, to]));
      }
    };
    if (start.x === end.x || start.y === end.y) accept([start, end]);
    for (const points of [
      [start, { x: start.x, y: end.y }, end],
      [start, { x: end.x, y: start.y }, end],
      [start, { x, y: start.y }, { x, y: end.y }, end],
      [start, { x: start.x, y }, { x: end.x, y }, end],
    ]) accept(points);
    // Adjacent folded branches need separate escape columns. Try one lead's
    // clearance on either side of each port before building a visibility grid.
    for (const dx of [TERMINAL_LEAD, -TERMINAL_LEAD]) {
      for (const ex of [-TERMINAL_LEAD, TERMINAL_LEAD]) {
        const points = [start, { x: start.x + dx, y: start.y },
          { x: start.x + dx, y }, { x: end.x + ex, y },
          { x: end.x + ex, y: end.y }, end];
        accept(points);
      }
    }
    if (candidates.length) {
      // Use the same unique-ink/bend/crossing objective as whole-layout search,
      // rather than accepting the first unobstructed template. The ink already
      // on the page is measured once and held fixed across the candidates.
      const drawn = routeSegments(routes, [...nets]).segments;
      return candidates.map(points => ({ points, score: measureRouting(
        [{ netId: net, points }], [...nets], { baseline: drawn }).cost,
      })).sort((a, b) => a.score - b.score)[0]!.points;
    }
    const route = bestEffort ? orthogonalRoute : obstacleFreeRoute;
    return compactRoute([from, ...route(start, end, routingBoxes, occupied, net, Infinity, budget), to]);
  };
}

/** Score the exact same attachment and text edge that the renderer draws. */
export function captionLeader(body: Box, caption: Box) {
  const attachment = {
    x: Math.max(body.minX, Math.min(body.maxX, (caption.minX + caption.maxX) / 2)),
    y: Math.max(body.minY, Math.min(body.maxY, (caption.minY + caption.maxY) / 2)),
  };
  return labelLeader({ x: caption.minX, y: caption.minY,
    width: caption.maxX - caption.minX, height: caption.maxY - caption.minY }, [attachment, attachment]);
}

export function placeLabels(
  items: LaidOutComponent[],
  routes: RoutedWire[],
  flags: SupplyFlagMark[] = [],
  topOff = 0
): { moved: number } {
  const taken = [...items.map((it) => boxOf(it, 2)), ...flagBoxes(flags.filter((flag) => flag.kind !== "label"), topOff)];
  // Standalone net captions stay at their terminals, but still occupy their full text box.
  for (const item of items.filter((item) => item.component.componentType === "label")) {
    const dir = item.component.direction;
    const width = estimateTextWidth(item.component.label ?? "", 11, { fontWeight: 600 });
    const x = item.x + (dir === "right" ? 6 : dir === "left" ? -6 - width : -width / 2);
    const y = item.y + (dir === "down" ? 14 : dir === "up" ? -6 : 4);
    taken.push({ minX: x, minY: y - 11, maxX: x + width, maxY: y + 3 });
  }
  const wires = new Set<Box>();
  for (const r of routes) {
    for (let i = 0; i + 1 < r.points.length; i++) {
      const a = r.points[i]!, b = r.points[i + 1]!;
      const wire = {
        minX: Math.min(a.x, b.x) - 2, minY: Math.min(a.y, b.y) - 2,
        maxX: Math.max(a.x, b.x) + 2, maxY: Math.max(a.y, b.y) + 2,
      };
      taken.push(wire);
      wires.add(wire);
    }
    for (const dot of r.junctions ?? []) {
      taken.push({ minX: dot.x - 3.5, minY: dot.y - 3.5, maxX: dot.x + 3.5, maxY: dot.y + 3.5 });
    }
  }
  for (const flag of flags.filter((flag) => flag.kind === "label")) {
    const boxes = flagBoxes([flag], topOff);
    const initial = boxes[0]!;
    if (taken.some(box => boxesOverlap(initial, box))) {
      // Search nearby free space in every direction. An upward-only scan can
      // carry a caption along an entire vertical conductor to the page header.
      const offsets = taken.flatMap(box => {
        const xs = [0, box.minX - initial.maxX - LABEL_GUTTER, box.maxX - initial.minX + LABEL_GUTTER];
        const ys = [0, box.minY - initial.maxY - LABEL_GUTTER, box.maxY - initial.minY + LABEL_GUTTER];
        return xs.flatMap(x => ys.map(y => ({ x, y })));
      }).sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y));
      // The extreme top edge always provides a candidate even in dense wiring.
      const offset = offsets.find(({ x, y }) => !taken.some(box => boxesOverlap({
        minX: initial.minX + x, maxX: initial.maxX + x,
        minY: initial.minY + y, maxY: initial.maxY + y,
      }, box)))!;
      flag.at.x += offset.x; flag.at.y += offset.y;
      for (const box of boxes) {
        box.minX += offset.x; box.maxX += offset.x;
        box.minY += offset.y; box.maxY += offset.y;
      }
    }
    taken.push(...boxes);
  }
  let moved = 0;
  const leaders: Segment[] = [];
  // Reserve the most constrained (widest) captions first.
  const labels = items.map((item, index) => ({ item, body: taken[index]!, text: labelBox(item.component, { x: 0, y: 0 }) }));
  for (const { item, body, text } of labels.sort((a, b) => b.text.maxX - a.text.maxX)) {
    const comp = item.component;
    if ((!componentCaption(comp) && !comp.value) || ["wire", "dot", "label"].includes(comp.componentType)) continue;
    const owner = boxOf(item, 0);
    const cx = (body.minX + body.maxX) / 2, cy = (body.minY + body.maxY) / 2;
    let best = Infinity, bestLength = Infinity, shifted = false;
    const leaderCost = (length: number) => length + Math.max(0, length - SLOT_H) ** 2;
    const search = (text: Box, lines?: string[], gap = LABEL_GUTTER) => {
      const w = text.maxX - text.minX, h = text.maxY - text.minY;
      const vertical = item.rotation % 180 !== 0;
      const offset = effectiveSymbolDef(comp.componentType, comp.attrs).labelOffset;
      // Always start at the current body. A pin override can move it across the
      // sheet while its previously computed labelPos still points at the old row.
      const preferred = {
        x: (vertical ? body.maxX + LABEL_GUTTER : cx - w / 2) + (offset?.dx ?? 0),
        y: (vertical ? cy - h / 2 : body.minY - LABEL_GUTTER - h) + (offset?.dy ?? 0),
      };
      const distance = (a: number, b: number, min: number, max: number) => Math.max(0, min - b, a - max);
      const dx = (x: number) => distance(x, x + w, owner.minX, owner.maxX);
      const dy = (y: number) => distance(y, y + h, owner.minY, owner.maxY);
      const xs = new Set([preferred.x, cx - w / 2, body.minX, body.maxX - w]);
      const ys = new Set([preferred.y, cy - h / 2, body.minY, body.maxY - h]);
      for (const box of taken) {
        xs.add(box.minX - w - gap); xs.add(box.maxX + gap);
        ys.add(box.minY - h - gap); ys.add(box.maxY + gap);
      }
      // Obstacle edges form the free rectangles. Their minimum leader length
      // bounds the score, so distant rows and columns need never be visited.
      const rows = [...ys].sort((a, b) => dy(a) - dy(b));
      for (const x of [...xs].sort((a, b) => dx(a) - dx(b))) {
        if (leaderCost(dx(x)) >= best) break;
        const blockers = taken.filter(b => x < b.maxX && x + w > b.minX);
        for (const y of rows) {
          const length = Math.hypot(dx(x), dy(y));
          if (leaderCost(length) >= best) break;
          if (blockers.some(b => y < b.maxY && y + h > b.minY)) continue;
          const box = { minX: x, minY: y, maxX: x + w, maxY: y + h };
          let score = leaderCost(length) + ((lines?.length ?? 1) - 1) * 10
            + 0.15 * Math.hypot(x - preferred.x, y - preferred.y)
            + 0.2 * Math.hypot(x + w / 2 - cx, y + h / 2 - cy);
          if (score >= best) continue;
          const leader = captionLeader(owner, box);
          const rect = { left: x, right: x + w, top: y, bottom: y + h };
          if (leaders.some(l => segmentEntersBox(l.a, l.b, rect))) score += SLOT_H * 2;
          for (const b of taken) {
            if (score >= best) break;
            if (b === body) continue;
            if (leader && segmentEntersBox(leader.from, leader.to,
              { left: b.minX, right: b.maxX, top: b.minY, bottom: b.maxY })) {
              score += wires.has(b) ? 18 : SLOT_H * 2;
            }
            if (distance(x, x + w, b.minX, b.maxX) < 3 && distance(y, y + h, b.minY, b.maxY) < 3) score += 12;
          }
          if (score < best) {
            best = score;
            bestLength = length;
            shifted = x !== preferred.x || y !== preferred.y;
            item.labelPos = { x: x - text.minX, y: y - text.minY, lines };
          }
        }
      }
    };
    search(text);
    // In a dense corridor a narrow, multiline caption can stay beside its
    // symbol where no full-width row would fit. Keep the value below it.
    const title = componentCaption(comp);
    const words = title?.split(/\s+/) ?? [];
    const longest = Math.ceil(Math.max(0, ...words.map(word => estimateTextWidth(word, 11, { fontWeight: 600 })))) + 4;
    if (title && words.length > 1) for (const width of [110, 76, longest]) {
      if (best < SLOT_H / 2 || bestLength <= 2 * LABEL_GUTTER) break;
      if (width < longest || width >= text.maxX - text.minX) continue;
      const lines = wrapTextToWidth(title, 11, width, { fontWeight: 600 });
      search(labelBox(comp, { x: 0, y: 0, lines }), lines);
    }
    // Wire envelopes already include the stroke. In a narrow gap reduce
    // only the extra whitespace before accepting a long callout.
    if (bestLength > SLOT_H / 2) {
      search(text, undefined, 1);
      if (title && words.length > 1) {
        const lines = wrapTextToWidth(title, 11, longest, { fontWeight: 600 });
        search(labelBox(comp, { x: 0, y: 0, lines }), lines, 1);
      }
    }
    if (shifted) moved++;
    const caption = labelBox(comp, item.labelPos!);
    taken.push(caption);
    const leader = captionLeader(owner, caption);
    if (leader) leaders.push({ a: leader.from, b: leader.to });
  }
  return { moved };
}

function finalize(
  items: LaidOutComponent[],
  routes: RoutedWire[],
  flags: SupplyFlagMark[],
  topOff = 0
): AutoLayoutResult {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const eat = (p: { x: number; y: number }) => {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  };
  const eatBox = (box: Box) => {
    eat({ x: box.minX, y: box.minY });
    eat({ x: box.maxX, y: box.maxY });
  };
  for (const it of items) {
    eatBox(boxOf(it, 0));
    for (const a of Object.values(it.anchors)) eat(a);
    if (it.labelPos) eatBox(labelBox(it.component, it.labelPos));
  }
  for (const r of routes) {
    for (const p of r.points) eat(p);
    for (const p of r.junctions ?? []) eatBox({ minX: p.x - 3.5, maxX: p.x + 3.5, minY: p.y - 3.5, maxY: p.y + 3.5 });
  }
  for (const box of flagBoxes(flags, topOff)) eatBox(box);
  if (!isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 200;
    maxY = 200;
  }
  const pad = 44;
  minX -= pad;
  minY -= pad + 8;
  maxX += pad;
  maxY += pad;
  return {
    width: maxX - minX,
    height: maxY - minY,
    offsetX: -minX,
    offsetY: -minY,
    items,
    routes,
    flags,
  };
}

// Reserve the painted body, measured caption and terminal leads together.
const spacing = (comp: CircuitComponent, dir: "right" | "down" = "down") => {
  const body = boxOf(placeAt({ ...comp }, 0, 0, dir), 0), label = labelBox(comp, { x: 0, y: 0 });
  return { width: Math.ceil(body.maxX - body.minX + label.maxX - label.minX + BRANCH_GAP + TERMINAL_LEAD),
    height: Math.ceil(body.maxY - body.minY + label.maxY - label.minY + BRANCH_GAP + TERMINAL_LEAD) };
};

const placeUpright = (ast: CircuitAST, comp: CircuitComponent, topPin: string, x: number, y: number) => {
  const sym = effectiveSymbolDef(comp.componentType, comp.attrs);
  const top = sym.anchors[topPin]!;
  const other = pinEntriesOf(ast, comp).find(([pin]) => pin !== topPin);
  const bottom = other ? sym.anchors[other[0]] : undefined;
  const dir = bottom && top.x > bottom.x ? "up" : "down";
  const laid = placeAt(comp, x, y, dir);
  const shift = { x: x - laid.anchors[topPin]!.x, y: y - laid.anchors[topPin]!.y };
  laid.x += shift.x; laid.y += shift.y;
  for (const anchor of Object.values(laid.anchors)) { anchor.x += shift.x; anchor.y += shift.y; }
  return laid;
};

function classifyCircuit(ast: CircuitAST, supplies?: { powerNets: Set<string>; groundNets: Set<string> }) {
  const pinMap = ast.pinMap ?? {};
  // ── 1. Classify nets ──────────────────────────────────────────
  // Source glyphs identify drivers; connectivity decides which drivers are
  // supplies. A separate source entering a two-pin input branch is excitation,
  // even when its glyph is a DC source. AC mains can still supply a whole circuit.
  const groundNets = new Set<string>();
  const powerNets = new Set<string>();
  const allPins: PinRef[] = [];
  for (const comp of ast.components) {
    for (const [pinName, net] of pinEntriesOf(ast, comp)) {
      allPins.push({ compId: comp.id, pinName, net });
      if (GROUND_NET_NAMES.has(net.toLowerCase()) || isGroundType(comp)) groundNets.add(net);
    }
  }
  const drivers = ast.components.filter(isSource);
  // DC sources linked through a two-terminal transfer path share one network.
  // Cutting each source tap into a supply bus destroys that path. Walk only
  // two-terminal links away from the common return: ICs do not conduct from
  // every pin to every other pin, so they must not join unrelated supplies.
  const transferAdjacency = new Map<string, Set<string>>();
  for (const comp of ast.components.filter(c => !isSource(c) && !["capacitor", "electrolytic_cap", "variable_cap", "varactor", "crystal"].includes(c.componentType))) {
    const nets = pinEntriesOf(ast, comp).map(([, net]) => net);
    if (nets.length !== 2 || nets.some(net => groundNets.has(net))) continue;
    for (const [a, b] of [[nets[0]!, nets[1]!], [nets[1]!, nets[0]!]]) {
      if (!transferAdjacency.has(a!)) transferAdjacency.set(a!, new Set());
      transferAdjacency.get(a!)!.add(b!);
    }
  }
  const transferSources = new Set<CircuitComponent>();
  const transferRoots = new Set<CircuitComponent>();
  const groundedDrivers = drivers.filter(driver => driver.componentType !== "ac_source" &&
    pinEntriesOf(ast, driver).length === 2 &&
    pinEntriesOf(ast, driver).some(([, net]) => groundNets.has(net)));
  for (const source of groundedDrivers) {
    if (transferSources.has(source)) continue;
    const visited = new Set(pinEntriesOf(ast, source).map(([, net]) => net)
      .filter(net => !groundNets.has(net)));
    for (const net of visited) for (const next of transferAdjacency.get(net) ?? []) visited.add(next);
    const connected = groundedDrivers.filter(driver => pinEntriesOf(ast, driver)
      .some(([, net]) => visited.has(net)));
    const sourceNets = new Set(connected.flatMap(driver => pinEntriesOf(ast, driver)
      .map(([, net]) => net).filter(net => !groundNets.has(net))));
    if (connected.length < 2 || sourceNets.size < 2) continue;
    connected.forEach(driver => transferSources.add(driver));
    transferRoots.add(source);
  }
  let supplySources = drivers.filter((comp) => !transferSources.has(comp) && (
    (drivers.length === 1 && (comp.componentType !== "ac_source" ||
      pinEntriesOf(ast, comp).every(([, net]) => !groundNets.has(net)))) ||
    pinEntriesOf(ast, comp).some(([, net]) => !groundNets.has(net) &&
      new Set(allPins.filter((p) => p.net === net && p.compId !== comp.id).map((p) => p.compId)).size > 1)));
  let excitations = drivers.filter((comp) => transferRoots.has(comp) ||
    (!transferSources.has(comp) && !supplySources.includes(comp)));
  let excitationNets = new Set(excitations.flatMap((comp) =>
    pinEntriesOf(ast, comp).map(([, net]) => net).filter((net) => !groundNets.has(net))));
  for (const comp of supplySources) {
    for (const [, net] of pinEntriesOf(ast, comp)) {
      if (!groundNets.has(net)) powerNets.add(net);
    }
  }

  const terminalBlocks = ast.components.filter((c) => c.componentType === "terminal_block");
  for (const source of supplySources) {
    const minus = pinMap[source.id]?.minus;
    if (minus && source.componentType !== "ac_source" && !groundNets.size) groundNets.add(minus);
  }
  // Protection, named wires, and high-fanout power converters carry a shared
  // supply onward to their consumers. Regulators with small local loads (<= 3
  // parts, e.g. a single decoupling cap + LED branch) keep their direct run.
  for (let changed = true; changed;) {
    changed = false;
    for (const comp of ast.components.filter((c) => ["fuse", "fuse_slow", "wire"].includes(c.componentType))) {
      const nets = pinEntriesOf(ast, comp).map(([, net]) => net);
      if (!nets.some((net) => powerNets.has(net))) continue;
      for (const net of nets) if (!groundNets.has(net) && !powerNets.has(net) &&
        allPins.filter((pin) => pin.net === net).length > 2) {
        powerNets.add(net); changed = true;
      }
    }
    for (const comp of ast.components.filter((c) => c.componentType === "voltage_regulator" || c.componentType === "dc_dc_converter")) {
      const nets = pinEntriesOf(ast, comp).map(([, net]) => net);
      if (!nets.some((net) => powerNets.has(net))) continue;
      for (const net of nets) {
        if (groundNets.has(net) || powerNets.has(net)) continue;
        const compsOnNet = new Set(
          allPins.filter((pin) => pin.net === net && !terminalBlocks.some((b) => b.id === pin.compId)).map((pin) => pin.compId)
        );
        if (compsOnNet.size >= 4) {
          powerNets.add(net);
          changed = true;
        }
      }
    }
  }
  for (const comp of ast.components) for (const [pin, role] of Object.entries(comp.pinRoles ?? {})) {
    const net = pinMap[comp.id]?.[pin];
    if (!net) continue;
    if (role === "power") powerNets.add(net);
    if (role === "return") groundNets.add(net);
  }
  for (const net of groundNets) powerNets.delete(net);

  // A functional block inherits the sheet's supply identities. A source is
  // not required inside every block, and an isolated return is never merged.
  if (supplies) {
    powerNets.clear(); groundNets.clear();
    for (const net of supplies.powerNets) powerNets.add(net);
    for (const net of supplies.groundNets) groundNets.add(net);
    supplySources = drivers.filter(comp => pinEntriesOf(ast, comp).every(([, net]) => powerNets.has(net) || groundNets.has(net)));
    excitations = drivers.filter(comp => !supplySources.includes(comp));
    excitationNets = new Set(excitations.flatMap(comp => pinEntriesOf(ast, comp).map(([, net]) => net).filter(net => !groundNets.has(net))));
  }
  const isSupplyNet = (net: string) => groundNets.has(net) || powerNets.has(net);

  // Supply classification keeps rails out of signal adjacency. Drawing a bus
  // is a separate fan-out decision: a source-to-load pair needs only a wire.
  const busNets = new Set([...powerNets, ...groundNets].filter((net) =>
    groundNets.has(net) || new Set(allPins.filter((p) => p.net === net &&
      !terminalBlocks.some(block => block.id === p.compId)).map((p) => p.compId)).size > 2));

  const levels = supplyLevels(supplySources, pinMap, groundNets);
  const powerBuses = [...busNets].filter((net) => !groundNets.has(net))
    .sort((a, b) => (levels.get(b) ?? 0) - (levels.get(a) ?? 0));
  const explicitGrounds = ast.components.filter(isGroundType);
  const placeable = ast.components.filter((c) => !isGroundType(c) && !terminalBlocks.includes(c));
  const railOnly = placeable.filter((comp) => {
    const pins = pinEntriesOf(ast, comp);
    return pins.length > 0 && pins.every(([, net]) => isSupplyNet(net));
  });
  const nonSource = placeable.filter((c) => !railOnly.includes(c) && !excitations.includes(c));

  // A two-terminal part with exactly one leg on a supply is a shunt. It does
  // not belong in the signal-flow graph at all: it has no downstream, and
  // letting it claim its own layer both lengthens the drawing and — worse —
  // stacks parallel shunts into a column that reads as a series chain. The
  // textbook idiom is to hang it off the node it taps, which is what step 5b
  // does once the nodes have coordinates.
  const netPinCount = new Map<string, number>();
  for (const p of allPins) {
    netPinCount.set(p.net, (netPinCount.get(p.net) ?? 0) + 1);
  }

  /**
   * Does this two-terminal part hang off a node, or is it a link in a chain?
   *
   * "One leg on a supply" is not the answer on its own. The first resistor of
   * a ten-resistor ladder has one leg on the supply and is unmistakably a link
   * — drawing it upright while its nine identical siblings lie flat tells the
   * reader it is a different kind of element. The pull-up in an astable also
   * has one leg on the supply and is unmistakably hanging.
   *
   * What separates them is the node on the other end. A net with exactly two
   * pins is a junction between two parts: the chain continues through it. A
   * net with three or more is a real node with several consumers, and a part
   * feeding it from a rail is pulling that node up. Ground returns always
   * hang, because that is the direction the drawing reserves for them.
   */
  const isShuntComp = (c: CircuitComponent): boolean => {
    const pins = pinEntriesOf(ast, c);
    if (pins.length !== 2) return false;
    const supply = pins.filter(([, n]) => isSupplyNet(n));
    if (supply.length !== 1) return false;
    if (groundNets.has(supply[0]![1])) return true;
    const signal = pins.find(([, n]) => !isSupplyNet(n));
    return signal ? (netPinCount.get(signal[1]) ?? 0) >= 3 : false;
  };
  // A part fed from a supply rail is carrying signal forward; a part returning
  // to ground is hanging off a node. Only the second reads as a shunt leg, and
  // keeping that distinction is what stops a divider from being drawn as two
  // unrelated parts side by side.
  const isGroundShunt = (c: CircuitComponent): boolean => {
    const pins = pinEntriesOf(ast, c);
    if (pins.length !== 2) return false;
    return pins.filter(([, n]) => groundNets.has(n)).length === 1;
  };

  let shuntComps = nonSource.filter(isShuntComp);
  let signalComps = nonSource.filter((c) => !isShuntComp(c));
  // An RC network or a divider is *all* shunt by the broad definition — there
  // is no separate signal path to hang them off, because they are the signal
  // path. Promote the supply-fed ones to carry the chain and let the ones
  // returning to ground keep hanging, which is how both are always drawn.
  if (signalComps.length === 0) {
    signalComps = nonSource.filter((c) => !isGroundShunt(c));
    shuntComps = nonSource.filter(isGroundShunt);
  }

  return { isBlock: !!supplies, ast, pinMap, groundNets, powerNets, allPins, supplySources, excitations, excitationNets, terminalBlocks, isSupplyNet, busNets, powerBuses, explicitGrounds, railOnly, nonSource, shuntComps, signalComps };
}

const UPPERCASE_PIN_SIGNALS = new Set([
  "sda", "scl", "tx", "rx", "txd", "rxd", "clk", "sck", "mosi", "miso",
  "cs", "ss", "en", "rst", "reset", "pwm", "in", "out", "vcc", "vdd",
  "vss", "gnd", "vin", "vout", "canh", "canl", "dp", "dm", "swd", "dio",
]);

function formatSemanticPinLabel(net: string, isPower: boolean, isGround: boolean, multiplePower: boolean): string {
  if (isGround) return net === "GND" ? "GND" : net.toUpperCase();
  if (isPower) return multiplePower ? net.toUpperCase() : "VCC";
  const lower = net.toLowerCase();
  if (UPPERCASE_PIN_SIGNALS.has(lower)) return net.toUpperCase();
  return net.length > 12 ? net.slice(0, 12) : net;
}

/**
 * Give auto-numbered generic ICs (e.g. `type=esp32`, `type=moisture_sensor`)
 * schematic-convention pin placement (power top, ground bottom, upstream left,
 * downstream right) and human-readable pin names on the painted symbol while
 * preserving numeric `ast.pinMap` keys ("1".."N") for callers and tests.
 */
function enrichGenericIcPins(topology: CircuitTopology): void {
  const { ast, groundNets, powerNets, allPins } = topology;
  const compOrder = new Map(ast.components.map((c, idx) => [c.id, idx]));
  for (const comp of ast.components) {
    if (comp.componentType !== "generic_ic") continue;
    if (comp.attrs?.pins !== undefined) continue;
    if (comp.attrs?.pins_top !== undefined || comp.attrs?.pins_bottom !== undefined) continue;
    const leftRaw = comp.attrs?.pins_left?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
    const rightRaw = comp.attrs?.pins_right?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
    const existing = [...leftRaw, ...rightRaw];
    if (existing.length === 0 || !existing.every((p) => /^\d+$/.test(p))) continue;

    const pins = pinEntriesOf(ast, comp);
    if (pins.length < 2) continue;

    const powerPins = pins.filter(([, net]) => powerNets.has(net));
    const groundPins = pins.filter(([, net]) => groundNets.has(net));
    const signalPins = pins.filter(([, net]) => !powerNets.has(net) && !groundNets.has(net));
    const hasSemanticSignals = signalPins.some(([, net]) => net.length >= 2 && !/^(n?\d+)$/i.test(net));
    if (!hasSemanticSignals) continue;
    const multiplePower = new Set(powerPins.map(([, net]) => net)).size > 1;

    const top: string[] = powerPins.map(([k]) => k);
    const bottom: string[] = groundPins.map(([k]) => k);
    const left: string[] = [];
    const right: string[] = [];

    const myOrder = compOrder.get(comp.id) ?? 0;
    if (signalPins.length === 1) {
      // Single-signal 3-pin sensor/module outputs left-to-right unless all peers precede it.
      const [key, net] = signalPins[0]!;
      const peers = [...new Set(allPins.filter((p) => p.net === net && p.compId !== comp.id).map((p) => p.compId))];
      const hasAfter = peers.some((id) => (compOrder.get(id) ?? 0) > myOrder);
      const hasBefore = peers.some((id) => (compOrder.get(id) ?? 0) < myOrder);
      if (hasBefore && !hasAfter) left.push(key);
      else right.push(key);
    } else {
      for (const [key, net] of signalPins) {
        const peers = [...new Set(allPins.filter((p) => p.net === net && p.compId !== comp.id).map((p) => p.compId))];
        const hasBefore = peers.some((id) => (compOrder.get(id) ?? 0) < myOrder);
        const hasAfter = peers.some((id) => (compOrder.get(id) ?? 0) > myOrder);
        if (hasAfter && !hasBefore) right.push(key);
        else if (hasBefore && !hasAfter) left.push(key);
        else if (hasBefore && hasAfter) left.push(key);
        else right.push(key);
      }
      // If everything landed on one side for a 4+ signal IC, put standard bus/output pins on the right.
      if (left.length === signalPins.length && signalPins.length >= 4) {
        const busLike = /^(sda|scl|tx|rx|mosi|miso|sck|cs|out|pwm)/i;
        const moved: string[] = [];
        const kept: string[] = [];
        for (const key of left) {
          const net = ast.pinMap?.[comp.id]?.[key] ?? "";
          if (busLike.test(net)) moved.push(key);
          else kept.push(key);
        }
        if (moved.length && kept.length) {
          left.length = 0;
          left.push(...kept);
          right.push(...moved);
        }
      }
    }

    const displayMap: Record<string, string> = {};
    for (const [key, net] of pins) {
      if (groundNets.has(net)) {
        displayMap[key] = formatSemanticPinLabel(net, false, true, false);
      } else if (powerNets.has(net)) {
        displayMap[key] = formatSemanticPinLabel(net, true, false, multiplePower);
      } else if (net.length >= 2 && !/^(n?\d+)$/i.test(net)) {
        displayMap[key] = formatSemanticPinLabel(net, false, false, false);
      } else {
        displayMap[key] = key;
      }
    }

    comp.attrs = {
      ...comp.attrs,
      pins_left: left.join(","),
      pins_right: right.join(","),
      ...(top.length ? { pins_top: top.join(",") } : {}),
      ...(bottom.length ? { pins_bottom: bottom.join(",") } : {}),
      _pin_display: JSON.stringify(displayMap),
    };
  }
}

type CircuitTopology = ReturnType<typeof classifyCircuit>;

function placeConnected(topology: CircuitTopology, columns?: number, traversal: "breadth" | "depth" = "breadth", localSupplyRoom = false) {
  const { ast, allPins, supplySources, excitations, excitationNets, terminalBlocks,
    isSupplyNet, powerNets, groundNets, busNets, railOnly, nonSource } = topology;
  let { shuntComps, signalComps } = topology;
  // ── 2. Signal graph ───────────────────────────────────────────
  const netToComps = new Map<string, string[]>();
  for (const p of allPins) {
    if (isSupplyNet(p.net)) continue;
    const list = netToComps.get(p.net) ?? [];
    if (!list.includes(p.compId)) list.push(p.compId);
    netToComps.set(p.net, list);
  }
  const byId = new Map(ast.components.map((c) => [c.id, c]));
  // Op-amp feedback components (e.g. Rf, Cf bridging minus & out) and parallel
  // 2-pin branches (e.g. a hold contact across a start button) belong directly
  // above or below their host rather than claiming their own BFS layer column.
  const feedbackHostOf = new Map<string, { hostId: string; position: "above" | "below" }>();
  const feedbackTypes = new Set<CircuitComponent["componentType"]>([
    "resistor", "capacitor", "electrolytic_cap", "inductor", "diode", "zener", "schottky",
    "switch_spst", "switch_nc", "relay_no", "relay_nc",
  ]);
  const opampHosts = signalComps.filter((c) =>
    ["opamp", "comparator", "instrumentation_amp"].includes(c.componentType)
  );
  const seenTwoPinPairs = new Map<string, string>();
  const feedbackComps: CircuitComponent[] = [];
  for (const comp of signalComps) {
    if (!feedbackTypes.has(comp.componentType) || comp.attrs?.dirExplicit === "true") continue;
    const pins = pinEntriesOf(ast, comp);
    if (pins.length !== 2) continue;
    const [n1, n2] = [pins[0]![1], pins[1]![1]];
    if (isSupplyNet(n1) || isSupplyNet(n2) || n1 === n2) continue;
    const opamp = opampHosts.find((host) => {
      const hNets = new Set(pinEntriesOf(ast, host).map(([, n]) => n));
      return hNets.has(n1) && hNets.has(n2);
    });
    if (opamp) {
      feedbackHostOf.set(comp.id, { hostId: opamp.id, position: "above" });
      feedbackComps.push(comp);
      continue;
    }
    const pairKey = n1 < n2 ? `${n1}\0${n2}` : `${n2}\0${n1}`;
    const existingHost = seenTwoPinPairs.get(pairKey);
    if (existingHost) {
      feedbackHostOf.set(comp.id, { hostId: existingHost, position: "below" });
      feedbackComps.push(comp);
    } else {
      seenTwoPinPairs.set(pairKey, comp.id);
    }
  }
  if (feedbackComps.length) {
    const fbSet = new Set(feedbackComps);
    signalComps = signalComps.filter((c) => !fbSet.has(c));
  }

  const neighbours = new Map<string, Set<string>>();
  for (const c of signalComps) neighbours.set(c.id, new Set());
  for (const comps of netToComps.values()) {
    const inGraph = comps.filter((id) => neighbours.has(id));
    for (const a of inGraph) {
      for (const b of inGraph) if (a !== b) neighbours.get(a)!.add(b);
    }
  }

  // ── 3. Layer assignment (signal flow, left to right) ──────────
  // Excitations seed their input branches; supply-fed chains seed circuits
  // that have no separate excitation.
  // BFS gives depth without needing the graph to be acyclic — a feedback net
  // simply does not deepen the layer of a component already reached, which is
  // exactly the treatment a feedback path deserves.
  const layer = new Map<string, number>();
  const seeds = signalComps
    .filter((c) => pinEntriesOf(ast, c).some(([, n]) =>
      excitationNets.size ? excitationNets.has(n) : powerNets.has(n)))
    .map((c) => c.id);
  const upstreamPriority = (c: CircuitComponent): number => {
    if (isSource(c)) return 0;
    if (c.componentType === "dc_dc_converter" || c.componentType === "voltage_regulator" || c.componentType === "transformer") return 1;
    if (c.componentType === "fuse" || c.componentType === "fuse_slow") return 2;
    if (c.componentType === "motor" || c.componentType === "lamp" || c.componentType === "relay_coil" || c.componentType === "speaker" || c.componentType === "buzzer" || c.componentType === "led") return 4;
    return 3;
  };
  const upstreamConverters = !excitationNets.size
    ? signalComps.filter((c) => upstreamPriority(c) <= 1)
    : [];
  const seedComps = seeds.map((id) => byId.get(id)!).filter(Boolean);
  const bestSeedPriority = seedComps.length ? Math.min(...seedComps.map(upstreamPriority)) : Infinity;
  const bestConverterPriority = upstreamConverters.length ? Math.min(...upstreamConverters.map(upstreamPriority)) : Infinity;
  const startIds =
    upstreamConverters.length > 0 && bestConverterPriority < bestSeedPriority
      ? upstreamConverters.filter((c) => upstreamPriority(c) === bestConverterPriority).map((c) => c.id)
      : seeds.length
        ? seeds
        : signalComps.length
          ? [
              [...signalComps]
                .sort(
                  (a, b) =>
                    upstreamPriority(a) - upstreamPriority(b) ||
                    (neighbours.get(a.id)?.size ?? 0) -
                    (neighbours.get(b.id)?.size ?? 0)
                )[0]!.id,
            ]
          : [];

  if (traversal === "depth") {
    // A depth-first spanning tree preserves a continuous path around cycles;
    // breadth-first placement may put both ends beside the source. Neither is
    // assumed better: the complete routed drawings are compared below.
    const stack = startIds.map(id => ({ id, depth: 0 })).reverse();
    while (stack.length) {
      const { id, depth } = stack.pop()!;
      if (layer.has(id)) continue;
      layer.set(id, depth);
      for (const nb of [...(neighbours.get(id) ?? [])].reverse()) {
        if (!layer.has(nb) && !startIds.includes(nb)) stack.push({ id: nb, depth: depth + 1 });
      }
    }
  } else {
    const queue = [...startIds];
    for (const id of startIds) layer.set(id, 0);
    while (queue.length) {
      const id = queue.shift()!;
      const d = layer.get(id)!;
      for (const nb of neighbours.get(id) ?? []) {
        if (!layer.has(nb)) {
          layer.set(nb, d + 1);
          queue.push(nb);
        }
      }
    }
  }
  // Disconnected islands (e.g. a stage fed through a power net) still need
  // left-to-right signal flow rather than alphabetical layer order.
  let spare = Math.max(0, ...[...layer.values()]) + 1;
  while (signalComps.some((c) => !layer.has(c.id))) {
    const remaining = signalComps.filter((c) => !layer.has(c.id));
    remaining.sort((a, b) => {
      const aPow = pinEntriesOf(ast, a).some(([, n]) => powerNets.has(n)) ? 0 : 1;
      const bPow = pinEntriesOf(ast, b).some(([, n]) => powerNets.has(n)) ? 0 : 1;
      return (
        upstreamPriority(a) - upstreamPriority(b) ||
        aPow - bPow ||
        (neighbours.get(a.id)?.size ?? 0) - (neighbours.get(b.id)?.size ?? 0)
      );
    });
    const root = remaining[0]!;
    const q = [root.id];
    layer.set(root.id, spare);
    let maxD = spare;
    while (q.length) {
      const id = q.shift()!;
      const d = layer.get(id)!;
      if (d > maxD) maxD = d;
      for (const nb of neighbours.get(id) ?? []) {
        if (!layer.has(nb)) {
          layer.set(nb, d + 1);
          q.push(nb);
        }
      }
    }
    spare = maxD + 1;
  }

  // Independent terminal channels with the same parts share a row template.
  // Terminal numbers order the rows; neither references nor net names identify a pattern.
  const channelBanks: CircuitComponent[][][] = [];
  const channelOf = new Map<string, { bank: number; row: number }>();
  if (terminalBlocks.length === 1) {
    const remaining = new Set(nonSource);
    const groups: CircuitComponent[][] = [];
    while (remaining.size) {
      const group = [remaining.values().next().value!]; remaining.delete(group[0]!);
      for (let i = 0; i < group.length; i++) {
        const nets = new Set(pinEntriesOf(ast, group[i]!).map(([, net]) => net).filter((net) => !isSupplyNet(net)));
        for (const comp of remaining) if (pinEntriesOf(ast, comp).some(([, net]) => nets.has(net))) {
          group.push(comp); remaining.delete(comp);
        }
      }
      groups.push(group);
    }
    const patterns = new Map<string, CircuitComponent[][]>();
    for (const group of groups) {
      const signature = group.map((c) => `${c.componentType}:${pinEntriesOf(ast, c).length}`).sort().join(",");
      const matches = patterns.get(signature) ?? []; matches.push(group); patterns.set(signature, matches);
    }
    const terminalNets = pinEntriesOf(ast, terminalBlocks[0]!).map(([, net]) => net);
    if (patterns.size <= 2 && terminalNets.length === groups.length &&
      groups.every((group) => new Set(group.flatMap((c) => pinEntriesOf(ast, c).map(([, net]) => net)
        .filter((net) => terminalNets.includes(net)))).size === 1) &&
      [...patterns.values()].every((groups) => groups.length > 1)) {
      const order = (group: CircuitComponent[]) => Math.min(...group.flatMap((c) => pinEntriesOf(ast, c)
        .map(([, net]) => terminalNets.indexOf(net)).filter((index) => index >= 0)));
      channelBanks.push(...[...patterns.values()].map((groups) => groups.sort((a, b) => order(a) - order(b)))
        .sort((a, b) => order(a[0]!) - order(b[0]!)));
      signalComps = channelBanks.flatMap((groups) => groups.map((group) => group.find((comp) =>
        pinEntriesOf(ast, comp).some(([, net]) => powerNets.has(net))) ?? group[0]!));
      shuntComps = nonSource.filter((comp) => !signalComps.includes(comp));
      layer.clear();
      channelBanks.forEach((groups, bank) => groups.forEach((group, row) => group.forEach((comp) => {
        channelOf.set(comp.id, { bank, row });
        if (signalComps.includes(comp)) layer.set(comp.id, bank * 2);
      })));
    }
  }

  // ── 4. Barycenter ordering inside each layer ──────────────────
  const layers: string[][] = [];
  for (const [id, d] of layer) {
    (layers[d] ??= []).push(id);
  }
  for (let i = 0; i < layers.length; i++) layers[i] ??= [];
  const slot = new Map<string, number>();
  for (const col of layers) col.forEach((id, i) => slot.set(id, i));

  for (let sweep = 0; sweep < SWEEPS; sweep++) {
    const forward = sweep % 2 === 0;
    const order = forward
      ? layers.map((_, i) => i)
      : layers.map((_, i) => layers.length - 1 - i);
    for (const li of order) {
      const col = layers[li]!;
      if (col.length < 2) continue;
      const ref = forward ? layers[li - 1] : layers[li + 1];
      if (!ref || ref.length === 0) continue;
      const bary = new Map<string, number>();
      for (const id of col) {
        const nbs = [...(neighbours.get(id) ?? [])].filter((n) =>
          ref.includes(n)
        );
        bary.set(
          id,
          nbs.length
            ? nbs.reduce((s, n) => s + (slot.get(n) ?? 0), 0) / nbs.length
            : (slot.get(id) ?? 0)
        );
      }
      col.sort((a, b) => (bary.get(a) ?? 0) - (bary.get(b) ?? 0));
      col.forEach((id, i) => slot.set(id, i));
    }
  }

  if (channelBanks.length) for (const col of layers) col.sort((a, b) => channelOf.get(a)!.row - channelOf.get(b)!.row);

  // ── 4b. Fold long chains into bands ───────────────────────────
  // A series chain is topologically a straight line, so layering alone still
  // yields one very long row — correct, and unreadable. Paper schematics wrap
  // for exactly this reason.
  //
  // The fold reads left-to-right on every row, like text. Boustrophedon
  // (alternating direction) gives a shorter carry wire and was tried first,
  // but it misleads: R6…R9 laid out right-to-left appear on the page as
  // "R9 R8 R7 R6", which a reader takes for a numbering mistake rather than a
  // direction change, and a symmetric part like a resistor gives no clue that
  // the row reversed. An always-forward fold costs one visible carry wire per
  // fold and leaves no room for that misreading.
  const cols = columns ?? Math.max(4, Math.ceil(Math.sqrt(layers.length * 1.6)));
  const rowOf = (li: number) => Math.floor(li / cols);
  const colOf = (li: number) => li % cols;
  const rowHeights: number[] = [];
  layers.forEach((col, li) => {
    const r = rowOf(li);
    rowHeights[r] = Math.max(rowHeights[r] ?? 1, col.length);
  });

  // Columns are as wide as their widest occupant, not a fixed pitch. An IC is
  // several times the width of a resistor, so a constant 104px column let two
  // chips in adjacent layers overlap — the reader sees two boxes sitting on
  // top of each other, which no amount of good routing recovers from. Same
  // reasoning vertically: a tall part must not be handed a short slot.
  {
    const clearance = BRANCH_GAP;
    // One footprint rule reserves the painted body, measured label and terminal leads.
    const colWidth: number[] = [];
    const slotHeight: number[] = [];
    for (let li = 0; li < layers.length; li++) {
      const c = colOf(li);
      const stacked = (layers[li]?.length ?? 0) > 1;
      for (const id of layers[li] ?? []) {
        const comp = byId.get(id);
        if (!comp) continue;
        const space = spacing(comp, "right");
        const sym = effectiveSymbolDef(comp.componentType, comp.attrs);
        const extraH = localSupplyRoom && stacked && sym.keepUpright && pinEntriesOf(ast, comp).length >= 3 ? 32 : 0;
        colWidth[c] = Math.max(colWidth[c] ?? LAYER_W, space.width);
        slotHeight[rowOf(li)] = Math.max(slotHeight[rowOf(li)] ?? SLOT_H, space.height + extraH);
      }
    }
    const channelHeight = channelBanks.length ? Math.max(...nonSource.map((c) => spacing(c).height)) + clearance + TERMINAL_LEAD : 0;
    if (channelBanks.length) {
      slotHeight[0] = channelHeight;
      channelBanks.forEach((groups, bank) => {
        colWidth[bank * 2] = Math.max(...groups.map((group) => group.reduce((width, c) => width + spacing(c).width, 0)));
      });
      colWidth[1] = spacing(terminalBlocks[0]!, "right").width;
    }
    const colLeft: number[] = [];
    let accX = LEFT_MARGIN;
    for (let c = 0; c < cols; c++) {
      colLeft[c] = accX;
      accX += colWidth[c] ?? LAYER_W;
    }
    // Recompute row tops now that slot heights may be taller than the default.
    const rowTop: number[] = [];
    let acc = TOP_MARGIN;
    for (let r = 0; r < rowHeights.length; r++) {
      rowTop[r] = acc;
      acc += (rowHeights[r] ?? 1) * (slotHeight[r] ?? SLOT_H) + SLOT_H * 0.5;
    }

    // Depth of each signal net: the earliest layer that touches it. This is what
    // "upstream" means once layering has run, and it is what decides whether a
    // part's own pin order agrees with the direction the drawing flows.
    const netLayer = new Map<string, number>();
    for (const p of allPins) {
      if (isSupplyNet(p.net)) continue;
      const d = layer.get(p.compId);
      if (d === undefined) continue;
      const cur = netLayer.get(p.net);
      if (cur === undefined || d < cur) netLayer.set(p.net, d);
    }

    // ── 5. Place ──────────────────────────────────────────────────
    const items: LaidOutComponent[] = [];
    const placed = new Map<string, LaidOutComponent>();

    for (let li = 0; li < layers.length; li++) {
      const col = layers[li]!;
      col.forEach((id, si) => {
        const comp = byId.get(id);
        if (!comp) return;
        const pins = pinEntriesOf(ast, comp);
        const signalPins = pins.filter(([, n]) => !isSupplyNet(n));
        const x = colLeft[colOf(li)] ?? LEFT_MARGIN;
        const y =
          (rowTop[rowOf(li)] ?? TOP_MARGIN) +
          si * (slotHeight[rowOf(li)] ?? SLOT_H);
        // If the netlist puts this part's first pin on the downstream node, its
        // natural left-to-right geometry runs against the flow: the wires would
        // cross over the body, and on a polarised part the terminal that belongs
        // downstream would be drawn upstream. Mirroring resolves both.
        const flowReversed =
          signalPins.length === 2 &&
          (netLayer.get(signalPins[0]![1]) ?? 0) >
            (netLayer.get(signalPins[1]![1]) ?? 0);
        const laid = placeAt(comp, x, y, "right", flowReversed);
        items.push(laid);
        placed.set(comp.id, laid);
      });
    }

    // Place feedback passives above their op-amp and parallel 2-pin siblings below.
    if (feedbackComps.length) {
      const stackCounts = new Map<string, number>();
      for (const comp of feedbackComps) {
        const spec = feedbackHostOf.get(comp.id);
        const host = spec ? placed.get(spec.hostId) : undefined;
        if (!spec || !host) {
          const fallbackX = LEFT_MARGIN + layers.length * LAYER_W;
          const laid = placeAt(comp, fallbackX, TOP_MARGIN, "right");
          items.push(laid);
          placed.set(comp.id, laid);
          continue;
        }
        const stackKey = `${spec.hostId}:${spec.position}`;
        const idx = stackCounts.get(stackKey) ?? 0;
        stackCounts.set(stackKey, idx + 1);
        const pins = pinEntriesOf(ast, comp);
        const hostPins = pinEntriesOf(ast, host.component);
        const a1 = hostPins.find(([, n]) => n === pins[0]![1]);
        const a2 = hostPins.find(([, n]) => n === pins[1]![1]);
        const p1x = a1 ? host.anchors[a1[0]]?.x : undefined;
        const p2x = a2 ? host.anchors[a2[0]]?.x : undefined;
        const reversed = p1x !== undefined && p2x !== undefined && p1x > p2x;
        const sym = effectiveSymbolDef(comp.componentType, comp.attrs);
        const hostBox = boxOf(host, 0);
        const cx = (hostBox.minX + hostBox.maxX) / 2;
        const x = cx - sym.length / 2;
        const step = Math.max(44, spacing(comp, "right").height - 16);
        let y =
          spec.position === "above"
            ? hostBox.minY - 34 - idx * step
            : hostBox.maxY + 34 + idx * step;
        const dirSign = spec.position === "above" ? -1 : 1;
        let laid = placeAt(comp, x, y, "right", reversed);
        while (items.some((it) => boxesOverlap(boxOf(laid, clearance / 2), boxOf(it, clearance / 2)))) {
          y += dirSign * 36;
          laid = placeAt(comp, x, y, "right", reversed);
        }
        items.push(laid);
        placed.set(comp.id, laid);
      }
    }

    // Place by the actual terminal net, never by declaration order. This keeps
    // reversed sources and polarised shunts connected to their authored pins.
    const upright = (comp: CircuitComponent, topPin: string, x: number, y: number) => placeUpright(ast, comp, topPin, x, y);
    const reserve = (laid: LaidOutComponent, direction = 1) => {
      const gap = spacing(laid.component).width;
      while (items.some((it) => boxesOverlap(boxOf(laid, clearance / 2), boxOf(it, clearance / 2)))) {
        laid.x += gap * direction;
        for (const anchor of Object.values(laid.anchors)) anchor.x += gap * direction;
      }
      items.push(laid); placed.set(laid.component.id, laid);
    };
    let sourceX = LEFT_MARGIN - excitations.reduce((width, comp) => width + spacing(comp).width, 0);
    for (const comp of railOnly.filter((comp) => isSource(comp) ||
      pinEntriesOf(ast, comp).some(([, net]) => !busNets.has(net)))) {
      const pins = pinEntriesOf(ast, comp);
      const top = pins.find(([, net]) => powerNets.has(net)) ?? pins[0]!;
      const supply = supplySources.includes(comp);
      if (supply) sourceX -= spacing(comp).width;
      reserve(upright(comp, top[0], supply ? sourceX : LEFT_MARGIN, TOP_MARGIN - channelHeight), supply ? -1 : 1);
    }
    for (const comp of excitations) {
      const pins = pinEntriesOf(ast, comp);
      const output = pins.find(([, net]) => !groundNets.has(net)) ?? pins[0]!;
      const connection = allPins.find((p) => p.net === output[1] && placed.has(p.compId));
      const host = connection ? placed.get(connection.compId)! : undefined;
      const anchor = connection ? host?.anchors[connection.pinName] : undefined;
      reserve(upright(comp, output[0], (anchor?.x ?? LEFT_MARGIN) - spacing(comp).width, anchor?.y ?? TOP_MARGIN), -1);
    }

    // ── 5b. Hang shunts off the node they tap ─────────────────────
    // Vertical, directly above the node for a pull-up and below it for a pull-
    // down, so the drawing says which way the part pulls. Several shunts on one
    // node fan out sideways rather than overprinting each other.
    const shuntsPerNode = new Map<string, number>();
    for (const comp of shuntComps) {
      const pins = pinEntriesOf(ast, comp);
      const signalPin = pins.find(([, n]) => !isSupplyNet(n));
      const supplyPin = pins.find(([, n]) => isSupplyNet(n));
      if (!signalPin || !supplyPin) continue;
      const toGround = groundNets.has(supplyPin[1]);

      // Anchor on whichever placed component shares this node — and insist on
      // the pin that actually carries the net. Falling back to `end` on the
      // first host that happened to match sent two pull-ups on *different* nets
      // to the same coordinate, so they stacked into a column and read as a
      // series pair rather than as two independent pull-ups.
      let anchor: PinAnchor | undefined;
      let anchorHost: LaidOutComponent | undefined;
      for (const p of allPins) {
        if (p.net !== signalPin[1] || p.compId === comp.id) continue;
        const host = placed.get(p.compId);
        if (!host) continue;
        const exact = host.anchors[p.pinName];
        if (exact) {
          anchor = exact;
          anchorHost = host;
          break;
        }
      }
      // Fan out by the column the anchor actually lands in, not by net name: two
      // pull-ups on different nets still collide when those nets arrive on the
      // same edge of the same chip, which is where an IC puts all of one side's
      // pins.
      const key = `${Math.round((anchor?.x ?? 0) / LABEL_GUTTER)},${Math.round((anchor?.y ?? 0) / LABEL_GUTTER)}`;
      const nth = shuntsPerNode.get(key) ?? 0;
      shuntsPerNode.set(key, nth + 1);

      const base = anchor ?? {
        x: LEFT_MARGIN + layers.length * LAYER_W,
        y: TOP_MARGIN,
      };
      const sym = effectiveSymbolDef(comp.componentType, comp.attrs);
      const y = toGround ? base.y + clearance + TERMINAL_LEAD : base.y - clearance - TERMINAL_LEAD - sym.length;
      // Keep a pin's dedicated return on its exposed side. Reserving it in
      // the same column would move it across the symbol when the bounds overlap.
      const dedicatedReturn = toGround && allPins.filter(p => p.net === signalPin[1]).length === 2;
      const side = dedicatedReturn && anchorHost && followsOutline(anchorHost, base, { x: base.x, y })
        ? Math.sign(base.x - anchorHost.x - anchorHost.length / 2) : 0;
      const x = base.x + side * (TERMINAL_LEAD + BODY_CLEARANCE) + (side || 1) * nth * spacing(comp).width;
      reserve(upright(comp, toGround ? signalPin[0] : supplyPin[0], x, y), side || 1);
    }

    // Closed islands share only supply/return nets with the rest of the drawing.
    // Arrange an island only when every peripheral is a path around one host.
    // Never relocate a fragment of a larger signal network.
    const groupedUnits: LaidOutComponent[][] = [];
    {
      const movable = items.filter(it => pinEntriesOf(ast, it.component).length === 2 &&
        !isSource(it.component) && !effectiveSymbolDef(it.component.componentType, it.component.attrs).keepUpright &&
        it.component.attrs?.dirExplicit !== "true");
      const movableSet = new Set(movable);
      const byNet = new Map<string, LaidOutComponent[]>();
      for (const it of items)
        for (const [, net] of pinEntriesOf(ast, it.component)) {
          if (isSupplyNet(net))
            continue;
          const list = byNet.get(net) ?? [];
          list.push(it);
          byNet.set(net, list);
        }
      const visited = new Set<LaidOutComponent>();
      for (const seed of items) {
        if (visited.has(seed))
          continue;
        const island = [seed];
        visited.add(seed);
        for (let i = 0; i < island.length; i++)
          for (const [, net] of pinEntriesOf(ast, island[i]!.component))
            for (const it of byNet.get(net) ?? [])
              if (!visited.has(it)) {
                visited.add(it);
                island.push(it);
              }
        const hosts = island.filter(it => pinEntriesOf(ast, it.component).length > 2);
        if (hosts.length !== 1)
          continue;
        const host = hosts[0]!;
        const peers = island.filter(it => it !== host);
        if (!peers.length || peers.some(it => !movableSet.has(it)))
          continue;
        const bounds = boxOf(host, 0);
        const remaining = new Set(peers);
        const groups: LaidOutComponent[][] = [];
        for (const peer of peers) {
          if (!remaining.delete(peer))
            continue;
          const group = [peer];
          for (let i = 0; i < group.length; i++)
            for (const [, net] of pinEntriesOf(ast, group[i]!.component))
              for (const it of byNet.get(net) ?? [])
                if (remaining.delete(it))
                  group.push(it);
          groups.push(group);
        }
        // Nest branches in terminal order. A lower port returning downward stays
        // nearer the host, so higher ports need not cross its terminal lead.
        const branchOrder = (group: LaidOutComponent[]) => {
          const nets = new Set(group.flatMap(it => pinEntriesOf(ast, it.component).map(([, n]) => n)));
          const ys = pinEntriesOf(ast, host.component).filter(([, n]) => nets.has(n) && !isSupplyNet(n)).map(([p]) => host.anchors[p]!.y);
          return [...nets].some(n => groundNets.has(n)) && ![...nets].some(n => powerNets.has(n)) ? -Math.max(...ys) : Math.min(...ys);
        };
        groups.sort((a, b) => branchOrder(a) - branchOrder(b));
        const plans: {
          old: LaidOutComponent[];
          next: LaidOutComponent[];
          side: number;
        }[] = [];
        for (const group of groups) {
          const members = new Set(group.map(it => it.component.id));
          const nets = new Map<string, LaidOutComponent[]>();
          for (const it of group)
            for (const [, net] of pinEntriesOf(ast, it.component)) {
              const list = nets.get(net) ?? [];
              list.push(it);
              nets.set(net, list);
            }
          if ([...nets.values()].some(v => v.length > 2))
            break;
          const ends = [...nets].filter(([, v]) => v.length === 1).map(([net]) => net);
          if (ends.length !== 2)
            break;
          const contacts = allPins.filter(p => nets.has(p.net) && !isSupplyNet(p.net) && !members.has(p.compId));
          if (!contacts.length || contacts.some(p => p.compId !== host.component.id))
            break;
          const anchors = contacts.map(p => ({ net: p.net, at: host.anchors[p.pinName]! }));
          const sideOf = (p: PinAnchor) => p.x <= bounds.minX + BODY_CLEARANCE ? -1 : p.x >= bounds.maxX - BODY_CLEARANCE ? 1 : 0;
          const side = sideOf(anchors[0]!.at);
          if (!side || anchors.some(p => sideOf(p.at) !== side))
            break;
          const netY = (net: string) => Math.min(...anchors.filter(a => a.net === net).map(a => a.at.y));
          let start = ends.find(n => powerNets.has(n)) ?? ends.find(n => !groundNets.has(n) && anchors.some(a => a.net === n)) ?? ends[0]!;
          if (!ends.some(isSupplyNet) && netY(ends[1]!) < netY(ends[0]!))
            start = ends[1]!;
          const chain: {
            item: LaidOutComponent;
            pin: string;
            net: string;
          }[] = [];
          const seen = new Set<LaidOutComponent>();
          let net = start;
          while (chain.length < group.length) {
            const item = nets.get(net)?.find(it => !seen.has(it));
            if (!item)
              break;
            seen.add(item);
            const pins = pinEntriesOf(ast, item.component);
            const pin = pins.find(([, n]) => n === net)![0];
            chain.push({ item, pin, net });
            net = pins.find(([p]) => p !== pin)![1];
          }
          if (chain.length !== group.length)
            break;
          const offsets = new Map<string, number>();
          let cursor = 0;
          for (const link of chain) {
            offsets.set(link.net, cursor);
            cursor += link.item.length + clearance + TERMINAL_LEAD;
          }
          offsets.set(net, cursor - clearance - TERMINAL_LEAD);
          const alignment = anchors.map(a => a.at.y - offsets.get(a.net)!).sort((a, b) => a - b);
          const y = alignment[Math.floor(alignment.length / 2)]!;
          const gutter = Math.max(clearance + TERMINAL_LEAD, ...group.map(it => {
            const b = labelBox(it.component, { x: 0, y: 0 });
            return (b.maxX - b.minX) / 2 + clearance + TERMINAL_LEAD;
          }));
          const lane = plans.filter(p => p.side === side).reduce((sum, p) => sum + Math.max(...p.next.map(it => spacing(it.component).width)), 0);
          const x = side < 0 ? bounds.minX - gutter - lane : bounds.maxX + gutter + lane;
          plans.push({ old: chain.map(c => c.item), next: chain.map(link => upright({ ...link.item.component, attrs: { ...link.item.component.attrs } }, link.pin, x, y + offsets.get(link.net)!)), side });
        }
        if (plans.length !== groups.length)
          continue;
        for (const plan of plans)
          for (let i = 0; i < plan.old.length; i++) {
            const next = plan.next[i]!;
            items[items.indexOf(plan.old[i]!)] = next;
            placed.set(next.component.id, next);
          }
        groupedUnits.push([host, ...plans.flatMap(p => p.next)]);
      }
      if (groupedUnits.length) {
        const grouped = new Set(groupedUnits.flat());
        const sources = items.filter(it => supplySources.includes(it.component));
        const others = items.filter(it => !grouped.has(it) && !sources.includes(it));
        const box = (unit: LaidOutComponent[]) => ({
          minX: Math.min(...unit.map(it => boxOf(it, clearance).minX)),
          maxX: Math.max(...unit.map(it => boxOf(it, clearance).maxX)),
          minY: Math.min(...unit.map(it => boxOf(it, clearance).minY)),
          maxY: Math.max(...unit.map(it => boxOf(it, clearance).maxY)),
        });
        const shift = (unit: LaidOutComponent[], dx: number, dy: number) => {
          for (const it of unit) {
            it.x += dx;
            it.y += dy;
            for (const a of Object.values(it.anchors)) {
              a.x += dx;
              a.y += dy;
            }
          }
        };
        const arranged = others.map(it => [it]);
        // Independent islands read as neighboring panels, with shared rails above/below.
        let x = Math.min(...groupedUnits.map(u => box(u).minX));
        const y = TOP_MARGIN;
        for (const unit of groupedUnits) {
          let b = box(unit);
          shift(unit, x - b.minX, y - b.minY);
          for (let attempt = 0; attempt < arranged.length + 1; attempt++) {
            b = box(unit);
            const hits = arranged.map(box).filter(o => boxesOverlap(b, o));
            if (!hits.length)
              break;
            shift(unit, Math.max(...hits.map(o => o.maxX)) - b.minX + clearance, 0);
          }
          arranged.push(unit);
          x = box(unit).maxX + clearance;
        }
        let left = Math.min(...arranged.map(u => box(u).minX));
        for (const source of sources) {
          const b = boxOf(source, clearance);
          shift([source], Math.min(0, left - clearance - b.maxX), 0);
          left = boxOf(source, clearance).minX;
        }
      }
    }

    // Terminal strips bound the wiring area. Opposite banks use opposite faces,
    // without mirroring their numbers or printing the caption inside the symbol.
    // A group can consist entirely of terminal banks. In that case start
    // at the sheet origin and pack banks against the preceding bank.
    const inner = items.map((it) => boxOf(it, 0));
    const leftEdge = inner.length ? Math.min(...inner.map(b => b.minX)) : LEFT_MARGIN;
    let rightEdge = inner.length ? Math.max(...inner.map(b => b.maxX)) : LEFT_MARGIN;
    terminalBlocks.forEach((comp, index) => {
      const left = terminalBlocks.length > 1 && index === 0;
      comp.attrs = { ...comp.attrs, _terminal_side: left ? "right" : "left",
        _terminal_pitch: String(channelHeight || BRANCH_GAP + TERMINAL_LEAD) };
      if (channelBanks.length === 2) comp.attrs._terminal_split = String(channelBanks[0]!.length);
      const sym = effectiveSymbolDef(comp.componentType, comp.attrs);
      const firstPin = pinEntriesOf(ast, comp)[0];
      const first = (firstPin && sym.anchors[firstPin[0]]) ?? sym.anchors.start;
      // Reserve routing-channel capacity for the terminal bank's independent
      // nets. A fixed body gap can trap later pins behind earlier fan-out wires.
      const terminalGap = Math.max(clearance, new Set(pinEntriesOf(ast, comp).map(([, net]) => net)).size * 2 * LABEL_GUTTER) + 2 * TERMINAL_LEAD;
      const x = channelBanks.length ? colLeft[1] : left
        ? leftEdge - spacing(comp, "right").width - terminalGap
        : rightEdge + terminalGap;
      if (!left) rightEdge = x + spacing(comp, "right").width;
      const item = placeAt(comp, x, TOP_MARGIN - first.y, "right");
      items.push(item); placed.set(comp.id, item);
    });

    // Wider label and branch footprints also buy vertical separation. Moving
    // the rows (not stretching glyphs or adding blank canvas) balances the sheet.
    const bounds = items.map((it) => boxOf(it, 0));
    const originSpan = items.length > 1 ? Math.max(...items.map(it => it.y)) - Math.min(...items.map(it => it.y)) : 0;
    const targetHeight = bounds.length ? (Math.max(...bounds.map(b => b.maxX)) - Math.min(...bounds.map(b => b.minX))) / MAX_ASPECT : 0;
    const scaleY = originSpan ? Math.max(1, (targetHeight - Math.max(...bounds.map((b) => b.maxY - b.minY)) - 2 * (clearance + BUS_CLEARANCE)) / originSpan) : 1;
    if (!topology.isBlock && !groupedUnits.length && !channelBanks.length && scaleY > 1) for (const item of items) {
      const rowY = item.y - (item.rotation === 270 ? item.length : 0);
      const dy = (rowY - TOP_MARGIN) * (scaleY - 1);
      item.y += dy;
      for (const anchor of Object.values(item.anchors)) anchor.y += dy;
    }

    return { items, signalComps, channelBanks, channelOf, colLeft, colWidth, channelHeight, layers };
  }
}

interface PlacedBand {
  id: string;
  label?: string;
  row: number;
  compIds: Set<string>;
  isPowerBand?: boolean;
  bounds: Box;
}

type CircuitPlacement = ReturnType<typeof placeConnected> & {
  bands?: PlacedBand[];
  bridgeNets?: Set<string>;
};

/** A moved component invalidates both signal paths and rail taps. Keep every
 * authored position, but discard the original placement's channel assumptions. */
export function rerouteCircuitNetlist(ast: CircuitAST, items: LaidOutComponent[], pins: ReadonlyMap<string, PinAnchor>) {
  // An override can cover an automatic part's pins entirely. Move only the
  // unpinned neighbour to the nearest free side before computing lead exits.
  const fixed = items.filter(item => pins.has(item.component.id)).map(item => boxOf(item, BODY_CLEARANCE));
  for (const item of items) {
    if (pins.has(item.component.id) || isGroundType(item.component)) continue;
    const body = boxOf(item, BODY_CLEARANCE);
    if (!fixed.some(box => boxesOverlap(boxOf(item, 0), box))) continue;
    const obstacles = items.filter(other => other !== item).map(other => boxOf(other, BODY_CLEARANCE));
    const moves = obstacles.flatMap(b => [
      { dx: b.minX - body.maxX, dy: 0 }, { dx: b.maxX - body.minX, dy: 0 },
      { dx: 0, dy: b.minY - body.maxY }, { dx: 0, dy: b.maxY - body.minY },
    ]).sort((a, b) => Math.hypot(a.dx, a.dy) - Math.hypot(b.dx, b.dy));
    const move = moves.find(({ dx, dy }) => !obstacles.some(b => boxesOverlap(b, {
      minX: body.minX + dx, maxX: body.maxX + dx, minY: body.minY + dy, maxY: body.maxY + dy,
    })));
    if (move) shiftItems([item], move.dx, move.dy);
  }
  const topology = classifyCircuit({ ...ast, components: items.map(item => item.component) });
  return routeCircuit(topology, {
    items, signalComps: topology.signalComps, layers: [],
    channelBanks: [], channelOf: new Map(), colLeft: [], colWidth: [], channelHeight: 0,
  }, routeBudget(), undefined, true);
}

function outwardDirectionOf(host: LaidOutComponent, anchor: PinAnchor): "up" | "down" | "left" | "right" {
  const b = boxOf(host, 0);
  const dLeft = Math.abs(anchor.x - b.minX);
  const dRight = Math.abs(b.maxX - anchor.x);
  const dTop = Math.abs(anchor.y - b.minY);
  const dBot = Math.abs(b.maxY - anchor.y);
  const m = Math.min(dLeft, dRight, dTop, dBot);
  if (m === dTop) return "up";
  if (m === dBot) return "down";
  if (m === dLeft) return "left";
  return "right";
}

function routeCircuit(topology: CircuitTopology, placement: CircuitPlacement, budget: RouteBudget, opts?: SchematicLayoutOptions, bestEffort = false) {
  const { ast, pinMap, allPins, groundNets, powerNets, busNets, powerBuses, explicitGrounds, railOnly } = topology;
  const { items, signalComps, channelBanks, channelOf, colLeft, colWidth, channelHeight, layers, bands, bridgeNets } = placement;
  const placed = new Map(items.map(item => [item.component.id, item]));
  const clearance = BRANCH_GAP;
  const topOff = ast.title ? 24 : 0;
  const upright = (comp: CircuitComponent, topPin: string, x: number, y: number) => placeUpright(ast, comp, topPin, x, y);
  const flags: SupplyFlagMark[] = [];

  const bandByComp = new Map<string, PlacedBand>();
  for (const band of bands ?? []) {
    for (const id of band.compIds) bandByComp.set(id, band);
  }
  const distinctBandRows = new Set((bands ?? []).map((b) => b.row)).size;
  const multiRowBands = (bands?.length ?? 0) > 1 && distinctBandRows > 1;
  const hasGroundOnlyGroup = (ast.groups ?? []).some(
    (g) => g.components.length > 0 && g.components.every((id) => {
      const c = ast.components.find((comp) => comp.id === id);
      return c ? isGroundType(c) : false;
    })
  );
  const nonGroundCount = ast.components.filter((c) => !isGroundType(c)).length;
  const useLocalGround = multiRowBands || ((ast.groups?.length ?? 0) >= 2 && nonGroundCount >= 10 && !hasGroundOnlyGroup);
  const useLocalPower = multiRowBands;

  // ── 6. Route ordinary nets ──────────────────────────────────────
  const routes: RoutedWire[] = [];
  const physicalNets = new Set((ast.buses ?? []).flatMap(bus => bus.nets));
  const routingItems = items.filter(it => !isGroundType(it.component));
  const routeSignal = routerFor(routingItems, pinMap, budget, bestEffort);
  const obstacles = routingItems.map((it) => boxOf(it, -1));

  const netPins = new Map<string, Array<{ pt: PinAnchor; compId: string; pinName: string }>>();
  for (const p of allPins) {
    if (busNets.has(p.net) && !physicalNets.has(p.net)) continue;
    const host = placed.get(p.compId);
    if (!host) continue;
    const a = host.anchors[p.pinName];
    if (!a) continue;
    const list = netPins.get(p.net) ?? [];
    list.push({ pt: a, compId: p.compId, pinName: p.pinName });
    netPins.set(p.net, list);
  }

  let routedNets = 0;
  const orderedNets = [...netPins].sort(([a], [b]) => Number(physicalNets.has(b)) - Number(physicalNets.has(a)));
  const netIds = ast.nets.map(n => n.id);

  const routePinGroup = (
    net: string,
    pins: Array<{ pt: PinAnchor; compId: string; pinName: string }>,
    routeKeyPrefix?: string
  ): RoutedWire[] => {
    if (pins.length < 2) return [];
    const added: RoutedWire[] = [];
    const keyBase = routeKeyPrefix ? `${net}.${routeKeyPrefix}` : net;
    const sorted = [...pins].sort((a, b) => a.pt.x - b.pt.x);
    let clearJunction: ((join: PinAnchor) => boolean) | undefined;
    const junctionClear = (join: PinAnchor) => {
      if (!clearJunction) {
        const foreignPins = allPins.filter(pin => pin.net !== net)
          .flatMap(pin => placed.get(pin.compId)?.anchors[pin.pinName] ?? []);
        const foreignSegments = routes.filter(route => routeNet(route.netId, netIds) !== net)
          .flatMap(route => route.points.slice(1).map((b, i) => ({ a: route.points[i]!, b })));
        clearJunction = point => foreignPins.every(p =>
          Math.hypot(p.x - point.x, p.y - point.y) > LABEL_GUTTER) && foreignSegments.every(({ a, b }) =>
          Math.hypot(point.x - Math.max(Math.min(a.x, b.x), Math.min(Math.max(a.x, b.x), point.x)),
            point.y - Math.max(Math.min(a.y, b.y), Math.min(Math.max(a.y, b.y), point.y))) > LABEL_GUTTER);
      }
      return clearJunction(join);
    };
    const throughCandidates = sorted.filter((pin) => {
      const host = placed.get(pin.compId)!;
      return signalComps.includes(host.component) && host.rotation % 180 === 0 &&
        [host.anchors.start, host.anchors.end].some((anchor) => anchor &&
          Math.abs(anchor.x - pin.pt.x) < 0.5 && Math.abs(anchor.y - pin.pt.y) < 0.5);
    });
    const through = throughCandidates.map((pin) => throughCandidates.filter((other) =>
      other.pt.y === pin.pt.y)).sort((a, b) => b.length - a.length)[0] ?? [];
    const run = through.length ? {
      minX: through[0]!.pt.x, maxX: through[through.length - 1]!.pt.x,
      minY: through[0]!.pt.y, maxY: through[0]!.pt.y,
    } : undefined;
    if (run && !obstacles.some((box) => boxesOverlap(run, box)) &&
      !routes.some(r => routeNet(r.netId, netIds) !== net && r.points.some((a, i) => {
        const b = r.points[i + 1];
        return b && a.y === b.y && Math.abs(a.y - run.minY) < LABEL_GUTTER &&
          Math.max(a.x, b.x) > run.minX && Math.min(a.x, b.x) < run.maxX;
      }))) {
      const y = through[0]!.pt.y;
      const lo = Math.min(...through.map((pin) => pin.pt.x));
      const hi = Math.max(...through.map((pin) => pin.pt.x));
      const junctions: PinAnchor[] = [];
      const attachments: RoutedWire[] = [];
      for (const pin of sorted.filter((pin) => !through.includes(pin))) {
        const x = through.length === 1 ? through[0]!.pt.x : Math.max(lo, Math.min(hi, pin.pt.x));
        const join = [{ x, y }, ...attachments.flatMap((r) => r.points)].sort((a, b) =>
          Math.abs(a.x - pin.pt.x) + Math.abs(a.y - pin.pt.y) - Math.abs(b.x - pin.pt.x) - Math.abs(b.y - pin.pt.y))[0]!;
        const points = routeSignal(pin.pt, join, [...routes, ...attachments], net);
        const approach = points.at(-2);
        const onRun = approach && approach.y === y && approach.x > lo && approach.x < hi && join.y === y;
        if (onRun && followsOutline(placed.get(pin.compId)!, pin.pt, join) && junctionClear(approach)) {
          points.pop();
          junctions.push(approach);
        } else {
          junctions.push(join);
        }
        attachments.push({ netId: `${keyBase}.${pin.compId}`, points });
      }
      added.push({ netId: keyBase, points: [{ x: lo, y }, { x: hi, y }],
        junctions: sorted.length > 2 ? junctions : undefined });
      if (through.length === 1 && sorted.length === 2) {
        added.pop();
        added.push({ netId: keyBase, points: attachments[0]!.points });
      } else {
        added.push(...attachments);
      }
      routes.push(...added);
      return added;
    }
    if (sorted.length === 2) {
      const wire: RoutedWire = { netId: keyBase, points: routeSignal(sorted[0]!.pt, sorted[1]!.pt, routes, net) };
      added.push(wire);
      routes.push(wire);
      return added;
    }
    const distance = (a: PinAnchor, b: PinAnchor) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
    let tree: RoutedWire[] = [];
    try {
      const pair = sorted.flatMap((pin, i) => sorted.slice(i + 1).map(other => ({pin, other})))
        .sort((a, b) => distance(a.pin.pt, a.other.pt) - distance(b.pin.pt, b.other.pt))[0]!;
      tree = [{netId: keyBase, points: routeSignal(pair.pin.pt, pair.other.pt, routes, net)}];
      const remaining = sorted.filter(pin => pin !== pair.pin && pin !== pair.other);
      while (remaining.length) {
        const choices = remaining.flatMap(pin => tree.flatMap(route => route.points.slice(1).flatMap((b, i) => {
          const a = route.points[i]!;
          const projection = {x: Math.max(Math.min(a.x, b.x), Math.min(Math.max(a.x, b.x), pin.pt.x)),
            y: Math.max(Math.min(a.y, b.y), Math.min(Math.max(a.y, b.y), pin.pt.y))};
          return [projection, a, b].filter(join => routingItems.every(item => {
            if (Object.entries(pinMap[item.component.id] ?? {}).some(([name, owner]) => owner === net &&
              item.anchors[name]?.x === join.x && item.anchors[name]?.y === join.y)) return true;
            const box = boxOf(item, BODY_CLEARANCE);
            return join.x <= box.minX || join.x >= box.maxX || join.y <= box.minY || join.y >= box.maxY;
          })).filter(junctionClear).map(join => ({pin, join}));
        }))).sort((a, b) => distance(a.pin.pt, a.join) - distance(b.pin.pt, b.join));
        const unique = choices.filter((c, i) => choices.findIndex(other => other.pin === c.pin &&
          other.join.x === c.join.x && other.join.y === c.join.y) === i).slice(0, 4);
        const best = unique.flatMap((c, index) => {
          if (index && budget.remaining <= 0) return [];
          try { return [{...c, points: routeSignal(c.pin.pt, c.join, [...routes, ...tree], net)}]; }
          catch (error) {
            if (!(error instanceof Error) || !error.message.startsWith("No obstacle-free orthogonal route")) throw error;
            return [];
          }
        })
          .map(c => ({...c, cost: measureRouting([...tree, {netId: keyBase, points: c.points}], [net]).cost}))
          .sort((a, b) => a.cost - b.cost)[0];
        if (!best) throw new Error("No clear branch junction");
        tree.push({netId: `${keyBase}.${best.pin.compId}`, points: best.points, junctions: [best.join]});
        remaining.splice(remaining.indexOf(best.pin), 1);
      }
    } catch (error) {
      if (!(error instanceof Error) || !/^(No obstacle-free orthogonal route|No clear branch junction)/.test(error.message)) throw error;
      tree = [];
    }
    let bestTree = tree;
    const drawn = routeSegments(routes, netIds).segments;
    let bestCost = tree.length ? measureRouting(tree, netIds, { baseline: drawn }).cost : Infinity;
    const ends = terminalLeads(routingItems, pinMap).filter(lead => lead.net === net)
      .flatMap(lead => lead.points);
    for (const axis of ["x", "y"] as const) {
      const other = axis === "x" ? "y" : "x";
      const channels = [...new Set(ends.map(p => p[axis]))].sort((a, b) =>
        sorted.reduce((sum, pin) => sum + Math.abs(pin.pt[axis] - a) - Math.abs(pin.pt[axis] - b), 0)).slice(0, 4);
      for (const channel of channels) {
        if (budget.remaining <= 0) break;
        const taps = sorted.map(pin => ({...pin.pt, [axis]: channel}));
        const extremities = [...taps].sort((a, b) => a[other] - b[other]);
        if (!taps.every(junctionClear)) continue;
        try {
          const trunk = routeSignal(extremities[0]!, extremities[extremities.length - 1]!, routes, net);
          if (trunk.some(p => p[axis] !== channel)) continue;
          const option: RoutedWire[] = [{netId: keyBase, points: trunk, junctions: taps}];
          for (const [i, pin] of sorted.entries()) {
            option.push({netId: `${keyBase}.${pin.compId}`,
              points: routeSignal(pin.pt, taps[i]!, [...routes, ...option], net)});
          }
          const cost = measureRouting(option, netIds, { baseline: drawn }).cost;
          if (cost < bestCost) { bestTree = option; bestCost = cost; }
        } catch (error) {
          if (!(error instanceof Error) || !error.message.startsWith("No obstacle-free orthogonal route")) throw error;
        }
      }
    }
    if (!bestTree.length) {
      if (!bestEffort) throw new Error("No clear branch junction");
      const join = sorted[0]!.pt;
      bestTree = sorted.slice(1).map((pin, i) => ({
        netId: i ? `${keyBase}.${pin.compId}` : keyBase,
        points: routeSignal(pin.pt, join, routes, net), junctions: [join],
      }));
    }
    routes.push(...bestTree);
    return bestTree;
  };

  // Helper to score a short stub polyline + optional flag boxes against foreign routes,
  // component bodies, and existing flags so local flags/ports never overlap wires.
  const scoreStub = (
    pts: PinAnchor[],
    netName: string,
    hostItem: LaidOutComponent | undefined,
    probeFlags: SupplyFlagMark[]
  ): number => {
    const otherBodies = items
      .filter((it) => it !== hostItem && !isGroundType(it.component))
      .map((it) => boxOf(it, 2));
    const hostInner = hostItem ? boxOf(hostItem, -2) : undefined;
    const existingFlagBoxes = flagBoxes(flags, topOff);
    const pBoxes = flagBoxes(probeFlags, topOff);

    let overlap = 0;
    let crossings = 0;
    let bodyHits = 0;
    let flagHits = 0;
    let length = 0;

    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!, b = pts[i]!;
      length += Math.hypot(b.x - a.x, b.y - a.y);
      for (const ob of otherBodies) {
        if (intersectsBox(a, b, { left: ob.minX, right: ob.maxX, top: ob.minY, bottom: ob.maxY })) {
          bodyHits++;
        }
      }
      if (hostInner && i > 1) {
        if (intersectsBox(a, b, { left: hostInner.minX, right: hostInner.maxX, top: hostInner.minY, bottom: hostInner.maxY })) {
          bodyHits++;
        }
      }
      for (const r of routes) {
        if (routeNet(r.netId, netIds) === netName) continue;
        for (let k = 1; k < r.points.length; k++) {
          const c = r.points[k - 1]!, d = r.points[k]!;
          const s1Vert = Math.abs(a.x - b.x) < 0.01;
          const s2Vert = Math.abs(c.x - d.x) < 0.01;
          if (s1Vert && s2Vert && Math.abs(a.x - c.x) < 0.5) {
            const ov = Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) - Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y));
            if (ov > 0) overlap += ov;
          } else if (!s1Vert && !s2Vert && Math.abs(a.y - c.y) < 0.5) {
            const ov = Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) - Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x));
            if (ov > 0) overlap += ov;
          } else if (s1Vert !== s2Vert) {
            const v = s1Vert ? { x: a.x, y0: Math.min(a.y, b.y), y1: Math.max(a.y, b.y) } : { x: c.x, y0: Math.min(c.y, d.y), y1: Math.max(c.y, d.y) };
            const h = s1Vert ? { y: c.y, x0: Math.min(c.x, d.x), x1: Math.max(c.x, d.x) } : { y: a.y, x0: Math.min(a.x, b.x), x1: Math.max(a.x, b.x) };
            if (v.x > h.x0 - 0.5 && v.x < h.x1 + 0.5 && h.y > v.y0 - 0.5 && h.y < v.y1 + 0.5) {
              crossings++;
            }
          }
        }
      }
    }

    for (const pb of pBoxes) {
      if (otherBodies.some((ob) => boxesOverlap(pb, ob))) bodyHits++;
      if (existingFlagBoxes.some((fb) => boxesOverlap(pb, fb))) flagHits++;
      const rect = { left: pb.minX, right: pb.maxX, top: pb.minY, bottom: pb.maxY };
      for (const r of routes) {
        if (routeNet(r.netId, netIds) === netName) continue;
        for (let k = 1; k < r.points.length; k++) {
          if (intersectsBox(r.points[k - 1]!, r.points[k]!, rect)) flagHits++;
        }
      }
    }

    return overlap * 10000 + bodyHits * 4000 + flagHits * 2000 + crossings * 500 + length;
  };

  type PendingPort =
    | { kind: "multi"; net: string; bid: string; bandPins: Array<{ pt: PinAnchor; compId: string; pinName: string }>; added: RoutedWire[] }
    | { kind: "single"; net: string; bid: string; pin: { pt: PinAnchor; compId: string; pinName: string } };
  const pendingPorts: PendingPort[] = [];

  for (const [net, pins] of orderedNets) {
    if (pins.length < 2) continue;
    routedNets++;
    const physicalBus = ast.buses?.find(bus => bus.nets.includes(net));
    if (physicalBus) {
      const participants = physicalBus.components.map(id => {
        const item = placed.get(id);
        if (!item) throw new Error(`Missing placed bus component "${id}"`);
        return item;
      });
      const ends = participants.filter(item => pinEntriesOf(ast, item.component).length === 2 &&
        !effectiveSymbolDef(item.component.componentType, item.component.attrs).keepUpright);
      const termination = ends[0];
      const terminationPin = termination && pinEntriesOf(ast, termination.component).find(([, owner]) => owner === net)?.[0];
      const y = termination && terminationPin ? termination.anchors[terminationPin].y :
        Math.min(...participants.map(item => boxOf(item, 0).minY)) - BUS_CLEARANCE -
        (physicalBus.nets.length - 1 - physicalBus.nets.indexOf(net)) * (TERMINAL_LEAD + BRANCH_GAP);
      const busPins = pins.filter(pin => physicalBus.components.includes(pin.compId));
      const lo = Math.min(...busPins.map(pin => pin.pt.x)), hi = Math.max(...busPins.map(pin => pin.pt.x));
      const trunk = bestEffort ? [{ x: lo, y }, { x: hi, y }] : routeSignal({ x: lo, y }, { x: hi, y }, routes, net);
      const junctions: PinAnchor[] = [];
      const main: RoutedWire = { netId: net, points: trunk, junctions };
      routes.push(main);
      for (const pin of pins) {
        const join = { x: Math.max(lo, Math.min(hi, pin.pt.x)), y };
        if (trunk.some(point => point.y !== y)) throw new Error("No obstacle-free orthogonal route for physical bus trunk");
        if (pin.pt.x === join.x && pin.pt.y === join.y) continue;
        routes.push({ netId: `${net}.${pin.compId}`, points: routeSignal(pin.pt, join, routes, net) });
        if (!junctions.some(point => point.x === join.x)) junctions.push(join);
      }
      continue;
    }

    // Cross-row / cross-band bridge nets route locally within each band and
    // connect across bands via matched named net port flags (no long vertical spaghetti).
    if (bridgeNets?.has(net) && bandByComp.size > 0) {
      const byBand = new Map<string, Array<{ pt: PinAnchor; compId: string; pinName: string }>>();
      for (const pin of pins) {
        const bid = bandByComp.get(pin.compId)?.id ?? "@other";
        const list = byBand.get(bid) ?? [];
        list.push(pin);
        byBand.set(bid, list);
      }
      if (byBand.size > 1) {
        for (const [bid, bandPins] of byBand) {
          if (bandPins.length >= 2) {
            const added = routePinGroup(net, bandPins, bid);
            pendingPorts.push({ kind: "multi", net, bid, bandPins, added });
          } else {
            pendingPorts.push({ kind: "single", net, bid, pin: bandPins[0]! });
          }
        }
        continue;
      }
    }

    routePinGroup(net, pins);
  }

  // Pass 2: Emit bridge-net port stubs after all band-internal signal wires exist
  // so port flags can avoid crossing or covering neighboring signal routes.
  for (const port of pendingPorts) {
    if (port.kind === "multi") {
      const { net, bid, bandPins, added } = port;
      const segs = added.flatMap((r) => r.points.slice(1).map((b, i) => ({ a: r.points[i]!, b })));
      const candidates: Array<{ tap: PinAnchor; stemEnd: PinAnchor; dir: "up" | "down" | "left" | "right"; hasJunction: boolean }> = [];
      const verts = segs
        .filter(({ a, b }) => Math.abs(a.x - b.x) < 0.01 && Math.abs(b.y - a.y) >= 12)
        .sort((u, v) => v.a.x - u.a.x);
      for (const seg of verts.slice(0, 3)) {
        const tap = { x: seg.a.x, y: Math.round((seg.a.y + seg.b.y) / 2) };
        for (const len of [14, 24]) {
          candidates.push({ tap, stemEnd: { x: tap.x + len, y: tap.y }, dir: "right", hasJunction: true });
          candidates.push({ tap, stemEnd: { x: tap.x - len, y: tap.y }, dir: "left", hasJunction: true });
        }
      }
      const horiz = segs
        .filter(({ a, b }) => Math.abs(a.y - b.y) < 0.01 && Math.abs(b.x - a.x) >= 16)
        .sort((u, v) => Math.abs(v.b.x - v.a.x) - Math.abs(u.b.x - u.a.x));
      for (const seg of horiz.slice(0, 3)) {
        const tap = { x: Math.round((seg.a.x + seg.b.x) / 2), y: seg.a.y };
        for (const len of [16, 26]) {
          candidates.push({ tap, stemEnd: { x: tap.x, y: tap.y - len }, dir: "up", hasJunction: true });
          candidates.push({ tap, stemEnd: { x: tap.x, y: tap.y + len }, dir: "down", hasJunction: true });
        }
      }
      if (!candidates.length) {
        const tap = bandPins[0]!.pt;
        candidates.push({ tap, stemEnd: { x: tap.x, y: tap.y - 16 }, dir: "up", hasJunction: false });
        candidates.push({ tap, stemEnd: { x: tap.x, y: tap.y + 16 }, dir: "down", hasJunction: false });
      }
      let best = candidates[0]!;
      let bestScore = Infinity;
      for (const cand of candidates) {
        const probe: SupplyFlagMark = { kind: "port", purpose: "net", dir: cand.dir, label: net, at: { x: cand.stemEnd.x, y: cand.stemEnd.y - topOff } };
        const sc = scoreStub([cand.tap, cand.stemEnd], net, undefined, [probe]);
        if (sc < bestScore) { bestScore = sc; best = cand; }
      }
      routes.push({
        netId: `${net}.${bid}.port`,
        points: [best.tap, best.stemEnd],
        junctions: best.hasJunction ? [best.tap] : undefined,
      });
      flags.push({ kind: "port", purpose: "net", dir: best.dir, label: net, at: { x: best.stemEnd.x, y: best.stemEnd.y - topOff } });
    } else {
      const { net, pin: single } = port;
      const host = placed.get(single.compId)!;
      const dir = outwardDirectionOf(host, single.pt);
      let bestEnd = single.pt;
      let bestScore = Infinity;
      for (const len of [12, 20, 30, 42]) {
        const dx = dir === "left" ? -len : dir === "right" ? len : 0;
        const dy = dir === "up" ? -len : dir === "down" ? len : 0;
        const stemEnd = { x: single.pt.x + dx, y: single.pt.y + dy };
        const probe: SupplyFlagMark = { kind: "port", purpose: "net", dir, label: net, at: { x: stemEnd.x, y: stemEnd.y - topOff } };
        const sc = scoreStub([single.pt, stemEnd], net, host, [probe]);
        if (sc < bestScore) { bestScore = sc; bestEnd = stemEnd; }
      }
      routes.push({ netId: `${net}.${single.compId}.${single.pinName}`, points: [single.pt, bestEnd] });
      flags.push({ kind: "port", purpose: "net", dir, label: net, at: { x: bestEnd.x, y: bestEnd.y - topOff } });
    }
  }

  // A bus-to-bus part owns a clear column at the block edge. Place it after
  // routing signals so both rail legs stay outside the signal wiring, rather
  // than sending its return through the collector and emitter branches.
  let edgeX = Math.max(LEFT_MARGIN, ...items.filter((it) => !railOnly.includes(it.component)).map((it) => boxOf(it, 0).maxX),
    ...routes.flatMap((route) => route.points.map((point) => point.x)));
  for (const comp of railOnly.filter((comp) => !isSource(comp) && !placed.has(comp.id) &&
    pinEntriesOf(ast, comp).every(([, net]) => busNets.has(net)))) {
    const pins = pinEntriesOf(ast, comp);
    const top = pins.find(([, net]) => powerNets.has(net)) ?? pins[0]!;
    const item = upright(comp, top[0], edgeX + clearance + TERMINAL_LEAD, TOP_MARGIN);
    items.push(item); placed.set(comp.id, item);
    edgeX = item.x + spacing(comp).width;
  }

  // ── 7. Shared supply buses / local supply flags ───────────────
  const emitLocalSupplyPin = (
    net: string,
    pin: PinRef,
    isGround: boolean,
    explicitGroundQueue: CircuitComponent[]
  ) => {
    const host = placed.get(pin.compId);
    const anchor = host?.anchors[pin.pinName];
    if (!host || !anchor) return;
    const face = outwardDirectionOf(host, anchor);
    const hostBox = boxOf(host, 0);
    const otherBodies = items.filter((it) => it !== host && !isGroundType(it.component)).map((it) => boxOf(it, 2));
    const hostInner = boxOf(host, -2);
    const existingFlagBoxes = flagBoxes(flags, topOff);

    const buildStub = (extra: number, jogX = 0): PinAnchor[] => {
      if (isGround) {
        if (face === "down") {
          if (jogX !== 0) {
            const sy = anchor.y + 6;
            return [anchor, { x: anchor.x, y: sy }, { x: anchor.x + jogX, y: sy }, { x: anchor.x + jogX, y: sy + 10 + Math.max(0, extra) }];
          }
          return [anchor, { x: anchor.x, y: anchor.y + Math.max(6, 12 + extra) }];
        }
        if (face === "left") {
          const sx = anchor.x - Math.max(8, 14 + extra);
          return [anchor, { x: sx, y: anchor.y }, { x: sx, y: anchor.y + 10 }];
        }
        if (face === "right") {
          const sx = anchor.x + Math.max(8, 14 + extra);
          return [anchor, { x: sx, y: anchor.y }, { x: sx, y: anchor.y + 10 }];
        }
        const sx = hostBox.maxX + 14 + extra;
        return [anchor, { x: anchor.x, y: anchor.y - 10 }, { x: sx, y: anchor.y - 10 }, { x: sx, y: anchor.y + 10 }];
      } else {
        if (face === "up") {
          if (jogX !== 0) {
            const sy = anchor.y - 6;
            return [anchor, { x: anchor.x, y: sy }, { x: anchor.x + jogX, y: sy }, { x: anchor.x + jogX, y: sy - 10 - Math.max(0, extra) }];
          }
          return [anchor, { x: anchor.x, y: anchor.y - Math.max(6, 12 + extra) }];
        }
        if (face === "left") {
          const sx = anchor.x - Math.max(8, 14 + extra);
          return [anchor, { x: sx, y: anchor.y }, { x: sx, y: anchor.y - 10 }];
        }
        if (face === "right") {
          const sx = anchor.x + Math.max(8, 14 + extra);
          return [anchor, { x: sx, y: anchor.y }, { x: sx, y: anchor.y - 10 }];
        }
        const sx = hostBox.maxX + 14 + extra;
        return [anchor, { x: anchor.x, y: anchor.y + 10 }, { x: sx, y: anchor.y + 10 }, { x: sx, y: anchor.y - 10 }];
      }
    };

    const scoreCandidate = (pts: PinAnchor[]): number => {
      const end = pts[pts.length - 1]!;
      const probe: SupplyFlagMark = {
        kind: isGround ? "ground" : "vcc",
        purpose: "local",
        at: { x: end.x, y: end.y - topOff },
        label: isGround ? (net === "GND" ? undefined : net) : net,
      };
      const pBoxes = flagBoxes([probe], topOff);
      let overlap = 0;
      let crossings = 0;
      let bodyHits = 0;
      let flagHits = 0;
      let length = 0;

      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1]!, b = pts[i]!;
        length += Math.hypot(b.x - a.x, b.y - a.y);
        for (const ob of otherBodies) {
          if (intersectsBox(a, b, { left: ob.minX, right: ob.maxX, top: ob.minY, bottom: ob.maxY })) bodyHits++;
        }
        if (i > 1 && intersectsBox(a, b, { left: hostInner.minX, right: hostInner.maxX, top: hostInner.minY, bottom: hostInner.maxY })) {
          bodyHits++;
        }
        for (const r of routes) {
          if (routeNet(r.netId, netIds) === net) continue;
          for (let k = 1; k < r.points.length; k++) {
            const c = r.points[k - 1]!, d = r.points[k]!;
            const s1Vert = Math.abs(a.x - b.x) < 0.01;
            const s2Vert = Math.abs(c.x - d.x) < 0.01;
            if (s1Vert && s2Vert && Math.abs(a.x - c.x) < 0.5) {
              const ov = Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) - Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y));
              if (ov > 0) overlap += ov;
            } else if (!s1Vert && !s2Vert && Math.abs(a.y - c.y) < 0.5) {
              const ov = Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) - Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x));
              if (ov > 0) overlap += ov;
            } else if (s1Vert !== s2Vert) {
              const v = s1Vert ? { x: a.x, y0: Math.min(a.y, b.y), y1: Math.max(a.y, b.y) } : { x: c.x, y0: Math.min(c.y, d.y), y1: Math.max(c.y, d.y) };
              const h = s1Vert ? { y: c.y, x0: Math.min(c.x, d.x), x1: Math.max(c.x, d.x) } : { y: a.y, x0: Math.min(a.x, b.x), x1: Math.max(a.x, b.x) };
              if (v.x > h.x0 - 0.5 && v.x < h.x1 + 0.5 && h.y > v.y0 - 0.5 && h.y < v.y1 + 0.5) {
                crossings++;
              }
            }
          }
        }
      }

      for (const pb of pBoxes) {
        if (otherBodies.some((ob) => boxesOverlap(pb, ob))) bodyHits++;
        if (existingFlagBoxes.some((fb) => boxesOverlap(pb, fb))) flagHits++;
        const rect = { left: pb.minX, right: pb.maxX, top: pb.minY, bottom: pb.maxY };
        for (const r of routes) {
          if (routeNet(r.netId, netIds) === net) continue;
          for (let k = 1; k < r.points.length; k++) {
            if (intersectsBox(r.points[k - 1]!, r.points[k]!, rect)) flagHits++;
          }
        }
      }

      return overlap * 10000 + bodyHits * 5000 + flagHits * 2000 + crossings * 500 + length;
    };

    const candidates: PinAnchor[][] = [];
    for (const extra of [0, -4, 10, 20, 32, 46, 62]) candidates.push(buildStub(extra, 0));
    if (face === "up" || face === "down") {
      for (const jogX of [-22, 22, -38, 38]) {
        candidates.push(buildStub(0, jogX));
        candidates.push(buildStub(14, jogX));
      }
    }

    let chosen = candidates[0]!;
    let bestScore = Infinity;
    for (const pts of candidates) {
      const sc = scoreCandidate(pts);
      if (sc < bestScore) {
        bestScore = sc;
        chosen = pts;
        if (sc <= 16) break;
      }
    }

    const end = chosen[chosen.length - 1]!;
    routes.push({ netId: `${net}.${pin.compId}.${pin.pinName}`, points: chosen });
    if (isGround && explicitGroundQueue.length > 0) {
      const g = explicitGroundQueue.shift()!;
      if (!placed.has(g.id)) {
        const laid = placeAt(g, end.x, end.y, "down");
        items.push(laid);
        placed.set(g.id, laid);
        return;
      }
    }
    flags.push({
      kind: isGround ? "ground" : "vcc",
      purpose: "local",
      at: { x: end.x, y: end.y - topOff },
      label: isGround ? (net === "GND" ? undefined : net) : net,
    });
  };

  const bodies = items.map((it) => boxOf(it, 0));
  const railLeft = Math.min(LEFT_MARGIN, ...bodies.map((b) => b.minX)) - TERMINAL_LEAD;
  const railRight = Math.max(LEFT_MARGIN, ...bodies.map((b) => b.maxX)) + TERMINAL_LEAD;
  const topY = Math.min(TOP_MARGIN, ...bodies.map((b) => b.minY)) - clearance - BUS_CLEARANCE;
  const bottomY = Math.max(TOP_MARGIN, ...bodies.map((b) => b.maxY)) + clearance + BUS_CLEARANCE;
  const powerBand = bands?.find((b) => b.isPowerBand);

  for (const [index, net] of [...powerBuses, ...groundNets].entries()) {
    if (physicalNets.has(net)) continue;
    const ground = groundNets.has(net);
    const useLocal = ground ? useLocalGround : useLocalPower;
    if (useLocal) {
      const grounds = ground
        ? explicitGrounds.filter((g) => !placed.has(g.id) && pinEntriesOf(ast, g).some(([, n]) => n === net))
        : [];
      const netPinList = allPins.filter((p) => p.net === net && !explicitGrounds.some((g) => g.id === p.compId));

      // Inside a dedicated Power Supply band, wire each supply domain together
      // cleanly on its own horizontal rail segment, while other bands use local flags.
      if (!ground && powerBand) {
        const inPower = netPinList.filter((p) => powerBand.compIds.has(p.compId));
        const outside = netPinList.filter((p) => !powerBand.compIds.has(p.compId));
        if (inPower.length >= 2) {
          const pts = inPower
            .map((p) => ({ pin: p, anchor: placed.get(p.compId)?.anchors[p.pinName] }))
            .filter((x): x is { pin: PinRef; anchor: PinAnchor } => !!x.anchor)
            .sort((a, b) => a.anchor.x - b.anchor.x);
          if (pts.length >= 2) {
            const pMinY = Math.min(...pts.map((x) => boxOf(placed.get(x.pin.compId)!, 0).minY));
            const powerDomainIdx = powerBuses.indexOf(net);
            const railY = pMinY - 18 - Math.max(0, powerDomainIdx) * 18;
            const lo = pts[0]!.anchor.x;
            const hi = pts[pts.length - 1]!.anchor.x;
            const junctions: PinAnchor[] = [];
            for (const { pin, anchor } of pts) {
              const host = placed.get(pin.compId)!;
              const face = outwardDirectionOf(host, anchor);
              let tapX = anchor.x;
              let leg: PinAnchor[];
              if (face === "down") {
                const hb = boxOf(host, 0);
                tapX = hb.maxX + 18;
                leg = [anchor, { x: anchor.x, y: anchor.y + 10 }, { x: tapX, y: anchor.y + 10 }, { x: tapX, y: railY }];
              } else {
                leg = [anchor, { x: anchor.x, y: railY }];
              }
              routes.push({ netId: `${net}.${pin.compId}.${pin.pinName}`, points: compactRoute(leg) });
              junctions.push({ x: tapX, y: railY });
            }
            const xMin = Math.min(lo, ...junctions.map((j) => j.x));
            const xMax = Math.max(hi, ...junctions.map((j) => j.x));
            routes.push({ netId: net, points: [{ x: xMin, y: railY }, { x: xMax, y: railY }], junctions });
            flags.push({
              kind: "label",
              label: net,
              at: { x: xMin, y: railY - topOff },
            });
          }
          for (const pin of outside) emitLocalSupplyPin(net, pin, false, []);
          continue;
        }
      }

      for (const pin of netPinList) {
        emitLocalSupplyPin(net, pin, ground, grounds);
      }
      // If any explicit ground symbol wasn't consumed (e.g. disconnected ground), place it once.
      for (const g of grounds) {
        if (placed.has(g.id)) continue;
        const laid = placeAt(g, railLeft + TERMINAL_LEAD, bottomY, "down");
        items.push(laid);
        placed.set(g.id, laid);
      }
      continue;
    }

    const connected = allPins.filter(pin => pin.net === net && !explicitGrounds.some(comp => comp.id === pin.compId))
      .flatMap(pin => placed.get(pin.compId)?.anchors[pin.pinName] ?? []);
    const startX = ast.groups?.length || ast.buses?.length ? Math.min(...connected.map(point => point.x), railRight) - TERMINAL_LEAD : railLeft;
    const endX = ast.groups?.length || ast.buses?.length ? Math.max(...connected.map(point => point.x), startX) + TERMINAL_LEAD : railRight;
    const railY = ground ? bottomY + [...groundNets].indexOf(net) * (BUS_CLEARANCE + clearance) : topY - (powerBuses.length - 1 - index) * (BUS_CLEARANCE + clearance);
    const grounds = explicitGrounds.filter((g) => pinEntriesOf(ast, g).some(([, n]) => n === net));
    grounds.forEach((g, i) => {
      if (placed.has(g.id)) return;
      const laid = placeAt(g, startX + TERMINAL_LEAD + i * BRANCH_GAP, railY, "down");
      items.push(laid); placed.set(g.id, laid);
    });
    // renderCircuit adds its title offset inside flag transforms as well as
    // outside the whole drawing. Compensate here so the glyph meets the bus.
    if (!ground || !grounds.length) flags.push({
      kind: ground ? "ground" : "vcc", at: { x: startX + (ground ? TERMINAL_LEAD : 0), y: railY - topOff },
      label: ground && net === "GND" ? undefined : net,
    });
    const junctions: PinAnchor[] = [];
    if (ground && !grounds.length) {
      const at = { x: startX + TERMINAL_LEAD, y: railY };
      junctions.push(at);
    }
    const bankX = channelBanks.map((_, bank) => ground
      ? colLeft[bank * 2]! + colWidth[bank * 2]! - clearance
      : colLeft[bank * 2]! - BUS_CLEARANCE);
    for (const [bank, x] of bankX.entries()) {
      if (!channelBanks[bank]!.flat().some((c) => pinEntriesOf(ast, c).some(([, n]) => n === net))) continue;
      const endY = ground ? TOP_MARGIN : TOP_MARGIN + Math.max(...channelBanks.map((bank) => bank.length)) * channelHeight - clearance;
      routes.push({ netId: `${net}.bank`, points: [{ x, y: railY }, { x, y: endY }] });
      junctions.push({ x, y: railY });
    }
    const routeSupply = routerFor(items, pinMap, budget, bestEffort);
    for (const pin of allPins.filter((p) => p.net === net)) {
      const host = placed.get(pin.compId);
      const anchor = host?.anchors[pin.pinName];
      if (!host || !anchor) continue;
      const channel = channelOf.get(pin.compId);
      const target = channel ? { x: bankX[channel.bank]!, y: anchor.y } : { x: anchor.x, y: railY };
      if (!channel) {
        const foreign = routes.filter(r => routeNet(r.netId, ast.nets.map(n => n.id)) !== net)
          .flatMap(r => r.points.slice(1).map((b, i) => ({ a: r.points[i]!, b })));
        const candidates = [...new Set([anchor.x, ...foreign.flatMap(({ a, b }) =>
          [a.x - TERMINAL_LEAD, a.x + TERMINAL_LEAD, b.x - TERMINAL_LEAD, b.x + TERMINAL_LEAD])])]
          .sort((a, b) => Math.abs(a - anchor.x) - Math.abs(b - anchor.x) || a - b);
        target.x = candidates.find(x => foreign.every(({ a, b }) =>
          x < Math.min(a.x, b.x) - LABEL_GUTTER || x > Math.max(a.x, b.x) + LABEL_GUTTER ||
          railY < Math.min(a.y, b.y) - TERMINAL_LEAD - LABEL_GUTTER ||
          railY > Math.max(a.y, b.y) + TERMINAL_LEAD + LABEL_GUTTER)) ?? anchor.x;
      }
      const approach = channel ? target : { x: target.x,
        y: railY + Math.sign(anchor.y - railY) * TERMINAL_LEAD };
      const points = compactRoute([...routeSupply(anchor, approach, routes, net), target]);
      const end = points[points.length - 1]!;
      if (!channel) junctions.push(end);
      routes.push({ netId: `${net}.${pin.compId}.${pin.pinName}`, points, junctions: channel ? [end] : undefined });
    }
    routes.push({ netId: net, points: [
      { x: Math.min(startX, ...junctions.map((p) => p.x)), y: railY },
      { x: Math.max(endX, ...junctions.map((p) => p.x)), y: railY },
    ], junctions });
  }

  // Group headers (and subtle full-width section dividers between stacked rows).
  const allBodiesNow = items.map((it) => boxOf(it, 0));
  const contentLeft = Math.min(LEFT_MARGIN, ...allBodiesNow.map((b) => b.minX));
  const contentRight = Math.max(LEFT_MARGIN, ...allBodiesNow.map((b) => b.maxX));
  const sheetSpan = Math.max(120, contentRight - contentLeft);
  if (ast.groups?.length) {
    const dividedRows = new Set<number>();
    for (const group of ast.groups) {
      if (!group.label) continue;
      const members = items.filter(item => group.components.includes(item.component.id));
      if (!members.length) continue;
      const bounds = placementBounds(members);
      const bandInfo = bands?.find((b) => b.id === group.id);
      const showDivider = Boolean(multiRowBands && bandInfo && bandInfo.row > 0 && !dividedRows.has(bandInfo.row));
      if (showDivider && bandInfo) dividedRows.add(bandInfo.row);
      flags.push({
        kind: "label",
        purpose: "group",
        label: group.label,
        dividerWidth: showDivider ? Math.max(sheetSpan, bounds.maxX - bounds.minX) : undefined,
        at: { x: bounds.minX - RAIL_LABEL.x, y: bounds.minY - BRANCH_GAP - topOff },
      });
    }
  } else if (multiRowBands && bands) {
    // Auto-banded ungrouped schematics get crisp full-width hairline dividers between rows
    // and a factual "Power Supply" header when a dedicated power strip is extracted.
    const rowTops = new Map<number, { minX: number; minY: number; label?: string }>();
    for (const band of bands) {
      const members = items.filter((it) => band.compIds.has(it.component.id));
      if (!members.length) continue;
      const b = placementBounds(members);
      const cur = rowTops.get(band.row);
      if (!cur || b.minY < cur.minY) {
        rowTops.set(band.row, {
          minX: cur ? Math.min(cur.minX, b.minX) : b.minX,
          minY: b.minY,
          label: band.label ?? cur?.label,
        });
      } else if (band.label && !cur.label) {
        cur.label = band.label;
      }
    }
    for (const [rowIdx, info] of rowTops) {
      if (rowIdx === 0 && !info.label) continue;
      flags.push({
        kind: "label",
        purpose: "group",
        label: info.label,
        dividerWidth: rowIdx > 0 ? sheetSpan : undefined,
        at: { x: contentLeft - RAIL_LABEL.x, y: info.minY - (rowIdx === 0 ? 52 : BRANCH_GAP) - topOff },
      });
    }
  }

  // Regulator outputs retain their terminal-led runs and carry their authored
  // supply names, just as the full-width source buses do.
  const outputNets = new Set(ast.components.filter((c) => c.componentType === "voltage_regulator")
    .map((c) => pinMap[c.id]?.out).filter((net): net is string => !!net));
  for (const net of outputNets) {
    if (busNets.has(net)) continue;
    const segments = routes.filter((r) => r.netId === net || r.netId.startsWith(`${net}.`))
      .flatMap((r) => r.points.slice(1).map((b, i) => ({ a: r.points[i]!, b })))
      .filter(({ a, b }) => a.y === b.y)
      .sort((a, b) => Math.abs(b.a.x - b.b.x) - Math.abs(a.a.x - a.b.x));
    const segment = segments[0];
    if (segment) flags.push({ kind: "label", label: net,
      at: { x: Math.min(segment.a.x, segment.b.x), y: segment.a.y - topOff } });
  }

  // ── 8. Labels ─────────────────────────────────────────────────
  const labels = placeLabels(items, routes, flags, topOff);

  const result = finalize(items, routes, flags, topOff) as AutoLayoutResult & {
    stats?: SchematicLayoutStats;
  };
  if (opts?.collectStats) {
    result.stats = {
      layers: layers.length,
      maxSlots: Math.max(1, ...layers.map((l) => l.length)),
      implicitFlags: flags.length,
      routedNets,
      labelsMoved: labels.moved,
      banded: Boolean(bands && bands.length > 1),
    };
  }
  return result;
}

/** Lay out each functional block before reserving space for it on the sheet.
 * Only the root plan is routed: a block boundary never creates or merges a net.
 */
function placeFunctional(topology: CircuitTopology, columns?: number, traversal: "breadth" | "depth" = "breadth"): CircuitPlacement {
  const { ast } = topology;
  const members = new Map((ast.groups ?? []).map(group => [group.id, [...group.components]]));
  const groupLabels = new Map((ast.groups ?? []).map(group => [group.id, group.label]));
  const assigned = new Set([...members.values()].flat());
  const remaining = ast.components.filter(comp => !isGroundType(comp) && !assigned.has(comp.id));
  // Physical buses form one unit. Their order is authored because a netlist
  // alone cannot distinguish a daisy chain from arbitrary parallel taps.
  for (const [index, bus] of (ast.buses ?? []).entries()) {
    if (bus.components.some(id => assigned.has(id))) continue;
    members.set(`@bus${index}`, [...bus.components]);
    bus.components.forEach(id => assigned.add(id));
  }
  const unassigned = remaining.filter(comp => !assigned.has(comp.id));
  if (unassigned.length) members.set("@remainder", unassigned.map(comp => comp.id));

  const units = [...members].map(([id, ids]) => {
    const selected = new Set(ids);
    // Ground symbols are owned by the shared rail and placed once there.
    const components = ast.components.filter(comp => selected.has(comp.id) && !isGroundType(comp)).sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
    const localAst: CircuitAST = { ...ast, title: undefined, groups: undefined, flow: undefined,
      components, buses: ast.buses?.filter(bus => bus.components.every(member => selected.has(member))) };
    const localTopology = classifyCircuit(localAst, topology);
    const local = localAst.buses?.length ? placePhysicalBus(localTopology, columns, traversal) : placeConnected(localTopology, Math.max(1, components.length), traversal, true);
    // Supply-only passives still belong to their block, including decoupling.
    // Reserve them before composition instead of appending them at sheet edge.
    for (const comp of components.filter(comp => !local.items.some(item => item.component.id === comp.id))) {
      const pin = pinEntriesOf(ast, comp).find(([, net]) => topology.powerNets.has(net)) ?? pinEntriesOf(ast, comp)[0];
      if (!pin) continue;
      const right = Math.max(LEFT_MARGIN, ...local.items.map(item => boxOf(item, BRANCH_GAP).maxX));
      local.items.push(placeUpright(ast, comp, pin[0], right + TERMINAL_LEAD, TOP_MARGIN));
    }
    return { id, label: groupLabels.get(id), local, bounds: placementBounds(local.items) };
  }).filter(unit => unit.local.items.length > 0);

  const rank = new Map<string, number>();
  const pending = new Set(units.map(unit => unit.id));
  const flow = ast.flow ?? [];
  while (pending.size) {
    const ready = [...pending].filter(id => !flow.some(([a, b]) => b === id && pending.has(a)));
    if (!ready.length) throw new Error("Functional flow contains a cycle");
    for (const id of ready) {
      const predecessors = flow.filter(([, b]) => b === id).map(([a]) => a);
      rank.set(id, flow.length ? Math.max(0, ...predecessors.map(a => (rank.get(a) ?? 0) + 1)) : rank.size);
      pending.delete(id);
    }
  }
  // The residual unit contains ungrouped supply/field wiring. Give it its own
  // column, rather than stretching or overlapping the authored blocks.
  if (rank.has("@remainder")) {
    rank.set("@remainder", -1);
  }
  const items: LaidOutComponent[] = [];
  const layers: string[][] = [];
  const placedBands: PlacedBand[] = [];
  const ranks = [...new Set(rank.values())].filter(depth => depth >= 0).sort((a, b) => a - b);
  const bands = ranks.map(depth => units.filter(unit => rank.get(unit.id) === depth));
  const bandWidth = (band: typeof units) => Math.max(0, ...band.map(unit => unit.bounds.maxX - unit.bounds.minX));
  const bandHeight = (band: typeof units) => band.reduce((height, unit) => height + unit.bounds.maxY - unit.bounds.minY + SLOT_H, -SLOT_H);
  const emit = (band: typeof units, x: number, top: number, rowIndex: number) => {
    let y = top;
    for (const unit of band) {
      shiftItems(unit.local.items, x - unit.bounds.minX, y - unit.bounds.minY);
      items.push(...unit.local.items);
      const b = placementBounds(unit.local.items);
      placedBands.push({
        id: unit.id,
        label: unit.label,
        row: rowIndex,
        compIds: new Set(unit.local.items.map((it) => it.component.id)),
        bounds: b,
      });
      y += unit.bounds.maxY - unit.bounds.minY + SLOT_H;
      layers.push(unit.local.items.map(item => item.component.id));
    }
  };
  const remainder = units.filter(unit => unit.id === "@remainder");
  emit(remainder, LEFT_MARGIN, TOP_MARGIN, 0);
  const left = LEFT_MARGIN + (remainder.length ? bandWidth(remainder) + SLOT_H : 0);

  // Pack functional bands into rows by measured width (targeting a balanced
  // sheet aspect ratio) unless candidate search explicitly requests a column count.
  const rows: Array<typeof bands> = [];
  if (columns !== undefined) {
    const perRow = Math.max(1, columns);
    for (let first = 0; first < bands.length; first += perRow) {
      rows.push(bands.slice(first, first + perRow));
    }
  } else if (bands.length > 0) {
    const widths = bands.map(bandWidth);
    const heights = bands.map(bandHeight);
    const totalW = widths.reduce((sum, w) => sum + w + SLOT_H, -SLOT_H);
    const maxH = Math.max(SLOT_H, ...heights);
    const avgH = heights.reduce((sum, h) => sum + h, 0) / heights.length;
    const maxW = Math.max(...widths);
    if (bands.length <= 2 || totalW <= Math.max(820, maxH * 2.5)) {
      rows.push(bands);
    } else {
      const targetW = Math.max(maxW, Math.sqrt(Math.max(1, totalW) * Math.max(SLOT_H, avgH) * 1.75));
      let curRow: typeof bands = [];
      let curW = 0;
      for (let i = 0; i < bands.length; i++) {
        const w = widths[i]!;
        if (curRow.length > 0 && curW + SLOT_H + w > targetW * 1.12) {
          rows.push(curRow);
          curRow = [bands[i]!];
          curW = w;
        } else {
          curW += (curRow.length ? SLOT_H : 0) + w;
          curRow.push(bands[i]!);
        }
      }
      if (curRow.length) rows.push(curRow);
    }
  }

  const rowGap = rows.length > 1 ? Math.max(SLOT_H, 84) : SLOT_H;
  let y = TOP_MARGIN;
  for (const [rowIdx, row] of rows.entries()) {
    let x = left;
    for (const band of row) {
      emit(band, x, y, rowIdx);
      x += bandWidth(band) + SLOT_H;
    }
    y += Math.max(SLOT_H, ...row.map(bandHeight)) + rowGap;
  }

  // Non-bus nets jumping across different rows become crisp named net ports,
  // preserving 2-pin labeled wire cables (e.g. gauge callouts) as routed wires.
  const bridgeNets = new Set<string>();
  if (rows.length > 1) {
    const netCounts = new Map<string, number>();
    for (const p of topology.allPins) {
      if (isGroundType(ast.components.find((c) => c.id === p.compId)!)) continue;
      netCounts.set(p.net, (netCounts.get(p.net) ?? 0) + 1);
    }
    const sharedBusNets = new Set<string>(topology.groundNets);
    for (const net of topology.powerNets) {
      if ((netCounts.get(net) ?? 0) >= 3) sharedBusNets.add(net);
    }
    const labeledWireNets = new Set(
      ast.nets.filter((n) => n.conductors?.some((c) => c.label || c.value)).map((n) => n.id)
    );

    const compRow = new Map<string, number>();
    for (const b of placedBands) {
      for (const id of b.compIds) compRow.set(id, b.row);
    }
    const rowsPerNet = new Map<string, Set<number>>();
    for (const p of topology.allPins) {
      if (sharedBusNets.has(p.net)) continue;
      if (labeledWireNets.has(p.net) && (netCounts.get(p.net) ?? 0) <= 2) continue;
      const r = compRow.get(p.compId);
      if (r === undefined) continue;
      const set = rowsPerNet.get(p.net) ?? new Set<number>();
      set.add(r);
      rowsPerNet.set(p.net, set);
    }
    for (const [net, rSet] of rowsPerNet) {
      if (rSet.size > 1) bridgeNets.add(net);
    }
  }

  return {
    items,
    signalComps: units.flatMap(unit => unit.local.signalComps),
    layers,
    channelBanks: [],
    channelOf: new Map(),
    colLeft: [],
    colWidth: [],
    channelHeight: 0,
    bands: placedBands,
    bridgeNets: bridgeNets.size ? bridgeNets : undefined,
  };
}

/** Arrange a dedicated Power Supply strip (sources -> bulk caps -> regulators/fuses -> output caps). */
function placePowerBand(powerComps: CircuitComponent[], topology: CircuitTopology): LaidOutComponent[] {
  const { ast, powerNets, groundNets } = topology;
  const items: LaidOutComponent[] = [];
  const placedIds = new Set<string>();
  const ordered: Array<{ comp: CircuitComponent; mode: "upright" | "right"; topPin?: string }> = [];

  const sources = powerComps.filter(isSource);
  const converters = powerComps.filter(
    (c) => !isSource(c) && (c.componentType === "voltage_regulator" || c.componentType === "dc_dc_converter" || c.componentType === "fuse" || c.componentType === "fuse_slow")
  );
  const railPassives = powerComps.filter((c) => !sources.includes(c) && !converters.includes(c));

  const passivesOnNet = (net: string) =>
    railPassives.filter((c) => !placedIds.has(c.id) && pinEntriesOf(ast, c).some(([, n]) => n === net));

  const pushComp = (comp: CircuitComponent, mode: "upright" | "right", topPin?: string) => {
    if (placedIds.has(comp.id)) return;
    placedIds.add(comp.id);
    ordered.push({ comp, mode, topPin });
  };

  for (const src of sources) {
    const topPin = pinEntriesOf(ast, src).find(([, n]) => powerNets.has(n))?.[0] ?? pinEntriesOf(ast, src)[0]?.[0];
    pushComp(src, "upright", topPin);
    const srcNet = pinEntriesOf(ast, src).find(([, n]) => powerNets.has(n))?.[1];
    if (srcNet) {
      for (const cap of passivesOnNet(srcNet)) {
        const capTop = pinEntriesOf(ast, cap).find(([, n]) => n === srcNet)?.[0];
        pushComp(cap, "upright", capTop);
      }
    }
  }

  for (const conv of converters) {
    pushComp(conv, "right");
    const convNets = pinEntriesOf(ast, conv).map(([, n]) => n).filter((n) => powerNets.has(n) && !groundNets.has(n));
    // Place passives on the output (non-source) power net immediately to the right of this converter.
    const outNet = convNets.find((n) => !sources.some((s) => pinEntriesOf(ast, s).some(([, sn]) => sn === n))) ?? convNets[0];
    if (outNet) {
      for (const cap of passivesOnNet(outNet)) {
        const capTop = pinEntriesOf(ast, cap).find(([, n]) => n === outNet)?.[0];
        pushComp(cap, "upright", capTop);
      }
    }
  }

  for (const comp of powerComps) {
    if (placedIds.has(comp.id)) continue;
    const topPin = pinEntriesOf(ast, comp).find(([, n]) => powerNets.has(n))?.[0] ?? pinEntriesOf(ast, comp)[0]?.[0];
    pushComp(comp, "upright", topPin);
  }

  let x = LEFT_MARGIN;
  for (const { comp, mode, topPin } of ordered) {
    const laid =
      mode === "upright" && topPin
        ? placeUpright(ast, comp, topPin, x, TOP_MARGIN)
        : placeAt(comp, x, TOP_MARGIN, "right");
    items.push(laid);
    const w = Math.max(spacing(comp, mode === "right" ? "right" : "down").width, boxOf(laid, 0).maxX - boxOf(laid, 0).minX + BRANCH_GAP * 2);
    x += w;
  }
  return items;
}

/**
 * Automatic functional band decomposition for large ungrouped netlists (>= 18
 * non-ground parts). Separates a dedicated power-supply strip (when present)
 * and recursively splits oversized signal subgraphs along low-degree cut-nets,
 * turning cross-band links into crisp named net ports.
 */
function placeAutoBanded(topology: CircuitTopology, traversal: "breadth" | "depth" = "breadth"): CircuitPlacement | null {
  const { ast, allPins, isSupplyNet, powerNets, groundNets, terminalBlocks } = topology;
  const nonGround = ast.components.filter((c) => !isGroundType(c));
  if (nonGround.length < 18 || terminalBlocks.length > 0) return null;

  const compOrder = new Map(ast.components.map((c, idx) => [c.id, idx]));
  const byId = new Map(ast.components.map((c) => [c.id, c]));

  // Shared supply buses are ground nets + power rails fanning out to >= 3 non-ground pins.
  // Point-to-point 2-pin power feeds (e.g. PV -> fuse -> MPPT) stay part of signal adjacency
  // so functional chains do not fragment into un-bridged pieces.
  const netPinCounts = new Map<string, number>();
  for (const p of allPins) {
    const comp = byId.get(p.compId);
    if (!comp || isGroundType(comp)) continue;
    netPinCounts.set(p.net, (netPinCounts.get(p.net) ?? 0) + 1);
  }
  const sharedSupplyNets = new Set<string>(groundNets);
  for (const net of powerNets) {
    if ((netPinCounts.get(net) ?? 0) >= 3) sharedSupplyNets.add(net);
  }

  // 1. Optional Power Supply band: components whose pins all lie on supply/ground nets.
  const allSupplyComps = nonGround.filter((comp) => {
    const pins = pinEntriesOf(ast, comp);
    return pins.length > 0 && pins.every(([, net]) => isSupplyNet(net));
  });
  const hasPowerInfra = allSupplyComps.some(
    (c) => isSource(c) || c.componentType === "voltage_regulator" || c.componentType === "dc_dc_converter"
  );
  const powerBandComps = allSupplyComps.length >= 3 && hasPowerInfra ? allSupplyComps : [];
  const powerBandIds = new Set(powerBandComps.map((c) => c.id));

  // 2. Build non-bus incidence graph on remaining components.
  const remaining = nonGround.filter((c) => !powerBandIds.has(c.id));
  const compToNets = new Map<string, Set<string>>();
  const netToComps = new Map<string, Set<string>>();
  for (const c of remaining) compToNets.set(c.id, new Set());
  for (const p of allPins) {
    if (sharedSupplyNets.has(p.net) || !compToNets.has(p.compId)) continue;
    compToNets.get(p.compId)!.add(p.net);
    const set = netToComps.get(p.net) ?? new Set<string>();
    set.add(p.compId);
    netToComps.set(p.net, set);
  }

  const connectedComponents = (ids: string[], excludedNets: Set<string>): string[][] => {
    const allowed = new Set(ids);
    const seen = new Set<string>();
    const out: string[][] = [];
    for (const start of ids) {
      if (seen.has(start)) continue;
      const comp: string[] = [start];
      seen.add(start);
      for (let i = 0; i < comp.length; i++) {
        for (const net of compToNets.get(comp[i]!) ?? []) {
          if (excludedNets.has(net)) continue;
          for (const nb of netToComps.get(net) ?? []) {
            if (allowed.has(nb) && !seen.has(nb)) {
              seen.add(nb);
              comp.push(nb);
            }
          }
        }
      }
      out.push(comp);
    }
    return out;
  };

  const cutNets = new Set<string>();
  const groups = connectedComponents(remaining.map((c) => c.id), cutNets);

  // Recursively split oversized subgraphs (> 14 parts) along clean cut-nets.
  const MAX_BAND_PARTS = 14;
  for (let guard = 0; guard < 12; guard++) {
    const oversizedIdx = groups.findIndex((g) => g.length > MAX_BAND_PARTS);
    if (oversizedIdx < 0) break;
    const target = groups[oversizedIdx]!;
    const targetSet = new Set(target);
    const candidateNets = new Set<string>();
    for (const id of target) {
      for (const net of compToNets.get(id) ?? []) {
        if (!cutNets.has(net)) candidateNets.add(net);
      }
    }

    let bestNet: string | undefined;
    let bestScore = -Infinity;
    let bestPieces: string[][] | undefined;

    for (const net of candidateNets) {
      const members = [...(netToComps.get(net) ?? [])].filter((id) => targetSet.has(id));
      if (members.length < 2) continue;
      const trial = new Set(cutNets);
      trial.add(net);
      const pieces = connectedComponents(target, trial);
      if (pieces.length < 2) continue;
      const sizes = pieces.map((p) => p.length).sort((a, b) => b - a);
      const bigCount = sizes.filter((s) => s >= 4).length;
      if (bigCount < 2 && !(sizes[0]! >= 4 && sizes[1]! >= 3 && pieces.length >= 3)) continue;
      const maxSize = sizes[0]!;
      const tinyPenalty = sizes.filter((s) => s === 1).length * 4;
      const score = bigCount * 100 - maxSize * 3 - members.length * 2 - tinyPenalty;
      if (score > bestScore) {
        bestScore = score;
        bestNet = net;
        bestPieces = pieces;
      }
    }

    if (!bestNet || !bestPieces) break;
    cutNets.add(bestNet);
    // Absorb tiny 1-part orphans (e.g. a shunt meter on a bus cut-net) into the
    // first substantial sibling piece that shares the cut-net.
    const major = bestPieces.filter((p) => p.length >= 2);
    const tiny = bestPieces.filter((p) => p.length < 2);
    for (const orphan of tiny) {
      const host = major.find((m) =>
        m.some((id) => (compToNets.get(id)?.has(bestNet!) ?? false))
      ) ?? major[0];
      if (host) host.push(...orphan);
      else major.push(orphan);
    }
    groups.splice(oversizedIdx, 1, ...major);
  }

  // Only engage auto-banding when we actually discovered >= 2 functional bands.
  const totalBands = (powerBandComps.length ? 1 : 0) + groups.length;
  if (totalBands < 2) return null;

  // Order signal bands: sources / upstream chains first, multi-bridge monitoring hubs last,
  // breaking ties by declaration order.
  const bandSortKey = (ids: string[]) => {
    let touchedCutNets = 0;
    for (const net of cutNets) {
      if (ids.some((id) => compToNets.get(id)?.has(net))) touchedCutNets++;
    }
    const minDecl = Math.min(...ids.map((id) => compOrder.get(id) ?? 0));
    const hasSource = ids.some((id) => {
      const c = byId.get(id);
      return c ? isSource(c) : false;
    });
    // Hub bands that collect multiple cut-nets (e.g. monitoring MCU) go at the bottom.
    const hubRank = touchedCutNets >= 2 && !hasSource ? 1 : 0;
    return [hubRank, hasSource ? 0 : 1, minDecl] as const;
  };
  groups.sort((a, b) => {
    const ka = bandSortKey(a), kb = bandSortKey(b);
    return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2];
  });

  // 3. Lay out each band independently.
  type AutoUnit = {
    id: string;
    label?: string;
    isPowerBand: boolean;
    items: LaidOutComponent[];
    signalComps: CircuitComponent[];
    bounds: Box;
  };
  const units: AutoUnit[] = [];

  if (powerBandComps.length) {
    const pItems = placePowerBand(powerBandComps, topology);
    units.push({
      id: "@power",
      label: "Power Supply",
      isPowerBand: true,
      items: pItems,
      signalComps: powerBandComps,
      bounds: placementBounds(pItems),
    });
  }

  for (const [idx, ids] of groups.entries()) {
    const selected = new Set(ids);
    const components = ast.components
      .filter((c) => selected.has(c.id))
      .sort((a, b) => (compOrder.get(a.id) ?? 0) - (compOrder.get(b.id) ?? 0));
    const localAst: CircuitAST = {
      ...ast,
      title: undefined,
      groups: undefined,
      flow: undefined,
      buses: undefined,
      components,
    };
    const localTopology = classifyCircuit(localAst, { powerNets, groundNets });
    const local = placeConnected(localTopology, Math.max(1, components.length), traversal, true);
    for (const comp of components.filter((c) => !local.items.some((it) => it.component.id === c.id))) {
      const pin = pinEntriesOf(ast, comp).find(([, n]) => powerNets.has(n)) ?? pinEntriesOf(ast, comp)[0];
      if (!pin) continue;
      const right = Math.max(LEFT_MARGIN, ...local.items.map((it) => boxOf(it, BRANCH_GAP).maxX));
      local.items.push(placeUpright(ast, comp, pin[0], right + TERMINAL_LEAD, TOP_MARGIN));
    }
    units.push({
      id: `@band${idx}`,
      isPowerBand: false,
      items: local.items,
      signalComps: local.signalComps,
      bounds: placementBounds(local.items),
    });
  }

  // 4. Pack bands into horizontal rows (wide bands get their own row; consecutive
  // narrow bands share a row cleanly so the sheet stays well-proportioned).
  const unitWidth = (u: AutoUnit) => u.bounds.maxX - u.bounds.minX;
  const unitHeight = (u: AutoUnit) => u.bounds.maxY - u.bounds.minY;
  const maxUnitW = Math.max(...units.map(unitWidth));
  const rowCap = Math.max(maxUnitW, 780);
  const rows: AutoUnit[][] = [];
  for (const unit of units) {
    if (unit.isPowerBand) {
      rows.push([unit]);
      continue;
    }
    const last = rows[rows.length - 1];
    if (
      last &&
      !last[0]!.isPowerBand &&
      last.reduce((s, u) => s + unitWidth(u) + SLOT_H, 0) + unitWidth(unit) <= rowCap * 1.05
    ) {
      last.push(unit);
    } else {
      rows.push([unit]);
    }
  }

  const items: LaidOutComponent[] = [];
  const layers: string[][] = [];
  const placedBands: PlacedBand[] = [];
  const ROW_GAP = 88;
  let y = TOP_MARGIN;
  for (const [rowIdx, row] of rows.entries()) {
    let x = LEFT_MARGIN;
    for (const unit of row) {
      shiftItems(unit.items, x - unit.bounds.minX, y - unit.bounds.minY);
      items.push(...unit.items);
      layers.push(unit.items.map((it) => it.component.id));
      placedBands.push({
        id: unit.id,
        label: unit.label,
        row: rowIdx,
        isPowerBand: unit.isPowerBand,
        compIds: new Set(unit.items.map((it) => it.component.id)),
        bounds: placementBounds(unit.items),
      });
      x += unitWidth(unit) + SLOT_H;
    }
    y += Math.max(SLOT_H, ...row.map(unitHeight)) + ROW_GAP;
  }

  // Any non-bus net bridging different rows becomes a crisp named net port too.
  const bridgeNets = new Set<string>(cutNets);
  if (rows.length > 1) {
    const compRow = new Map<string, number>();
    for (const b of placedBands) {
      for (const id of b.compIds) compRow.set(id, b.row);
    }
    const rowsPerNet = new Map<string, Set<number>>();
    for (const p of allPins) {
      if (sharedSupplyNets.has(p.net)) continue;
      const r = compRow.get(p.compId);
      if (r === undefined) continue;
      const set = rowsPerNet.get(p.net) ?? new Set<number>();
      set.add(r);
      rowsPerNet.set(p.net, set);
    }
    for (const [net, rSet] of rowsPerNet) {
      if (rSet.size > 1) bridgeNets.add(net);
    }
  }

  return {
    items,
    signalComps: units.flatMap((u) => u.signalComps),
    layers,
    channelBanks: [],
    channelOf: new Map(),
    colLeft: [],
    colWidth: [],
    channelHeight: 0,
    bands: placedBands,
    bridgeNets: bridgeNets.size ? bridgeNets : undefined,
  };
}

function shiftItems(items: LaidOutComponent[], dx: number, dy: number): void {
  const rx = Math.round(dx);
  const ry = Math.round(dy);
  for (const item of items) {
    item.x += rx; item.y += ry;
    for (const anchor of Object.values(item.anchors)) { anchor.x += rx; anchor.y += ry; }
  }
}

function placementBounds(items: LaidOutComponent[]): Box {
  if (!items.length) return { minX: 0, maxX: 0, minY: 0, maxY: 0 };
  const boxes = items.map(item => {
    const body = boxOf(item, BRANCH_GAP);
    const caption = labelBox(item.component, { x: item.x, y: body.minY - LABEL_GUTTER });
    return { minX: Math.min(body.minX, caption.minX), maxX: Math.max(body.maxX, caption.maxX),
      minY: Math.min(body.minY, caption.minY), maxY: body.maxY };
  });
  return {
    minX: Math.floor(Math.min(...boxes.map(box => box.minX))),
    maxX: Math.ceil(Math.max(...boxes.map(box => box.maxX))),
    minY: Math.floor(Math.min(...boxes.map(box => box.minY))),
    maxY: Math.ceil(Math.max(...boxes.map(box => box.maxY))),
  };
}

function placePhysicalBus(topology: CircuitTopology, columns?: number, traversal: "breadth" | "depth" = "breadth"): CircuitPlacement {
  const { ast } = topology;
  const byId = new Map(ast.components.map(comp => [comp.id, comp]));
  const items: LaidOutComponent[] = [];
  let y = TOP_MARGIN;
  for (const bus of ast.buses ?? []) {
    let x = LEFT_MARGIN;
    for (const id of bus.components) {
      const comp = byId.get(id);
      if (!comp) throw new Error(`Unknown bus component "${id}"`);
      if (comp.componentType === "generic_ic" && comp.attrs?.pins) {
        const sides: Record<string, string[]> = { left: [], right: [], top: [], bottom: [] };
        for (const [index, label] of comp.attrs.pins.split(",").entries()) {
          const pin = normalizePinName(label, `pin_${index + 1}`);
          const net = ast.pinMap?.[id]?.[pin];
          const side = net && bus.nets.includes(net) ? "top" : net && topology.groundNets.has(net) ? "bottom"
            : net && topology.powerNets.has(net) ? "right"
            : ["left", "right", "top", "bottom"].find(side => comp.attrs?.[`pins_${side}`]?.split(",").includes(label)) ?? "left";
          sides[side].push(label);
        }
        comp.attrs = { ...comp.attrs, ...Object.fromEntries(Object.entries(sides).map(([side, labels]) => [`pins_${side}`, labels.join(",")])) };
      }
      const item = placeAt(comp, x, y, pinEntriesOf(ast, comp).length === 2 ? "down" : "right");
      items.push(item);
      x += spacing(comp, "right").width + BRANCH_GAP;
    }
    const participants = items.filter(item => bus.components.includes(item.component.id));
    const devices = participants.filter(item => effectiveSymbolDef(item.component.componentType, item.component.attrs).keepUpright || pinEntriesOf(ast, item.component).length !== 2);
    const railTop = Math.min(...(devices.length ? devices : participants).map(item => boxOf(item, 0).minY)) - BUS_CLEARANCE - (bus.nets.length - 1) * (TERMINAL_LEAD + BRANCH_GAP);
    for (const item of participants.filter(item => !devices.includes(item))) {
      const pins = pinEntriesOf(ast, item.component);
      const first = [...pins].sort((a, b) => bus.nets.indexOf(a[1]) - bus.nets.indexOf(b[1]))[0];
      const placed = placeUpright(ast, item.component, first[0], item.x, railTop + bus.nets.indexOf(first[1]) * (TERMINAL_LEAD + BRANCH_GAP));
      items[items.indexOf(item)] = placed;
    }
    y += Math.max(SLOT_H, ...participants.map(item => spacing(item.component).height)) + SLOT_H;
  }
  const rest = ast.components.filter(comp => !items.some(item => item.component.id === comp.id));
  const restPlan = placeConnected(classifyCircuit({ ...ast, components: rest, buses: undefined }, topology), columns, traversal);
  const bounds = placementBounds(restPlan.items);
  shiftItems(restPlan.items, LEFT_MARGIN - bounds.minX, y - bounds.minY);
  return { ...restPlan, items: [...items, ...restPlan.items],
    signalComps: [...items.map(item => item.component), ...restPlan.signalComps],
    channelBanks: [], channelOf: new Map(), colLeft: [], colWidth: [], channelHeight: 0,
    layers: (ast.buses ?? []).map(bus => bus.components) };
}

function layoutCandidate(ast: CircuitAST, budget: RouteBudget, opts?: SchematicLayoutOptions, columns?: number, traversal: "breadth" | "depth" = "breadth", bestEffort = false): (AutoLayoutResult & { stats?: SchematicLayoutStats }) | null {
  if (!ast.components.length) return finalize([], [], [], ast.title ? 24 : 0);
  if (!Object.keys(ast.pinMap ?? {}).length) return null;
  const topology = classifyCircuit(ast);
  enrichGenericIcPins(topology);
  const placement = ast.groups?.length || ast.buses?.length
    ? placeFunctional(topology, columns, traversal)
    : (columns === undefined ? placeAutoBanded(topology, traversal) : null) ?? placeConnected(topology, columns, traversal);
  return routeCircuit(topology, placement, budget, opts, bestEffort);
}

/** Evaluate complete drawings, not just distances between un-routed nodes. */
export function schematicNetlistLayout(ast: CircuitAST, opts?: SchematicLayoutOptions) {
  // Reserve a separate allowance for the complete drawing if all clean
  // candidates fail. Speculative folds cannot starve the last wires.
  const budget = routeBudget();
  let evaluated = 0;
  let routingError: Error | undefined;
  const tried = new Map<string, ReturnType<typeof layoutCandidate>>();
  const candidate = (columns?: number, traversal: "breadth" | "depth" = "breadth") => {
    const key = `${traversal}:${columns ?? "auto"}`;
    if (tried.has(key)) return tried.get(key)!;
    if (evaluated >= 8 || budget.remaining <= 0) return null;
    evaluated++;
    try {
      const layout = layoutCandidate({ ...ast, components: ast.components.map(comp => ({ ...comp,
        attrs: comp.attrs ? { ...comp.attrs } : undefined })),
      }, budget, { collectStats: true }, columns, traversal);
      tried.set(key, layout);
      return layout;
    } catch (error) {
      if (!(error instanceof Error) || !/^(No obstacle-free orthogonal route|No clear branch junction)/.test(error.message)) throw error;
      routingError = error;
      tried.set(key, null);
      return null;
    }
  };
  let best = candidate();
  // Try every clean placement before allowing wires to cross obstacles.
  if (!best && routingError) for (const traversal of ["breadth", "depth"] as const) {
    for (const columns of [2, 3, 4]) {
      best = candidate(columns, traversal);
      if (best) break;
    }
    if (best) break;
  }
  if (!best && routingError) {
    const completion = routeBudget();
    best = layoutCandidate({ ...ast,
      components: ast.components.map(comp => ({ ...comp, attrs: comp.attrs ? { ...comp.attrs } : undefined })),
    }, completion, { collectStats: true }, undefined, "breadth", true);
    if (best) best.degradation = budget.limited || completion.limited ? "budget" : "blocked";
  }
  if (!best) return null;
  const quality = (layout: AutoLayoutResult) => {
    const bodies = layout.items.map(item => boxOf(item, -1));
    const captions = layout.items.filter(item => item.labelPos && (componentCaption(item.component) || item.component.value))
      .map(item => labelBox(item.component, item.labelPos!));
    const asObstacle = (box: Box) => ({ left: box.minX, right: box.maxX, top: box.minY, bottom: box.maxY });
    const connected = new Set(ast.nets.filter(net => net.anchors.length > 1).map(net => net.id));
    const leads = terminalLeads(layout.items.filter(item => !isGroundType(item.component)), ast.pinMap ?? {})
      .filter(lead => connected.has(lead.net));
    const q = measureRouting(layout.routes, ast.nets.map(net => net.id),
      { obstacles: bodies.map(asObstacle), captions: captions.map(asObstacle), terminals: leads });
    const aspect = Math.max(layout.width / layout.height, layout.height / layout.width);
    return { ...q, cost: q.cost + q.length * Math.max(0, aspect - MAX_ASPECT) ** 2 };
  };
  let bestQuality = quality(best);
  const before = bestQuality;
  const consider = (next: ReturnType<typeof candidate>) => {
    if (!next) return;
    const q = quality(next);
    // A perpendicular terminal exit is a drawing preference, not an electrical
    // violation. Bends already contribute to cost; treating exit direction as
    // a hard gate can lock the search into an unreadably tall placement.
    if (!best?.degradation && !isBetterRouting(q, bestQuality)) return;
    best = next; bestQuality = q;
  };
  if (best.stats?.banded && !ast.buses?.length) {
    // Compare breadth vs depth banded layouts without discarding width-aware band rows for a fixed column strip.
    consider(candidate(undefined, "depth"));
  } else if ((best.stats?.layers ?? 0) > 1) for (const traversal of ["breadth", "depth"] as const) {
    const initial = traversal === "breadth" ? best : candidate(undefined, traversal);
    const depth = initial?.stats?.layers ?? 0;
    const standard = Math.max(4, Math.ceil(Math.sqrt(depth * 1.6)));
    // At most eight complete drawings: two spanning trees and four folds.
    if (traversal === "depth") consider(initial);
    const columns = [...new Set([Math.max(2, standard - 1), standard + 1, depth])]
      .filter(value => value !== standard && value > 0 && value <= depth);
    for (const cols of columns) consider(candidate(cols, traversal));
  }
  if (opts?.collectStats && best.stats) best.stats.optimization = { candidates: evaluated, before, after: bestQuality };
  if (!opts?.collectStats) delete best.stats;
  return best;
}
