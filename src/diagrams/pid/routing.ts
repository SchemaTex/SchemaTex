import { orthogonalRouteDetailed, routeBudget, type RoutedNet } from "../../core/layout/orthogonal-router";
import { boxesOverlap, OUTWARD, padBox, runLength, segmentBox, segmentsOf, type PortRef } from "./geometry";
import type { PidBox, PidPoint } from "./types";

/**
 * The core router keeps foreign wires 8 units apart and prices a bend at 28.
 * Pipes are drawn up to 2.6 px wide, so route on a reduced grid and scale the
 * result back up: parallel runs then sit 12 px apart.
 */
const SCALE = 1.5;
const BEND_COST = 42;
const CROSSING_COST = 60;
/** Leaving a device right beside the contact of another route. */
const CROWDING_COST = 60;
/** A bus drop leaves the bus squarely, and clear of the shared device. */
const TEE_ESCAPE = 8;
const TEE_CLEARANCE = 30;
/** Running just beside a pipe of the same net instead of joining it. */
const DOUBLING_COST = 90;
/** Discount per px for joining a run of the same net instead of doubling it. */
const SHARED_DISCOUNT = 0.65;
const SEPARATION = 8 * SCALE - 0.01;
/** How many contact combinations are routed before the cheapest is kept. */
const TRIALS = 4;

/** A place a route may start or end, plus how far out it must go before turning. */
export interface Contact extends PortRef {
  escape: number;
  /** Cost of preferring another contact, e.g. one off the centre of a bubble. */
  bias?: number;
}

export interface Obstacle {
  /** Painted extent; no route may ever enter it. */
  body: PidBox;
  /** Preferred clearance around it. */
  pad: number;
}

interface RouteRequest {
  /** Routes of one net may share a run; different nets never overlap. */
  net: string;
  from: Contact[];
  to: Contact[];
  /** The end at which all routes of the net share one device. */
  bus?: "from" | "to";
}

interface Attempt {
  points: PidPoint[];
  cost: number;
  a: Contact;
  b: Contact;
}

export class Router {
  /** Finished routes on the router's grid, and the same routes in canvas px. */
  private readonly routes: RoutedNet[] = [];
  private readonly drawn: Array<{ net: string; segments: Array<[PidPoint, PidPoint]>; points: PidPoint[]; a: Contact; b: Contact }> = [];
  private readonly contacts: Array<{ contact: Contact; net: string }> = [];
  private readonly budget = routeBudget(900_000);

  constructor(private readonly obstacles: Obstacle[]) {}

  add(obstacle: Obstacle): void {
    this.obstacles.push(obstacle);
  }

  route({ net, from, to, bus }: RouteRequest): PidPoint[] {
    const attempt = (bus && this.drop(net, bus === "to" ? from : to, bus)) ?? this.search(net, from, to).attempt;
    const { points, a, b } = attempt;
    this.contacts.push({ contact: a, net }, { contact: b, net });
    this.routes.push({ net, points: points.map(shrink) });
    this.drawn.push({ net, segments: segmentsOf(points), points, a, b });
    return points;
  }

  /** Connect one more device to a bus at its nearest point; the rest follows the bus to the shared device. */
  private drop(net: string, leaf: Contact[], trunkEnd: "from" | "to"): Attempt | undefined {
    const tees: Array<{ contact: Contact; rest: PidPoint[]; trunk: Contact }> = [];
    for (const route of this.drawn) {
      if (route.net !== net) continue;
      const [points, trunk] = trunkEnd === "to" ? [route.points, route.b] : [[...route.points].reverse(), route.a];
      // Keep off the first and last stretch: they belong to the devices there.
      for (let i = 1; i < points.length - 1; i++) {
        const [p, q] = [points[i]!, points[i + 1]!];
        const axis = p.x === q.x ? "y" as const : "x" as const;
        const [lo, hi] = [Math.min(p[axis], q[axis]), Math.max(p[axis], q[axis])];
        const spots = new Set([p[axis], ...leaf.map((c) => Math.min(hi, Math.max(lo, c[axis])))]);
        for (const at of spots) {
          const tee = { ...p, [axis]: at };
          const rest = [tee, ...points.slice(i + 1)];
          if (runLength(tee, points[points.length - 1]!) < TEE_CLEARANCE) continue;
          for (const side of axis === "x" ? ["top", "bottom"] as const : ["left", "right"] as const) {
            tees.push({ contact: { ...tee, side, escape: TEE_ESCAPE, bias: length(rest) * (1 - SHARED_DISCOUNT) }, rest, trunk });
          }
        }
      }
    }
    if (!tees.length) return undefined;
    const { attempt, relaxed } = this.search(net, leaf, tees.map((tee) => tee.contact), true);
    if (relaxed) return undefined;
    const { rest, trunk } = tees.find((tee) => tee.contact === attempt.b)!;
    const points = simplify([...attempt.points, ...rest]);
    return trunkEnd === "to"
      ? { ...attempt, points, b: trunk }
      : { ...attempt, points: points.reverse(), a: trunk, b: attempt.a };
  }

