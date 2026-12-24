import type { BlockEdge, BlockRole } from "../../core/types";
import type { BlockDiagramAST } from "./parser";

export type FlowKind = "block" | "sum" | "signal" | "port";

export interface FlowNode {
  id: string;
  kind: FlowKind;
  label: string;
  role: BlockRole;
  route?: "above" | "below";
}

export interface FlowEdge {
  index: number;
  from: string;
  to: string;
  source: BlockEdge;
  /** Closes a loop: drawn against the reading direction. */
  back: boolean;
  /** Lies on the main left-to-right signal path. */
  spine: boolean;
  /** Sign at the summing junction this edge enters. */
  sign?: "+" | "-";
}

export interface FlowGraph {
  nodes: Map<string, FlowNode>;
  edges: FlowEdge[];
  outs: Map<string, FlowEdge[]>;
  ins: Map<string, FlowEdge[]>;
  /** Column of every connected node that is not on a return path. */
  rank: Map<string, number>;
  /** Blocks that only carry a signal back to an earlier stage. */
  returns: Map<string, "above" | "below">;
  spine: Set<string>;
  /** Declared but not wired to anything, in declaration order. */
  orphans: FlowNode[];
}

const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function collectNodes(ast: BlockDiagramAST): {
  nodes: Map<string, FlowNode>;
  orphans: FlowNode[];
} {
  const connected = new Set(ast.connections.flatMap((e) => [e.from, e.to]));
  const sources = new Set(ast.connections.map((e) => e.from));
  const targets = new Set(ast.connections.map((e) => e.to));
  const declared: FlowNode[] = [
    ...ast.blocks.map((b): FlowNode => ({
      id: b.id,
      kind: "block",
      label: b.label,
      role: b.role ?? "generic",
      route: b.route,
    })),
    ...ast.sums.map((s): FlowNode => ({ id: s.id, kind: "sum", label: "", role: "generic" })),
    ...(ast.signals ?? []).map((s): FlowNode => ({
      id: s.id,
      kind: sources.has(s.id) === targets.has(s.id) ? "signal" : "port",
      label: s.label,
      role: "generic",
    })),
  ];
  const nodes = new Map(declared.filter((n) => connected.has(n.id)).map((n) => [n.id, n]));
  for (const id of connected) {
    if (!nodes.has(id)) nodes.set(id, { id, kind: "port", label: id, role: "generic" });
  }
  return { nodes, orphans: declared.filter((n) => !connected.has(n.id)) };
}

function reachability(ids: string[], outs: Map<string, FlowEdge[]>): Map<string, Set<string>> {
  return new Map(
    ids.map((id) => {
      const seen = new Set<string>();
      const stack = [id];
      while (stack.length) {
        for (const e of outs.get(stack.pop()!)!) {
          if (!seen.has(e.to)) {
            seen.add(e.to);
            stack.push(e.to);
          }
        }
      }
      return [id, seen];
    })
  );
}

/**
 * How unnatural it is to draw an edge against the reading direction. A
 * measurement or a subtracted input is what a control engineer expects to see
 * coming back; an edge leaving the diagram's input never is.
 */
function returnCost(edge: FlowEdge, nodes: Map<string, FlowNode>): number {
  const from = nodes.get(edge.from)!;
  const to = nodes.get(edge.to)!;
  let cost = 1;
  if (edge.sign === "-") cost *= 0.4;
  if (from.route) cost *= 0.3;
  if (from.role === "sensor") cost *= 0.45;
  if (to.role === "input" || to.role === "reference") cost *= 0.4;
  if (from.role === "input" || from.role === "reference") cost *= 3;
  if (to.role === "output") cost *= 3;
  return cost;
}

