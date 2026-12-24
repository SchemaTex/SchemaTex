import type { SLDAST, SLDConnection, SLDNodeType } from "../../core/types";

/** How a connection takes part in the top-to-bottom ordering. */
export interface OrientedLink {
  edge: SLDConnection;
  /** Upper and lower device on the page. */
  hi: string;
  lo: string;
  /** The upper device is the DSL target, so power is drawn running upward. */
  flipped: boolean;
}

export interface SLDRanking {
  levels: Map<string, number>;
  /** Connections that impose a rank. Always acyclic. */
  links: OrientedLink[];
  /** Connections that close a loop. Drawn, but they do not rank anything. */
  feedback: SLDConnection[];
  /** Devices drawn sideways between two sections of the same row. */
  lateral: Set<string>;
  /** Bus ties that bypass a parallel path and are drawn as series devices. */
  upright: Set<string>;
  /** Devices whose supply arrives from below. */
  inverted: Set<string>;
}

const SWITCHGEAR = new Set<SLDNodeType>([
  "breaker", "breaker_vacuum", "switch", "switch_load", "contactor",
]);

const unique = <T>(values: T[]): T[] => [...new Set(values)];

/** Breadth-first distances over `next`, starting from every seed at zero. */
function distances(seeds: string[], next: (id: string) => string[]): Map<string, number> {
  const found = new Map(seeds.map((id) => [id, 0]));
  const queue = [...found.keys()];
  for (let i = 0; i < queue.length; i++)
    for (const id of next(queue[i]!))
      if (!found.has(id)) {
        found.set(id, found.get(queue[i]!)! + 1);
        queue.push(id);
      }
  return found;
}

/**
 * Rank every device by its distance below the sources.
 *
 * Real one-lines contain loops: ring mains, bus ties, export meters, transfer
 * switches fed from the bus they back up. Each loop is opened at the place an
 * engineer would open it, and a final acyclic pass guarantees convergence for
 * any topology the parser accepts.
 */
