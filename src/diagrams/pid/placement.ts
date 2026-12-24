/**
 * Node coordinates. Works on two abstract axes so one implementation serves
 * both directions: `main` is the flow direction (x for LR), `cross` the other.
 */
export interface PlacementNode {
  id: string;
  /** Reserved space around the node centre, tag and hosted instruments included. */
  main: [number, number];
  cross: [number, number];
}

export interface PlacementEdge {
  from: string;
  to: string;
  major: boolean;
  /** Cross-axis distance `to - from` that draws this pipe straight or with one bend. */
  offset: number;
}

interface Row {
  positions: Map<string, { main: number; cross: number }>;
  main: number;
  cross: [number, number];
}

const CELL_GAP = 52;
/** Gap a small alignment nudge may shrink the cell gap to. */
const MIN_GAP = 36;
const NUDGE = 16;
const ROW_GAP = 58;
const CHANNEL_BASE = 46;
const CHANNEL_TRACK = 11;
const CHANNEL_MAX = 104;
const ROW_TRACK = 13;
/** Longest flow-to-cross ratio drawn as one row before the train is folded. */
const MAX_RATIO = 2.8;
const MAX_ROWS = 4;

export function placeNodes(
  nodes: PlacementNode[],
  rank: Map<string, number>,
  edges: PlacementEdge[]
): Map<string, { main: number; cross: number }> {
  const byRank = new Map<number, PlacementNode[]>();
  for (const node of nodes) {
    const r = rank.get(node.id)!;
    byRank.set(r, [...(byRank.get(r) ?? []), node]);
  }
  const columns = [...byRank.keys()].sort((a, b) => a - b).map((r) => byRank.get(r)!);

  let best = stackRows([placeRow(columns, edges)], []);
  for (let rows = 2; rows <= Math.min(MAX_ROWS, columns.length) && best.ratio > MAX_RATIO; rows++) {
    const breaks = chooseBreaks(columns, edges, rows);
    const slices = [...breaks, columns.length].map((end, i) => columns.slice(i ? breaks[i - 1] : 0, end));
    best = stackRows(slices.map((slice) => placeRow(slice, edges)), breaks.map((b) => crossingEdges(columns, edges, b)));
  }
  return best.positions;
}

/** Pipes that would have to pass between two rows when folding before column `at`. */
function crossingEdges(columns: PlacementNode[][], edges: PlacementEdge[], at: number): number {
  const before = new Set(columns.slice(0, at).flat().map((node) => node.id));
  return edges.filter((edge) => before.has(edge.from) !== before.has(edge.to)).length;
}

/** Fold points that balance the rows and cut the fewest pipes. */
function chooseBreaks(columns: PlacementNode[][], edges: PlacementEdge[], rows: number): number[] {
  const widths = columns.map((column) => columnSpan(column) + CHANNEL_BASE + CHANNEL_TRACK * 2);
  const total = widths.reduce((sum, width) => sum + width, 0);
  const cuts = columns.map((_, at) => (at ? crossingEdges(columns, edges, at) : 0));
  let best: number[] = [];
  let bestCost = Infinity;
  const extend = (breaks: number[]): void => {
    if (breaks.length === rows - 1) {
      const spans = [...breaks, columns.length].map((end, i) =>
        widths.slice(i ? breaks[i - 1] : 0, end).reduce((sum, width) => sum + width, 0)
      );
      const cost = Math.max(...spans) / total + breaks.reduce((sum, at) => sum + cuts[at]! * 0.05, 0);
      if (cost < bestCost) {
        best = breaks;
        bestCost = cost;
      }
      return;
    }
    for (let at = (breaks[breaks.length - 1] ?? 0) + 1; at < columns.length; at++) extend([...breaks, at]);
  };
  extend([]);
  return best;
}

function columnSpan(column: PlacementNode[]): number {
  return Math.max(...column.map((n) => n.main[1])) - Math.min(...column.map((n) => n.main[0]));
}

