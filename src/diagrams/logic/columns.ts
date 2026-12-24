import type { LogicGateAST, LogicGateNode } from "../../core/types";

/** Clock/enable argument position of each storage element; -1 when it has none. */
const STORAGE_CLOCK: Partial<Record<LogicGateNode["gateType"], number>> = {
  DFF: 1, JKFF: 1, TFF: 1, LATCH_D: 1, SRFF: -1, LATCH_SR: -1, COUNTER: -1, SHIFT_REG: -1,
};

export const signalId = (input: string): string => input.replace(/^~/, "");

export interface GateLink {
  from: string;
  to: string;
  /** Input position on `to`. */
  pin: number;
  /** Closes a loop: drawn right-to-left and ignored when choosing columns. */
  feedback: boolean;
}

export interface GateColumns {
  /** Drawing order derived from connectivity, not from ids or line order. */
  order: string[];
  /** Gate id to column. Inputs occupy column 0, so gates start at 1. */
  column: Map<string, number>;
  links: GateLink[];
}

/** Outputs first, then each gate's drivers in pin order. */
function structuralOrder(ast: LogicGateAST, gates: Map<string, LogicGateNode>): string[] {
  const seen = new Set<string>();
  // Gates that reach no declared output keep their authored order at the end.
  for (const root of [...ast.outputs.map(o => o.from), ...ast.gates.map(g => g.id)]) {
    const stack = [root];
    while (stack.length) {
      const id = stack.pop()!;
      const gate = gates.get(id);
      if (!gate || seen.has(id)) continue;
      seen.add(id);
      for (const input of [...gate.inputs].reverse()) stack.push(signalId(input));
    }
  }
  return [...seen];
}

/** Every gate reachable from `starts`, walking `next` while `through` allows it. */
function reach(starts: string[], next: (id: string) => string[], through: (id: string) => boolean): Set<string> {
  const found = new Set<string>();
  const stack = [...starts];
  while (stack.length) {
    for (const id of next(stack.pop()!)) {
      if (found.has(id)) continue;
      found.add(id);
      if (through(id)) stack.push(id);
    }
  }
  return found;
}

/**
 * Mark the links that close loops.
 *
 * State feedback is found from the circuit itself: storage elements that hold
 * their own state and share a clock and module form one register bank, and the
 * bank's outputs are fed back wherever they enter its next-state logic. What
 * remains are cross-coupled pairs (a latch, drawn stacked) and other rings.
 */
function markFeedback(order: string[], gates: Map<string, LogicGateNode>, links: GateLink[]): void {
  const forward = new Map(order.map(id => [id, [] as GateLink[]]));
  const backward = new Map(order.map(id => [id, [] as GateLink[]]));
  for (const link of links) {
    forward.get(link.from)!.push(link);
    backward.get(link.to)!.push(link);
  }
  const consumers = (id: string) => forward.get(id)!.map(l => l.to);
  const drivers = (id: string) => backward.get(id)!.map(l => l.from);
  const stores = (id: string) => gates.get(id)!.gateType in STORAGE_CLOCK;

  const banks = new Map<string, string[]>();
  for (const id of order) {
    if (!stores(id) || !reach([id], consumers, () => true).has(id)) continue;
    const gate = gates.get(id)!;
    const clock = gate.inputs[STORAGE_CLOCK[gate.gateType]!];
    const key = clock === undefined ? `self ${id}` : `${gate.moduleId ?? ""} ${clock}`;
    banks.set(key, [...(banks.get(key) ?? []), id]);
  }
  for (const bank of banks.values()) {
    const nextState = reach(bank, drivers, id => !stores(id));
    for (const id of bank) for (const link of forward.get(id)!) {
      if (link.to === id || (!stores(link.to) && nextState.has(link.to))) link.feedback = true;
    }
  }

  for (const link of links) {
    if (link.from === link.to) link.feedback = true;
    if (stores(link.from) || stores(link.to)) continue;
    if (consumers(link.to).includes(link.from)) link.feedback = true;
  }

  // Any ring left over is opened where a depth-first walk returns to its path.
  const state = new Map<string, "open" | "done">();
  for (const root of order) {
    if (state.has(root)) continue;
    state.set(root, "open");
    const path = [{ id: root, next: 0 }];
    while (path.length) {
      const top = path[path.length - 1]!;
      const link = forward.get(top.id)![top.next++];
      if (!link) {
        state.set(top.id, "done");
        path.pop();
      } else if (!link.feedback) {
        if (state.get(link.to) === "open") link.feedback = true;
        else if (!state.has(link.to)) {
          state.set(link.to, "open");
          path.push({ id: link.to, next: 0 });
        }
      }
    }
  }
}

/** Assign every gate a left-to-right column. */
export function assignColumns(ast: LogicGateAST): GateColumns {
  const gates = new Map(ast.gates.map(g => [g.id, g]));
  const order = structuralOrder(ast, gates);
  const position = new Map(order.map((id, i) => [id, i]));
  const links: GateLink[] = order.flatMap(id => gates.get(id)!.inputs.flatMap((input, pin) =>
    gates.has(signalId(input)) ? [{ from: signalId(input), to: id, pin, feedback: false }] : []))
    .sort((a, b) => position.get(a.from)! - position.get(b.from)! || position.get(a.to)! - position.get(b.to)! || a.pin - b.pin);
  markFeedback(order, gates, links);

  // Longest path over the now loop-free links, in topological order.
  const forward = links.filter(l => !l.feedback);
  const outgoing = new Map(order.map(id => [id, [] as string[]]));
  const waiting = new Map(order.map(id => [id, 0]));
  for (const { from, to } of forward) {
    outgoing.get(from)!.push(to);
    waiting.set(to, waiting.get(to)! + 1);
  }
  const column = new Map(order.map(id => [id, 1]));
  const sorted = order.filter(id => waiting.get(id) === 0);
  for (const id of sorted) for (const to of outgoing.get(id)!) {
    column.set(to, Math.max(column.get(to)!, column.get(id)! + 1));
    waiting.set(to, waiting.get(to)! - 1);
    if (waiting.get(to) === 0) sorted.push(to);
  }

  // A module's early gates move right, up to their consumers, when that makes
  // its frame narrower. The other frames then get those columns to themselves.
  // Rightmost modules go first: moving them frees their drivers to follow.
  const modules = (ast.modules ?? []).map(module => sorted.filter(id => gates.get(id)!.moduleId === module.id))
    .filter(members => members.length)
    .map(members => ({ members, last: Math.max(...members.map(id => column.get(id)!)) }))
    .sort((a, b) => b.last - a.last);
  for (const { members, last } of modules) {
    const latest = new Map<string, number>();
    for (const id of [...members].reverse()) {
      latest.set(id, Math.min(last, ...outgoing.get(id)!.map(to => (latest.get(to) ?? column.get(to)!) - 1)));
    }
    const first = Math.min(...latest.values());
    for (const id of members) column.set(id, Math.max(column.get(id)!, first));
  }
  return { order, column, links };
}
