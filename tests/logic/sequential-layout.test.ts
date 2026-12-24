import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderResult } from "../../src/core/api";
import { layoutLogic, MODULE_HEADER, type LogicLayoutResult } from "../../src/diagrams/logic/layout";
import { parseLogic } from "../../src/diagrams/logic/parser";
import { renderLogic } from "../../src/diagrams/logic/renderer";

const trafficLight = readFileSync(new URL(
  "../../visual-eval/cases/chatdiagram-2026-09-30-logic-four-way-traffic-light-controller-logic/source.sx", import.meta.url), "utf8");
const layoutOf = (source: string) => layoutLogic(parseLogic(source));
const columnOf = (layout: LogicLayoutResult, id: string) => layout.nodes.find(n => n.id === id && n.kind === "gate")!.layer;
const pointsOf = (path: string) => [...path.matchAll(/[ML] ([\d.-]+),([\d.-]+)/g)].map(m => ({ x: +m[1]!, y: +m[2]! }));

/** A synchronous counter: every flip-flop feeds its own next-state XOR. */
function counter(bits: number): string {
  const index = Array.from({ length: bits }, (_, i) => i);
  return [
    "logic", "input CLK, RST, EN", `output ${index.map(i => `Q${i}`).join(", ")}, TC`,
    'module "Count" {', "t0 = BUF(EN)",
    ...index.flatMap(i => [`d${i} = XOR(Q${i}, t${i})`, `Q${i} = DFF(d${i}, CLK, RST)`, `t${i + 1} = AND(t${i}, Q${i})`]),
    "}", 'module "Terminal count" {', `TC = BUF(t${bits})`, "}",
  ].join("\n");
}

describe("sequential circuits read left to right", () => {
  it("lays the traffic-light controller out in stages instead of one tall column", () => {
    const layout = layoutOf(trafficLight);
    const stages = [["d0", "d1"], ["Q0", "Q1"], ["nQ0", "nQ1"], ["p0", "p1", "p2", "p3"], ["eNS", "eEW"], ["NS_G", "EW_G"]]
      .map(ids => new Set(ids.map(id => columnOf(layout, id))));
    for (const stage of stages) expect(stage.size).toBe(1);
    const columns = stages.map(stage => [...stage][0]!);
    expect(columns).toEqual([...columns].sort((a, b) => a - b));
    expect(new Set(columns).size).toBe(columns.length);
    expect(layout.height / layout.width).toBeLessThan(1.2);
    expect(layout.degradation).toBeUndefined();
  });

  it.each([2, 4])("breaks the state feedback of a %i-bit counter", bits => {
    const layout = layoutOf(counter(bits));
    for (let i = 0; i < bits; i++) expect(columnOf(layout, `d${i}`)).toBeLessThan(columnOf(layout, `Q${i}`));
    expect(columnOf(layout, "TC")).toBeGreaterThan(columnOf(layout, `Q${bits - 1}`));
    expect(layout.height).toBeLessThan(layout.width);
    expect(layout.degradation).toBeUndefined();
  });

  it("keeps a shift register a chain and stacks a cross-coupled latch", () => {
    const shift = layoutOf("logic\ninput D, CLK\noutput Q2\nQ0 = DFF(D, CLK)\nQ1 = DFF(Q0, CLK)\nQ2 = DFF(Q1, CLK)");
    expect(["Q0", "Q1", "Q2"].map(id => columnOf(shift, id))).toEqual([1, 2, 3]);
    const ring = layoutOf("logic\ninput CLK\noutput Q0\nQ0 = DFF(Q2, CLK)\nQ1 = DFF(Q0, CLK)\nQ2 = DFF(Q1, CLK)");
    expect(["Q0", "Q1", "Q2"].map(id => columnOf(ring, id))).toEqual([1, 2, 3]);
    const latch = layoutOf("logic\ninput S, R\noutput Q, P\nQ = NOR(R, P)\nP = NOR(S, Q)");
    expect(columnOf(latch, "Q")).toBe(columnOf(latch, "P"));
  });

  it("draws the same circuit the same way whatever its ids and line order", () => {
    const gates = (source: string, rename = (id: string) => id) => {
      const layout = layoutOf(source);
      return {
        nodes: layout.nodes.filter(n => n.kind === "gate").map(n => `${rename(n.id)} ${n.x},${n.y}`).sort(),
        wires: layout.wires.map(w => `${rename(w.fromNode)} ${rename(w.toNode.replace("$out$", ""))} ${w.path}`).sort(),
        frames: layout.modules.map(m => `${m.label} ${m.x},${m.y},${m.width},${m.height}`).sort(),
      };
    };
    const base = gates(trafficLight);

    const ids = ["nQ0", "nQ1", "d0", "d1", "p0", "p1", "p2", "p3", "eNS", "eEW"];
    const renamed = new Map(ids.map((id, i) => [id, `z${ids.length - i}`]));
    const back = new Map([...renamed].map(([a, b]) => [b, a]));
    const swap = (names: Map<string, string>) => (text: string) => text.replace(/\b\w+\b/g, word => names.get(word) ?? word);
    expect(gates(swap(renamed)(trafficLight), swap(back))).toEqual(base);

    // Reverse the statements inside each module, the modules, and the loose gates.
    const [head, ...modules] = trafficLight.trim().split(/\n(?=module)/);
    const lines = head!.split("\n").filter(Boolean);
    const reordered = [
      ...lines.slice(0, 3),
      ...modules.map(m => { const l = m.trim().split("\n"); return [l[0], ...l.slice(1, -1).reverse(), l.at(-1)].join("\n"); }).reverse(),
      ...lines.slice(3).reverse(),
    ].join("\n");
    expect(gates(reordered)).toEqual(base);
  });
});