  /** Cheapest route between any two of the given contacts. */
  private search(net: string, from: Contact[], to: Contact[], joining = false): { attempt: Attempt; relaxed: boolean } {
    const available = (list: Contact[]) => {
      const free = list.filter((c) =>
        this.contacts.every((used) => used.net === net || !sameContact(used.contact, c)));
      return free.length ? free : list;
    };
    const bias = (c: Contact) => (c.bias ?? 0) +
      (this.contacts.some((used) => used.net !== net && used.contact.side === c.side && runLength(used.contact, c) < 14)
        ? CROWDING_COST : 0);
    // One attempt per combination of sides; contacts on one side are near-equivalent.
    const pairs = new Map<string, { a: Contact; b: Contact; estimate: number }>();
    for (const a of available(from)) {
      for (const b of available(to)) {
        const key = `${a.side}-${b.side}`;
        const cost = estimate(a, b) + bias(a) + bias(b);
        if (cost < (pairs.get(key)?.estimate ?? Infinity)) pairs.set(key, { a, b, estimate: cost });
      }
    }
    let best: Attempt | undefined;
    let relaxed = 0;
    for (const { a, b, estimate: floor } of [...pairs.values()].sort((p, q) => p.estimate - q.estimate).slice(0, TRIALS)) {
      if (best && best.cost <= floor + BEND_COST * 2) break;
      const traced = this.trace(a, b, net, joining);
      const { points } = traced;
      const cost = (this.cost(points, a, b, net) ?? length(points) * 2) + traced.relaxed * 2000 + bias(a) + bias(b);
      if (!best || cost < best.cost) {
        best = { points, cost, a, b };
        relaxed = traced.relaxed;
      }
    }
    return { attempt: this.reattach(best!, available(from), available(to), net, bias), relaxed: relaxed > 0 };
  }

  /**
   * Two headers of one net can end up a few px apart when only one of them had
   * to clear a label. Bring all runs at one position onto the other. Edits the
   * point arrays `route` returned.
   */
  mergeRuns(net: string): void {
    const routes = this.drawn.filter((route) => route.net === net);
    for (const axis of ["x", "y"] as const) {
      const positions = new Set(routes.flatMap(({ segments }) =>
        segments.slice(1, -1).filter(([p, q]) => p[axis] === q[axis]).map(([p]) => p[axis])));
      for (const from of positions) {
        for (const to of positions) {
          if (from === to || Math.abs(from - to) >= SEPARATION) continue;
          const moved = routes.flatMap((route) => {
            // The first and last segments are fixed to their contacts.
            const onRun = (i: number) => i >= 1 && i <= route.points.length - 3 &&
              route.points[i]![axis] === from && route.points[i + 1]![axis] === from;
            const points = route.points.map((p, i) => (onRun(i - 1) || onRun(i) ? { ...p, [axis]: to } : p));
            return points.some((p, i) => p !== route.points[i]) ? [{ route, points: simplify(points) }] : [];
          });
          if (!moved.length || moved.some(({ route, points }) => this.cost(points, route.a, route.b, net) === undefined)) continue;
          for (const { route, points } of moved) {
            this.routes[this.drawn.indexOf(route)] = { net, points: points.map(shrink) };
            route.points.splice(0, route.points.length, ...points);
            route.segments = segmentsOf(points);
          }
          positions.delete(from);
          break;
        }
      }
    }
  }

  /** Give up niceties in order — label clearance and separation — but never the symbol bodies. */
  private trace(a: Contact, b: Contact, net: string, joining: boolean): { points: PidPoint[]; relaxed: number } {
    const start = shrink(escapePoint(a));
    const end = shrink(escapePoint(b));
    const padded = this.obstacles.map(({ body, pad }) => shrinkBox(padBox(body, pad)));
    const bare = this.obstacles.map(({ body }) => shrinkBox(padBox(body, 2)));
    // Without its own net to reuse, a short drop onto that net searches far less.
    const routes = joining ? this.routes.filter((route) => route.net !== net) : this.routes;
    const attempts: Array<[PidBox[], number]> = [[padded, Infinity], [padded, 4], [bare, 4]];
    let points: PidPoint[] = [];
    let relaxed = 0;
    for (const [boxes, overlapPenalty] of attempts) {
      const result = orthogonalRouteDetailed(start, end, boxes, routes, net, overlapPenalty, this.budget);
      points = result.points;
      if (!result.degradation) break;
      relaxed++;
    }
    return { points: this.straighten(simplify([a, ...points.map(grow), b]), a, b, net), relaxed };
  }

