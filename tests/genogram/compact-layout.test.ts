import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { renderResult } from "../../src/index";
import { genogram, layoutGenogram, parseGenogram } from "../../src/diagrams/genogram";
import type { LayoutNode, LayoutResult } from "../../src/core/types";
import { genogramOverlaps } from "../../scripts/visual-eval/genogram-overlaps.mts";

const CASES = [
  "chatdiagram-2026-09-30-genogram-three-generation-family-genogram-1",
  "chatdiagram-2026-09-30-genogram-three-generation-family-genogram-2",
  "chatdiagram-2026-09-30-genogram-three-generation-family-genogram-3",
  "chatdiagram-2026-09-30-genogram-three-generation-family-genogram-4",
  "genogram-weekly-2026-09-20-large-blended-family",
  "genogram-five-generations",
  "synth-genogram-4gen-wide-sibships",
  "synth-genogram-multi-remarriage-cascade",
  "synth-genogram-reversed-decl-extended",
  "synth-genogram-pinned-mixed-subtrees",
];
const CONFIG = { fontSize: 12, nodeSpacingX: 80, nodeSpacingY: 100, nodeWidth: 40, nodeHeight: 40 };
/** The widest row's captions set the scale of a chart; this leaves room for the longest of them. */
const WIDTH_PER_PERSON = 300;
const MARGIN = 160;

function load(id: string) {
  const source = readFileSync(new URL(`../../visual-eval/cases/${id}/source.sx`, import.meta.url), "utf8");
  const family = source.split("@overrides")[0];
  const pins = new Map([...source.matchAll(/^pin (\S+) (-?[\d.]+),(-?[\d.]+)/gm)]
    .map(([, person, x, y]) => [person, { x: Number(x), y: Number(y) }]));
  return { source, family, pins, ast: parseGenogram(family) };
}

const rowsOf = (nodes: LayoutNode[]) => {
  const rows = new Map<number, LayoutNode[]>();
  for (const node of nodes) rows.set(node.generation, [...(rows.get(node.generation) ?? []), node]);
  return [...rows.values()];
};

describe.each(CASES)("%s", (id) => {
  const { source, pins, ast } = load(id);
  let layout: LayoutResult;
  let node: Map<string, LayoutNode>;
  beforeAll(() => {
    layout = layoutGenogram(ast, CONFIG, pins);
    node = new Map(layout.nodes.map(n => [n.id, n]));
  });

  it("draws every person and relationship without a diagnostic or an overlap", () => {
    // A slow machine must not turn into a layout failure; the render budget has its own tests.
    const { svg, status, diagnostics } = renderResult(source, { renderBudgetMs: 60_000 });
    expect(status, JSON.stringify(diagnostics)).toBe("valid");
    const drawn = new Set([...svg.matchAll(/data-individual-id="([^"]*)"/g)].map(match => match[1]));
    expect([...drawn].sort()).toEqual(ast.individuals.map(person => person.id).sort());
    const pair = (from: string, to: string) => [from, to].sort().join(" ");
    const connected = new Set(layout.edges.map(edge => pair(edge.from, edge.to)));
    const missing = ast.relationships.filter(({ from, to }) => !connected.has(pair(from, to)));
    expect(missing).toEqual([]);
    expect(genogramOverlaps(svg).counts).toEqual({ symbolSymbol: 0, labelLabel: 0, labelSymbol: 0 });
  });

  it("keeps each generation on its own row, below the one before", () => {
    for (const row of rowsOf(layout.nodes)) expect(new Set(row.map(n => n.y)).size).toBe(1);
    for (const { type, from, to } of ast.relationships) {
      if (type !== "parent-child") continue;
      // The parser names the parents of a child "father+mother".
      const parents = from.split("+").map(parent => node.get(parent)!);
      expect(parents[0].generation, `${from} beside each other`).toBe(parents[1].generation);
      expect(node.get(to)!.generation, `${to} under ${from}`).toBe(parents[0].generation + 1);
      expect(node.get(to)!.y).toBeGreaterThan(parents[0].y);
    }
  });

  it("grows with its fullest generation, with or without manual positions", () => {
    const fullestRow = Math.max(...rowsOf(layout.nodes).map(row => row.length));
    for (const { width } of [layout, layoutGenogram(ast, CONFIG)])
      expect(width).toBeLessThanOrEqual(fullestRow * WIDTH_PER_PERSON + MARGIN);
  });

  it("assigns generations regardless of declaration order", () => {
    const reversed = layoutGenogram({ ...ast, individuals: [...ast.individuals].reverse(),
      relationships: [...ast.relationships].reverse() }, CONFIG);
    expect(reversed.nodes).toHaveLength(ast.individuals.length);
    for (const n of reversed.nodes) expect(n.generation, n.id).toBe(node.get(n.id)!.generation);
  });
});

describe("genogram width", () => {
  it("scales linearly as a sibship of couples with children grows", () => {
    const family = (couples: number) => {
      const lines = ["genogram", "  gf [male]", "  gm [female]", "  gf -- gm"];
      for (let i = 0; i < couples; i++) lines.push(`    c${i} [male]`);
      for (let i = 0; i < couples; i++) lines.push(`  s${i} [female]`, `  c${i} -- s${i}`, `    k${i} [male]`, `    l${i} [female]`);
      return layoutGenogram(parseGenogram(lines.join("\n")), CONFIG);
    };
    const [five, ten, twenty] = [5, 10, 20].map(n => family(n).width);
    expect((twenty - ten) / 10).toBeLessThanOrEqual((ten - five) / 5 * 1.1);
  });
});

describe("manual positions", () => {
  const { family, pins, ast } = load("synth-genogram-pinned-mixed-subtrees");
  const at = (layout: { nodes: LayoutNode[] }, id: string) => layout.nodes.find(n => n.id === id)!.x;

  it("keeps consistent pins exactly where they were put relative to each other", () => {
    const layout = layoutGenogram(ast, CONFIG, pins);
    const shifts = [...pins].map(([id, pin]) => at(layout, id) - pin.x);
    expect(Math.max(...shifts) - Math.min(...shifts)).toBeLessThan(0.01);
  });

  it("holds a single moved person without widening the chart by more than the move", () => {
    const before = layoutGenogram(ast, CONFIG);
    const last = before.nodes.reduce((a, b) => b.x > a.x ? b : a);
    const after = layoutGenogram(ast, CONFIG, new Map([[last.id, { x: last.x + 150, y: last.y }]]));
    expect(at(after, last.id)).toBeCloseTo(last.x + 150, 3);
    expect(after.width - before.width).toBeLessThanOrEqual(151);
  });

  it("stays readable when pins contradict each other", () => {
    const together = new Map(ast.individuals.map(person => [person.id, { x: 100, y: 0 }]));
    const layout = layoutGenogram(ast, CONFIG, together);
    const free = layoutGenogram(ast, CONFIG);
    expect(layout.width).toBeLessThanOrEqual(free.width * 1.5);
    expect(genogramOverlaps(genogram.render(family, { __pins: together })).counts)
      .toEqual({ symbolSymbol: 0, labelLabel: 0, labelSymbol: 0 });
  });
});