export function rankSLD(ast: SLDAST, power: SLDConnection[]): SLDRanking {
  const type = new Map(ast.nodes.map((n) => [n.id, n.nodeType]));
  const order = new Map(ast.nodes.map((n, i) => [n.id, i]));
  const edges = power.filter((e) => e.from !== e.to);
  const inputs = new Map<string, SLDConnection[]>(ast.nodes.map((n) => [n.id, []]));
  const outputs = new Map<string, SLDConnection[]>(ast.nodes.map((n) => [n.id, []]));
  for (const e of edges) {
    outputs.get(e.from)!.push(e);
    inputs.get(e.to)!.push(e);
  }
  const isBus = (id: string) => type.get(id) === "bus";
  const isInline = (id: string) =>
    inputs.get(id)!.length === 1 && outputs.get(id)!.length === 1;

  const upright = new Set<string>();
  const lateral = new Set(ast.nodes.filter((n) => n.nodeType === "bus_tie").map((n) => n.id));
  const flips = new Map<SLDConnection, boolean>();
  const returning = new Set<SLDConnection>();

  let groupOf = new Map<string, string>();
  const regroup = () => {
    const parent = new Map(ast.nodes.map((n) => [n.id, n.id]));
    const root = (id: string): string => {
      let r = id;
      while (parent.get(r) !== r) r = parent.get(r)!;
      return r;
    };
    for (const e of edges)
      if (lateral.has(e.from) || lateral.has(e.to)) parent.set(root(e.to), root(e.from));
    groupOf = new Map(ast.nodes.map((n) => [n.id, root(n.id)]));
  };

  const supplies = ast.nodes.filter((n) => !inputs.get(n.id)!.length).map((n) => n.id);
  const downstream = (id: string) => outputs.get(id)!.map((e) => e.to);
  const depth = distances(
    supplies.length ? supplies : [ast.nodes[0]!.id],
    downstream,
  );
  const depthOf = (id: string) => depth.get(id) ?? Infinity;

  // Every pass either settles all loops or converts one tie, so this ends.
  for (let pass = 0; pass <= ast.nodes.length; pass++) {
    regroup();
    flips.clear();
    returning.clear();
    const members = new Map<string, string[]>();
    for (const n of ast.nodes) {
      const g = groupOf.get(n.id)!;
      members.set(g, [...(members.get(g) ?? []), n.id]);
    }
    const below = (g: string) =>
      unique(members.get(g)!.flatMap(downstream).map((id) => groupOf.get(id)!)).filter((x) => x !== g);
    const reach = new Map([...members.keys()].map((g) => [g, distances(below(g), below)]));
    const seen = new Set<string>();
    let changed = false;
    for (const g of members.keys()) {
      if (seen.has(g) || !reach.get(g)!.has(g)) continue;
      const loop = [...members.keys()].filter((o) => reach.get(g)!.has(o) && reach.get(o)!.has(g));
      for (const o of loop) seen.add(o);
      const inLoop = new Set(loop.flatMap((o) => members.get(o)!));
      const tied = loop.filter((o) => members.get(o)!.some((id) => lateral.has(id) && type.get(id) === "bus_tie"));
      // A ring without a tie hangs from the section its infeed reaches first.
      const buses = [...inLoop].filter(isBus);
      const nearest = Math.min(...buses.map(depthOf));
      const anchors = new Set(
        tied.length
          ? tied.flatMap((o) => members.get(o)!)
          : buses.length > 1
            ? buses.filter((b) => depthOf(b) === nearest).slice(0, 1)
            : [],
      );
      if (!anchors.size) continue;
      const inner = edges.filter((e) => inLoop.has(e.from) && inLoop.has(e.to));
      const near = (id: string) =>
        inner.flatMap((e) => (e.from === id ? [e.to] : e.to === id ? [e.from] : []));
      const free = [...inLoop].filter((id) => !anchors.has(id));
      const pending = new Set(free);
      for (const start of free) {
        if (!pending.has(start)) continue;
        const part = [...distances([start], (id) => near(id).filter((o) => !anchors.has(o))).keys()];
        for (const id of part) pending.delete(id);
        const inPart = new Set(part);
        if (!part.some(isBus) && tied.length) {
          const fed = part.some((id) => inputs.get(id)!.some((e) => !inLoop.has(e.from)));
          if (fed) {
            // A changeover with its own standby source is an incomer: it stays
            // above the section it feeds and takes its other supply from the bar.
            for (const e of inner) if (inPart.has(e.to) && anchors.has(e.from)) returning.add(e);
          } else {
            // The tie bypasses this path, so its two sections are not peers.
            for (const o of tied) for (const id of members.get(o)!)
              if (lateral.delete(id) && type.get(id) === "bus_tie") upright.add(id);
            changed = true;
          }
          continue;
        }
        // Open the ring at the point furthest from the infeed.
        const far = distances(part.filter((id) => near(id).some((o) => anchors.has(o))), (id) =>
          near(id).filter((o) => inPart.has(o)));
        const height = (id: string) => (anchors.has(id) ? -1 : far.get(id)!);
        for (const e of inner) {
          if (!inPart.has(e.from) && !inPart.has(e.to)) continue;
          const drop = height(e.from) - height(e.to) || order.get(e.from)! - order.get(e.to)!;
          flips.set(e, drop > 0);
        }
        for (const id of part) {
          if (lateral.has(id) || !SWITCHGEAR.has(type.get(id)!) || !isInline(id)) continue;
          const a = inputs.get(id)![0]!.from, b = outputs.get(id)![0]!.to;
          if (a !== b && isBus(a) && isBus(b) && !anchors.has(a) && !anchors.has(b) &&
            height(a) === height(b) && height(id) > height(a)) {
            lateral.add(id);
            changed = true;
          }
        }
      }
      if (changed) break;
    }
    if (!changed) break;
  }

  // Greedy acyclic selection. Connections that lead away from a source are
  // admitted first, so whatever is left out is the return leg of its loop.
  const g = (id: string) => groupOf.get(id)!;
  const candidates = edges
    .filter((e) => g(e.from) !== g(e.to) && !returning.has(e))
    .map((edge) => {
      const flipped = flips.get(edge) ?? false;
      return {
        edge, flipped,
        hi: flipped ? edge.to : edge.from,
        lo: flipped ? edge.from : edge.to,
        settled: flips.has(edge) || depthOf(edge.to) > depthOf(edge.from),
      };
    })
    .sort((a, b) => Number(b.settled) - Number(a.settled));
  const next = new Map(ast.nodes.map((n) => [g(n.id), [] as string[]]));
  const links: OrientedLink[] = [];
  const feedback: SLDConnection[] = [...returning];
  for (const { edge, hi, lo, flipped } of candidates) {
    if (distances([g(lo)], (id) => next.get(id)!).has(g(hi))) {
      feedback.push(edge);
      continue;
    }
    next.get(g(hi))!.push(g(lo));
    links.push({ edge, hi, lo, flipped });
  }
  feedback.push(...power.filter((e) => e.from === e.to));
  links.sort((a, b) => edges.indexOf(a.edge) - edges.indexOf(b.edge));

  const rank = compactRanks([...next.keys()], links.map((l) => [g(l.hi), g(l.lo)] as const));
  const flippedLinks = new Set(links.filter((l) => l.flipped).map((l) => l.edge));
  const inverted = new Set(
    ast.nodes
      .filter((n) => {
        const own = [...inputs.get(n.id)!, ...outputs.get(n.id)!];
        return !isBus(n.id) && !lateral.has(n.id) && own.length > 0 && own.every((e) => flippedLinks.has(e));
      })
      .map((n) => n.id),
  );
  return {
    levels: new Map(ast.nodes.map((n) => [n.id, rank.get(g(n.id))!])),
    links, feedback, lateral, upright, inverted,
  };
}

