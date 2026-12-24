import type {
  SLDAST,
  SLDConnection,
  SLDNode,
  SLDNodeType,
} from "../../core/types";
import { estimateTextWidth, wrapTextToWidth } from "../../core/text-metrics";
import { footprintFor, geometryFor } from "./symbols";
import { annotation, equipmentText, type SLDAnnotation } from "./annotations";
import { rankSLD } from "./ranks";
import { BAR_OVERHANG, placeColumns, planColumns, type ColumnInput, type Extent } from "./columns";
import {
  compactRoute,
  intersectsBox,
  orthogonalRoute,
  routeBudget,
  type RouteBox,
  type RouteDegradation,
  type RoutePoint,
  type RoutedNet,
} from "../../core/layout/orthogonal-router";

export interface SLDLayoutNode {
  node: SLDNode;
  nodeType: SLDNodeType;
  x: number;
  y: number;
  topY: number;
  bottomY: number;
  level: number;
  halfWidth: number;
  busLeft?: number;
  busRight?: number;
  labelSide?: "right";
  /** Degrees applied to the symbol when it is not drawn in its usual direction. */
  rotation?: number;
  /** A changeover whose normal supply enters on the right. */
  mirrored?: boolean;
  labels: SLDAnnotation[];
}
export interface SLDLayoutEdge {
  from: string;
  to: string;
  path: string;
  cable?: string;
  cableCsa?: string;
  cableLengthM?: string;
  cableInsulation?: string;
  label?: string;
  midX: number;
  midY: number;
  control?: boolean;
  net: string;
  labels: SLDAnnotation[];
}
export interface SLDLayoutResult {
  width: number;
  height: number;
  nodes: SLDLayoutNode[];
  edges: SLDLayoutEdge[];
  nodeById: Map<string, SLDLayoutNode>;
  /** Set when a conductor could not be kept clear of other equipment. */
  degradation?: RouteDegradation;
}
type PlacedEdge = Omit<SLDLayoutEdge, "path"> & { points: RoutePoint[] };
interface Drawing {
  width: number;
  height: number;
  nodes: SLDLayoutNode[];
  edges: PlacedEdge[];
  degraded: boolean;
}

const PAD = 32;
const COMPONENT_GAP = 44;
/** Spacings tried in turn; closer columns and captions pull a wide sheet together. */
const DENSITIES = [
  { caption: 160, gap: 56 },
  { caption: 160, gap: 26 },
  { caption: 118, gap: 26 },
  { caption: 92, gap: 24 },
];
const WIDEST_RATIO = 1.8;
const WIDEST_SHEET = 1500;
const LEAD = 14;
const TRACK = 10;
const TIE_GAP = 24;
/** Air between a passing conductor and a device it does not serve. */
const CLEARANCE = 5;
const TITLE_LINE = 14;
const DETAIL_LINE = 12;

