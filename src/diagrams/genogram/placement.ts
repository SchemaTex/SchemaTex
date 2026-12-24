import type { LayoutGraph } from "./graph";
import { orderRows, siblingGroups, type RowOrder, type Separation } from "./ordering";
import { solvePlacement, type PlacementTerm } from "./placement-solver";

export interface PlacementSpacing {
  /** Preferred distance between two neighbours. */
  separation: Separation;
  /** Smallest readable distance, accepted between people the author placed by hand. */
  clearance: Separation;
}

/** How far partners may stand apart beyond their usual distance to keep a descent straight. */
const PARTNER_SLACK = 60;
/** Frames to try, as multiples of the fullest row's own width. */
const FRAMES = [1.01, 1.1, 1.2, 1.35, 1.6];

const WEIGHT = {
  /** A union sits over the middle of its children. */
  descent: 100,
  /** Partners keep the distance their children need. */
  partners: 1e-4,
  /** Partners already pulled further apart than that resist stretching towards their children. */
  strainedPartners: 20,
  /** Siblings close up. */
  family: 1e-3,
  /** Unrelated neighbours close up. */
  neighbour: 1e-4,
  /** Everyone leans towards the middle, or towards their place before a manual move. */
  rest: 1e-5,
};

/**
 * Horizontal centre of every family member. Each row keeps its separations and
 * all rows share one frame, so width follows the fullest row. `pins` are hand-placed centres
 * in the coordinates this function returns.
 */
export function placeFamily(graph: LayoutGraph, spacing: PlacementSpacing, leftEdge: (id: string) => number,
  pins: Map<string, number>): Map<string, number> {
  const order = orderRows(graph, spacing.separation);
  const natural = place(graph, spacing, order, new Map(), new Map());
  const shift = Math.max(...[...natural].map(([id, x]) => leftEdge(id) - x));
  for (const [id, x] of natural) natural.set(id, x + shift);
  if (!pins.size) return natural;

  const at = followPins(graph, natural, pins);
  const placed = place(graph, spacing, orderRows(graph, spacing.separation, { at, pins }), pins, at);
  const overflow = Math.max(0, ...[...placed].map(([id, x]) => leftEdge(id) - x));
  for (const [id, x] of placed) placed.set(id, x + overflow);
  return placed;
}

/** Where relatives would drift if the family were elastic and only the pinned people moved. */
function followPins(graph: LayoutGraph, natural: Map<string, number>, pins: Map<string, number>): Map<string, number> {
  const ids = [...natural.keys()];
  const node = new Map(ids.map((id, i) => [id, i]));
  const terms: PlacementTerm[] = ids.map((_, i) => ({ weight: 0.02, target: 0, parts: [[i, 1]] }));
  const tie = (a: string, b: string, weight: number) => terms.push({ weight, target: 0, parts: [[node.get(a)!, 1], [node.get(b)!, -1]] });
  for (const fu of graph.familyUnits) {
    tie(fu.partners[0], fu.partners[1], 1);
    for (const child of fu.children) for (const parent of fu.partners) tie(parent, child, 0.25);
  }
  for (const group of siblingGroups(graph)) for (let i = 1; i < group.length; i++) tie(group[i - 1], group[i], 0.25);
  const moved = new Map([...pins].filter(([id]) => node.has(id)).map(([id, x]) => [node.get(id)!, x - natural.get(id)!]));
  const drift = solvePlacement(ids.map((_, i) => ({ nodes: [i], gaps: [] })), terms, moved);
  return new Map(ids.map((id, i) => [id, natural.get(id)! + drift.get(i)!]));
}