/** Longest-path ranks, then slide loosely attached groups toward their load. */
function compactRanks(ids: string[], pairs: (readonly [string, string])[]): Map<string, number> {
  const rank = new Map(ids.map((id) => [id, 0]));
  for (let pass = 0; pass < ids.length; pass++) {
    let moved = false;
    for (const [hi, lo] of pairs)
      if (rank.get(lo)! <= rank.get(hi)!) {
        rank.set(lo, rank.get(hi)! + 1);
        moved = true;
      }
    if (!moved) break;
  }
  // A short standby supply or a whole PV string otherwise floats at the top of
  // the sheet, many rows above the bus it feeds. Each shift strictly shortens
  // the total conductor length, which bounds the loop.
  const slack = (p: readonly [string, string]) => rank.get(p[1])! - rank.get(p[0])! - 1;
  for (let pass = 0; pass < ids.length * 2; pass++) {
    const cluster = new Map(ids.map((id) => [id, id]));
    const root = (id: string): string => {
      let r = id;
      while (cluster.get(r) !== r) r = cluster.get(r)!;
      return r;
    };
    for (const p of pairs) if (slack(p) === 0) cluster.set(root(p[1]), root(p[0]));
    const loose = pairs.filter((p) => root(p[0]) !== root(p[1]));
    const target = ids.filter((id) => root(id) === id).find((c) => {
      const out = loose.filter((p) => root(p[0]) === c).length;
      return out > loose.filter((p) => root(p[1]) === c).length;
    });
    if (target === undefined) break;
    const shift = Math.min(...loose.filter((p) => root(p[0]) === target).map(slack));
    for (const id of ids.filter((id) => root(id) === target)) rank.set(id, rank.get(id)! + shift);
  }
  const used = unique([...rank.values()]).sort((a, b) => a - b);
  return new Map(ids.map((id) => [id, used.indexOf(rank.get(id)!)]));
}
