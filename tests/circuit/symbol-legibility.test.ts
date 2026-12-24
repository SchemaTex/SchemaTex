import { expect, test } from "vitest";
import { estimateTextWidth } from "../../src/core/text-metrics";
import { layoutCircuit } from "../../src/diagrams/circuit/layout";
import { parseCircuit } from "../../src/diagrams/circuit/parser";
import { renderCircuit } from "../../src/diagrams/circuit/renderer";
import { effectiveSymbolDef } from "../../src/diagrams/circuit/symbols";

function attrs(tag: string) {
  return Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(m => [m[1], m[2]]));
}

test.each([
  { pins: "1,2,3,4" },
  { pins: "1:power,2:return", _terminal_side: "right" },
  { pins: "C:output,A:bidirectional,B:bidirectional" },
  { pins: "IN:input,A,OUT1:output,B", _terminal_split: "2" },
])("keeps terminal legends clear of every lead and screw for $pins", options => {
  const symbol = effectiveSymbolDef("terminal_block", options);
  const svg = symbol.svg(undefined, undefined, options);
  const leads = [...svg.matchAll(/<line [^>]+>/g)].map(m => attrs(m[0]));
  const screws = [...svg.matchAll(/<circle [^>]+>/g)].map(m => attrs(m[0]));
  const legends = [...svg.matchAll(/<text ([^>]+)>([^<]*)<\/text>/g)];
  expect(legends.map(m => m[2])).toEqual(options.pins.split(","));
  expect(screws).toHaveLength(legends.length);
  expect(leads.length).toBeGreaterThanOrEqual(legends.length);
  for (const [, tag, name] of legends) {
    const t = attrs(tag!);
    const w = estimateTextWidth(name!, 9);
    const left = Number(t.x) - (t["text-anchor"] === "end" ? w : t["text-anchor"] === "middle" ? w / 2 : 0);
    const right = left + w, top = Number(t.y) - 9, bottom = Number(t.y) + 3;
    expect(left).toBeGreaterThan(0);
    expect(right).toBeLessThan(symbol.length);
    for (const l of leads) {
      if (+l.y1 < top || +l.y1 > bottom) continue;
      expect(Math.max(+l.x1, +l.x2) < left || Math.min(+l.x1, +l.x2) > right).toBe(true);
    }
    for (const c of screws) {
      if (+c.cy + +c.r < top || +c.cy - +c.r > bottom) continue;
      expect(+c.cx + +c.r < left || +c.cx - +c.r > right).toBe(true);
    }
  }
});

test.each(["up", "down"] as const)("aligns upright DC signs with the actual %s leads", direction => {
  for (const type of ["vsource", "dc_source", "dc_supply"]) {
    const ast = parseCircuit(`circuit\nV1: ${type} ${direction}`);
    const [source] = layoutCircuit(ast).items;
    const svg = renderCircuit(ast);
    const signs = [...svg.matchAll(/<text ([^>]+)>([+−])<\/text>/g)];
    expect(signs).toHaveLength(2);
    for (const [, tag, sign] of signs) {
      const t = attrs(tag!);
      expect(t.transform).toBe(`rotate(${-source.rotation} ${t.x} ${t.y})`);
      const angle = source.rotation * Math.PI / 180;
      const x = source.x + +t.x * Math.cos(angle) - +t.y * Math.sin(angle);
      const y = source.y + +t.x * Math.sin(angle) + +t.y * Math.cos(angle);
      const distance = (pin: string) => Math.hypot(x - source.anchors[pin].x, y - source.anchors[pin].y);
      expect(x).toBeCloseTo(source.anchors.plus.x);
      expect(distance(sign === "+" ? "plus" : "minus")).toBeLessThan(distance(sign === "+" ? "minus" : "plus"));
    }
  }
});

test.each(["plc", "generic_ic"])("%s fits the model between pin columns and paints its title once", type => {
  const title = "AirGuard SafeControl Controller", model = "Programmable Controller Module 800";
  const options = { model, ic_label: model, pins_left: "CONTROL_INPUT", pins_right: "MOTOR_OUTPUT" };
  const symbol = effectiveSymbolDef(type, options);
  const svg = symbol.svg(title, undefined, options);
  const box = attrs(svg.match(/<rect [^>]*>/)![0]);
  const marking = attrs(svg.match(/<text [^>]*class="schematex-circuit-meter"[^>]*>/)![0]);
  expect(svg).toContain(model);
  expect(svg).not.toContain(title);
  expect(+box.width).toBe(symbol.length);
  const half = estimateTextWidth(model, 12, { fontWeight: 700 }) / 2;
  expect(+marking.x - half).toBeGreaterThan(type === "plc" ? 0 : estimateTextWidth(options.pins_left, 9) + 4);
  expect(+marking.x + half).toBeLessThan(+box.width - (type === "plc" ? 0 : estimateTextWidth(options.pins_right, 9) + 4));
  const rendered = renderCircuit(parseCircuit(`circuit netlist\nU1 a b type=${type} label="${title}"`));
  expect(rendered.split(title)).toHaveLength(2);
});
