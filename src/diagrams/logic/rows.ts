import { checkRenderBudget } from "../../core/budget";

/** Something that owns a vertical slot in every column it spans. */
export interface RowItem {
  first: number;
  last: number;
  /** Space reserved above and below the item's own y, margins included. */
  above: number;
  below: number;
  /** Items of one group stay together, and nothing else enters their frame. */
  group?: string;
}

/** A wire between two items, attached at an offset from each item's y. */
export interface RowLink {
  a: number;
  aOffset: number;
  b: number;
  bOffset: number;
}

/** Frame clearances, measured from the outermost slots of a group's items. */
export interface FrameSpace {
  above: number;
  below: number;
}

/** Consecutive slots in some column: `lower` stays at least `gap` below `upper`. */
interface Spacing {
  upper: number;
  lower: number;
  gap: number;
}

const SEARCH_WORK = 1_500_000;

/** The value closest to all others; of a middle pair, the one nearest zero. */
function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const low = values[(values.length - 1) >> 1]!, high = values[values.length >> 1]!;
  return Math.abs(low) <= Math.abs(high) ? low : high;
}

/**
 * Choose a y for every item so that no two overlap and wires run as level as
 * possible. Item order breaks ties, so callers pass a structural order.
 */
export function placeRows(authored: RowItem[], links: RowLink[], frame: FrameSpace): number[] {
  const items = [...authored];
  // A unit is a loose item or a whole group. A group's frame edges are items of
  // their own that span all its columns and always cling to its members.
  interface Unit { members: number[]; edges?: [number, number] }
  const units: Unit[] = [];
  const groups = new Map<string, Unit>();
  authored.forEach((item, i) => {
    const known = item.group === undefined ? undefined : groups.get(item.group);
    if (known) { known.members.push(i); return; }
    const unit: Unit = { members: [i] };
    units.push(unit);
    if (item.group !== undefined) groups.set(item.group, unit);
  });
  for (const unit of groups.values()) {
    const span = {
      first: Math.min(...unit.members.map(i => items[i]!.first)),
      last: Math.max(...unit.members.map(i => items[i]!.last)),
    };
    const at = items.push({ ...span, above: frame.above, below: 0 }, { ...span, above: 0, below: frame.below });
    unit.edges = [at - 2, at - 1];
  }
  const isUpperEdge = (i: number) => (i - authored.length) % 2 === 0;
  const attached = items.map(() => [] as RowLink[]);
  for (const link of links) {
    if (link.a === link.b) continue;
    attached[link.a]!.push(link);
    attached[link.b]!.push(link);
  }
  const rise = (l: RowLink, y: number[]) => y[l.b]! + l.bOffset - y[l.a]! - l.aOffset;
  const pull = (i: number, y: number[]) =>
    attached[i]!.length ? median(attached[i]!.map(l => l.a === i ? rise(l, y) : -rise(l, y))) : 0;

  const flatten = (sequence: Unit[]) =>
    sequence.flatMap(u => u.edges ? [u.edges[0], ...u.members, u.edges[1]] : u.members);
  const spacings = (order: number[]): Spacing[] => {
    const bottom = new Map<number, number>();
    const result: Spacing[] = [];
    for (const lower of order) {
      const item = items[lower]!;
      const uppers = new Set<number>();
      for (let c = item.first; c <= item.last; c++) {
        const upper = bottom.get(c);
        if (upper !== undefined) uppers.add(upper);
        bottom.set(c, lower);
      }
      for (const upper of uppers) result.push({ upper, lower, gap: items[upper]!.below + item.above });
    }
    return result;
  };

  /** Best heights for one fixed order, starting from `wanted`. */
  const settle = (order: number[], wanted: number[]): number[] => {
    const rules = spacings(order);
    // Pushing down and pushing up each satisfy every rule. So does their
    // average, which cancels the drift of either pass.
    const down = [...wanted], up = [...wanted];
    for (const r of rules) down[r.lower] = Math.max(down[r.lower]!, down[r.upper]! + r.gap);
    for (const r of [...rules].reverse()) up[r.upper] = Math.min(up[r.upper]!, up[r.lower]! - r.gap);
    const y = down.map((v, i) => Math.round((v + up[i]!) / 2));

    const over = items.map(() => [] as Spacing[]), under = items.map(() => [] as Spacing[]);
    for (const r of rules) { over[r.lower]!.push(r); under[r.upper]!.push(r); }
    const place = order.map(() => 0);
    order.forEach((id, k) => { place[id] = k; });
    for (let pass = 0; pass < 10; pass++) {
      let moved = false;
      for (const i of pass % 2 ? [...order].reverse() : order) {
        let least = -Infinity, most = Infinity;
        for (const r of over[i]!) least = Math.max(least, y[r.upper]! + r.gap - y[i]!);
        for (const r of under[i]!) most = Math.min(most, y[r.lower]! - r.gap - y[i]!);
        const step = i < authored.length ? Math.max(least, Math.min(most, pull(i, y))) : isUpperEdge(i) ? most : least;
        if (Math.abs(step) > 1e-6) { y[i]! += step; moved = true; }
      }
      // Close gaps no single item can: shift everything above a cut together.
      for (let cut = 1; cut < order.length; cut++) {
        let most = Infinity;
        for (const r of rules) if (place[r.upper]! < cut && place[r.lower]! >= cut) most = Math.min(most, y[r.lower]! - y[r.upper]! - r.gap);
        const rises: number[] = [];
        for (const l of links) {
          const a = place[l.a]! < cut, b = place[l.b]! < cut;
          if (a !== b) rises.push(a ? rise(l, y) : -rise(l, y));
        }
        const step = rises.length ? Math.min(most, median(rises)) : 0;
        if (Math.abs(step) > 1e-6) { for (let k = 0; k < cut; k++) y[order[k]!]! += step; moved = true; }
      }
      if (!moved) break;
    }
    return y;
  };
  const cost = (y: number[]) => {
    let top = Infinity, bottom = -Infinity, total = 0;
    items.forEach((item, i) => { top = Math.min(top, y[i]! - item.above); bottom = Math.max(bottom, y[i]! + item.below); });
    for (const l of links) total += Math.abs(rise(l, y));
    return total + bottom - top;
  };

  interface Arrangement { sequence: Unit[]; y: number[]; cost: number }
  const arrange = (sequence: Unit[], wanted: number[]): Arrangement => {
    const y = settle(flatten(sequence), wanted);
    return { sequence, y, cost: cost(y) };
  };
  let current = arrange(units, items.map(() => 0));
  let best = current;
  const consider = (next: Arrangement) => {
    if (next.cost >= best.cost - 1e-6) return false;
    best = next;
    return true;
  };
  // Sort by where the wires pull, repeatedly.
  for (let round = 0; round < 12; round++) {
    const wanted = current.y.map((y, i) => y + pull(i, current.y));
    const mean = (u: Unit) => u.members.reduce((sum, i) => sum + wanted[i]!, 0) / u.members.length;
    const sequence = current.sequence
      .map(u => ({ ...u, members: [...u.members].sort((a, b) => wanted[a]! - wanted[b]!) }))
      .sort((a, b) => mean(a) - mean(b));
    current = arrange(sequence, wanted);
    consider(current);
  }
  // Then try each unit, and each member within its group, beside the others it
  // shares a column with, while that helps and within a fixed amount of work.
  let trials = Math.floor(SEARCH_WORK / (items.length * (items.length + links.length) + 1));
  const reinsert = <T>(list: T[], moved: T, anchor: T, after: boolean) =>
    list.flatMap(x => x === moved ? [] : x !== anchor ? [x] : after ? [x, moved] : [moved, x]);
  const overlap = (a: number[], b: number[]) => a.some(i => b.some(j =>
    items[i]!.first <= items[j]!.last && items[j]!.first <= items[i]!.last));
  const attempt = (sequence: Unit[]) => { trials--; return consider(arrange(sequence, best.y)); };
  search: for (let improved = true; improved;) {
    improved = false;
    for (const moved of units) for (const anchor of units) {
      if (moved === anchor || !overlap(moved.edges ?? moved.members, anchor.edges ?? anchor.members)) continue;
      for (const after of [false, true]) {
        if (trials <= 0 || !checkRenderBudget("logic placement")) break search;
        const at = (unit: Unit) => best.sequence.find(u => u.members.includes(unit.members[0]!))!;
        improved = attempt(reinsert(best.sequence, at(moved), at(anchor), after)) || improved;
      }
    }
    for (const unit of groups.values()) for (const moved of unit.members) for (const anchor of unit.members) {
      if (moved === anchor || !overlap([moved], [anchor])) continue;
      for (const after of [false, true]) {
        if (trials <= 0 || !checkRenderBudget("logic placement")) break search;
        improved = attempt(best.sequence.map(u => u.members.includes(moved)
          ? { ...u, members: reinsert(u.members, moved, anchor, after) } : u)) || improved;
      }
    }
  }
  return best.y.slice(0, authored.length);
}
