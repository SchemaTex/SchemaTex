import { checkRenderBudget } from "../../core/budget";
import { MODULE_HEADER, type LogicLayoutModule, type LogicLayoutNode, type LogicLayoutWire } from "./layout";
import {
  compactRoute,
  intersectsBox,
  orthogonalRouteDetailed,
  routeBudget,
  type RouteBox,
  type RouteDegradation,
  type RoutedNet,
  type RoutePoint,
} from "../../core/layout/orthogonal-router";

const MAX_ATTEMPTS = 6;
/** Router steps for one drawing, all attempts included. */
const SEARCH_STEPS = 900_000;

/** The part of an existing trunk that leads to its point nearest `end`. */
function nearestTap(trunks: RoutePoint[][], end: RoutePoint, boxes: RouteBox[]): RoutePoint[] | undefined {
  const between = (v: number, a: number, b: number) => Math.max(Math.min(a, b), Math.min(Math.max(a, b), v));
  let best: RoutePoint[] | undefined;
  let bestDistance = Infinity;
  for (const points of trunks) for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!, b = points[i]!;
    const tap = { x: between(end.x, a.x, b.x), y: between(end.y, a.y, b.y) };
    const distance = Math.abs(tap.x - end.x) + Math.abs(tap.y - end.y);
    if (distance >= bestDistance) continue;
    if (boxes.some(box => tap.x > box.left && tap.x < box.right && tap.y > box.top && tap.y < box.bottom)) continue;
    bestDistance = distance;
    best = [...points.slice(0, i), tap];
  }
  return best;
}

/** Whether a level run meets no obstacle and rides on no other signal's wire. */
function isClearRun(a: RoutePoint, b: RoutePoint, boxes: RouteBox[], others: RoutedNet[]): boolean {
  if (a.y !== b.y || boxes.some(box => intersectsBox(a, b, box))) return false;
  const left = Math.min(a.x, b.x), right = Math.max(a.x, b.x);
  return !others.some(({ points }) => points.slice(1).some((d, i) => {
    const c = points[i]!;
    // A level neighbour must be 8px away; a crossing wire must not end here.
    return c.y === d.y
      ? Math.abs(c.y - a.y) < 8 && Math.max(c.x, d.x) > left && Math.min(c.x, d.x) < right
      : c.x > left && c.x < right && (Math.abs(c.y - a.y) < 1 || Math.abs(d.y - a.y) < 1);
  }));
}

/** Merge collinear runs, including ones a branch retraces. */
function tidy(points: RoutePoint[]): RoutePoint[] {
  let result = compactRoute(points);
  for (let length = Infinity; result.length < length;) {
    length = result.length;
    result = compactRoute(result);
  }
  return result;
}

/**
 * Route a signal's destinations together and reuse its existing fan-out trunk.
 *
 * Wires are drawn one after another, so an early one can seal off a later pin.
 * When that happens the sealed signal goes first and the drawing is redone.
 */
