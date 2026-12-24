/** Geometry only. Callers own electrical semantics and port escape directions. */
import { checkRenderBudget } from "../budget";

export interface RoutePoint {
  x: number;
  y: number;
}
export interface RouteBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  /** Clearance outside the painted obstacle, negotiable only in fallback. */
  padding?: number;
}
export interface RoutedNet {
  net: string;
  points: RoutePoint[];
}
/** Open segment/rectangle intersection; unlike the orthogonal router, accepts diagonals. */
export function segmentEntersBox(a: RoutePoint, b: RoutePoint, box: RouteBox): boolean {
  let lo=0, hi=1;
  for(const [start,delta,min,max] of [[a.x,b.x-a.x,box.left,box.right],[a.y,b.y-a.y,box.top,box.bottom]]) {
    if(Math.abs(delta)<1e-9) { if(start<=min||start>=max)return false; }
    else { const u=(min-start)/delta,v=(max-start)/delta;lo=Math.max(lo,Math.min(u,v));hi=Math.min(hi,Math.max(u,v)); }
  }
  return hi-lo>1e-9;
}

export function intersectsBox(
  a: RoutePoint,
  b: RoutePoint,
  box: RouteBox,
): boolean {
  return a.x === b.x
    ? a.x > box.left &&
        a.x < box.right &&
        Math.max(a.y, b.y) > box.top &&
        Math.min(a.y, b.y) < box.bottom
    : a.y > box.top &&
        a.y < box.bottom &&
        Math.max(a.x, b.x) > box.left &&
        Math.min(a.x, b.x) < box.right;
}
export function compactRoute(points: RoutePoint[]): RoutePoint[] {
  const unique = points.filter(
    (p, i) => !i || p.x !== points[i - 1]!.x || p.y !== points[i - 1]!.y,
  );
  return unique.filter((p, i) => {
    const a = unique[i - 1],
      b = unique[i + 1];
    return (
      !a ||
      !b ||
      !((a.x === p.x && p.x === b.x) || (a.y === p.y && p.y === b.y))
    );
  });
}
/** Shared by all candidate searches for one drawing. Deterministic across machines. */
export interface RouteBudget {
  remaining: number;
  /** A per-route or total search limit prevented a complete search. */
  limited?: boolean;
}

export function routeBudget(expansions = 300_000): RouteBudget {
  return { remaining: expansions };
}

export type RouteDegradation = "blocked" | "budget";
export interface RouteResult {
  points: RoutePoint[];
  degradation?: RouteDegradation;
}

class RouteFailure extends Error {
  constructor(readonly reason: RouteDegradation, start: RoutePoint, end: RoutePoint, blocked: RouteBox[]) {
    super(`No obstacle-free orthogonal route from (${start.x}, ${start.y}) to (${end.x}, ${end.y}); ${reason}; blocked ports: ${JSON.stringify(blocked)}`);
  }
}