  /**
   * The core router does not know which way a nozzle faces, so it may turn
   * right at the escape point and jog again before the target. Replace such
   * stretches with a single corner, and pull runs onto a neighbouring pipe of
   * the same net, wherever that is cheaper and still clear.
   */
  private straighten(route: PidPoint[], a: Contact, b: Contact, net: string): PidPoint[] {
    let points = route;
    let cost = this.cost(points, a, b, net);
    if (cost === undefined) return points;
    const own = this.drawn.filter((route) => route.net === net).flatMap((route) => route.segments);
    for (let improved = true; improved;) {
      improved = false;
      for (const candidate of joining(points, own)) {
        const next = this.cost(candidate, a, b, net);
        if (next === undefined || next >= cost! - 0.5) continue;
        points = candidate;
        cost = next;
        improved = true;
        break;
      }
      for (let i = 0; i < points.length - 2 && !improved; i++) {
        for (let j = Math.min(points.length - 1, i + 5); j >= i + 2 && !improved; j--) {
          const [p, q] = [points[i]!, points[j]!];
          for (const corner of [{ x: p.x, y: q.y }, { x: q.x, y: p.y }]) {
            const candidate = simplify([...points.slice(0, i + 1), corner, ...points.slice(j)]);
            const next = this.cost(candidate, a, b, net);
            if (next === undefined || next >= cost! - 0.5) continue;
            points = candidate;
            cost = next;
            improved = true;
            break;
          }
        }
      }
    }
    return points;
  }

  /** Swap either end to a contact that reaches a later point of the route more directly. */
  private reattach(route: Attempt, from: Contact[], to: Contact[], net: string, bias: (c: Contact) => number): Attempt {
    let best = route;
    for (const end of ["a", "b"] as const) {
      const base = end === "a" ? best.points : [...best.points].reverse();
      for (const contact of end === "a" ? from : to) {
        for (let i = 1; i < Math.min(base.length, 6); i++) {
          const [p, tail] = [base[i]!, base.slice(i)];
          for (const corner of [{ x: p.x, y: contact.y }, { x: contact.x, y: p.y }]) {
            const candidate = simplify([contact, corner, ...tail]);
            const points = end === "a" ? candidate : candidate.reverse();
            const ends = { a: best.a, b: best.b, [end]: contact };
            const cost = this.cost(points, ends.a, ends.b, net);
            if (cost === undefined) continue;
            const total = cost + bias(ends.a) + bias(ends.b);
            if (total < best.cost - 0.5) best = { points, cost: total, ...ends };
          }
        }
      }
    }
    return best;
  }

  /** Drawing cost of a route, or undefined when it breaks a clearance rule. */
  private cost(points: PidPoint[], a: Contact, b: Contact, net: string): number | undefined {
    if (points.length < 2 || !leaves(a, points[1]!) || !leaves(b, points[points.length - 2]!)) return undefined;
    // Stubs legitimately cross their own symbol's clearance.
    const free = [escapePoint(a), ...points.slice(1, -1), escapePoint(b)];
    let cost = BEND_COST * (points.length - 2);
    for (const [p, q] of segmentsOf(free)) {
      if (p.x === q.x && p.y === q.y) continue;
      const box = segmentBox(p, q);
      for (const { body, pad } of this.obstacles) if (boxesOverlap(box, padBox(body, pad - 0.01))) return undefined;
      const vertical = p.x === q.x;
      cost += runLength(p, q);
      let shared = 0;
      for (const { net: other, segments } of this.drawn) {
        for (const [c, d] of segments) {
          const [gap, overlap] = vertical
            ? [Math.abs(c.x - p.x), Math.min(box.bottom, Math.max(c.y, d.y)) - Math.max(box.top, Math.min(c.y, d.y))]
            : [Math.abs(c.y - p.y), Math.min(box.right, Math.max(c.x, d.x)) - Math.max(box.left, Math.min(c.x, d.x))];
          if ((c.x === d.x) === vertical) {
            if (other === net) {
              if (gap === 0) shared = Math.max(shared, overlap);
              else if (gap < SEPARATION && overlap > -SEPARATION) cost += DOUBLING_COST;
            } else if (gap < SEPARATION && overlap > 0) return undefined;
          } else if (other !== net && boxesTouch(box, segmentBox(c, d))) cost += CROSSING_COST;
        }
      }
      cost -= Math.max(0, shared) * SHARED_DISCOUNT;
    }
    return cost;
  }
}