function place(graph: LayoutGraph, spacing: PlacementSpacing, order: RowOrder, pins: Map<string, number>,
  rest: Map<string, number>): Map<string, number> {
  const ids = order.flat(2);
  const node = new Map(ids.map((id, i) => [id, i]));
  const rows = order.filter(row => row.length).map(row => {
    const line = row.flat();
    const gaps = line.slice(1).map((id, i) => spacing.separation(line[i], id));
    return { row, line, gaps, held: holdPins(line, gaps, pins, spacing.clearance) };
  });
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  const packed = Math.max(...rows.map(row => sum(row.gaps)));
  const middle = rest.size ? (Math.min(...rest.values()) + Math.max(...rest.values())) / 2 : 0;
  let left = Infinity, right = -Infinity;
  // Only a hand-placed person can widen a frame, and only as far as they were put.
  for (const { line, gaps, held } of rows) for (const [i, x] of held) {
    left = Math.min(left, x - sum(gaps.slice(0, i)) - 1);
    right = Math.max(right, x + sum(gaps.slice(i, line.length - 1)) + 1);
  }

  const terms: PlacementTerm[] = ids.map((id, i) => ({ weight: WEIGHT.rest, target: rest.get(id) ?? middle, parts: [[i, 1]] }));
  for (const [id, others] of graph.acquaintances) for (const other of others)
    if (node.has(id) && node.has(other)) terms.push({ weight: WEIGHT.neighbour, target: 0, parts: [[node.get(id)!, 1], [node.get(other)!, -1]] });
  const partners: PlacementTerm[] = [];
  const descents: Array<{ between: [string, string]; first: string; last: string }> = [];
  for (const fu of graph.familyUnits) {
    if (!fu.children.length) continue;
    const row = order[graph.generations.get(fu.children[0])!].flat();
    const children = fu.children.filter(id => row.includes(id)).sort((a, b) => row.indexOf(a) - row.indexOf(b));
    const [a, b] = fu.descentGap ?? fu.partners;
    descents.push({ between: [a, b], first: children[0], last: children[children.length - 1] });
    terms.push({ weight: WEIGHT.descent, target: 0, parts: [[node.get(a)!, 0.5], [node.get(b)!, 0.5],
      [node.get(children[0])!, -0.5], [node.get(children[children.length - 1])!, -0.5]] });
  }
  const groups = siblingGroups(graph);
  for (const { row, line, gaps } of rows) {
    const blockOf = new Map(row.flatMap(block => block.map(id => [id, block] as const)));
    for (let i = 1; i < line.length; i++) {
      const [left, right] = [line[i - 1], line[i]];
      const a = blockOf.get(left)!, b = blockOf.get(right)!;
      const siblings = groups.some(group => a.some(id => group.includes(id)) && b.some(id => group.includes(id)));
      (a === b ? partners : terms).push({ weight: a === b ? WEIGHT.partners : siblings ? WEIGHT.family : WEIGHT.neighbour,
        target: a.length > 2 && a === b ? Math.max(gaps[i - 1], childrenWidth(graph, order, spacing, left, right)) : gaps[i - 1],
        parts: [[node.get(right)!, 1], [node.get(left)!, -1]] });
    }
  }

  const fixed = new Map<number, number>();
  for (const { line, held } of rows) for (const [i, x] of held) fixed.set(node.get(line[i])!, x);
  const bounded = rows.map(({ line, gaps }, i) => ({
    nodes: [ids.length + i * 2, ...line.map(id => node.get(id)!), ids.length + i * 2 + 1], gaps: [0, ...gaps, 0],
  }));
  let best = new Map<number, number>();
  let lowest = Infinity;
  for (const scale of FRAMES) {
    const half = (packed * scale + 1) / 2;
    rows.forEach((_, i) => {
      fixed.set(ids.length + i * 2, Math.min(left, middle - half));
      fixed.set(ids.length + i * 2 + 1, Math.max(right, middle + half));
    });
    let x = solvePlacement(bounded, [...terms, ...partners], fixed);
    const firm = partners.map(term => {
      const [[to], [from]] = term.parts;
      return x.get(to)! - x.get(from)! > term.target + PARTNER_SLACK ? { ...term, weight: WEIGHT.strainedPartners } : term;
    });
    if (firm.some((term, i) => term !== partners[i])) x = solvePlacement(bounded, [...terms, ...firm], fixed);
    // Width buys straight descents: a wider frame has to remove bends or centre parents better.
    const at = (id: string) => x.get(node.get(id)!)!;
    const centres = ids.map(at);
    const cost = Math.max(...centres) - Math.min(...centres) + descents.reduce((total, { between: [a, b], first, last }) => {
      const from = (at(a) + at(b)) / 2;
      const bend = Math.max(0, at(first) - from, from - at(last));
      return total + (bend > 0.5 ? 120 + bend : 0) + Math.abs(from - (at(first) + at(last)) / 2) * 1.2;
    }, 0);
    if (cost < lowest - 0.01) { lowest = cost; best = x; }
  }
  return new Map(ids.map((id, i) => [id, best.get(i)!]));
}

/** Room the children who descend between these two partners need beside those of the next union. */
function childrenWidth(graph: LayoutGraph, order: RowOrder, spacing: PlacementSpacing, left: string, right: string): number {
  const fu = graph.familyUnits.find(unit => unit.descentGap?.includes(left) && unit.descentGap.includes(right));
  if (!fu) return 0;
  const row = order[graph.generations.get(fu.children[0])!];
  const own = row.filter(block => block.some(id => fu.children.includes(id)));
  const line = own.flat();
  const next = row.flat().find(id => !line.includes(id) && !fu.children.includes(id));
  return line.slice(1).reduce((sum, id, i) => sum + spacing.separation(line[i], id), 0) +
    (next ? spacing.separation(line[line.length - 1], next) : 0);
}

/**
 * The largest set of pins in one row that leaves room for everyone between
 * them. The rest are only preferences. Gaps between two kept pins shrink
 * towards the clearance when the author placed them closer than usual.
 */
function holdPins(line: string[], gaps: number[], pins: Map<string, number>, clearance: Separation): Array<[number, number]> {
  const tight = gaps.map((gap, i) => Math.min(gap, clearance(line[i], line[i + 1]) + 0.01));
  const offset = [0];
  for (const gap of tight) offset.push(offset[offset.length - 1] + gap);
  const chains: Array<Array<[number, number]>> = [];
  for (let i = 0; i < line.length; i++) {
    const x = pins.get(line[i]);
    if (x === undefined) continue;
    const before = chains.filter(chain => {
      const [j, y] = chain[chain.length - 1];
      return x - y >= offset[i] - offset[j];
    }).sort((a, b) => b.length - a.length)[0] ?? [];
    chains.push([...before, [i, x]]);
  }
  const held = chains.sort((a, b) => b.length - a.length)[0] ?? [];
  for (let k = 1; k < held.length; k++) {
    const [i, from] = held[k - 1], [j, to] = held[k];
    const normal = gaps.slice(i, j).reduce((sum, gap) => sum + gap, 0);
    if (to - from > normal) continue;
    const least = offset[j] - offset[i];
    const ease = 0.999 * (to - from - least) / Math.max(normal - least, 0.001);
    for (let g = i; g < j; g++) gaps[g] = tight[g] - 0.005 + ease * (gaps[g] - tight[g]);
  }
  return held;
}