export function obstacleFreeRoute(
  start: RoutePoint,
  end: RoutePoint,
  boxes: RouteBox[],
  routes: RoutedNet[] = [],
  net = "",
  // Electrical nets must not merge. Relationship diagrams can instead pay
  // a finite cost to share a short approach to an explicitly shared field.
  overlapPenalty = Infinity,
  budget = routeBudget(),
): RoutePoint[] {
  const blocked = boxes.filter(box => [start, end].some(p =>
    p.x > box.left && p.x < box.right && p.y > box.top && p.y < box.bottom));
  if (blocked.length) throw new RouteFailure("blocked", start, end, blocked);
  const sameNet = routes.filter((r) => r.net === net);
  // Most adjacent pins have a clear straight or one-elbow connection. Check
  // those exactly before constructing the visibility grid (same invariants).
  const occupied = [
    ...boxes,
    ...routes
      .filter((r) => r.net !== net)
      .flatMap((r) =>
        r.points.slice(1).map((b, i) => {
          const a = r.points[i]!;
          return {
            left: Math.min(a.x, b.x) - 8,
            right: Math.max(a.x, b.x) + 8,
            top: Math.min(a.y, b.y) - 8,
            bottom: Math.max(a.y, b.y) + 8,
          };
        }),
      ),
  ];
  // A fan-out trunk often repeats the same columns for every destination.
  // Score each distinct reuse option once instead of once per segment.
  const reuseColumns = new Set(sameNet.flatMap(r => r.points.map(p => p.x)));
  const direct = [
    [start, { x: end.x, y: start.y }, end],
    [start, { x: start.x, y: end.y }, end],
    ...[
      (start.x + end.x) / 2,
      Math.min(start.x, end.x) - 18,
      Math.max(start.x, end.x) + 18,
    ].map((x) => [start, { x, y: start.y }, { x, y: end.y }, end]),
    ...[
      (start.y + end.y) / 2,
      Math.min(start.y, end.y) - 18,
      Math.max(start.y, end.y) + 18,
    ].map((y) => [start, { x: start.x, y }, { x: end.x, y }, end]),
    ...Array.from(reuseColumns, x => [start, { x, y: start.y }, { x, y: end.y }, end]),
  ].map(compactRoute);
  const routeCost = (path: RoutePoint[]) => {
    let cost = Math.max(0, path.length - 2) * 28;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1]!,
        b = path[i]!,
        vertical = a.x === b.x;
      const length = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
      let reuse = 0;
      for (const route of sameNet)
        for (let j = 1; j < route.points.length; j++) {
          const c = route.points[j - 1]!,
            d = route.points[j]!;
          if (
            vertical ? c.x !== a.x || d.x !== a.x : c.y !== a.y || d.y !== a.y
          )
            continue;
          reuse = Math.max(
            reuse,
            vertical
              ? Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) -
                  Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y))
              : Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) -
                  Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)),
          );
        }
      cost += length - Math.max(0, reuse) * 0.65;
    }
    return cost;
  };
  const ranked = direct
    .map((path) => ({ path, cost: routeCost(path) }))
    .sort((a, b) => a.cost - b.cost);
  for (const { path } of ranked) {
    if (
      path
        .slice(1)
        .every(
          (p, i) => !occupied.some((box) => intersectsBox(path[i]!, p, box)),
        )
    )
      return path;
  }
  // Building the visibility grid is the expensive half of this router: every
  // obstacle edge and every point of every wire already drawn contributes a
  // candidate line, so a dense schematic squares the search space. Search a
  // window around the two ports first — an orthogonal route seldom detours far
  // outside it. All windows share a per-connection limit so one impossible
  // route cannot consume the entire drawing's allowance.
  let remaining = 40_000;
  const exhausted = () => {
    budget.limited = true;
    return new RouteFailure("budget", start, end, []);
  };
  const search = (margin: number): RoutePoint[] | undefined => {
  if (budget.remaining <= 0 || remaining <= 0) throw exhausted();
  const inX = (v: number) =>
    v >= Math.min(start.x, end.x) - margin && v <= Math.max(start.x, end.x) + margin;
  const inY = (v: number) =>
    v >= Math.min(start.y, end.y) - margin && v <= Math.max(start.y, end.y) + margin;
  const xs = new Set([start.x, end.x]),
    ys = new Set([start.y, end.y]);
  const addX = (v: number) => { if (inX(v)) xs.add(v); };
  const addY = (v: number) => { if (inY(v)) ys.add(v); };
  for (const p of [start, end]) {
    addX(p.x - 16);
    addX(p.x + 16);
    addY(p.y - 16);
    addY(p.y + 16);
  }
  for (const b of boxes) {
    addX(b.left - 8);
    addX(b.right + 8);
    addY(b.top - 8);
    addY(b.bottom + 8);
  }
  // Soft overlap costs do not block visibility. Keep these segments in
  // edge scoring without multiplying the grid by every previous bend.
  if (!Number.isFinite(overlapPenalty)) for (const r of routes)
    for (const p of r.points) {
      addX(p.x);
      addY(p.y);
      addX(p.x - 8);
      addX(p.x + 8);
      addY(p.y - 8);
      addY(p.y + 8);
    }
  const xx = [...xs].sort((a, b) => a - b),
    yy = [...ys].sort((a, b) => a - b),
    width = xx.length;
  const point = (id: number): RoutePoint => ({
    x: xx[id % width]!,
    y: yy[Math.floor(id / width)]!,
  });
  // Column and row lookup by coordinate; a linear scan here is walked once per
  // expanded vertex and dominates the search on a large grid.
  const columnOf = new Map(xx.map((v, i) => [v, i])),
    rowOf = new Map(yy.map((v, i) => [v, i]));
  const index = (p: RoutePoint) => rowOf.get(p.y)! * width + columnOf.get(p.x)!;
  const source = index(start),
    destination = index(end);
  const minStepCost = sameNet.length ? 0.35 : 1;
  const heuristic = (state: number) => {
    const p = point(Math.floor(state / 3));
    return (Math.abs(p.x - end.x) + Math.abs(p.y - end.y)) * minStepCost;
  };
  // One slot per (vertex, arrival direction). Flat arrays rather than maps:
  // the search touches these once per relaxed edge, and on a dense drawing that
  // is millions of lookups.
  const states = xx.length * yy.length * 3;
  // Bound allocation before touching the dense grid, even on the first pop.
  if (states > 1_500_000) throw exhausted();
  const distances = new Float64Array(states).fill(Infinity);
  const previous = new Int32Array(states).fill(-1);
  distances[source * 3] = 0;
  type Entry = { state: number; cost: number; priority: number };
  const queue: Entry[] = [];
  const push = (entry: Entry) => {
    let i = queue.length;
    queue.push(entry);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (queue[parent]!.priority <= entry.priority) break;
      queue[i] = queue[parent]!;
      i = parent;
    }
    queue[i] = entry;
  };
  const pop = (): Entry => {
    const first = queue[0]!,
      last = queue.pop()!;
    if (queue.length) {
      let i = 0;
      while (i * 2 + 1 < queue.length) {
        let child = i * 2 + 1;
        if (
          child + 1 < queue.length &&
          queue[child + 1]!.priority < queue[child]!.priority
        )
          child++;
        if (queue[child]!.priority >= last.priority) break;
        queue[i] = queue[child]!;
        i = child;
      }
      queue[i] = last;
    }
    return first;
  };
  push({ state: source * 3, cost: 0, priority: heuristic(source * 3) });
  // Geometry cost is independent of the direction from which A* entered a
  // vertex. Cache it once per undirected edge rather than scanning every
  // conductor again for all three direction states.
  const edgeCosts = new Map<number, number>();
  const segments = routes.flatMap((route) =>
    route.points
      .slice(1)
      .map((d, i) => ({
        c: route.points[i]!,
        d,
        vertical: route.points[i]!.x === d.x,
        net: route.net,
      })),
  );
  const byX = new Map<number, typeof segments>(),
    byY = new Map<number, typeof segments>();
  const nearSegments = (axis: number, p: RoutePoint) => {
    const map = axis === 2 ? byX : byY,
      key = axis === 2 ? p.x : p.y;
    let nearby = map.get(key);
    if (!nearby) {
      nearby = segments.filter((s) =>
        axis === 2
          ? s.vertical
            ? Math.abs(s.c.x - key) < 8
            : key >= Math.min(s.c.x, s.d.x) && key <= Math.max(s.c.x, s.d.x)
          : s.vertical
            ? key >= Math.min(s.c.y, s.d.y) && key <= Math.max(s.c.y, s.d.y)
            : Math.abs(s.c.y - key) < 8,
      );
      map.set(key, nearby);
    }
    return nearby;
  };
  let finish: number | undefined;
  let steps = 0;
  while (queue.length) {
    if (
      budget.remaining <= 0 ||
      remaining <= 0 ||
      ((steps & 1023) === 0 && !checkRenderBudget("orthogonal routing"))
    ) {
      throw exhausted();
    }
    steps++;
    budget.remaining--;
    remaining--;
    const current = pop();
    if (current.cost !== distances[current.state]) continue;
    const id = Math.floor(current.state / 3),
      direction = current.state % 3;
    if (id === destination) {
      finish = current.state;
      break;
    }
    const a = point(id),
      col = id % width,
      row = Math.floor(id / width);
    for (const next of [
      col ? id - 1 : -1,
      col + 1 < width ? id + 1 : -1,
      row ? id - width : -1,
      row + 1 < yy.length ? id + width : -1,
    ]) {
      if (next < 0) continue;
      const b = point(next),
        axis = a.x === b.x ? 2 : 1;
      const edgeKey = Math.min(id, next) * 2 + (axis === 2 ? 1 : 0);
      let edgeCost = edgeCosts.get(edgeKey);
      if (edgeCost === undefined) {
        if (boxes.some((box) => intersectsBox(a, b, box))) {
          edgeCosts.set(edgeKey, Infinity);
          continue;
        }
        let penalty = 0,
          reuse = false;
        for (const { c, d, vertical, net: segmentNet } of nearSegments(
          axis,
          a,
        )) {
          if (vertical === (axis === 2)) {
            const separation = vertical
              ? Math.abs(a.x - c.x)
              : Math.abs(a.y - c.y);
            const overlap = vertical
              ? Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) -
                Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y))
              : Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) -
                Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x));
            if (overlap > 0 && separation < 8) {
              if (segmentNet !== net) penalty += overlap * overlapPenalty;
              else if (separation === 0) reuse = true;
            }
          } else if (segmentNet !== net) {
            const v1 = vertical ? c : a,
              v2 = vertical ? d : b,
              h1 = vertical ? a : c,
              h2 = vertical ? b : d;
            if (
              v1.x >= Math.min(h1.x, h2.x) &&
              v1.x <= Math.max(h1.x, h2.x) &&
              h1.y >= Math.min(v1.y, v2.y) &&
              h1.y <= Math.max(v1.y, v2.y)
            )
              penalty += 40;
          }
        }
        edgeCost =
          (Math.abs(a.x - b.x) + Math.abs(a.y - b.y)) * (reuse ? 0.35 : 1) +
          penalty;
        edgeCosts.set(edgeKey, edgeCost);
      }
      const cost =
        current.cost + edgeCost + (direction && direction !== axis ? 28 : 0);
      const state = next * 3 + axis;
      if (cost >= distances[state]!) continue;
      distances[state] = cost;
      previous[state] = current.state;
      push({ state, cost, priority: cost + heuristic(state) });
    }
  }
  if (finish === undefined) return undefined;
  const points: RoutePoint[] = [];
  for (
    let state: number = finish;
    state >= 0;
    state = previous[state]!
  )
    points.push(point(Math.floor(state / 3)));
  return compactRoute(points.reverse());
  };
  for (const margin of [64, 256, Infinity]) {
    const found = search(margin);
    if (found) return found;
  }
  throw new RouteFailure("blocked", start, end, []);
}