function placeRow(columns: PlacementNode[][], edges: PlacementEdge[]): Row {
  const columnOf = new Map(columns.flatMap((column, i) => column.map((node) => [node.id, i] as const)));
  const inRow = edges.filter((edge) => columnOf.has(edge.from) && columnOf.has(edge.to));
  const cross = new Map<string, number>();

  /** The one neighbour this node lines up with: main process pipe first, then the nearest column. */
  const alignment = (id: string, end: "from" | "to"): number | undefined => {
    const other = end === "to" ? "from" : "to";
    const candidates = inRow
      .filter((edge) =>
        edge[end] === id && cross.has(edge[other]) && columnOf.get(edge.from)! < columnOf.get(edge.to)!)
      .sort((a, b) =>
        Number(b.major) - Number(a.major) ||
        columnOf.get(a.to)! - columnOf.get(a.from)! - (columnOf.get(b.to)! - columnOf.get(b.from)!));
    const edge = candidates[0];
    if (!edge) return undefined;
    return end === "to" ? cross.get(edge.from)! + edge.offset : cross.get(edge.to)! - edge.offset;
  };

  const arrange = (column: PlacementNode[], wanted: (node: PlacementNode) => { at: number; weight: number }): void => {
    const taken: Array<[number, number]> = [];
    const requests = column
      .map((node, order) => ({ node, order, ...wanted(node) }))
      .sort((a, b) => b.weight - a.weight || a.order - b.order);
    for (const { node, at } of requests) {
      const [lo, hi] = node.cross;
      const options = [at, ...taken.flatMap(([start, end]) => [end + CELL_GAP - lo, start - CELL_GAP - hi])];
      const free = options
        .filter((y) => taken.every(([start, end]) => y + lo >= end + CELL_GAP - 0.01 || y + hi <= start - CELL_GAP + 0.01))
        .sort((a, b) => Math.abs(a - at) - Math.abs(b - at) || b - a)[0]!;
      const y = Math.round(free);
      cross.set(node.id, y);
      taken.push([y + lo, y + hi]);
    }
  };

  /** Remove jogs of a few px: nudge a node to where most of its pipes run straight. */
  const settle = (column: PlacementNode[]): void => {
    for (const node of column) {
      const at = cross.get(node.id)!;
      const targets = inRow.flatMap((edge) =>
        edge.to === node.id && edge.from !== node.id ? [{ y: cross.get(edge.from)! + edge.offset, major: edge.major }]
          : edge.from === node.id && edge.to !== node.id ? [{ y: cross.get(edge.to)! - edge.offset, major: edge.major }]
            : []);
      const straight = (y: number) => targets.reduce((sum, t) => sum + (t.y === y ? (t.major ? 2 : 1) : 0), 0);
      const fits = (y: number) => column.every((other) => other === node ||
        y + node.cross[0] >= cross.get(other.id)! + other.cross[1] + MIN_GAP ||
        y + node.cross[1] <= cross.get(other.id)! + other.cross[0] - MIN_GAP);
      const best = targets.map((t) => t.y)
        .filter((y) => Math.abs(y - at) <= NUDGE && fits(y))
        .sort((a, b) => straight(b) - straight(a) || Math.abs(a - at) - Math.abs(b - at))[0];
      if (best !== undefined && straight(best) > straight(at)) cross.set(node.id, best);
    }
  };

  const forward = () => {
    for (const column of columns) {
      arrange(column, (node) => {
        const at = alignment(node.id, "to");
        return { at: at ?? cross.get(node.id) ?? 0, weight: at === undefined ? 0 : 1 };
      });
    }
  };
  const backward = () => {
    for (const column of [...columns].reverse()) {
      arrange(column, (node) => {
        const fed = alignment(node.id, "to") !== undefined;
        const at = fed ? undefined : alignment(node.id, "from");
        return { at: at ?? cross.get(node.id)!, weight: fed ? 2 : at === undefined ? 0 : 1 };
      });
    }
  };
  forward();
  backward();
  forward();
  backward();
  for (const column of columns) settle(column);

  const positions: Row["positions"] = new Map();
  let cursor = 0;
  columns.forEach((column, i) => {
    const lead = Math.min(...column.map((node) => node.main[0]));
    const center = Math.round(cursor - lead);
    for (const node of column) positions.set(node.id, { main: center, cross: cross.get(node.id)! });
    // Pipes that turn in the channel after this column each need a track.
    const turning = inRow.filter((edge) => {
      const [a, b] = [columnOf.get(edge.from)!, columnOf.get(edge.to)!];
      return a === i || b === i + 1;
    }).length;
    cursor = center + Math.max(...column.map((node) => node.main[1])) +
      Math.min(CHANNEL_MAX, CHANNEL_BASE + CHANNEL_TRACK * turning);
  });
  const all = columns.flat();
  const last = columns[columns.length - 1]!;
  return {
    positions,
    main: positions.get(last[0]!.id)!.main + Math.max(...last.map((node) => node.main[1])),
    cross: [
      Math.min(...all.map((node) => cross.get(node.id)! + node.cross[0])),
      Math.max(...all.map((node) => cross.get(node.id)! + node.cross[1])),
    ],
  };
}

function stackRows(rows: Row[], cuts: number[]): { positions: Row["positions"]; ratio: number } {
  const positions: Row["positions"] = new Map();
  let cursor = 0;
  rows.forEach((row, i) => {
    const shift = cursor - row.cross[0];
    for (const [id, at] of row.positions) positions.set(id, { main: at.main, cross: at.cross + shift });
    cursor += row.cross[1] - row.cross[0];
    if (i < rows.length - 1) cursor += ROW_GAP + ROW_TRACK * cuts[i]!;
  });
  return { positions, ratio: Math.max(...rows.map((row) => row.main)) / cursor };
}
