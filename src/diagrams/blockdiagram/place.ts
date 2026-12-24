import type { FlowEdge, FlowGraph } from "./structure";

/** Everything here is in lattice units; positions are node centres. */
export interface Cell {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  band: number;
}

export interface Placement {
  cells: Map<string, Cell>;
  width: number;
  height: number;
}

export interface PlaceOptions {
  sizes: Map<string, { w: number; h: number }>;
  /** Width an edge label needs beside its wire. */
  labelWidth: (edge: FlowEdge) => number;
  /** Which signal an edge belongs to; edges of one signal share a track. */
  netOf: (edge: FlowEdge) => number;
  /** Extra room, raised when a tighter drawing left labels colliding. */
  slack: number;
}

const ROW_GAP = 3;
const MIN_GUTTER = 4;
const MAX_TRACKS = 12;
/** Keeps the reordering search to a few tens of milliseconds. */
const MAX_UNTANGLE_WORK = 1_500_000;

type Run = { [-1]: string[]; [1]: string[] };

const bottomOf = (c: Cell): number => c.y + c.h / 2;
const topOf = (c: Cell): number => c.y - c.h / 2;

/** Lay the ranked nodes out in rows that start at the given ranks. */
export function placeFlow(
  graph: FlowGraph,
  bandStarts: readonly number[],
  options: PlaceOptions
): Placement {
  const { nodes, edges, returns, spine, outs, ins } = graph;
  const { sizes, slack } = options;
  const columnCount = Math.max(0, ...graph.rank.values()) + 1;
  const bandOf = (column: number): number =>
    bandStarts.reduce((band, start, i) => (column >= start ? i : band), 0);
  const rank = keepSourcesWithTargets(graph, bandOf);
  const columns = Array.from({ length: columnCount }, (): string[] => []);
  for (const id of nodes.keys()) if (rank.has(id)) columns[rank.get(id)!]!.push(id);
  const cells = new Map<string, Cell>();
  const rowGap = ROW_GAP + slack;
  const returnsBelow = [...returns.values()].includes("below");

  // ── Vertical order: the main path is a straight line, the rest stacks out ──
  const yOf = new Map<string, number>();
  const side = new Map<string, -1 | 1>();
  for (const id of spine) yOf.set(id, 0);
  const pull = (id: string): number => {
    const band = bandOf(rank.get(id)!);
    let sum = 0;
    let weight = 0;
    for (const e of [...ins.get(id)!, ...outs.get(id)!]) {
      const other = e.from === id ? e.to : e.from;
      if (other === id || !rank.has(other)) continue;
      const otherBand = bandOf(rank.get(other)!);
      if (otherBand !== band) {
        sum += Math.sign(otherBand - band);
        weight += 0.5;
      } else if (yOf.has(other)) {
        sum += yOf.get(other)!;
        weight += 1;
      }
    }
    return weight ? sum / weight : 0;
  };
  // Line up with the neighbour closest to the main path. Averaging instead lets
  // two stacked nodes push each other further out on every sweep.
  const level = (id: string, dir: -1 | 1): number => {
    const band = bandOf(rank.get(id)!);
    const near = [...ins.get(id)!, ...outs.get(id)!]
      .map((e) => (e.from === id ? e.to : e.from))
      .filter((other) => other !== id && rank.has(other) && bandOf(rank.get(other)!) === band)
      .map((other) => dir * (yOf.get(other) ?? 0));
    return near.length ? Math.max(0, Math.min(...near)) : 0;
  };
  /** Nodes above and below the main path in each column, nearest first. */
  const runs = new Map<string[], Run>();
  const seat = (column: string[]): void => {
    const run = runs.get(column);
    if (!run) return;
    const middle = column.find((id) => spine.has(id));
    for (const dir of [-1, 1] as const) {
      let edge = middle ? sizes.get(middle)!.h / 2 : 1;
      for (const id of run[dir]) {
        const half = sizes.get(id)!.h / 2;
        const out = Math.max(edge + rowGap + half, level(id, dir));
        yOf.set(id, dir * out);
        edge = out + half;
      }
    }
  };
  const stack = (column: string[]): void => {
    const middle = column.find((id) => spine.has(id));
    const others = column.filter((id) => id !== middle);
    if (!others.length) return;
    const want = new Map(others.map((id) => [id, pull(id)]));
    const load = { [-1]: returnsBelow ? 0 : 0.1, [1]: returnsBelow ? 0.1 : 0 };
    // Strongest pull first; an evenly filled column beats a slightly shorter wire.
    for (const id of [...others].sort((a, b) => Math.abs(want.get(b)!) - Math.abs(want.get(a)!))) {
      const costOf = (dir: -1 | 1): number =>
        load[dir] + Math.max(0, -dir * want.get(id)!) - (side.get(id) === dir ? 1 : 0);
      const next = costOf(-1) < costOf(1) ? -1 : 1;
      side.set(id, next);
      load[next] += sizes.get(id)!.h + rowGap;
    }
    runs.set(column, {
      [-1]: others.filter((id) => side.get(id) === -1).sort((a, b) => want.get(b)! - want.get(a)!),
      [1]: others.filter((id) => side.get(id) === 1).sort((a, b) => want.get(a)! - want.get(b)!),
    });
    seat(column);
  };
  const sweep = (step: (column: string[]) => void, times: number): void => {
    for (let i = 0; i < times; i++) {
      for (const column of i % 2 ? [...columns].reverse() : columns) step(column);
    }
  };
  sweep(stack, 6);
  untangle(graph, rank, bandOf, sizes, yOf, [...runs.values()], () => sweep(seat, 2));

  // ── Horizontal: gutters are as wide as their wires and labels need ──
  const columnWidth = columns.map((ids) => Math.max(2, ...ids.map((id) => sizes.get(id)!.w)));
  const gutter = (column: number): number => {
    const band = bandOf(column);
    const tracks = new Set<number>();
    let label = 0;
    for (const e of edges) {
      const from = rank.get(e.from);
      const to = rank.get(e.to);
      if (from === undefined || to === undefined) {
        if (from === column && to === undefined) tracks.add(options.netOf(e));
        continue;
      }
      const lo = Math.min(from, to);
      const hi = Math.max(from, to);
      if (lo > column || hi <= column || bandOf(lo) !== band || bandOf(hi) !== band) continue;
      const straight = !e.back && hi === lo + 1 && yOf.get(e.from) === yOf.get(e.to);
      if (!straight) tracks.add(options.netOf(e));
      if (hi === lo + 1) label = Math.max(label, options.labelWidth(e));
    }
    const lanes = Math.min(MAX_TRACKS, tracks.size);
    return Math.max(MIN_GUTTER, label + 2 + (lanes ? lanes + 1 : 0)) + slack * 2;
  };

  let floor = 0;
  let right = 0;
  bandStarts.forEach((start, band) => {
    const end = bandStarts[band + 1] ?? columnCount;
    let x = 0;
    const mine: Cell[] = [];
    for (let c = start; c < end; c++) {
      const centre = x + columnWidth[c]! / 2;
      for (const id of columns[c]!) {
        const cell = { id, x: centre, y: yOf.get(id) ?? 0, ...sizes.get(id)!, band };
        mine.push(cell);
        cells.set(id, cell);
      }
      x += columnWidth[c]!;
      right = Math.max(right, x);
      if (c < end - 1) x += gutter(c);
    }
    mine.push(...placeReturns(graph, band, mine, cells, options));

    if (band > 0) {
      const crossing = new Set(
        edges
          .filter((e) => {
            const a = bandOfNode(e.from);
            const b = bandOfNode(e.to);
            return Math.min(a, b) < band && Math.max(a, b) >= band;
          })
          .map(options.netOf)
      );
      floor += Math.min(16, 4 + crossing.size) + slack;
    }
    const top = Math.min(0, ...mine.map(topOf));
    for (const cell of mine) cell.y += floor - top;
    floor = Math.max(floor, ...mine.map(bottomOf));
  });

  function bandOfNode(id: string): number {
    if (rank.has(id)) return bandOf(rank.get(id)!);
    const feeders = ins.get(id)!.filter((e) => !e.back);
    return feeders.length ? bandOfNode(feeders[0]!.from) : 0;
  }

  return { cells, width: right, height: floor };
}