const labelBox = (l: SLDAnnotation): RouteBox => ({
  left: l.x - 4,
  right: l.x + l.width + 4,
  top: l.y - l.fontSize - 3,
  bottom: l.y + 5,
});
const grow = (b: RouteBox, by: number): RouteBox => ({
  left: b.left - by,
  right: b.right + by,
  top: b.top - by,
  bottom: b.bottom + by,
});
const overlaps = (a: RouteBox, b: RouteBox) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** Lay out every independent power system, then arrange the systems on a sheet. */
export function layoutSLD(ast: SLDAST): SLDLayoutResult {
  const budget = routeBudget();
  const drawings = components(ast).map((part) => layoutSystem(part, budget));
  // One row of systems unless that would make an unreadably wide strip.
  const arrange = (limit: number) => {
    let x = 0, y = 0, rowHeight = 0, width = 0;
    const spots = drawings.map((d) => {
      if (x > 0 && x + d.width > limit) {
        x = 0;
        y += rowHeight + COMPONENT_GAP;
        rowHeight = 0;
      }
      const spot = { x, y };
      x += d.width + COMPONENT_GAP;
      width = Math.max(width, x - COMPONENT_GAP);
      rowHeight = Math.max(rowHeight, d.height);
      return spot;
    });
    return { spots, width, height: y + rowHeight };
  };
  let sheet = arrange(Infinity);
  if (sheet.width > sheet.height * 2.2 && drawings.length > 1) {
    const area = drawings.reduce((s, d) => s + (d.width + COMPONENT_GAP) * (d.height + COMPONENT_GAP), 0);
    sheet = arrange(Math.max(...drawings.map((d) => d.width), Math.sqrt(area * 1.5)));
  }
  drawings.forEach((d, i) => translate(d, sheet.spots[i]!.x + PAD, sheet.spots[i]!.y + PAD));
  const nodes = drawings.flatMap((d) => d.nodes);
  return {
    width: Math.max(320, sheet.width + PAD * 2),
    height: Math.max(120, sheet.height + PAD * 2),
    nodes,
    edges: drawings.flatMap((d, i) =>
      d.edges.map(({ points, ...e }) => ({
        ...e,
        net: drawings.length > 1 ? `${i}:${e.net}` : e.net,
        path: points.map((p, k) => `${k ? "L" : "M"} ${p.x} ${p.y}`).join(" "),
      })),
    ),
    nodeById: new Map(nodes.map((n) => [n.node.id, n])),
    ...(drawings.some((d) => d.degraded)
      ? { degradation: budget.limited ? ("budget" as const) : ("blocked" as const) }
      : {}),
  };
}

function components(ast: SLDAST): SLDAST[] {
  const near = new Map(ast.nodes.map((n) => [n.id, [] as string[]]));
  for (const e of ast.connections) {
    near.get(e.from)!.push(e.to);
    near.get(e.to)!.push(e.from);
  }
  const owner = new Map<string, number>();
  let count = 0;
  for (const { id } of ast.nodes) {
    if (owner.has(id)) continue;
    const queue = [id];
    owner.set(id, count);
    for (const current of queue)
      for (const other of near.get(current)!)
        if (!owner.has(other)) {
          owner.set(other, count);
          queue.push(other);
        }
    count++;
  }
  return Array.from({ length: count }, (_, i) => ({
    ...ast,
    nodes: ast.nodes.filter((n) => owner.get(n.id) === i),
    connections: ast.connections.filter((e) => owner.get(e.from) === i),
  }));
}

function translate(d: Drawing, dx: number, dy: number): void {
  for (const n of d.nodes) {
    n.x += dx;
    n.y += dy;
    n.topY += dy;
    n.bottomY += dy;
    if (n.busLeft !== undefined) n.busLeft += dx;
    if (n.busRight !== undefined) n.busRight += dx;
  }
  for (const e of d.edges) {
    e.midX += dx;
    e.midY += dy;
    e.points = e.points.map((p) => ({ x: p.x + dx, y: p.y + dy }));
  }
  for (const l of [...d.nodes, ...d.edges].flatMap((o) => o.labels)) {
    l.x += dx;
    l.y += dy;
  }
}