/** Pick the edges that close loops, independent of declaration order. */
function markBackEdges(
  nodes: Map<string, FlowNode>,
  edges: FlowEdge[],
  outs: Map<string, FlowEdge[]>
): void {
  const ids = [...nodes.keys()].sort(byId);
  const reach = reachability(ids, outs);
  const done = new Set<string>();
  for (const seed of ids) {
    if (done.has(seed) || !reach.get(seed)!.has(seed)) continue;
    const loop = ids.filter(
      (id) => id === seed || (reach.get(seed)!.has(id) && reach.get(id)!.has(seed))
    );
    loop.forEach((id) => done.add(id));
    const inLoop = new Set(loop);
    const inner = edges.filter((e) => inLoop.has(e.from) && inLoop.has(e.to));
    const balance = (id: string): number =>
      inner.filter((e) => e.from === id).length - inner.filter((e) => e.to === id).length;
    let roots = loop.filter((id) => edges.some((e) => e.to === id && !inLoop.has(e.from)));
    if (!roots.length) {
      const score = (id: string): number =>
        balance(id) + (["input", "reference"].includes(nodes.get(id)!.role) ? 100 : 0);
      roots = [[...loop].sort((a, b) => score(b) - score(a) || byId(a, b))[0]!];
    }
    const depth = new Map(roots.map((id) => [id, 0]));
    const queue = [...roots];
    for (let i = 0; i < queue.length; i++) {
      const next = inner.filter((e) => e.from === queue[i]).map((e) => e.to).sort(byId);
      for (const id of next) {
        if (depth.has(id)) continue;
        depth.set(id, depth.get(queue[i]!)! + 1);
        queue.push(id);
      }
    }
    // Lay the edges that must read forwards first; one that would close a loop
    // over those already laid is a return.
    const cost = new Map(inner.map((e) => [e, returnCost(e, nodes)]));
    const downstream = (e: FlowEdge): number => (depth.get(e.from)! < depth.get(e.to)! ? 0 : 1);
    const after = new Map(loop.map((id) => [id, new Set<string>()]));
    for (const e of [...inner].sort((a, b) =>
      cost.get(b)! - cost.get(a)! || downstream(a) - downstream(b) ||
      depth.get(a.from)! - depth.get(b.from)! || byId(a.from, b.from) || byId(a.to, b.to))) {
      if (e.from === e.to || after.get(e.to)!.has(e.from)) continue;
      const gained = [e.to, ...after.get(e.to)!];
      for (const id of loop) {
        if (id === e.from || after.get(id)!.has(e.from)) {
          for (const next of gained) after.get(id)!.add(next);
        }
      }
    }
    const order = [...loop].sort((a, b) =>
      after.get(b)!.size - after.get(a)!.size || depth.get(a)! - depth.get(b)! || byId(a, b));

    // Move one node at a time to the slot that leaves the cheapest set of
    // edges pointing backwards; stops at the first pass with no improvement.
    for (let pass = 0; pass < 12; pass++) {
      let moved = false;
      for (const id of [...order]) {
        const at = order.indexOf(id);
        order.splice(at, 1);
        const touching = inner.filter((e) => (e.from === id) !== (e.to === id));
        const position = new Map(order.map((other, i) => [other, i]));
        const costAt = (slot: number): number =>
          touching.reduce((sum, e) => {
            const other = position.get(e.from === id ? e.to : e.from)!;
            const backwards = e.from === id ? other < slot : other >= slot;
            return backwards ? sum + cost.get(e)! : sum;
          }, 0);
        let best = at;
        let bestCost = costAt(at);
        for (let slot = 0; slot <= order.length; slot++) {
          const c = costAt(slot);
          if (c < bestCost - 1e-9) {
            best = slot;
            bestCost = c;
          }
        }
        order.splice(best, 0, id);
        if (best !== at) moved = true;
      }
      if (!moved) break;
    }
    const position = new Map(order.map((id, i) => [id, i]));
    for (const e of inner) e.back = position.get(e.from)! >= position.get(e.to)!;
  }
}

/**
 * Blocks whose every output closes a loop sit under (or over) the forward
 * path, as in a textbook control diagram. Follow the chain upstream as long as
 * it is a private return leg, i.e. until the block that also drives the
 * forward path.
 */
function findReturns(graph: {
  nodes: Map<string, FlowNode>;
  outs: Map<string, FlowEdge[]>;
  ins: Map<string, FlowEdge[]>;
}): Map<string, "above" | "below"> {
  const { nodes, outs, ins } = graph;
  const returns = new Map<string, "above" | "below">();
  const feeder = (id: string): string | undefined => {
    const from = new Set(ins.get(id)!.filter((e) => !e.back).map((e) => e.from));
    return from.size === 1 ? [...from][0] : undefined;
  };
  for (const node of nodes.values()) {
    const out = outs.get(node.id)!;
    if (node.kind !== "block" || !out.length || !out.every((e) => e.back)) continue;
    if (ins.get(node.id)!.some((e) => e.back)) continue;
    const source = feeder(node.id);
    if (source === undefined || out.every((e) => e.to === source)) continue;
    const chain = [node.id];
    let pickoff: string | undefined = source;
    while (pickoff !== undefined && outs.get(pickoff)!.every((e) => chain.includes(e.to))) {
      if (nodes.get(pickoff)!.kind !== "block") {
        pickoff = undefined;
        break;
      }
      chain.push(pickoff);
      pickoff = feeder(pickoff);
    }
    const side = node.route ?? "below";
    for (const id of pickoff === undefined ? [node.id] : chain) returns.set(id, side);
  }
  return returns;
}