/**
 * Reorder nodes within their columns while that removes wire crossings, wires
 * over blocks, or length. Wires are judged as straight lines, which is cheap
 * and orders candidates the same way the router would.
 */
function untangle(
  graph: FlowGraph,
  rank: Map<string, number>,
  bandOf: (column: number) => number,
  sizes: Map<string, { w: number; h: number }>,
  yOf: Map<string, number>,
  runs: Run[],
  settle: () => void
): void {
  const ids = [...rank.keys()];
  const wires = graph.edges.filter((e) => rank.has(e.from) && rank.has(e.to) && e.from !== e.to);
  const moves = runs.reduce((sum, r) => sum + (r[-1].length + r[1].length) ** 2, 0);
  if (moves * wires.length * (wires.length + ids.length) > MAX_UNTANGLE_WORK) return;

  const cost = (): number => {
    const lines = wires.flatMap((e) => {
      const a = { x: rank.get(e.from)!, y: yOf.get(e.from)!, id: e.from };
      const b = { x: rank.get(e.to)!, y: yOf.get(e.to)!, id: e.to };
      const drop = bandOf(b.x) - bandOf(a.x);
      if (!drop) return [a.x <= b.x ? { a, b } : { a: b, b: a }];
      // A wire to another row leaves its column straight up or down.
      return [
        { a, b: { x: a.x + 0.4, y: Math.sign(drop) * 1000, id: e.from } },
        { a: { x: b.x - 0.4, y: -Math.sign(drop) * 1000, id: e.to }, b },
      ];
    });
    let total = 0;
    lines.forEach((l, i) => {
      if (Math.abs(l.a.y - l.b.y) < 500) total += Math.abs(l.a.y - l.b.y) * 0.05;
      const at = (x: number): number =>
        l.a.x === l.b.x ? l.a.y : l.a.y + ((l.b.y - l.a.y) * (x - l.a.x)) / (l.b.x - l.a.x);
      for (const id of ids) {
        const x = rank.get(id)!;
        if (id === l.a.id || id === l.b.id || x <= l.a.x || x >= l.b.x) continue;
        if (Math.abs(at(x) - yOf.get(id)!) < sizes.get(id)!.h / 2 + 1) total += 2;
      }
      for (let j = i + 1; j < lines.length; j++) {
        const m = lines[j]!;
        const from = Math.max(l.a.x, m.a.x);
        const to = Math.min(l.b.x, m.b.x);
        if (from >= to || bandOf(Math.round(l.a.x)) !== bandOf(Math.round(m.a.x))) continue;
        const other = (x: number): number =>
          m.a.y + ((m.b.y - m.a.y) * (x - m.a.x)) / (m.b.x - m.a.x);
        if ((at(from) - other(from)) * (at(to) - other(to)) < 0) total += 1;
      }
    });
    for (const id of ids) total += Math.abs(yOf.get(id)!) * 0.04;
    return total;
  };

  let best = cost();
  const attempt = (change: () => void, undo: () => void): boolean => {
    const before = new Map(yOf);
    change();
    settle();
    const now = cost();
    if (now < best - 0.5) {
      best = now;
      return true;
    }
    undo();
    for (const [id, y] of before) yOf.set(id, y);
    return false;
  };
  for (let pass = 0; pass < 3; pass++) {
    let improved = false;
    for (const run of runs) {
      for (const id of [...run[-1], ...run[1]]) {
        const from = run[-1].includes(id) ? -1 : 1;
        const at = run[from].indexOf(id);
        for (const to of [-1, 1] as const) {
          for (let slot = 0; slot <= run[to].length - (to === from ? 1 : 0); slot++) {
            if (to === from && slot === at) continue;
            const saved = { above: [...run[-1]], below: [...run[1]] };
            const moved = attempt(
              () => {
                run[from].splice(run[from].indexOf(id), 1);
                run[to].splice(slot, 0, id);
              },
              () => {
                run[-1] = saved.above;
                run[1] = saved.below;
              }
            );
            if (!moved) continue;
            improved = true;
            break;
          }
          if (!run[from].includes(id) || run[from].indexOf(id) !== at) break;
        }
      }
    }
    if (!improved) break;
  }
}

