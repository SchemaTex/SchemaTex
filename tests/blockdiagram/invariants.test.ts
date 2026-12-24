import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { render, renderResult } from "../../src";
import { findBlockDiagramCollisions, layoutBlockDiagram } from "../../src/diagrams/blockdiagram/layout";
import type { BlockDiagramLayout, LaidNode } from "../../src/diagrams/blockdiagram/layout";
import { parseBlockDiagram } from "../../src/diagrams/blockdiagram/parser";

interface Box { left: number; right: number; top: number; bottom: number }

const FOLDED_CASES = [
  "synth-blockdiagram-10stage-dsp-chain",
  "synth-blockdiagram-dual-nested-feedback",
  "synth-blockdiagram-reversed-decl-ecu",
  "synth-blockdiagram-18block-microgrid-scale",
  "blockdiagram-audio-signal-chain",
  "blockdiagram-professional-2026-09-20-gan-multi-output",
  "blockdiagram-radar-receiver",
  "blockdiagram-control-loop",
  "chatdiagram-2026-09-30-blockdiagram-lora-gps-telemetry-system",
  "chatdiagram-2026-09-30-blockdiagram-subterranean-sensor-daq-node-power-and-interface",
];

const source = (id: string): string => readFileSync(`visual-eval/cases/${id}/source.sx`, "utf8");
const lay = (dsl: string): BlockDiagramLayout => layoutBlockDiagram(parseBlockDiagram(dsl));

function solidBox(node: LaidNode): Box | undefined {
  if (node.kind === "port") return undefined;
  if (node.kind === "sum") {
    // The square inside the circle: wires may legitimately pass its corners.
    const half = node.r * Math.SQRT1_2;
    return { left: node.cx - half, right: node.cx + half, top: node.cy - half, bottom: node.cy + half };
  }
  return { left: node.x, right: node.x + node.width, top: node.y, bottom: node.y + node.height };
}

const overlaps = (a: Box, b: Box): boolean =>
  a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;

