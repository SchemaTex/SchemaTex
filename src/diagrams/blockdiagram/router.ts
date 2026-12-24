import { checkRenderBudget } from "../../core/budget";

/** Lattice coordinates; the layout owns the pixel pitch. */
export interface LatticePoint {
  x: number;
  y: number;
}

export interface LatticeBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Terminal {
  /** Point on the node outline. */
  at: LatticePoint;
  /** Outward direction. */
  dx: number;
  dy: number;
  cost: number;
}

export interface WireRequest {
  id: number;
  starts: Terminal[];
  goals: Terminal[];
  /** Column the vertical run should sit close to. */
  riseNear?: number;
  /** Rows the wire belongs in; straying outside is possible but expensive. */
  corridor?: { top: number; bottom: number };
}

/** One signal: the first wire leaves the block, the rest tap that wire. */
export interface NetRequest {
  wires: WireRequest[];
}

export interface RoutedWire {
  id: number;
  points: LatticePoint[];
  goal: Terminal;
  /** Where the wire taps an earlier wire of the same signal. */
  tap?: LatticePoint;
}

export interface RoutingResult {
  wires: Map<number, RoutedWire>;
  /** Wires that had to share a run with another signal. */
  shared: number;
}

const BEND = 3;
const CROSS = 9;
const SHARED = 60;
const STRAY = 2;
const NONE = 0;

interface Trace {
  wire: RoutedWire;
  cells: number[];
  cost: number;
  crossings: number;
  shared: number;
}