/**
 * An auxiliary source stands one column before what it feeds. When a fold falls
 * between the two, move it down into the target's own column instead of leaving
 * it stranded at the end of the row above.
 */
function keepSourcesWithTargets(
  graph: FlowGraph,
  bandOf: (column: number) => number
): Map<string, number> {
  const rank = new Map(graph.rank);
  for (const id of [...rank.keys()].sort((a, b) => rank.get(b)! - rank.get(a)!)) {
    if (graph.spine.has(id) || graph.ins.get(id)!.length) continue;
    const targets = graph.outs.get(id)!.flatMap((e) => rank.get(e.to) ?? []);
    const nearest = Math.min(...targets);
    if (targets.length && bandOf(nearest) > bandOf(rank.get(id)!)) rank.set(id, nearest);
  }
  return rank;
}

/**
 * Return blocks hang in their own rows under (or over) the stretch of forward
 * path they loop around: the tightest loop closest, enclosing loops further out.
 */
function placeReturns(
  graph: FlowGraph,
  band: number,
  mine: Cell[],
  cells: Map<string, Cell>,
  { sizes, slack, labelWidth }: PlaceOptions
): Cell[] {
  const { returns, ins, outs } = graph;
  const feedOf = (id: string): FlowEdge => ins.get(id)!.find((e) => !e.back)!;
  const feederOf = (id: string): string => feedOf(id).from;
  /** The wire into a return block can be short; keep space for its label. */
  const roomBefore = (id: string): number => {
    const label = labelWidth(feedOf(id));
    return label ? label + 1 : 0;
  };
  const legs: { ids: string[]; left: number; right: number }[] = [];
  for (const id of returns.keys()) {
    const source = cells.get(feederOf(id));
    if (returns.has(feederOf(id)) || !source || source.band !== band) continue;
    const ids = [id];
    for (let i = 0; i < ids.length; i++) {
      for (const e of outs.get(ids[i]!)!) {
        if (returns.has(e.to) && !ids.includes(e.to)) ids.push(e.to);
      }
    }
    const targets = ids
      .flatMap((r) => outs.get(r)!.map((e) => cells.get(e.to)))
      .filter((c): c is Cell => c !== undefined && !returns.has(c.id));
    const pickoff = source.x + source.w / 2 + 2;
    const need = ids.reduce((sum, r) => sum + sizes.get(r)!.w + 2 + roomBefore(r), 0);
    const left = targets.length ? Math.min(...targets.map((c) => c.x)) : pickoff - need;
    legs.push({ ids, left: Math.min(left, pickoff - need), right: pickoff });
  }
  legs.sort((a, b) => a.right - a.left - (b.right - b.left) || (a.ids[0]! < b.ids[0]! ? -1 : 1));

  const placed: Cell[] = [];
  for (const leg of legs) {
    // A loop that closes in an earlier row returns through the space between.
    const closesAbove = leg.ids
      .flatMap((r) => outs.get(r)!)
      .every((e) => returns.has(e.to) || cells.get(e.to)!.band < band);
    const side = closesAbove ? "above" : returns.get(leg.ids[0]!)!;
    const dir = side === "above" ? -1 : 1;
    const need = leg.ids.reduce((sum, r) => sum + sizes.get(r)!.w, 0);
    const gap = (leg.right - leg.left - need) / (leg.ids.length + 1);
    let end = leg.right;
    const centres = leg.ids.map((id) => {
      const half = sizes.get(id)!.w / 2;
      end -= Math.max(gap, roomBefore(id)) + half * 2;
      return Math.round(end + half);
    });
    const left = Math.min(leg.left, end);
    const tall = Math.max(...leg.ids.map((r) => sizes.get(r)!.h));
    let clear = 0;
    for (const c of [...mine, ...placed]) {
      const pad = placed.includes(c) ? 3 : 1;
      if (c.x + c.w / 2 + pad <= left || c.x - c.w / 2 - pad >= leg.right) continue;
      clear = Math.max(clear, dir > 0 ? bottomOf(c) : -topOf(c));
    }
    // Clear every obstruction the loop encloses, plus a lane and its label.
    const y = dir * (clear + 3 + slack + tall / 2);
    leg.ids.forEach((id, i) => {
      const cell = { id, x: centres[i]!, y, ...sizes.get(id)!, band };
      placed.push(cell);
      cells.set(id, cell);
    });
  }
  return placed;
}