function wireSegments(path: string): Box[] {
  const points = [...path.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
  return points.slice(1).map(([x, y], i) => {
    const [px, py] = points[i]!;
    return { left: Math.min(px, x), right: Math.max(px, x), top: Math.min(py, y), bottom: Math.max(py, y) };
  });
}

/** Every rule a reader would notice broken, whatever the topology. */
function expectReadable(layout: BlockDiagramLayout): void {
  expect(JSON.stringify(layout)).not.toMatch(/NaN|Infinity|:null/);
  expect(findBlockDiagramCollisions(layout)).toEqual({ nodeNode: [], labelLabel: [], labelNode: [] });

  const solids = layout.nodes.flatMap((n) => solidBox(n) ?? []);
  const struck: string[] = [];
  const outside: string[] = [];
  const segments = layout.edges.flatMap((e) => wireSegments(e.path));
  for (const edge of layout.edges) {
    for (const s of wireSegments(edge.path)) {
      if (solids.some((b) => overlaps(s, b))) struck.push(`${edge.from}->${edge.to}`);
      if (s.left < 0 || s.top < 0 || s.right > layout.width || s.bottom > layout.height) {
        outside.push(`${edge.from}->${edge.to}`);
      }
    }
    if (!edge.label) continue;
    const label: Box = {
      left: edge.midX - edge.labelWidth! / 2,
      right: edge.midX + edge.labelWidth! / 2,
      top: edge.midY - edge.labelHeight! / 2,
      bottom: edge.midY + edge.labelHeight! / 2,
    };
    if (segments.some((s) => overlaps(s, label))) struck.push(`label ${edge.label}`);
  }
  expect(struck).toEqual([]);
  expect(outside).toEqual([]);
}

/** Where every node sits along the flow. Stacking order is the author's. */
const columns = (layout: BlockDiagramLayout): Record<string, number> =>
  Object.fromEntries(layout.nodes.flatMap((n) => {
    const b = solidBox(n);
    return b ? [[n.id, b.left]] : [];
  }));

describe("evaluation cases", () => {
  test.each(FOLDED_CASES)("%s is complete, readable and page-shaped", (id) => {
    const ast = parseBlockDiagram(source(id));
    const layout = layoutBlockDiagram(ast);
    expectReadable(layout);

    const drawn = new Set(layout.nodes.map((n) => n.id));
    const declared = [...ast.blocks, ...ast.sums, ...(ast.signals ?? [])].map((n) => n.id);
    expect(declared.filter((d) => !drawn.has(d))).toEqual([]);
    expect(layout.edges).toHaveLength(ast.connections.length);

    const [, width, height] = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(render(source(id)))!;
    const aspect = Number(width) / Number(height);
    expect(aspect).toBeGreaterThanOrEqual(0.4);
    expect(aspect).toBeLessThanOrEqual(3);
  });
});

describe("folding", () => {
  const chain = (n: number): string => [
    "blockdiagram",
    ...Array.from({ length: n }, (_, i) => `s${i} = block("Processing stage ${i}")`),
    ...Array.from({ length: n - 1 }, (_, i) => `s${i} -> s${i + 1} ["signal ${i}"]`),
  ].join("\n");

  test("a short chain stays on one line", () => {
    const tops = new Set(lay(chain(4)).nodes.map((n) => solidBox(n)!.top));
    expect(tops.size).toBe(1);
  });

  test.each([10, 16, 30])("a chain of %i stages folds into rows that all read left to right", (n) => {
    const layout = lay(chain(n));
    expectReadable(layout);
    expect(layout.width / layout.height).toBeLessThanOrEqual(3);
    const boxes = Array.from({ length: n }, (_, i) => solidBox(layout.nodes.find((q) => q.id === `s${i}`)!)!);
    for (let i = 1; i < n; i++) {
      const [a, b] = [boxes[i - 1]!, boxes[i]!];
      if (b.top === a.top) expect(b.left).toBeGreaterThan(a.right);
      else expect(b.top).toBeGreaterThan(a.bottom);
    }
  });
});

describe("feedback", () => {
  test("three nested loops return below the forward path in lanes of their own", () => {
    const layout = lay(`blockdiagram
s1 = sum(+r, -a)
s2 = sum(+x, -b)
s3 = sum(+y, -c)
c1 = block("Outer") [role: controller]
c2 = block("Middle") [role: controller]
c3 = block("Inner") [role: controller]
p = block("Plant") [role: plant]
h1 = block("H1") [role: sensor]
h2 = block("H2") [role: sensor]
h3 = block("H3") [role: sensor]
in -> s1
s1 -> c1
c1 -> s2
s2 -> c2
c2 -> s3
s3 -> c3
c3 -> p
p -> out
p -> h3
h3 -> s3
p -> h2
h2 -> s2
p -> h1
h1 -> s1`);
    expectReadable(layout);
    const returns = layout.nodes.filter((n) => n.kind === "block" && n.isReturn).map((n) => n.id).sort();
    expect(returns).toEqual(["h1", "h2", "h3"]);
    const signs = layout.edges.filter((e) => e.from.startsWith("h")).map((e) => e.polarity?.sign);
    expect(signs).toEqual(["-", "-", "-"]);
  });
});

test("a return block taps beside its source even when the signal leaves for another row", () => {
  const dsl = `blockdiagram
n0 = block("Regulator 5 V 0") [role: sensor]
n1 = block("Sensor 1")
n3 = block("ADC 3")
n4 = block("ADC 4")
n5 = block("Sensor 5")
n6 = block("Controller 6") [role: sensor]
n14 = block("Sensor 14")
n0 -> n1
n1 -> n3 ["signal 1.3"]
n3 -> n4 ["signal 3.4"]
n4 -> n5 ["signal 4.5"]
n5 -> n6 ["signal 5.6"]
n1 -> n14
n14 -> n4
n14 -> n0 ["signal 14.0"]`;
  const layout = lay(dsl);
  expect(layout.edges).toHaveLength(8);
  expectReadable(layout);
});

describe("declaration order", () => {
  test.each(["synth-blockdiagram-reversed-decl-ecu", "blockdiagram-radar-receiver", "synth-blockdiagram-18block-microgrid-scale"])(
    "%s keeps every node in its column when declared backwards",
    (id) => {
      const ast = parseBlockDiagram(source(id));
      const reversed = {
        ...ast,
        blocks: [...ast.blocks].reverse(),
        connections: [...ast.connections].reverse(),
      };
      const layout = layoutBlockDiagram(reversed);
      expectReadable(layout);
      expect(columns(layout)).toEqual(columns(layoutBlockDiagram(ast)));
    }
  );
});

describe("nothing declared disappears", () => {
  test("unwired blocks, sums and signals are drawn and named in a warning", () => {
    const dsl = `blockdiagram
a = block("A")
b = block("B")
spare = block("Spare")
lost = signal("Lost rail")
idle = sum(+x, -y)
a -> b`;
    const result = renderResult(dsl);
    const named = (result.diagnostics ?? []).map((d) => d.message).join("\n");
    for (const [kind, id] of [["block", "spare"], ["signal", "lost"], ["sum", "idle"]]) {
      expect(result.svg).toContain(`data-${kind}-id="${id}"`);
      expect(named).toContain(id);
    }
    expectReadable(lay(dsl));
  });

  test("a list of blocks with no wires is a complete diagram, not an error", () => {
    const layout = lay(`blockdiagram\na = block("A")\nb = block("B")`);
    expect(layout.nodes).toHaveLength(2);
    expectReadable(layout);
  });
});

describe("edge cases", () => {
  test.each([
    ["one block", `a = block("Only")`],
    ["self loop", `a = block("A")\nb = block("B")\na -> b\nb -> b ["hold"]`],
    ["two blocks facing each other", `a = block("A")\nb = block("B")\na -> b ["req"]\nb -> a ["ack"]`],
    ["ring with no entry", `a = block("A")\nb = block("B")\nc = block("C")\na -> b\nb -> c\nc -> a`],
    ["parallel wires", `a = block("A")\nb = block("B")\na -> b ["x"]\na -> b ["y"]\na -> b ["z"]`],
    ["separate systems", `a = block("A")\nb = block("B")\nc = block("C")\nd = block("D")\na -> b\nc -> d`],
    ["six-input sum", `s = sum(+a, -b, +c, -d, +e, -f)\n${["a", "b", "c", "d", "e", "f"]
      .map((k) => `${k} = block("${k}")\n${k} -> s ["w${k}"]`).join("\n")}\ns -> out`],
    ["fan-out of twelve", `hub = block("Hub")\n${Array.from({ length: 12 }, (_, i) =>
      `t${i} = block("Target ${i}")\nhub -> t${i} ["line ${i}"]`).join("\n")}`],
    ["long labels", `a = block("A")\nb = block("B")\na -> b ["an unusually long signal description that has to wrap somewhere"]`],
  ])("%s", (_name, body) => {
    const dsl = `blockdiagram "T"\n${body}`;
    expectReadable(lay(dsl));
    for (const theme of ["default", "dark", "monochrome"] as const) {
      const svg = render(dsl, { theme });
      expect(svg).toMatch(/viewBox="0 0 [\d.]+ [\d.]+"/);
      expect(svg).not.toMatch(/NaN|Infinity|undefined/);
    }
  });

  test("an empty diagram does not crash", () => {
    expect(() => renderResult("blockdiagram")).not.toThrow();
  });
});

test("random systems stay readable", () => {
  let seed = 20260924;
  const random = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
  for (let round = 0; round < 40; round++) {
    const n = 4 + random(16);
    const lines = Array.from({ length: n }, (_, i) =>
      random(6) === 0 && i > 0
        ? `n${i} = sum(+a, -b)`
        : `n${i} = block("Unit ${i}${random(3) ? "" : "\nwith detail"}")${random(5) ? "" : " [role: sensor]"}`
    );
    const seen = new Set<string>();
    const connect = (a: number, b: number): void => {
      if (a === b || seen.has(`${a}>${b}`)) return;
      seen.add(`${a}>${b}`);
      lines.push(`n${a} -> n${b}${random(3) ? ` ["signal ${a}.${b}"]` : ""}`);
    };
    for (let i = 1; i < n; i++) connect(random(3) ? i - 1 : random(i), i);
    for (let i = 0; i < n / 3; i++) connect(random(n), random(n));
    const dsl = `blockdiagram "Random ${round}"\n${lines.join("\n")}`;
    const layout = lay(dsl);
    expect(layout.edges, dsl).toHaveLength(parseBlockDiagram(dsl).connections.length);
    expect(() => expectReadable(layout), dsl).not.toThrow();
  }
});
