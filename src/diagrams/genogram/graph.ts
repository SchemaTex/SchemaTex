import type { DiagramAST, Individual, Relationship, RelationshipType } from "../../core/types";

export interface FamilyUnit {
  id: string;
  partners: [string, string];
  relationship: RelationshipType;
  label?: string;
  children: string[];
  /** In a chain of several unions, the neighbouring pair whose gap carries these children. */
  descentGap?: [string, string];
}

export interface LayoutGraph {
  individuals: Map<string, Individual>;
  familyUnits: FamilyUnit[];
  generations: Map<string, number>;
  childOf: Map<string, string>; // childId → familyUnitId
  /** People without relatives in the chart, and whom they are emotionally tied to. */
  acquaintances: Map<string, string[]>;
}

export function buildGraph(ast: DiagramAST): LayoutGraph {
  const individuals = new Map<string, Individual>();
  for (const ind of ast.individuals) {
    individuals.set(ind.id, ind);
  }

  const familyUnits: FamilyUnit[] = [];
  const childOf = new Map<string, string>();

  // Collect couple relationships and their children
  const coupleRels = ast.relationships.filter(
    (r) =>
      r.type === "married" ||
      r.type === "divorced" ||
      r.type === "separated" ||
      r.type === "engaged" ||
      r.type === "cohabiting" ||
      r.type === "cohabiting-ended" ||
      r.type === "consanguineous"
  );

  for (const rel of coupleRels) {
    const fuId = `${rel.from}+${rel.to}`;

    // Order partners: male left, female right
    const indA = individuals.get(rel.from);
    const indB = individuals.get(rel.to);
    let partners: [string, string];

    if (indA && indB) {
      if (indA.sex === "male" && indB.sex === "female") {
        partners = [rel.from, rel.to];
      } else if (indA.sex === "female" && indB.sex === "male") {
        partners = [rel.to, rel.from];
      } else {
        // Same sex or unknown: older left
        const yearA = indA.birthYear ?? 9999;
        const yearB = indB.birthYear ?? 9999;
        partners = yearA <= yearB ? [rel.from, rel.to] : [rel.to, rel.from];
      }
    } else {
      partners = [rel.from, rel.to];
    }

    // Find children for this family unit. Skip *secondary* parent-child rels
    // (foster/adopted "current caregiver" links): they are data-true but must
    // not dominate layout — the bio couple keeps the child structurally.
    const children: string[] = [];
    for (const r of ast.relationships) {
      if (
        (r.type === "parent-child" ||
          r.type === "adopted" ||
          r.type === "foster" || r.type === "step") &&
        r.from === fuId &&
        !r.secondary
      ) {
        children.push(r.to);
        childOf.set(r.to, fuId);
      }
    }

    // Sort children by birth year
    children.sort((a, b) => {
      const indChildA = individuals.get(a);
      const indChildB = individuals.get(b);
      return (indChildA?.birthYear ?? 9999) - (indChildB?.birthYear ?? 9999);
    });

    familyUnits.push({
      id: fuId,
      partners,
      relationship: rel.type,
      label: rel.label,
      children,
    });
  }

  return { individuals, familyUnits, generations: new Map(), childOf, acquaintances: new Map() };
}

