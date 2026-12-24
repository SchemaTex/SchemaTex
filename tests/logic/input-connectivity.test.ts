import { expect, it } from "vitest";
import { renderResult } from "../../src/core/api";
import { layoutLogic } from "../../src/diagrams/logic/layout";
import { parseLogic } from "../../src/diagrams/logic/parser";

function checkConnections(source: string) {
  const ast = parseLogic(source);
  const layout = layoutLogic(ast);
  const result = renderResult(source);
  expect(result.ok).toBe(true);
  expect(result.svg).not.toMatch(/NaN|Infinity/);
  const count = ast.gates.reduce((n, g) => n + g.inputs.length, ast.outputs.length);
  expect(layout.wires).toHaveLength(count);
  expect(result.svg.match(/data-from=/g)).toHaveLength(count);
  for (const gate of ast.gates) {
    const target = layout.nodes.find(node => node.id === gate.id)!;
    const pins = target.geometry!.inputPins;
    const wires = layout.wires.filter(w => w.toNode === gate.id);
    expect(wires.map(w => w.fromNode)).toEqual(gate.inputs.map(id => id.replace(/^~/, "")));
    expect(new Set(wires.map(w => `${w.toX},${w.toY}`)).size).toBe(gate.inputs.length);
    for (const [i, wire] of wires.entries()) {
      expect(wire.toX).toBeCloseTo(target.x + pins[i].x);
      expect(wire.toY).toBeCloseTo(target.y + pins[i].y);
      expect(wire.path).toMatch(/^M .* L /);
      expect(result.svg).toContain(`data-from="${wire.fromNode}" data-to="${gate.id}"`);
    }
  }
  return layout;
}

for (const fanout of [false, true]) for (const reverse of [false, true]) {
  it.each([["D", "CLK", "RST", "Q"], ["sample", "tick", "clear", "stored"]])(
    `routes the third DFF input %s, %s, %s → %s (fan-out=${fanout}, reverse=${reverse})`, (data, clock, reset, q) => {
      const lines = [`input ${data}, ${clock}, ${reset}`, `output ${q}`, `${q} = DFF(${data}, ${clock}, ${reset})`];
      if (fanout) lines.push(`other = AND(${reset}, ${data})`);
      const layout = checkConnections(["logic", ...(reverse ? lines.reverse() : lines)].join("\n"));
      const ff = layout.nodes.find(n => n.id === q)!;
      expect(ff.geometry?.inputPins.map(pin => pin.id)).toEqual(["D", "CLK", "RST"]);
      expect(ff.geometry?.clockPin).toBe("CLK");
      expect(layout.wires.filter(w => w.fromNode === reset)).toHaveLength(fanout ? 2 : 1);
    });
}

it.each(["TFF", "JKFF", "LATCH_D", "LATCH_SR", "SRFF", "AND", "MUX", "TRISTATE_BUF", "DECODER"])(
  "routes each declared input of %s to a distinct pin", type => {
    checkConnections(`logic [style: iec]\ninput A,B,C,D\nG = ${type}(A,B,~C,D)\noutput G`);
  });