/** After the grid budget is gone, sweep one track at a time. A perpendicular
 * crossing is legal, but never trade a shared run for fewer bends or body hits. */
function offsetRoute(start: RoutePoint, end: RoutePoint, boxes: RouteBox[], routes: RoutedNet[], net: string) {
  const gap = 8;
  const foreign = routes.filter(r => r.net !== net).flatMap(r => r.points.slice(1).map((b, i) => {
    const a = r.points[i]!;
    return { vertical: a.x === b.x, left: Math.min(a.x, b.x), right: Math.max(a.x, b.x),
      top: Math.min(a.y, b.y), bottom: Math.max(a.y, b.y) };
  }));
  let best: RoutePoint[] = [], shared = Infinity, hits = Infinity, cost = Infinity;
  const consider = (path: RoutePoint[]) => {
    const points = compactRoute(path);
    let overlap = 0, obstacles = 0, score = 28 * Math.max(0, points.length - 2);
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!, b = points[i]!, vertical = a.x === b.x;
      const lo = vertical ? Math.min(a.y, b.y) : Math.min(a.x, b.x);
      const hi = vertical ? Math.max(a.y, b.y) : Math.max(a.x, b.x);
      score += hi - lo;
      for (const wire of foreign) {
        const from = vertical ? wire.top : wire.left, to = vertical ? wire.bottom : wire.right;
        if (to < lo || from > hi) continue;
        const fixed = vertical ? a.x : a.y;
        if (vertical !== wire.vertical) {
          if (fixed >= (vertical ? wire.left : wire.top) && fixed <= (vertical ? wire.right : wire.bottom)) score += 40;
          continue;
        }
        const distance = Math.abs(fixed - (vertical ? wire.left : wire.top));
        const length = Math.min(hi, to) - Math.max(lo, from);
        // Reject exact reuse even in a sub-pixel corridor. Then separate
        // strokes whose centres differ by less than one painted wire width.
        if (distance < 1e-6 && length > 0) return;
        if (distance < 2) overlap += length;
        else if (distance < gap && length > 0) score += (gap - distance) * (length + 40);
        if (overlap > shared) return;
      }
      // A port trapped inside a clearance box must still escape by the
      // nearest edge. Counting hits alone would permit a full body traverse.
      for (const box of boxes) if (intersectsBox(a, b, box)) {
        const pad = box.padding ?? 0;
        if (!pad || intersectsBox(a, b, {
          left: box.left + pad, right: box.right - pad, top: box.top + pad, bottom: box.bottom - pad,
        })) obstacles++;
        const inside = Math.min(hi, vertical ? box.bottom : box.right) - Math.max(lo, vertical ? box.top : box.left);
        score += 40 * inside;
      }
      if (overlap === shared && obstacles > hits) return;
    }
    if (overlap < shared || (overlap === shared && (obstacles < hits || (obstacles === hits && score < cost)))) {
      best = points; shared = overlap; hits = obstacles; cost = score;
    }
  };
  // Obstacle edges give a direct bypass even for a very wide body. Include
  // both port columns/rows so the same sweep also covers straight and L paths.
  for (const axis of ["x", "y"] as const) {
    const tracks = new Set([start[axis], end[axis], (start[axis] + end[axis]) / 2]);
    for (const p of [start, end]) for (const sign of [-1, 1]) {
      tracks.add(p[axis] + sign * gap);
      tracks.add(p[axis] + sign * 2 * gap);
    }
    for (const box of boxes) {
      tracks.add((axis === "x" ? box.left : box.top) - gap);
      tracks.add((axis === "x" ? box.right : box.bottom) + gap);
    }
    for (const t of tracks) consider([start, { ...start, [axis]: t }, { ...end, [axis]: t }, end]);
  }
  if (!shared && !hits) return best;

  // A whole bank can need the same bypass. Extend the occupied band by
  // one track on either side instead of exhausting a fixed set of offsets.
  for (const axis of ["x", "y"] as const) {
    const tracks = new Set<number>();
    for (const wire of foreign) if (wire.vertical === (axis === "x")) {
      const t = axis === "x" ? wire.left : wire.top;
      tracks.add(t - gap);
      tracks.add(t + gap);
    }
    for (const t of tracks) consider([start, { ...start, [axis]: t }, { ...end, [axis]: t }, end]);
  }
  if (!shared && !hits) return best;

  // A port may be on an occupied row and its peer on an occupied column.
  // Escape each independently before turning. Choose an unused track on each
  // side, stopping short of the first collinear obstruction on the way out.
  const escapes = (p: RoutePoint) => {
    const result: RoutePoint[] = [];
    for (const axis of ["x", "y"] as const) for (const sign of [-1, 1]) {
      let limit = Infinity;
      const occupied = new Set<number>();
      for (const w of foreign) {
        if (w.vertical === (axis === "x")) {
          occupied.add(axis === "x" ? w.left : w.top);
          continue;
        }
        if (axis === "x" ? w.top !== p.y : w.left !== p.x) continue;
        const lo = (axis === "x" ? w.left : w.top) - p[axis];
        const hi = (axis === "x" ? w.right : w.bottom) - p[axis];
        if (sign > 0 ? hi > 0 : lo < 0) limit = Math.min(limit, sign > 0 ? lo : -hi);
      }
      if (limit <= 0) continue;
      let step = gap;
      for (let n = 0; n < occupied.size && step < limit && occupied.has(p[axis] + sign * step); n++) step += gap;
      if (step >= limit) {
        step = limit / 2;
        while (occupied.has(p[axis] + sign * step) && step > 1e-6) step /= 2;
      }
      result.push({ ...p, [axis]: p[axis] + sign * step });
    }
    return result;
  };
  const exits = escapes(end);
  for (const a of escapes(start)) for (const b of exits) {
    consider([start, a, { x: a.x, y: b.y }, b, end]);
    consider([start, a, { x: b.x, y: a.y }, b, end]);
    // Parallel escapes may need one more turn between the two free tracks.
    if ((shared || hits) && (a.x === start.x) === (b.x === end.x)) {
      const axis = a.x === start.x ? "x" : "y";
      let t = (a[axis] + b[axis]) / 2;
      const tracks = foreign.filter(w => w.vertical === (axis === "x"))
        .map(w => axis === "x" ? w.left : w.top).sort((u, v) => u - v);
      for (const track of tracks) if (Math.abs(t - track) < gap) t = track + gap;
      consider([start, a, { ...a, [axis]: t }, { ...b, [axis]: t }, b, end]);
    }
  }
  // A single full-length bypass can be blocked at either port. Try going
  // around intervening bodies locally, keeping both approaches. Bound
  // these passes too, even when the endpoints are inside clearance boxes.
  for (let pass = 0; pass < 3 && hits && best.length; pass++) {
    const path = best, previousHits = hits;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1]!, b = path[i]!;
      const along = a.x === b.x ? "y" : "x", across = along === "x" ? "y" : "x";
      const sign = Math.sign(b[along] - a[along]);
      for (const box of boxes) {
        if (!intersectsBox(a, b, box)) continue;
        const lo = along === "x" ? box.left : box.top, hi = along === "x" ? box.right : box.bottom;
        if (lo <= Math.min(a[along], b[along]) && hi >= Math.max(a[along], b[along])) continue;
        for (const margin of [0, gap, gap * 2]) {
          const entry = { ...a, [along]: sign > 0 ? Math.max(a[along], lo - margin) : Math.min(a[along], hi + margin) };
          const exit = { ...b, [along]: sign > 0 ? Math.min(b[along], hi + margin) : Math.max(b[along], lo - margin) };
          const sides = across === "x" ? [box.left, box.right] : [box.top, box.bottom];
          for (const track of [sides[0]! - margin, sides[1]! + margin]) {
            consider([...path.slice(0, i), entry, { ...entry, [across]: track },
              { ...exit, [across]: track }, exit, ...path.slice(i)]);
          }
        }
        if (hits < previousHits) break;
      }
    }
    if (hits >= previousHits) break;
  }
  // If a port is itself at the intersection of two foreign runs, every
  // orthogonal departure overlaps one. Preserve connectivity and degradation.
  return best.length ? best : compactRoute([start, { x: start.x, y: end.y }, end]);
}

/** Connectivity is preserved even when no isolated route was found. */
export function orthogonalRouteDetailed(
  ...args: Parameters<typeof obstacleFreeRoute>
): RouteResult {
  let degradation: RouteDegradation;
  try { return { points: obstacleFreeRoute(...args) }; }
  catch (error) {
    if (!(error instanceof RouteFailure)) throw error;
    degradation = error.reason;
  }
  const [start, end, boxes, routes = [], net = ""] = args;
  const points = offsetRoute(start, end, boxes, routes, net);
  return { points, degradation };
}

export function orthogonalRoute(...args: Parameters<typeof obstacleFreeRoute>): RoutePoint[] {
  return orthogonalRouteDetailed(...args).points;
}