/** Give every person a row: partners and siblings share one, children sit one below. */
export function assignGenerations(graph: LayoutGraph, relationships: Relationship[]): void {
  const { individuals, familyUnits, generations } = graph;
  const ties = new Map<string, Array<{ id: string; step: number }>>([...individuals.keys()].map(id => [id, []]));
  const tie = (from: string, to: string, step: number) => {
    if (!ties.has(from) || !ties.has(to)) return;
    ties.get(from)!.push({ id: to, step });
    ties.get(to)!.push({ id: from, step: -step });
  };
  for (const fu of familyUnits) {
    tie(fu.partners[0], fu.partners[1], 0);
    for (const child of fu.children) tie(fu.partners[0], child, 1);
  }
  for (const ind of individuals.values()) if (ind.siblingOf) tie(ind.siblingOf, ind.id, 0);

  const families = new Map<string, Set<string>>();
  for (const root of individuals.keys()) {
    if (families.has(root)) continue;
    const rows = new Map([[root, 0]]);
    let consistent = true;
    // A Map iterates over entries added while it is being walked.
    for (const [id, row] of rows) {
      for (const next of ties.get(id)!) {
        const known = rows.get(next.id);
        if (known === undefined) rows.set(next.id, row + next.step);
        else if (known !== row + next.step) consistent = false;
      }
    }
    const family = new Set(rows.keys());
    for (const id of family) families.set(id, family);
    if (!consistent) {
      assignUnevenGenerations(graph, family);
      continue;
    }
    const top = Math.min(...rows.values());
    for (const [id, row] of rows) generations.set(id, row - top);
  }

  // Separate families still share a scale when one cares for the other's child,
  // or when outsiders are known only through someone in it.
  const align = (from: string, to: string, step: number) => {
    const moving = families.get(from), staying = families.get(to);
    if (!moving || !staying || moving === staying) return;
    const shift = generations.get(to)! + step - generations.get(from)!;
    for (const id of moving) {
      generations.set(id, generations.get(id)! + shift);
      staying.add(id);
      families.set(id, staying);
    }
    const top = Math.min(...[...staying].map(id => generations.get(id)!));
    for (const id of staying) generations.set(id, generations.get(id)! - top);
  };
  for (const rel of relationships) if (rel.secondary) {
    const parents = familyUnits.find(fu => fu.id === rel.from);
    if (parents) align(parents.partners[0], rel.to, -1);
  }
  const outside = (id: string) => [...families.get(id) ?? []].every(member => individuals.get(member)!.external);
  for (const { from, to, secondary } of relationships) {
    if (secondary || !individuals.has(from) || !individuals.has(to)) continue;
    if (outside(from) && !outside(to)) align(from, to, 0);
    else if (outside(to) && !outside(from)) align(to, from, 0);
  }

  for (const { from, to } of relationships) for (const [id, other] of [[from, to], [to, from]]) {
    if (ties.get(id)?.length === 0 && ties.has(other)) graph.acquaintances.set(id, [...graph.acquaintances.get(id) ?? [], other]);
  }

  // Older generations lead, whatever order the family was declared in.
  const row = (id: string) => generations.get(id) ?? 0;
  graph.individuals = new Map([...individuals].sort(([a], [b]) => row(a) - row(b)));
  familyUnits.sort((a, b) => row(a.partners[0]) - row(b.partners[0]));
}

/** Families with a union across generations (an uncle and a niece) cannot keep
 *  every sibling level, so each person takes the lowest row their ancestry requires. */
function assignUnevenGenerations(graph: LayoutGraph, members: Set<string>): void {
  const { individuals, childOf, generations } = graph;
  const units = graph.familyUnits.filter(fu => members.has(fu.partners[0]));
  for (const id of members) generations.set(id, 0);
  const lower = (id: string, row: number): boolean => {
    if (generations.get(id)! >= row) return false;
    // More generations than people means the family has no consistent order.
    if (row >= members.size) {
      const name = individuals.get(id)?.label ?? id;
      throw new Error(`Genogram generations are circular around "${name}": someone is their own ancestor, or the partner of their own ancestor. Check the parent-child and partner relationships.`);
    }
    generations.set(id, row);
    return true;
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const fu of units) {
      const row = Math.max(...fu.partners.map(id => generations.get(id) ?? 0));
      for (const id of fu.partners) if (individuals.has(id)) changed = lower(id, row) || changed;
      for (const id of fu.children) changed = lower(id, row + 1) || changed;
    }
    for (const id of members) {
      const reference = individuals.get(id)!.siblingOf;
      if (reference && members.has(reference)) changed = lower(id, generations.get(reference)!) || changed;
    }
  }
  // Ancestors without parents of their own move down to sit directly above their children.
  for (const chain of partnershipChains(graph)) {
    if (!members.has(chain[0]) || chain.some(id => childOf.has(id) || individuals.get(id)?.siblingOf)) continue;
    const children = units.filter(fu => chain.includes(fu.partners[0])).flatMap(fu => fu.children);
    if (children.length) {
      const row = Math.min(...children.map(id => generations.get(id)!)) - 1;
      for (const id of chain) generations.set(id, row);
    }
  }
}