/**
 * Where to start each row so that `bands` rows come out about equally wide,
 * without cutting straight after a summing junction or leaving a port alone.
 */
export function splitRanks(
  graph: FlowGraph,
  span: readonly number[],
  bands: number
): number[] {
  const count = span.length;
  const ideal = span.reduce((a, b) => a + b, 0) / bands;
  const kinds = span.map((_, c) =>
    [...graph.rank].filter(([, r]) => r === c).map(([id]) => graph.nodes.get(id)!.kind)
  );
  const cutCost = (column: number): number => {
    const crossing = graph.edges.filter((e) => {
      const a = graph.rank.get(e.from);
      const b = graph.rank.get(e.to);
      return a !== undefined && b !== undefined && Math.min(a, b) < column && Math.max(a, b) >= column;
    }).length;
    return 0.08 * Math.max(0, crossing - 1) + (kinds[column - 1]!.includes("sum") ? 0.4 : 0);
  };
  const rowCost = (from: number, to: number): number => {
    const width = span.slice(from, to).reduce((a, b) => a + b, 0);
    const lonely = kinds.slice(from, to).every((k) => k.every((kind) => kind === "port"));
    return (width / ideal) ** 2 + (lonely ? 2 : 0);
  };
  const best = Array.from({ length: bands + 1 }, () =>
    Array.from({ length: count + 1 }, () => ({ cost: Infinity, from: 0 }))
  );
  best[0]![0]!.cost = 0;
  for (let b = 1; b <= bands; b++) {
    for (let to = b; to <= count; to++) {
      for (let from = b - 1; from < to; from++) {
        const cost =
          best[b - 1]![from]!.cost + rowCost(from, to) + (from ? cutCost(from) : 0);
        if (cost < best[b]![to]!.cost) best[b]![to] = { cost, from };
      }
    }
  }
  const starts: number[] = [];
  for (let b = bands, to = count; b > 0; b--) {
    to = best[b]![to]!.from;
    starts.unshift(to);
  }
  return starts;
}