function rankNodes(
  ids: string[],
  outs: Map<string, FlowEdge[]>,
  ins: Map<string, FlowEdge[]>,
  inFlow: (id: string) => boolean
): Map<string, number> {
  const forwardOut = (id: string): FlowEdge[] =>
    outs.get(id)!.filter((e) => !e.back && inFlow(e.to));
  const forwardIn = (id: string): FlowEdge[] =>
    ins.get(id)!.filter((e) => !e.back && inFlow(e.from));
  const waiting = new Map(ids.map((id) => [id, forwardIn(id).length]));
  const order = ids.filter((id) => waiting.get(id) === 0);
  const rank = new Map(ids.map((id) => [id, 0]));
  for (let i = 0; i < order.length; i++) {
    for (const e of forwardOut(order[i]!)) {
      rank.set(e.to, Math.max(rank.get(e.to)!, rank.get(e.from)! + 1));
      waiting.set(e.to, waiting.get(e.to)! - 1);
      if (waiting.get(e.to) === 0) order.push(e.to);
    }
  }
  // Slack goes upstream: an auxiliary source stands next to what it feeds.
  for (const id of [...order].reverse()) {
    const out = forwardOut(id);
    // Inputs that feed nothing else will follow; only shared ones hold it back.
    const held = forwardIn(id).filter((e) => forwardOut(e.from).some((o) => o.to !== id));
    if (out.length && out.length >= held.length) {
      rank.set(id, Math.min(...out.map((e) => rank.get(e.to)!)) - 1);
    }
  }
  const first = Math.min(0, ...rank.values());
  for (const id of ids) rank.set(id, rank.get(id)! - first);
  return rank;
}

function findSpine(
  nodes: Map<string, FlowNode>,
  rank: Map<string, number>,
  outs: Map<string, FlowEdge[]>
): Set<string> {
  const worth = (id: string): number => {
    const node = nodes.get(id)!;
    const extra = node.kind === "sum" ? 8 : ["in", "out"].includes(id) ? 5 : 0;
    const flow = ["input", "plant", "output"].includes(node.role) ? 2 : 0;
    // Given a choice, the main line is what is processed, not what supervises it.
    if (node.role === "sensor") return 20;
    if (node.role === "controller") return 30;
    return 100 + extra + flow;
  };
  const ordered = [...rank.keys()].sort((a, b) => rank.get(b)! - rank.get(a)! || byId(a, b));
  const best = new Map<string, { score: number; via?: FlowEdge }>();
  for (const id of ordered) {
    let choice: { score: number; via?: FlowEdge } = { score: 0 };
    for (const e of outs.get(id)!) {
      if (e.back || !rank.has(e.to)) continue;
      const score = best.get(e.to)!.score - (rank.get(e.to)! - rank.get(id)! - 1) * 40;
      if (score > choice.score || !choice.via) choice = { score, via: e };
    }
    best.set(id, { score: choice.score + worth(id), via: choice.via });
  }
  const spine = new Set<string>();
  let at: string | undefined = ordered.length
    ? ordered.reduce((a, b) => (best.get(b)!.score > best.get(a)!.score ? b : a))
    : undefined;
  while (at !== undefined) {
    spine.add(at);
    const via: FlowEdge | undefined = best.get(at)!.via;
    if (via) via.spine = true;
    at = via?.to;
  }
  return spine;
}

export function analyseFlow(ast: BlockDiagramAST): FlowGraph {
  const { nodes, orphans } = collectNodes(ast);
  const edges = ast.connections.map((source, index): FlowEdge => ({
    index,
    from: source.from,
    to: source.to,
    source,
    back: source.from === source.to,
    spine: false,
  }));
  const outs = new Map([...nodes.keys()].map((id) => [id, [] as FlowEdge[]]));
  const ins = new Map([...nodes.keys()].map((id) => [id, [] as FlowEdge[]]));
  for (const e of edges) {
    outs.get(e.from)!.push(e);
    ins.get(e.to)!.push(e);
  }
  // Terms describe incoming pins in connection declaration order. Signal names
  // are labels and need not match the upstream block ID.
  for (const sum of ast.sums) {
    ins.get(sum.id)?.forEach((e, i) => {
      e.sign = sum.inputs[i]?.startsWith("-") ? "-" : "+";
    });
  }
  markBackEdges(nodes, edges, outs);
  const returns = findReturns({ nodes, outs, ins });
  const flowIds = [...nodes.keys()].filter((id) => !returns.has(id));
  const rank = rankNodes(flowIds, outs, ins, (id) => !returns.has(id));
  const spine = findSpine(nodes, rank, outs);
  return { nodes, edges, outs, ins, rank, returns, spine, orphans };
}