/** Connected partnerships in source order, starting at the earliest union's end. */
export function partnershipChains(graph: LayoutGraph): string[][] {
  const ended = (fu: FamilyUnit) => ["divorced", "separated", "cohabiting-ended"].includes(fu.relationship) ||
    fu.partners.some(id => graph.individuals.get(id)?.status === "deceased") ? 0 : 1;
  const units = graph.familyUnits.map((fu, index) => ({ fu, index }))
    .sort((a, b) => ended(a.fu) - ended(b.fu) || a.index - b.index).map(entry => entry.fu);
  const adjacent = new Map<string, string[]>();
  for (const fu of units) for (const [a, b] of [fu.partners, [...fu.partners].reverse()]) {
    const neighbours = adjacent.get(a) ?? [];
    if (!neighbours.includes(b)) neighbours.push(b);
    adjacent.set(a, neighbours);
  }
  const visited = new Set<string>();
  const chains: string[][] = [];
  for (const fu of units) {
    if (visited.has(fu.partners[0])) continue;
    const component: string[] = [];
    const collect = (id: string) => {
      if (component.includes(id)) return;
      component.push(id);
      for (const other of adjacent.get(id) ?? []) collect(other);
    };
    collect(fu.partners[0]);
    const start = component.find(id => adjacent.get(id)!.length === 1) ?? component[0];
    const shared = component.filter(id => adjacent.get(id)!.length > 2).sort((a, b) =>
      adjacent.get(b)!.length - adjacent.get(a)!.length ||
      units.filter(fu => fu.partners.includes(b) && ended(fu) === 0).length -
      units.filter(fu => fu.partners.includes(a) && ended(fu) === 0).length ||
      [...graph.individuals.keys()].indexOf(a) - [...graph.individuals.keys()].indexOf(b))[0];
    const chain: string[] = [];
    const walk = (id: string, outwardLeft = false) => {
      if (visited.has(id)) return;
      visited.add(id);
      const remaining = (adjacent.get(id) ?? []).filter(other => !visited.has(other));
      if (outwardLeft) for (const other of remaining) walk(other, true);
      chain.push(id);
      if (!outwardLeft) for (const other of remaining) walk(other);
    };
    if (shared) {
      visited.add(shared);
      const partners = adjacent.get(shared)!;
      for (const former of partners.slice(0, -1)) walk(former, true);
      chain.push(shared);
      walk(partners.at(-1)!);
    } else walk(start);
    chains.push(chain);
  }
  return chains;
}

/** Each neighbouring gap carries children from only one union. */
export function assignDescentGaps(chain: string[], graph: LayoutGraph): void {
  const units = graph.familyUnits.filter(fu => fu.children.length && fu.partners.every(id => chain.includes(id)));
  const owners = new Map<number, FamilyUnit>();
  const interval = (fu: FamilyUnit) => fu.partners.map(id => chain.indexOf(id)).sort((a, b) => a - b);
  const claim = (fu: FamilyUnit, seen: Set<number>): boolean => {
    const [left, right] = interval(fu);
    for (let gap = left; gap < right; gap++) {
      if (seen.has(gap)) continue;
      seen.add(gap);
      const owner = owners.get(gap);
      if (!owner || claim(owner, seen)) {
        owners.set(gap, fu);
        fu.descentGap = [chain[gap], chain[gap + 1]];
        return true;
      }
    }
    return false;
  };
  units.sort((a, b) => { const x = interval(a), y = interval(b); return x[1] - x[0] - (y[1] - y[0]); });
  for (const fu of units) claim(fu, new Set());
}