/** Rank, order, place and wire one connected power system. */
function layoutSystem(ast: SLDAST, budget: ReturnType<typeof routeBudget>): Drawing {
  const model = new Map(ast.nodes.map((n) => [n.id, n]));
  const typeOf = (id: string) => model.get(id)!.nodeType;
  const isBus = (id: string) => typeOf(id) === "bus";
  // An inline overload relay remains in its feeder. A relay terminating at a
  // switching device is a control connection, not a second source of power.
  const driven = new Set(ast.connections.map((e) => e.to));
  const isControl = (e: SLDConnection) =>
    typeOf(e.from) === "relay" && !driven.has(e.from) &&
    ["breaker", "breaker_vacuum", "switch", "switch_load", "contactor"].includes(typeOf(e.to));
  const control = ast.connections.filter(isControl);
  const power = ast.connections.filter((e) => !isControl(e));
  const ranking = rankSLD(ast, power);
  const { levels, links, lateral, upright, inverted } = ranking;
  const relays = new Set(control.map((e) => e.from));
  for (const e of control)
    if (!power.some((p) => p.from === e.from)) levels.set(e.from, levels.get(e.to)!);

  const parents = (id: string) => power.filter((e) => e.to === id).map((e) => e.from);
  const upstream = (id: string) => {
    const found = new Set([id]);
    for (const current of found) for (const p of parents(current)) found.add(p);
    return found;
  };
  const changeovers = ast.nodes.filter((n) => n.nodeType === "ats").flatMap((n) => {
    const supplies = [...new Set(parents(n.id))];
    const fromUtility = (id: string) => [...upstream(id)].some((u) => typeOf(u) === "utility");
    const normal = supplies.find(fromUtility);
    const standby = supplies.find((id) => !fromUtility(id));
    return normal && standby ? [{ ats: n.id, normal, standby }] : [];
  });
  const portsOf = (id: string): readonly number[] => {
    if (typeOf(id) === "ats") return geometryFor("ats").inputXs!;
    const count = typeOf(id) === "load" ? parents(id).length : 1;
    return count > 1 ? Array.from({ length: count }, (_, i) => -12 + (24 * i) / (count - 1)) : [0];
  };
  const input: ColumnInput = {
    ids: ast.nodes.map((n) => n.id),
    ranking,
    isBus,
    laterals: [...lateral].map((id) => ({
      id,
      ends: [...new Set(power.flatMap((e) => (e.from === id ? [e.to] : e.to === id ? [e.from] : [])))]
        .filter((o) => o !== id),
    })),
    control,
    supplies: parents,
    ports: portsOf,
    changeovers: changeovers.map((c) => [c.normal, c.standby]),
  };
  const plan = planColumns(input);

  // A bar's caption sits off its free end; a bar tied on both sides has none.
  const captionSide = (id: string): "left" | "right" | "above" => {
    const sides = [...plan.bridges.values()].flatMap(([a, b]) => (a === id ? ["right"] : b === id ? ["left"] : []));
    return !sides.includes("left") ? "left" : !sides.includes("right") ? "right" : "above";
  };
  const hasLowerLead = new Set([
    ...links.map((l) => l.hi).filter((id) => !lateral.has(id)),
    ...ranking.feedback.flatMap((e) => [e.from]),
  ]);
  const shape = (id: string) => {
    const device = model.get(id)!;
    const g = footprintFor(device.nodeType, device.nodeType === "unknown" ? device.rawType : device.deviceNumber, ast.standard);
    if (upright.has(id)) return { halfWidth: 16, topY: -18, bottomY: 18 };
    if (lateral.has(id) && typeOf(id) !== "bus_tie") return { halfWidth: 18, topY: -14, bottomY: 6 };
    return g;
  };
  const cableText = (e: SLDConnection, width: number) =>
    [e.cable, e.cableCsa, e.cableInsulation, e.cableLengthM ? `${e.cableLengthM} m` : undefined, e.label]
      .filter((s): s is string => !!s)
      .flatMap((s) => wrapTextToWidth(s, 9, Math.min(130, width)));

  const place = ({ caption: captionWidth, gap }: (typeof DENSITIES)[number]) => {
    const text = new Map(ast.nodes.map((n) => {
      const t = equipmentText(n, lateral.has(n.id) ? Math.min(110, captionWidth) : captionWidth);
      const title = n.nodeType === "hub" ? [] : t.title;
      const lines = n.nodeType === "bus"
        ? [...t.title, ...t.details].map((s) => ({ s, bold: true }))
        : [...title.map((s) => ({ s, bold: true })), ...t.details.map((s) => ({ s, bold: false }))];
      const width = Math.max(0, ...lines.map((l) =>
        estimateTextWidth(l.s, l.bold ? 11 : 9, { fontWeight: l.bold ? 700 : 400 })));
      const height = lines.reduce((h, l) => h + (l.bold ? TITLE_LINE : DETAIL_LINE), 0);
      return [n.id, { lines, width, height }] as const;
    }));
    const cables = new Map(ast.connections.map((e) => [e, cableText(e, captionWidth)]));
    // A cable note hangs beside the vertical part of its conductor.
    const noteWidth = new Map<string, number>();
    for (const l of links) {
      const lines = cables.get(l.edge)!;
      if (!lines.length) continue;
      const host = isBus(l.hi) ? l.lo : l.hi;
      noteWidth.set(host, Math.max(noteWidth.get(host) ?? 0, ...lines.map((s) => estimateTextWidth(s, 9) + 12)));
    }
    const side = (id: string) => hasLowerLead.has(id) && !isBus(id) && !lateral.has(id) && !relays.has(id);
    const extent = (id: string): Extent => {
      const g = shape(id), t = text.get(id)!;
      if (isBus(id)) {
        const where = captionSide(id);
        return {
          left: BAR_OVERHANG + (where === "left" ? t.width + 12 : 0),
          right: BAR_OVERHANG + (where === "right" ? t.width + 12 : 0),
        };
      }
      if (lateral.has(id)) {
        const notes = power.filter((e) => e.from === id || e.to === id).flatMap((e) => cables.get(e)!);
        const half = Math.max(TIE_GAP + 12, t.width / 2 + 9, ...notes.map((s) => estimateTextWidth(s, 9) / 2 + 8));
        return { left: half, right: half };
      }
      const right = side(id) ? g.halfWidth + 14 + t.width : Math.max(g.halfWidth, t.width / 2);
      return {
        left: side(id) ? g.halfWidth : Math.max(g.halfWidth, t.width / 2),
        right: Math.max(right, noteWidth.get(id) ?? 0),
      };
    };
    const xs = placeColumns(plan, input, extent, gap).map(Math.round);

    const nodes: SLDLayoutNode[] = ast.nodes.map((node) => {
      const id = node.id, turned = upright.has(id) ? 90 : lateral.has(id) && node.nodeType !== "bus_tie" ? -90 : undefined;
      return {
        node, nodeType: node.nodeType, x: xs[plan.columnOf.get(id)!]!, y: 0, topY: 0, bottomY: 0,
        level: levels.get(id)!, halfWidth: shape(id).halfWidth, labels: [],
        ...(side(id) ? { labelSide: "right" as const } : {}),
        ...(turned !== undefined ? { rotation: turned } : {}),
      };
    });
    const byId = new Map(nodes.map((n) => [n.node.id, n]));
    const rows = Math.max(...levels.values()) + 1;
    // A tie between bars that are not neighbours arches over the row.
    const raised = new Set(input.laterals
      .filter((l) => !plan.bridges.has(l.id) && l.ends.length > 1 && l.ends.every(isBus)).map((l) => l.id));
    const straight = (hi: string, lo: string) =>
      isBus(hi) || isBus(lo) || plan.columnOf.get(hi) === plan.columnOf.get(lo);
    let y = 0;
    for (let r = 0; r < rows; r++) {
      const row = nodes.filter((n) => n.level === r);
      y += Math.max(...row.map((n) => {
        const id = n.node.id;
        if (raised.has(id)) return 60;
        if (isBus(id)) return captionSide(id) === "above" ? text.get(id)!.height + 22 : 10;
        return -shape(id).topY;
      }));
      for (const n of row) {
        const g = shape(n.node.id);
        n.y = raised.has(n.node.id) ? y - 40 : y;
        n.topY = n.y + g.topY;
        n.bottomY = n.y + g.bottomY;
      }
      const below = Math.max(...row.map((n) => {
        const id = n.node.id, t = text.get(id)!;
        if (isBus(id)) return captionSide(id) === "above" ? 6 : Math.max(6, t.height / 2);
        return n.labelSide ? Math.max(shape(id).bottomY, t.height - 10) : shape(id).bottomY + 6 + t.height;
      }));
      const crossing = links.filter((l) => levels.get(l.hi)! <= r && levels.get(l.lo)! > r);
      const bends = crossing.filter((l) => !straight(l.hi, l.lo)).length;
      const notes = crossing.filter((l) =>
        isBus(l.hi) ? levels.get(l.hi) === r : isBus(l.lo) || !straight(l.hi, l.lo) || levels.get(l.hi) === r);
      const noteRoom = Math.max(0, ...notes.map((l) => {
        const lines = cables.get(l.edge)!.length;
        return lines ? lines * DETAIL_LINE + 18 + (straight(l.hi, l.lo) ? 0 : 26) : 0;
      }));
      y += below + Math.max(38, noteRoom, bends ? 34 + Math.min(6, bends) * 6 : 0);
    }
    for (const n of nodes) {
      if (n.nodeType !== "bus") continue;
      const tapped = plan.taps.get(n.node.id)!.map((c) => xs[c]!);
      n.busLeft = Math.min(n.x, ...tapped) - BAR_OVERHANG;
      n.busRight = Math.max(n.x, ...tapped) + BAR_OVERHANG;
    }
    for (const [tie, [a, b]] of plan.bridges) {
      byId.get(a)!.busRight = byId.get(tie)!.x - TIE_GAP;
      byId.get(b)!.busLeft = byId.get(tie)!.x + TIE_GAP;
    }
    for (const n of nodes) {
      const { lines, width, height } = text.get(n.node.id)!;
      const where = n.nodeType === "bus" ? captionSide(n.node.id) : undefined;
      let baseline = where === "above" ? n.y - height
        : where ? n.y + 4 - ((lines.length - 1) * TITLE_LINE) / 2
        : n.labelSide ? n.y - 3 : n.bottomY + 16;
      let x = n.x;
      if (where === "left") x = n.busLeft! - width - 12;
      else if (where === "right") x = n.busRight! + 12;
      else if (where === "above") {
        // Take the first stretch of bar that no incoming conductor crosses.
        const stops = [n.busLeft!, ...links.filter((l) => l.lo === n.node.id).map((l) => byId.get(l.hi)!.x).sort((a, b) => a - b), n.busRight!];
        const free = stops.findIndex((s, i) => i > 0 && s - stops[i - 1]! > width + 20);
        x = stops[Math.max(0, free - 1)]! + 10;
      } else if (n.labelSide) x = n.x + n.halfWidth + 14;
      n.labels = lines.map((l) => {
        const w = estimateTextWidth(l.s, l.bold ? 11 : 9, { fontWeight: l.bold ? 700 : 400 });
        const label = annotation(l.s, where || n.labelSide ? x : n.x - w / 2, baseline, l.bold);
        baseline += l.bold ? TITLE_LINE : DETAIL_LINE;
        return label;
      });
    }
    const boxes = nodes.flatMap((n) => [bodyBox(n), ...n.labels.map(labelBox)]);
    return {
      nodes, byId, cables,
      width: Math.max(...boxes.map((b) => b.right)) - Math.min(...boxes.map((b) => b.left)),
      height: Math.max(...boxes.map((b) => b.bottom)) - Math.min(...boxes.map((b) => b.top)),
    };
  };
  let placed = place(DENSITIES[0]!);
  for (const density of DENSITIES.slice(1)) {
    if (placed.width <= Math.min(WIDEST_SHEET, placed.height * WIDEST_RATIO)) break;
    placed = place(density);
  }
  const { nodes, byId, cables } = placed;

  const linkOf = new Map(links.map((l) => [l.edge, l]));
  // ── Terminals ────────────────────────────────────────────────
  const barX = (bus: SLDLayoutNode, x: number) => Math.max(bus.busLeft!, Math.min(bus.busRight!, x));
  const ports = new Map<SLDConnection, number>();
  for (const n of nodes) {
    const inputs = power.filter((e) => e.to === n.node.id && e.from !== e.to);
    const xs = portsOf(n.node.id);
    if (xs.length < 2) continue;
    const approach = (e: SLDConnection) => (isBus(e.from) ? barX(byId.get(e.from)!, n.x) : byId.get(e.from)!.x);
    const sorted = [...inputs].sort((a, b) => approach(a) - approach(b));
    const change = changeovers.find((c) => c.ats === n.node.id);
    // Lone supplies take the normal contact.
    sorted.forEach((e, i) => ports.set(e, xs[Math.min(i, xs.length - 1)]!));
    if (change && sorted.findIndex((e) => e.from === change.standby) < sorted.findIndex((e) => e.from === change.normal))
      n.mirrored = true;
  }
  interface Terminal extends RoutePoint {
    dx: number;
    dy: number;
  }
  const terminal = (e: SLDConnection, id: string): Terminal => {
    const n = byId.get(id)!, output = e.from === id, other = byId.get(output ? e.to : e.from)!;
    if (lateral.has(id)) {
      const ends = power.filter((o) => o.from === id || o.to === id)
        .map((o) => ({ o, x: byId.get(o.from === id ? o.to : o.from)!.x })).sort((a, b) => a.x - b.x);
      const right = ends.length > 1 ? ends.findIndex((k) => k.o === e) >= ends.length / 2 : other.x > n.x;
      return { x: n.x + (right ? 1 : -1) * n.halfWidth, y: n.y, dx: right ? 1 : -1, dy: 0 };
    }
    if (isBus(id)) {
      if (lateral.has(other.node.id)) {
        const right = other.x > n.x;
        if (other.y === n.y) return { x: right ? n.busRight! : n.busLeft!, y: n.y, dx: right ? 1 : -1, dy: 0 };
        return { x: barX(n, other.x + (right ? -1 : 1) * (other.halfWidth + 20)), y: n.y, dx: 0, dy: -1 };
      }
      const x = other.nodeType === "bus" ? (n.busRight! - n.busLeft! < other.busRight! - other.busLeft! ? n.x : barX(n, other.x))
        : linkOf.has(e) && !output && plan.splits.has(e.from) ? n.x
        : other.x + (output ? (ports.get(e) ?? 0) : 0);
      return { x: barX(n, x), y: n.y, dx: 0, dy: other.y < n.y ? -1 : 1 };
    }
    const top = output === inverted.has(id);
    return { x: n.x + (output ? 0 : (ports.get(e) ?? 0)), y: top ? n.topY : n.bottomY, dx: 0, dy: top ? -1 : 1 };
  };

  // ── Conductors ───────────────────────────────────────────────
  // Wire identity belongs to terminals, not to device bodies. Inputs to an
  // ordinary junction may merge; the two ATS inputs must remain independent.
  const nets = ast.connections.map((_, i) => i);
  const root = (i: number): number => (nets[i] === i ? i : (nets[i] = root(nets[i]!)));
  ast.connections.forEach((a, i) =>
    ast.connections.forEach((b, j) => {
      if (
        a.from === b.from ||
        (a.to === b.to && !["ats", "load"].includes(typeOf(a.to))) ||
        (a.to === b.from && isBus(a.to)) ||
        (a.from === b.to && isBus(a.from))
      )
        nets[root(j)] = root(i);
    }),
  );
  const bodies = nodes.map((n) => ({ id: n.node.id, box: bodyBox(n) }));
  const obstacles: RouteBox[] = [...bodies.map((b) => b.box), ...nodes.flatMap((n) => n.labels.map(labelBox))];
  const routes: RoutedNet[] = [];
  const jobs = ast.connections.map((e, index) => {
    const byControl = isControl(e), from = byId.get(e.from)!, to = byId.get(e.to)!;
    const start: Terminal = byControl ? { x: from.x + from.halfWidth, y: from.y, dx: 1, dy: 0 } : terminal(e, e.from);
    const end: Terminal = byControl ? { x: to.x - to.halfWidth, y: to.y, dx: -1, dy: 0 } : terminal(e, e.to);
    const facing = (start.x === end.x && start.dx === 0 && end.dx === 0 && Math.sign(end.y - start.y) === start.dy && end.dy === -start.dy) ||
      (start.y === end.y && start.dy === 0 && end.dy === 0 && Math.sign(end.x - start.x) === start.dx && end.dx === -start.dx);
    const clear = facing && !obstacles.some((o) => intersectsBox(start, end, o) &&
      !bodies.some((b) => b.box === o && (b.id === e.from || b.id === e.to)));
    const stage = clear ? 0 : linkOf.has(e) ? 1 : 2;
    return { e, index, start, end, stage, byControl, reach: Math.abs(start.x - end.x) + Math.abs(start.y - end.y) };
  });
  const placedEdges: PlacedEdge[] = [];
  const annotate = (job: (typeof jobs)[number], points: RoutePoint[]) => {
    const lines = cables.get(job.e)!;
    const middle = points[Math.floor(points.length / 2)]!;
    let labels: SLDAnnotation[] = [], mid = middle;
    if (lines.length) {
      const wires = routes.flatMap((r) => r.points.slice(1).map((b, i) => ({ a: r.points[i]!, b })));
      const free = (ls: SLDAnnotation[]) => ls.every((l) => {
        const box = labelBox(l);
        const tight = { left: l.x - 2, right: l.x + l.width + 2, top: l.y - l.fontSize, bottom: l.y + 3 };
        return !obstacles.some((o) => overlaps(box, o)) && !wires.some((w) => intersectsBox(w.a, w.b, tight));
      });
      const at = (x: number, y: number, side: number): SLDAnnotation[] => lines.map((s, i) => ({
        ...annotation(s, side > 0 ? x + 7 : x - estimateTextWidth(s, 9) - 7, y + (i - (lines.length - 1) / 2) * DETAIL_LINE + 3),
        ...(side > 0 ? {} : { anchor: "end" as const }),
      }));
      const uprights = points.slice(1).map((b, i) => ({ a: points[i]!, b })).filter((s) => s.a.x === s.b.x)
        .sort((p, q) => Math.abs(q.b.y - q.a.y) - Math.abs(p.b.y - p.a.y));
      const beside = [job.e.from, job.e.to].find((id) => lateral.has(id));
      if (beside) {
        // Over the sideways device, whose own caption hangs below it.
        const n = byId.get(beside)!;
        const over = lines.map((s, i) =>
          annotation(s, n.x - estimateTextWidth(s, 9) / 2, n.y - 22 - (lines.length - 1 - i) * DETAIL_LINE));
        if (free(over)) labels = over;
      }
      search: for (const s of labels.length ? [] : uprights)
        for (const fraction of [0.5, 0.35, 0.65, 0.2, 0.8])
          for (const side of [1, -1]) {
            const y = s.a.y + (s.b.y - s.a.y) * fraction, trial = at(s.a.x, y, side);
            if (!free(trial)) continue;
            labels = trial;
            mid = { x: s.a.x, y };
            break search;
          }
      if (!labels.length) labels = at(mid.x, mid.y, 1);
      obstacles.push(...labels.map(labelBox));
    }
    placedEdges[job.index] = {
      ...job.e, points, midX: mid.x, midY: mid.y, control: job.byControl, net: String(root(job.index)), labels,
    };
  };
  // Straight conductors go first, so their notes are known before any detour.
  const direct = jobs.filter((j) => j.stage === 0)
    .map((job) => ({ job, points: [job.start, job.end].map(({ x, y }) => ({ x, y })) }));
  for (const { job, points } of direct) routes.push({ net: String(root(job.index)), points });
  for (const { job, points } of direct) annotate(job, points);
  // Bends of different nets in the same gap each get a track of their own.
  const turns = new Map<string, { net: string; from: number; to: number; track: number }[]>();
  const turn = (gap: string, net: string, x1: number, x2: number): number => {
    const used = turns.get(gap) ?? [];
    const from = Math.min(x1, x2) - TRACK, to = Math.max(x1, x2) + TRACK;
    let track = used.find((u) => u.net === net)?.track ?? 0;
    while (used.some((u) => u.net !== net && u.track === track && u.from < to && u.to > from)) track++;
    turns.set(gap, [...used, { net, from, to, track }]);
    return track;
  };
  // Supplies to separate terminals nest: the furthest one runs lowest.
  const nested = (j: (typeof jobs)[number]) => Number(j.stage === 1 && portsOf(j.e.to).length > 1);
  for (const job of jobs.filter((j) => j.stage > 0).sort((a, b) =>
    a.stage - b.stage || nested(a) - nested(b) || (nested(a) ? b.reach - a.reach : a.reach - b.reach))) {
    const { e, start, end } = job, net = String(root(job.index));
    const lead = (t: Terminal, length: number) => ({ x: t.x + t.dx * length, y: t.y + t.dy * length });
    let a = lead(start, LEAD), b = lead(end, LEAD);
    const link = linkOf.get(e);
    if (link && start.dy === 1 && end.dy === -1 && end.y - start.y > 2 * LEAD) {
      // Drop in the reserved column first, so a merge turns just above the
      // load and a branch turns just below its supply.
      const merges = !isBus(link.hi) && (isBus(link.lo) || links.filter((l) => l.lo === link.lo).length > 1);
      const track = turn(merges ? `above ${end.y}` : `below ${start.y}`, net, start.x, end.x);
      // Turn clear of whatever the row carries between the two columns.
      const mates = links.filter((l) => (merges ? l.lo === link.lo : l.hi === link.hi))
        .map((l) => byId.get(merges ? l.hi : l.lo)!.x);
      const spanLeft = Math.min(start.x, end.x, ...mates), spanRight = Math.max(start.x, end.x, ...mates);
      const row = byId.get(merges ? link.lo : link.hi)!.level;
      const passed = nodes.filter((n) => n.level === row && n.nodeType !== "bus").flatMap((n) => [bodyBox(n), ...n.labels.map(labelBox)])
        .filter((o) => o.left < spanRight && o.right > spanLeft);
      const bend = merges
        ? Math.max(start.y + LEAD, Math.min(end.y - LEAD, ...passed.map((o) => o.top - 6)) - track * TRACK)
        : Math.min(end.y - LEAD, Math.max(start.y + LEAD, ...passed.map((o) => o.bottom + 4)) + track * TRACK);
      a = { x: start.x, y: bend };
      b = { x: end.x, y: bend };
    }
    const keepOut = obstacles.map((o, i) => (i < bodies.length ? grow(o, CLEARANCE) : o));
    const holds = (o: RouteBox) => [a, b].some((p) => p.x > o.left && p.x < o.right && p.y > o.top && p.y < o.bottom);
    const points = compactRoute([
      { x: start.x, y: start.y },
      ...orthogonalRoute(a, b, keepOut.filter((o) => !holds(o)), routes, net, Infinity, budget),
      { x: end.x, y: end.y },
    ]);
    routes.push({ net, points });
    annotate(job, points);
  }
  const degraded = placedEdges.some((e) => e.points.slice(1).some((b, i) =>
    bodies.some((o) => o.id !== e.from && o.id !== e.to && intersectsBox(e.points[i]!, b, grow(o.box, 1)))));

  const boxes = [...obstacles, ...routes.flatMap((r) => r.points.map((p) => ({ left: p.x, right: p.x, top: p.y, bottom: p.y })))];
  const left = Math.min(...boxes.map((b) => b.left)), top = Math.min(...boxes.map((b) => b.top));
  const drawing: Drawing = {
    nodes, edges: placedEdges, degraded,
    width: Math.max(...boxes.map((b) => b.right)) - left,
    height: Math.max(...boxes.map((b) => b.bottom)) - top,
  };
  translate(drawing, -left, -top);
  return drawing;
}

function bodyBox(n: SLDLayoutNode): RouteBox {
  return n.nodeType === "bus"
    ? { left: n.busLeft!, right: n.busRight!, top: n.y - 3, bottom: n.y + 3 }
    : { left: n.x - n.halfWidth, right: n.x + n.halfWidth, top: n.topY, bottom: n.bottomY };
}