describe.each([["traffic light", trafficLight], ["counter", counter(3)]])("group frames: %s", (_name, source) => {
  const layout = layoutOf(source);
  const members = new Map(parseLogic(source).gates.map(g => [g.id, g.moduleId]));

  it("keeps every wire out of the title bands", () => {
    for (const m of layout.modules) for (const wire of layout.wires) {
      const points = pointsOf(wire.path);
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1]!, b = points[i]!;
        const hits = Math.max(a.x, b.x) > m.x && Math.min(a.x, b.x) < m.x + m.width
          && Math.max(a.y, b.y) > m.y && Math.min(a.y, b.y) < m.y + MODULE_HEADER;
        expect(hits, `${wire.fromNode}→${wire.toNode} crosses "${m.label}"`).toBe(false);
      }
    }
  });

  it("frames exactly its own gates and overlaps no other frame", () => {
    for (const m of layout.modules) {
      for (const n of layout.nodes.filter(n => n.geometry)) {
        const inside = n.x < m.x + m.width && n.x + n.geometry!.width > m.x && n.y < m.y + m.height && n.y + n.geometry!.height > m.y;
        expect(inside, `${n.id} in "${m.label}"`).toBe(members.get(n.id) === m.id);
      }
      for (const other of layout.modules) if (other !== m) {
        expect(m.x < other.x + other.width && other.x < m.x + m.width && m.y < other.y + other.height && other.y < m.y + m.height).toBe(false);
      }
    }
  });

  it("draws frames after the wires, whose halos would erase them", () => {
    const svg = renderLogic(parseLogic(source));
    expect(svg.indexOf('class="schematex-logic-modules"')).toBeGreaterThan(svg.lastIndexOf('class="schematex-logic-wire-clearance"'));
  });
});

it("ends every wire at its ports instead of running through their labels", () => {
  const layout = layoutOf(counter(3));
  const inputs = layout.nodes.filter(n => n.kind === "input"), outputs = layout.nodes.filter(n => n.kind === "output");
  for (const wire of layout.wires) for (const p of pointsOf(wire.path)) {
    expect(p.x).toBeGreaterThanOrEqual(inputs[0]!.x + inputs[0]!.portWidth!);
    expect(p.x).toBeLessThanOrEqual(outputs[0]!.x);
  }
});

it("centres the complement bar over its Q", () => {
  const svg = renderLogic(parseLogic("logic\ninput D, CLK\noutput Q\nQ = DFF(D, CLK)"));
  const bar = svg.match(/<line x1="([\d.]+)" y1="([\d.]+)" x2="([\d.]+)"[^>]*pin-overline/)!;
  const letters = [...svg.matchAll(/<text x="([\d.]+)" y="([\d.]+)"[^>]*text-anchor="middle"[^>]*>Q<\/text>/g)];
  expect(letters).toHaveLength(2);
  const below = letters.find(l => +l[2]! > +bar[2]! && +l[2]! - +bar[2]! < 12)!;
  expect((+bar[1]! + +bar[3]!) / 2).toBe(+below[1]!);
});

it.each([[12, 3, "valid"], [30, 8, "partial"]])("reports honestly whether %i gates on %i shared inputs route cleanly", (gates, width, status) => {
  const inputs = Array.from({ length: width }, (_, i) => `A${i}`).join(", ");
  const ids = Array.from({ length: gates }, (_, i) => `G${i}`);
  const result = renderResult(`logic\ninput ${inputs}\noutput Z\n${ids.map(id => `${id} = AND(${inputs})`).join("\n")}\nZ = OR(${ids.join(", ")})`, { renderBudgetMs: Infinity });
  expect(result.status).toBe(status);
  expect(result.diagnostics.map(d => d.code)).toEqual(status === "valid" ? [] : ["LOGIC_ROUTING_DEGRADED"]);
  expect(result.svg.match(/data-to="Z"/g)).toHaveLength(gates);
});