export function routeNets(
  boxes: LatticeBox[],
  bounds: LatticeBox,
  nets: NetRequest[]
): RoutingResult {
  const width = bounds.right - bounds.left + 1;
  const height = bounds.bottom - bounds.top + 1;
  const size = width * height;
  const cellOf = (p: LatticePoint): number =>
    (p.y - bounds.top) * width + (p.x - bounds.left);
  const pointOf = (cell: number): LatticePoint => ({
    x: (cell % width) + bounds.left,
    y: Math.floor(cell / width) + bounds.top,
  });

  const wall = new Uint8Array(size);
  for (const box of boxes) {
    for (let y = box.top; y <= box.bottom; y++) {
      for (let x = box.left; x <= box.right; x++) wall[cellOf({ x, y })] = 1;
    }
  }

  // A pin with only one possible place keeps the cell in front of it clear.
  const reserved = new Int32Array(size);
  nets.forEach((net, i) => {
    for (const wire of net.wires) {
      for (const pins of [wire.starts, wire.goals]) {
        const best = pins.filter((t) => t.cost === 0);
        if (best.length === 1) {
          const t = best[0]!;
          reserved[cellOf({ x: t.at.x + t.dx, y: t.at.y + t.dy })] = i + 1;
        }
      }
    }
  });

  // owner[0]: signal running horizontally through a cell; owner[1]: vertically.
  const owner = [new Int32Array(size), new Int32Array(size)] as const;
  const claim = (trace: Trace, net: number): void => {
    const { cells } = trace;
    for (let i = 1; i < cells.length; i++) {
      const axis = Math.abs(cells[i]! - cells[i - 1]!) === 1 ? 0 : 1;
      owner[axis][cells[i]!] = net;
      owner[axis][cells[i - 1]!] = net;
    }
  };

  const conflicts = (cells: number[], net: number): { crossings: number; shared: number } => {
    let crossings = 0;
    let shared = 0;
    for (let i = 1; i < cells.length - 1; i++) {
      const before = Math.abs(cells[i]! - cells[i - 1]!) === 1 ? 0 : 1;
      const after = Math.abs(cells[i + 1]! - cells[i]!) === 1 ? 0 : 1;
      const taken = (axis: 0 | 1): boolean =>
        owner[axis][cells[i]!] !== NONE && owner[axis][cells[i]!] !== net;
      if (taken(before) || taken(after)) shared++;
      else if (taken(before ? 0 : 1)) crossings++;
    }
    return { crossings, shared };
  };

  const distance = new Float64Array(size * 2);
  const previous = new Int32Array(size * 2);
  const heapState: number[] = [];
  const heapKey: number[] = [];
  const push = (state: number, key: number): void => {
    let i = heapState.length;
    heapState.push(state);
    heapKey.push(key);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heapKey[parent]! <= key) break;
      heapState[i] = heapState[parent]!;
      heapKey[i] = heapKey[parent]!;
      i = parent;
    }
    heapState[i] = state;
    heapKey[i] = key;
  };
  const pop = (): { state: number; key: number } => {
    const top = { state: heapState[0]!, key: heapKey[0]! };
    const state = heapState.pop()!;
    const key = heapKey.pop()!;
    const n = heapState.length;
    if (n) {
      let i = 0;
      for (;;) {
        let child = i * 2 + 1;
        if (child >= n) break;
        if (child + 1 < n && heapKey[child + 1]! < heapKey[child]!) child++;
        if (heapKey[child]! >= key) break;
        heapState[i] = heapState[child]!;
        heapKey[i] = heapKey[child]!;
        i = child;
      }
      heapState[i] = state;
      heapKey[i] = key;
    }
    return top;
  };

  const search = (
    wire: WireRequest,
    net: number,
    tree: Trace[],
    soft: boolean
  ): Trace | undefined => {
    distance.fill(Infinity);
    previous.fill(-1);
    heapState.length = 0;
    heapKey.length = 0;
    const goals = new Map<number, Terminal>();
    let goalLeft = Infinity, goalRight = -Infinity, goalTop = Infinity, goalBottom = -Infinity;
    for (const t of wire.goals) {
      const front = { x: t.at.x + t.dx, y: t.at.y + t.dy };
      const state = cellOf(front) * 2 + (t.dx ? 0 : 1);
      const known = goals.get(state);
      if (!known || known.cost > t.cost) goals.set(state, t);
      goalLeft = Math.min(goalLeft, front.x);
      goalRight = Math.max(goalRight, front.x);
      goalTop = Math.min(goalTop, front.y);
      goalBottom = Math.max(goalBottom, front.y);
    }
    const guess = (cell: number): number => {
      const x = (cell % width) + bounds.left;
      const y = Math.floor(cell / width) + bounds.top;
      return (
        Math.max(0, goalLeft - x, x - goalRight) + Math.max(0, goalTop - y, y - goalBottom)
      );
    };
    // With no wire to tap, a load goes back to the block and may retrace its own signal.
    const restart = soft && !tree.length;
    // Cost of running through a cell along an axis; undefined when impossible.
    const enter = (cell: number, axis: 0 | 1): number | undefined => {
      if (wall[cell]) return undefined;
      const along = owner[axis][cell]!;
      const across = owner[axis ? 0 : 1][cell]!;
      let cost = 0;
      if (along === net || across === net) {
        if (!restart) return undefined;
        cost += SHARED;
      }
      if (along !== NONE && along !== net) {
        if (!soft) return undefined;
        cost += SHARED;
      }
      if (across !== NONE && across !== net) cost += CROSS;
      const pin = reserved[cell]!;
      if (pin !== NONE && pin !== net) cost += CROSS;
      return cost;
    };
    const canTurn = (cell: number): boolean => {
      const free = (o: number): boolean => o === NONE || o === net;
      if (soft) return true;
      return free(owner[0][cell]!) && free(owner[1][cell]!) && free(reserved[cell]!);
    };
    const seed = (state: number, cost: number): void => {
      if (cost < distance[state]!) {
        distance[state] = cost;
        push(state, cost + guess(state >> 1));
      }
    };

    const origin = new Map<number, Terminal>();
    if (!tree.length) {
      for (const t of wire.starts) {
        const cell = cellOf({ x: t.at.x + t.dx, y: t.at.y + t.dy });
        const axis = t.dx ? 0 : 1;
        const toll = enter(cell, axis);
        if (toll === undefined) continue;
        const state = cell * 2 + axis;
        if (toll + t.cost < distance[state]!) origin.set(state, t);
        seed(state, toll + t.cost);
      }
    } else {
      for (const branch of tree) {
        // Keep the arrowhead, and the first step out of the block, untapped.
        const last = branch.cells.length - 1;
        const roomy = last >= 6;
        for (let i = roomy ? 2 : 1; i <= last - 2; i++) {
          const cell = branch.cells[i]!;
          if (!canTurn(cell)) continue;
          for (const axis of [0, 1] as const) {
            const state = cell * 2 + axis;
            if (owner[axis][cell] === net) seed(state, 1 + i * 0.12);
            // The wire already runs past the pin: tap it right there.
            else if (goals.has(state)) seed(state, 1 + i * 0.12 + BEND);
          }
        }
      }
    }

    let finish = -1;
    let finishCost = Infinity;
    let steps = 0;
    while (heapState.length) {
      if ((++steps & 4095) === 0 && !checkRenderBudget("block diagram routing")) break;
      const { state, key } = pop();
      if (key >= finishCost) break;
      const cell = state >> 1;
      const axis = (state & 1) as 0 | 1;
      const cost = distance[state]!;
      if (key > cost + guess(cell) + 1e-9) continue;
      const goal = goals.get(state);
      if (goal && cost + goal.cost < finishCost) {
        finish = state;
        finishCost = cost + goal.cost;
      }
      const x = cell % width;
      const y = Math.floor(cell / width);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        if (x + dx < 0 || x + dx >= width || y + dy < 0 || y + dy >= height) continue;
        const nextAxis = dx ? 0 : 1;
        if (nextAxis !== axis && !canTurn(cell)) continue;
        const next = cell + dx + dy * width;
        const toll = enter(next, nextAxis);
        if (toll === undefined) continue;
        const lean =
          nextAxis === 1 && wire.riseNear !== undefined
            ? Math.abs(x + bounds.left - wire.riseNear) * 0.02
            : 0;
        const row = y + dy + bounds.top;
        const stray =
          wire.corridor && (row < wire.corridor.top || row > wire.corridor.bottom) ? STRAY : 0;
        const total = cost + 1 + toll + lean + stray + (nextAxis !== axis ? BEND : 0);
        const nextState = next * 2 + nextAxis;
        if (total < distance[nextState]! - 1e-9) {
          distance[nextState] = total;
          previous[nextState] = state;
          push(nextState, total + guess(next));
        }
      }
    }
    if (finish < 0) return undefined;
    const goal = goals.get(finish)!;
    const cells: number[] = [cellOf(goal.at)];
    let first = finish;
    for (let s = finish; s >= 0; s = previous[s]!) {
      cells.push(s >> 1);
      first = s;
    }
    const start = origin.get(first);
    if (start) cells.push(cellOf(start.at));
    cells.reverse();
    return {
      wire: {
        id: wire.id,
        points: corners(cells.map(pointOf)),
        goal,
        tap: start ? undefined : pointOf(cells[0]!),
      },
      cells,
      cost: finishCost,
      ...conflicts(cells, net),
    };
  };

  const routed: Trace[][] = nets.map(() => []);
  const rebuild = (skip: number): void => {
    owner[0].fill(NONE);
    owner[1].fill(NONE);
    routed.forEach((traces, i) => {
      if (i !== skip) for (const t of traces) claim(t, i + 1);
    });
  };
  const routeNet = (i: number): Trace[] => {
    const traces: Trace[] = [];
    for (const wire of nets[i]!.wires) {
      const trace =
        search(wire, i + 1, traces, false) ??
        search(wire, i + 1, traces, true) ??
        search(wire, i + 1, [], true);
      if (!trace) continue;
      traces.push(trace);
      claim(trace, i + 1);
    }
    return traces;
  };
  const total = (traces: Trace[]): number =>
    traces.reduce((sum, t) => sum + t.cost, 0) + (traces.length ? 0 : Infinity);

  nets.forEach((_, i) => {
    rebuild(i);
    routed[i] = routeNet(i);
  });
  // Early wires were laid without knowing the later ones. Lift one signal at a
  // time and lay it again with everything else in place.
  const recount = (i: number): Trace[] => {
    rebuild(i);
    return routed[i]!.map((t) => {
      const now = conflicts(t.cells, i + 1);
      const base = t.cost - t.crossings * CROSS - t.shared * SHARED;
      return { ...t, ...now, cost: base + now.crossings * CROSS + now.shared * SHARED };
    });
  };
  for (let pass = 0; pass < 4; pass++) {
    let improved = false;
    for (let i = 0; i < nets.length; i++) {
      const now = recount(i);
      const crossed = now.some((t) => t.crossings || t.shared);
      if (!crossed && pass > 0) continue;
      const again = routeNet(i);
      if (again.length === nets[i]!.wires.length && total(again) < total(now) - 0.5) {
        routed[i] = again;
        improved = true;
      } else {
        routed[i] = now;
      }
    }
    if (!improved) break;
  }

  const wires = new Map<number, RoutedWire>();
  let shared = 0;
  nets.forEach((_, i) => {
    for (const t of recount(i)) {
      wires.set(t.wire.id, t.wire);
      shared += t.shared;
    }
  });
  return { wires, shared };
}

function corners(points: LatticePoint[]): LatticePoint[] {
  return points.filter((p, i) => {
    const a = points[i - 1];
    const b = points[i + 1];
    return !a || !b || !((a.x === p.x && p.x === b.x) || (a.y === p.y && p.y === b.y));
  });
}