/** The route with one inner run moved onto a close parallel run in `own`. */
function* joining(points: PidPoint[], own: Array<[PidPoint, PidPoint]>): Generator<PidPoint[]> {
  for (let i = 1; i < points.length - 2; i++) {
    const [p, q] = [points[i]!, points[i + 1]!];
    const axis = p.x === q.x ? "x" as const : "y" as const;
    for (const [c, d] of own) {
      const gap = Math.abs(c[axis] - p[axis]);
      if (c[axis] !== d[axis] || gap === 0 || gap >= SEPARATION * 2) continue;
      const moved = { [axis]: c[axis] };
      yield simplify([...points.slice(0, i), { ...p, ...moved }, { ...q, ...moved }, ...points.slice(i + 2)]);
    }
  }
}

/** True when the first step away from a contact follows the direction it faces. */
function leaves(c: Contact, next: PidPoint): boolean {
  const out = OUTWARD[c.side];
  return (next.x - c.x) * out.x + (next.y - c.y) * out.y >= c.escape - 0.01;
}

function boxesTouch(a: PidBox, b: PidBox): boolean {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

function sameContact(a: Contact, b: Contact): boolean {
  return a.x === b.x && a.y === b.y && a.side === b.side;
}

function escapePoint(c: Contact): PidPoint {
  return { x: c.x + OUTWARD[c.side].x * c.escape, y: c.y + OUTWARD[c.side].y * c.escape };
}

function estimate(a: Contact, b: Contact): number {
  const p = escapePoint(a);
  const q = escapePoint(b);
  const away = (c: Contact, dx: number, dy: number) =>
    OUTWARD[c.side].x * dx + OUTWARD[c.side].y * dy < 0 ? 90 : 0;
  return Math.abs(p.x - q.x) + Math.abs(p.y - q.y) +
    away(a, q.x - p.x, q.y - p.y) + away(b, p.x - q.x, p.y - q.y);
}

function shrink(p: PidPoint): PidPoint {
  return { x: p.x / SCALE, y: p.y / SCALE };
}

function shrinkBox(b: PidBox): PidBox {
  return { left: b.left / SCALE, right: b.right / SCALE, top: b.top / SCALE, bottom: b.bottom / SCALE };
}

function grow(p: PidPoint): PidPoint {
  return { x: p.x * SCALE, y: p.y * SCALE };
}

function length(points: PidPoint[]): number {
  return segmentsOf(points).reduce((sum, [a, b]) => sum + runLength(a, b), 0);
}

/** Drop repeated and collinear points after rounding away scaling noise. */
export function simplify(points: PidPoint[]): PidPoint[] {
  const out: PidPoint[] = [];
  for (const raw of points) {
    const p = { x: Math.round(raw.x * 100) / 100, y: Math.round(raw.y * 100) / 100 };
    const last = out[out.length - 1];
    if (last && last.x === p.x && last.y === p.y) continue;
    const before = out[out.length - 2];
    if (before && last && ((before.x === last.x && last.x === p.x) || (before.y === last.y && last.y === p.y))) out.pop();
    out.push(p);
  }
  return out;
}

export function toPath(points: PidPoint[]): string {
  return points.map((p, i) => `${i ? "L" : "M"} ${p.x} ${p.y}`).join(" ");
}

/** Points where three or more runs of one net meet. */
export function findJunctions(routes: Array<{ net: string; points: PidPoint[] }>): PidPoint[] {
  const byNet = new Map<string, PidPoint[][]>();
  for (const { net, points } of routes) byNet.set(net, [...(byNet.get(net) ?? []), points]);
  const junctions = new Map<string, PidPoint>();
  for (const group of byNet.values()) {
    if (group.length < 2) continue;
    const segments = group.flatMap(segmentsOf);
    for (const p of group.flat()) {
      const directions = new Set<string>();
      for (const [a, b] of segments) {
        const vertical = a.x === b.x;
        if (vertical ? p.x !== a.x : p.y !== a.y) continue;
        const [at, lo, hi] = vertical
          ? [p.y, Math.min(a.y, b.y), Math.max(a.y, b.y)]
          : [p.x, Math.min(a.x, b.x), Math.max(a.x, b.x)];
        if (at > lo && at <= hi) directions.add(vertical ? "up" : "left");
        if (at < hi && at >= lo) directions.add(vertical ? "down" : "right");
      }
      if (directions.size >= 3) junctions.set(`${p.x},${p.y}`, p);
    }
  }
  return [...junctions.values()];
}