export function routeLogicWires(
  nodes: LogicLayoutNode[],
  wires: LogicLayoutWire[],
  modules: LogicLayoutModule[],
  /** Per signal, where its reserved straight run through skipped columns begins. */
  corridors: ReadonlyMap<string, RoutePoint>,
): RouteDegradation | undefined {
  const gateBoxes = nodes.flatMap(n => n.geometry ? [{
    left: n.x - 6, right: n.x + n.geometry.width + 6,
    top: n.y - 6, bottom: n.y + n.geometry.height + 24,
  }] : []);
  const titleBands = modules.map(m => ({
    left: m.x - 4, right: m.x + m.width + 4, top: m.y - 6, bottom: m.y + MODULE_HEADER,
  }));
  // Nothing but its own wire approaches a port, so no wire crosses the labels.
  const far = 1000 + Math.max(0, ...nodes.map(n => Math.abs(n.y) + (n.geometry?.height ?? 0)));
  const portWalls = [
    ...wires.filter(w => nodes.some(n => n.id === w.fromNode && n.kind === "input")).slice(0, 1)
      .map(w => ({ left: w.fromX - far, right: w.fromX + 9, top: -far, bottom: far })),
    ...nodes.filter(n => n.kind === "output").slice(0, 1)
      .map(n => ({ left: n.x - 9, right: n.x + far, top: -far, bottom: far })),
  ];
  const entries = wires.map((wire) => {
    const target = nodes.find((n) => n.id === wire.toNode);
    if (!target) throw new Error(`Missing logic wire target "${wire.toNode}"`);
    const bottom =
      target.geometry && wire.toY >= target.y + target.geometry.height;
    return {
      wire,
      x: bottom ? wire.toX : target.x - 18,
      y: bottom ? wire.toY + 32 : wire.toY,
    };
  });
  // Keep other signals off the point where each driver's wire may first turn;
  // parallel wires stay 8px apart, so anything closer would trap it.
  const exits = [...new Map(wires.map((w) => [w.fromNode, w])).values()].map((w) => ({
    net: w.fromNode,
    box: { left: w.fromX + 9, right: w.fromX + 27, top: w.fromY - 9, bottom: w.fromY + 9 },
  }));
  const ordered = [...entries].sort(
    ({ wire: a }, { wire: b }) =>
      a.fromX - b.fromX || a.fromY - b.fromY || a.toX - b.toX || a.toY - b.toY,
  );
  const budget = routeBudget(SEARCH_STEPS);
  const attempt = (first: string[]) => {
    const priority = (e: (typeof entries)[number]) => (first.indexOf(e.wire.fromNode) + 1) || Infinity;
    const routed: RoutedNet[] = [];
    const paths = new Map<LogicLayoutWire, string>();
    const blocked = new Set<string>();
    let failures = 0;
    let degradation: RouteDegradation | undefined;
    const sequence = [...ordered].sort((a, b) => {
      const p = priority(a), q = priority(b);
      return p === q ? 0 : p - q;
    });
    for (const end of sequence) {
      const { wire } = end;
      const boxes = [
        ...gateBoxes,
        ...titleBands,
        ...portWalls,
        ...entries
          .filter((e) => e.wire.fromNode !== wire.fromNode)
          .map((e) => ({
            left: e.x - 4,
            right: e.x + 4,
            top: e.y - 4,
            bottom: e.y + 4,
          })),
        ...exits.filter((e) => e.net !== wire.fromNode).map((e) => e.box),
      ];
      const mine = routed.filter((r) => r.net === wire.fromNode).map((r) => r.points);
      const others = routed.filter((r) => r.net !== wire.fromNode);
      const find = (from: RoutePoint, to: RoutePoint) => isClearRun(from, to, boxes, others)
        ? { points: [from, to] }
        : orthogonalRouteDetailed(from, to, boxes, routed, wire.fromNode, Infinity, budget);
      const stub = [{ x: wire.fromX, y: wire.fromY }, { x: wire.fromX + 18, y: wire.fromY }];
      const target = { x: end.x, y: end.y };
      const corridor = corridors.get(wire.fromNode);
      // The first far destination opens the corridor; later ones, like all
      // further destinations, branch off the wire already drawn.
      const entry = corridor && target.x > corridor.x && !mine.some((p) => p.some((q) => q.x >= corridor.x))
        ? corridor : undefined;
      let lead = nearestTap(mine, entry ?? target, boxes) ?? stub;
      if (entry) {
        const hop = find(lead[lead.length - 1]!, entry);
        if (!hop.degradation) lead = [...lead, ...hop.points];
      }
      let route = find(lead[lead.length - 1]!, target);
      if (route.degradation === "blocked" && lead !== stub) {
        lead = stub;
        route = find(stub[1]!, target);
      }
      if (route.degradation) {
        failures++;
        blocked.add(wire.fromNode);
        degradation ??= route.degradation;
      }
      const points = tidy([
        ...lead,
        ...route.points,
        { x: wire.toX, y: wire.toY },
      ]);
      paths.set(wire, points
        .map((p, i) => `${i ? "L" : "M"} ${p.x},${p.y}`)
        .join(" "));
      routed.push({ net: wire.fromNode, points });
    }
    return { paths, blocked, failures, degradation };
  };

  let first: string[] = [];
  let best = attempt(first);
  let latest = best;
  for (let tries = 1; tries < MAX_ATTEMPTS && latest.degradation === "blocked" && checkRenderBudget("logic routing"); tries++) {
    first = [...latest.blocked, ...first.filter((net) => !latest.blocked.has(net))];
    latest = attempt(first);
    if (latest.failures < best.failures) best = latest;
  }
  for (const [wire, path] of best.paths) wire.path = path;
  return best.degradation;
}
