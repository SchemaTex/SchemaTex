import { assignDescentGaps, partnershipChains, type FamilyUnit, type LayoutGraph } from "./graph";

/** People who stay side by side: everyone linked by partnership, or one person alone. */
export type Block = string[];
/** Blocks of each generation, left to right. */
export type RowOrder = Block[][];

/** Required distance between the centres of two neighbours. */
export type Separation = (left: string, right: string) => number;

/** How much each departure from the genogram conventions costs, in pixels of descent line. */
const COST = {
  birthOrder: 6000,
  /** A relative of someone else standing inside a sibling group. */
  intruder: 9000,
  crossing: 1500,
  /** Partner on the wrong side of their spouse. */
  partnerSide: 400,
  /** Two hand-placed people swapped. */
  pinnedPair: 30000,
  /** Someone standing on the wrong side of a hand-placed person, per pixel up to a limit. */
  pinnedSide: 100,
  pinnedSideLimit: 8000,
};
/** Keeps the search near-instant for families of a hundred people or more. */
const SEARCH_WORK = 12_000_000;

/** Children in birth order, each followed by siblings known only through `sibling-of`. */
export function siblingGroups(graph: LayoutGraph): string[][] {
  const groups = graph.familyUnits.map(fu => [...fu.children]);
  for (const ind of graph.individuals.values()) {
    if (!ind.siblingOf || graph.childOf.has(ind.id) || !graph.individuals.has(ind.siblingOf)) continue;
    let group = groups.find(ids => ids.includes(ind.siblingOf!));
    if (!group) groups.push(group = [ind.siblingOf]);
    if (!group.includes(ind.id)) group.splice(group.indexOf(ind.siblingOf) + 1, 0, ind.id);
  }
  return groups.filter(group => group.length > 1);
}

/** Where people stood before, and which of them the author placed by hand. */
export interface PlacementGuide {
  at: Map<string, number>;
  pins: Map<string, number>;
}

/** Order every generation for few descent crossings and short descents. A guide
 *  keeps the search near an existing arrangement. */
