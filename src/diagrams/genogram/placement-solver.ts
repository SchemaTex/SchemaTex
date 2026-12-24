/** One horizontal row of the drawing: `gaps[i]` separates `nodes[i]` from `nodes[i + 1]`. */
export interface PlacementRow {
  nodes: number[];
  gaps: number[];
}

/** Adds `weight * (sum of coefficient * x[node] - target)^2` to the cost. */
export interface PlacementTerm {
  weight: number;
  target: number;
  parts: Array<[node: number, coefficient: number]>;
}

/** A run of nodes whose separations are all tight, so it moves as one. */
interface Run {
  nodes: number[];
  fixed: boolean;
}

const TOLERANCE = 1e-7;

/**
 * Least-squares x positions under minimum separations, by the active-set method.
 * Every free node needs at least one term, and fixed nodes must already leave
 * room for the nodes between them.
 */
export function solvePlacement(rows: PlacementRow[], terms: PlacementTerm[], fixed: Map<number, number>): Map<number, number> {
  const x = new Map<number, number>();
  const runs: Run[][] = [];
  const gapAfter = new Map<number, number>();
  for (const row of rows) {
    row.gaps.forEach((gap, i) => gapAfter.set(row.nodes[i], gap));
    const anchor = Math.max(0, row.nodes.findIndex(node => fixed.has(node)));
    x.set(row.nodes[anchor], fixed.get(row.nodes[anchor]) ?? 0);
    for (let i = anchor - 1; i >= 0; i--) x.set(row.nodes[i], x.get(row.nodes[i + 1])! - row.gaps[i]);
    const line: Run[] = [{ nodes: row.nodes.slice(0, anchor + 1), fixed: fixed.has(row.nodes[anchor]) }];
    for (let i = anchor + 1; i < row.nodes.length; i++) {
      const node = row.nodes[i];
      x.set(node, fixed.get(node) ?? x.get(row.nodes[i - 1])! + row.gaps[i - 1]);
      if (fixed.has(node)) line.push({ nodes: [node], fixed: true });
      else line[line.length - 1].nodes.push(node);
    }
    runs.push(line);
  }

  const steps = 20 * x.size + 100;
  for (let step = 0; step < steps; step++) {
    const target = solveRuns(runs.flat(), terms, x);
    // Move towards the optimum until the first separation becomes tight.
    let reach = 1;
    let contact: { line: Run[]; index: number } | undefined;
    for (const line of runs) for (let i = 1; i < line.length; i++) {
      if (line[i - 1].fixed && line[i].fixed) continue;
      const left = line[i - 1].nodes[line[i - 1].nodes.length - 1], right = line[i].nodes[0];
      const closing = target.get(left)! - x.get(left)! - (target.get(right)! - x.get(right)!);
      const slack = Math.max(0, x.get(right)! - x.get(left)! - gapAfter.get(left)!);
      if (closing > 1e-12 && slack < closing * reach) {
        reach = slack / closing;
        contact = { line, index: i };
      }
    }
    for (const [node, from] of x) x.set(node, from + (target.get(node)! - from) * reach);
    if (contact) {
      const [left, right] = contact.line.splice(contact.index - 1, 2);
      contact.line.splice(contact.index - 1, 0, { nodes: [...left.nodes, ...right.nodes], fixed: left.fixed || right.fixed });
      continue;
    }
    // At the optimum, release the separation that is pulled apart the hardest.
    const pull = new Map<number, number>();
    for (const term of terms) {
      const error = term.weight * (term.parts.reduce((sum, [node, k]) => sum + k * x.get(node)!, 0) - term.target);
      for (const [node, k] of term.parts) pull.set(node, (pull.get(node) ?? 0) + k * error);
    }
    let strongest = TOLERANCE;
    let release: { line: Run[]; index: number; cut: number } | undefined;
    for (const line of runs) for (const [index, run] of line.entries()) {
      const wall = run.nodes.findIndex(node => fixed.has(node));
      let sum = 0;
      for (let cut = 1; cut < run.nodes.length && (wall < 0 || cut <= wall); cut++) {
        sum += pull.get(run.nodes[cut - 1]) ?? 0;
        if (sum > strongest) { strongest = sum; release = { line, index, cut }; }
      }
      if (wall < 0) continue;
      sum = 0;
      for (let cut = run.nodes.length - 1; cut > wall; cut--) {
        sum -= pull.get(run.nodes[cut]) ?? 0;
        if (sum > strongest) { strongest = sum; release = { line, index, cut }; }
      }
    }
    if (!release) break;
    const run = release.line[release.index];
    release.line.splice(release.index, 1, ...[run.nodes.slice(0, release.cut), run.nodes.slice(release.cut)]
      .map(nodes => ({ nodes, fixed: nodes.some(node => fixed.has(node)) })));
  }
  return x;
}

/** Unconstrained optimum when each run may only shift as a whole. */
function solveRuns(runs: Run[], terms: PlacementTerm[], x: Map<number, number>): Map<number, number> {
  const free = runs.filter(run => !run.fixed);
  const column = new Map(free.flatMap((run, i) => run.nodes.map(node => [node, i] as const)));
  const n = free.length;
  const a = Array.from({ length: n }, () => new Float64Array(n + 1));
  for (const term of terms) {
    const shifts = new Map<number, number>();
    let error = -term.target;
    for (const [node, k] of term.parts) {
      error += k * x.get(node)!;
      const i = column.get(node);
      if (i !== undefined) shifts.set(i, (shifts.get(i) ?? 0) + k);
    }
    for (const [i, ki] of shifts) {
      for (const [j, kj] of shifts) a[i][j] += term.weight * ki * kj;
      a[i][n] -= term.weight * ki * error;
    }
  }
  // The matrix is symmetric positive definite, so elimination needs no pivoting.
  for (let i = 0; i < n; i++) for (let row = i + 1; row < n; row++) {
    const factor = a[row][i] / a[i][i];
    if (factor) for (let k = i; k <= n; k++) a[row][k] -= factor * a[i][k];
  }
  const shift = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let rest = a[i][n];
    for (let k = i + 1; k < n; k++) rest -= a[i][k] * shift[k];
    shift[i] = rest / a[i][i];
  }
  return new Map([...x].map(([node, from]) => {
    const i = column.get(node);
    return [node, i === undefined ? from : from + shift[i]];
  }));
}