export function orderRows(graph: LayoutGraph, separation: Separation, guide?: PlacementGuide): RowOrder {
  const row = (id: string) => graph.generations.get(id)!;
  const chains = partnershipChains(graph);
  if (guide) for (const chain of chains) chain.sort((a, b) => guide.at.get(a)! - guide.at.get(b)!);
  for (const chain of chains) if (chain.length > 2) assignDescentGaps(chain, graph);
  const siblings = siblingGroups(graph);
  const siblingIndex = new Map(siblings.flatMap(group => group.map((id, index) => [id, { index, size: group.length }] as const)));
  // Partners stand outside the sibling group they married into: left of the
  // eldest, right of everyone else. Otherwise the man stands on the left.
  const preferredLeft = new Map<Block, string>();
  for (const chain of chains) if (chain.length === 2) {
    const member = [...chain].filter(id => siblingIndex.has(id))
      .sort((a, b) => siblingIndex.get(b)!.size - siblingIndex.get(a)!.size)[0];
    if (!member) preferredLeft.set(chain, graph.familyUnits.find(fu => chain.includes(fu.partners[0]))!.partners[0]);
    else preferredLeft.set(chain, siblingIndex.get(member)!.index === 0 ? chain.find(id => id !== member)! : member);
    if (!guide && chain[0] !== preferredLeft.get(chain)) chain.reverse();
  }

  const blockOf = new Map<string, Block>();
  for (const chain of chains) for (const id of chain) blockOf.set(id, chain);
  const depth = Math.max(0, ...graph.generations.values()) + 1;
  const rows: RowOrder = Array.from({ length: depth }, () => []);
  for (const id of graph.individuals.keys()) {
    const block = blockOf.get(id) ?? [id];
    blockOf.set(id, block);
    if (!rows[row(id)].includes(block)) rows[row(id)].push(block);
  }

  const units = graph.familyUnits.filter(fu => fu.children.length);
  const parentUnit = new Map(units.flatMap(fu => fu.children.map(id => [id, fu] as const)));
  const x = new Map<string, number>();
  const rank = new Map<string, number>();
  const measure = (line: Block[]) => {
    const ids = line.flat();
    let cursor = 0;
    ids.forEach((id, i) => {
      if (i > 0) cursor += separation(ids[i - 1], id);
      x.set(id, cursor);
      rank.set(id, i);
    });
    for (const id of ids) x.set(id, x.get(id)! - cursor / 2);
  };
  const descentX = (fu: FamilyUnit) => {
    const [a, b] = fu.descentGap ?? fu.partners;
    return (x.get(a)! + x.get(b)!) / 2;
  };
  const childrenX = (fu: FamilyUnit) => {
    const xs = fu.children.map(id => x.get(id)!);
    return (Math.min(...xs) + Math.max(...xs)) / 2;
  };

  /** Cost of the descents leaving one row, given measured rows. */
  const descentCost = (generation: number) => {
    const local = units.filter(fu => row(fu.partners[0]) === generation);
    let cost = 0;
    for (const [i, a] of local.entries()) {
      const ax = descentX(a);
      cost += Math.abs(ax - childrenX(a));
      for (const b of local.slice(i + 1)) {
        const side = Math.sign(descentX(b) - ax);
        for (const p of a.children) for (const q of b.children)
          if ((x.get(q)! - x.get(p)!) * side < 0) cost += COST.crossing;
      }
    }
    return cost;
  };
  const conventionCost = (generation: number) => {
    let cost = 0;
    for (const group of siblings) {
      const ids = group.filter(id => row(id) === generation);
      if (ids.length < 2) continue;
      for (let i = 1; i < ids.length; i++) for (let j = 0; j < i; j++)
        if (rank.get(ids[i])! < rank.get(ids[j])!) cost += COST.birthOrder;
      const own = new Set(ids.map(id => blockOf.get(id)!));
      const ranks = ids.map(id => rank.get(id)!);
      const first = Math.min(...ranks), last = Math.max(...ranks);
      for (const block of rows[generation]) for (const id of block) {
        const r = rank.get(id)!;
        if (r > first && r < last && (!own.has(block) || (siblingIndex.has(id) && !group.includes(id)))) cost += COST.intruder;
      }
    }
    for (const block of rows[generation])
      if (preferredLeft.has(block) && block[0] !== preferredLeft.get(block)) cost += COST.partnerSide;
    for (const id of rows[generation].flat()) for (const other of graph.acquaintances.get(id) ?? []) cost += Math.abs(x.get(id)! - x.get(other)!);
    return cost + (guide ? guideCost(rows[generation].flat(), guide) : 0);
  };
  const guideCost = (ids: string[], { at, pins }: PlacementGuide) => {
    let cost = 0;
    ids.forEach((id, i) => {
      let worst = 0;
      ids.forEach((other, j) => {
        if (!pins.has(other) || i === j) return;
        const swapped = (at.get(id)! - at.get(other)!) * Math.sign(j - i);
        if (swapped <= 0) return;
        if (pins.has(id)) cost += COST.pinnedPair / 2;
        else worst = Math.max(worst, Math.min(COST.pinnedSideLimit, COST.pinnedSide * swapped));
      });
      cost += worst;
    });
    return cost;
  };
  const rowCost = (generation: number) => conventionCost(generation) + descentCost(generation) + descentCost(generation - 1);
  const totalCost = () => {
    let cost = 0;
    for (let g = 0; g < depth; g++) cost += conventionCost(g) + descentCost(g);
    return cost;
  };

  const sortBy = (generation: number, key: (block: Block) => number | undefined) => {
    const line = rows[generation];
    const keys = new Map(line.map(block => [block, key(block) ?? block.reduce((sum, id) => sum + x.get(id)!, 0) / block.length]));
    line.sort((a, b) => keys.get(a)! - keys.get(b)!);
    measure(line);
  };
  const mean = (values: number[]) => values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : undefined;
  const byParents = (block: Block) => mean(block.filter(id => parentUnit.has(id)).map(id => {
    const fu = parentUnit.get(id)!;
    return descentX(fu) + fu.children.indexOf(id) * 0.001;
  }));
  const byChildren = (block: Block) => mean(units.filter(fu => block.includes(fu.partners[0])).map(childrenX));

  const snapshot = () => rows.map(line => line.map(block => ({ block, ids: [...block] })));
  const restore = (saved: ReturnType<typeof snapshot>) => saved.forEach((line, g) => {
    rows[g].splice(0, rows[g].length, ...line.map(({ block, ids }) => { block.splice(0, block.length, ...ids); return block; }));
    measure(rows[g]);
  });

  let work = 0;
  const effort = graph.individuals.size ** 2;
  /** Move single blocks and turn couples around while that lowers the cost. */
  const refine = () => {
    for (let improved = true; improved && work < SEARCH_WORK;) {
      improved = false;
      for (let g = 0; g < depth; g++) {
        const line = rows[g];
        let best = rowCost(g);
        const attempt = (apply: () => void, undo: () => void) => {
          apply();
          measure(line);
          const cost = rowCost(g);
          work += effort / depth;
          if (cost < best - 0.01) { best = cost; improved = true; return; }
          undo();
          measure(line);
        };
        for (const block of [...line]) {
          if (block.length === 2) attempt(() => block.reverse(), () => block.reverse());
          for (let to = 0; to < line.length; to++) {
            const from = line.indexOf(block);
            if (from !== to) attempt(() => line.splice(to, 0, ...line.splice(from, 1)), () => line.splice(from, 0, ...line.splice(to, 1)));
          }
        }
      }
    }
  };
  const settle = () => {
    for (let pass = 0; pass < 3; pass++) {
      for (let g = 1; g < depth; g++) sortBy(g, byParents);
      if (pass < 2) for (let g = depth - 2; g >= 0; g--) sortBy(g, byChildren);
    }
    refine();
  };

  if (guide) {
    const centre = (block: Block) => block.reduce((sum, id) => sum + guide.at.get(id)!, 0) / block.length;
    for (const line of rows) line.sort((a, b) => centre(a) - centre(b));
    rows.forEach(measure);
    refine();
    return rows;
  }

  rows.forEach(measure);
  let kept = snapshot();
  let lowest = Infinity;
  const consider = () => {
    const cost = totalCost();
    if (cost < lowest - 0.01) { lowest = cost; kept = snapshot(); return true; }
    return false;
  };
  for (let g = 1; g < depth; g++) sortBy(g, byParents);
  refine();
  consider();
  settle();
  consider();
  // A family sometimes has to move with all its descendants. Try each block in
  // every other place, let the rows below follow it, and keep any gain.
  for (let improved = true; improved && work < SEARCH_WORK;) {
    improved = false;
    for (let g = 0; g < depth - 1; g++) for (let from = 0; from < rows[g].length; from++) for (let to = 0; to < rows[g].length; to++) {
      if (from === to || work >= SEARCH_WORK) continue;
      restore(kept);
      const conventions = conventionCost(g);
      rows[g].splice(to, 0, ...rows[g].splice(from, 1));
      measure(rows[g]);
      work += effort / depth;
      // Breaking up a sibling group is never worth moving its descendants for.
      if (conventionCost(g) >= conventions + COST.birthOrder) continue;
      for (let below = g + 1; below < depth; below++) sortBy(below, byParents);
      refine();
      if (consider()) improved = true;
    }
  }
  restore(kept);
  return rows;
}
