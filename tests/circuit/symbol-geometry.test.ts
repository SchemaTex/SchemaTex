import { Resvg } from "@resvg/resvg-js";
import { describe, expect, it } from "vitest";
import { renderResult } from "../../src/core/api";
import { escapeXml } from "../../src/core/svg";
import { layoutCircuit } from "../../src/diagrams/circuit/layout";
import { parseCircuit } from "../../src/diagrams/circuit/parser";
import { boxOf } from "../../src/diagrams/circuit/schematic-layout";
import { effectiveSymbolDef } from "../../src/diagrams/circuit/symbols";

function segments(svg: string) {
  return [...svg.matchAll(/<line\b[^>]*>/g)].map(([line]) => {
    const coord = (name: string) => Number(line.match(new RegExp(`\\b${name}="([^"]+)"`))?.[1]);
    return [{ x: coord("x1"), y: coord("y1") }, { x: coord("x2"), y: coord("y2") }];
  });
}

describe("circuit electrical anchors and artwork", () => {
  it.each(["ground", "vcc"] as const)("connects %s to centred transverse bars in the correct direction", type => {
    const sign = type === "ground" ? 1 : -1;
    for (const declaration of [type, `P: ${type}`]) {
      const [part] = layoutCircuit(parseCircuit(`circuit\n${declaration}`)).items;
      expect(part.rotation).toBe(sign === 1 ? 90 : 270);
      expect(part.anchors.start).toEqual({ x: 0, y: 0 });
      expect(part.anchors.end.x).toBeCloseTo(0);
      expect(part.anchors.end.y).toBe(sign * part.length);
      const [lead, ...bars] = segments(effectiveSymbolDef(type).svg());
      expect(lead[0]).toEqual(part.anchors.start);
      expect(lead[1].y).toBe(0);
      expect(lead[1].x).toBeGreaterThan(0);
      expect(bars).toHaveLength(type === "ground" ? 3 : 1);
      expect(bars[0][0].x).toBe(lead[1].x);
      for (const [i, [a, b]] of bars.entries()) {
        expect(a.x).toBe(b.x);
        expect(a.y).toBe(-b.y);
        expect(b.y).toBeGreaterThan(0);
        expect(a.x).toBeLessThanOrEqual(part.length);
        if (i) {
          expect(a.x).toBeGreaterThan(bars[i - 1][0].x);
          expect(b.y).toBeLessThan(bars[i - 1][1].y);
        }
      }
      const bounds = boxOf(part, 0);
      expect(bounds.minX).toBeCloseTo(-bounds.maxX);
      expect(sign === 1 ? bounds.minY : -bounds.maxY).toBeCloseTo(-1);
    }
  });

  const contracts = {
    resistor: { start: [0, 0], end: [40, 0] },
    capacitor: { start: [0, 0], end: [20, 0] },
    electrolytic_cap: { start: [0, 0], end: [20, 0] },
    voltage_regulator: { in: [0, 0], gnd: [30, 20], out: [60, 0] },
    opamp: { plus: [0, -10], minus: [0, 10], out: [50, 0] },
    relay_coil: { start: [0, 0], end: [40, 0] },
    relay: { coil_a: [0, -14], coil_b: [0, 14], common: [68, -10], no: [68, 10] },
    relay_spdt: { coil_a: [0, -16], coil_b: [0, 16], common: [72, 0], nc: [72, -16], no: [72, 16] },
  };
  for (const [type, pins] of Object.entries(contracts)) {
    it(`keeps every ${type} pin on the painted symbol under rotation`, () => {
      for (const [i, dir] of ["right", "down", "left", "up"].entries()) {
        const [part] = layoutCircuit(parseCircuit(`circuit\nP: ${type} ${dir}`)).items;
        const def = effectiveSymbolDef(part.component.componentType);
        const bounds = boxOf(part, 0);
        const svg = def.svg();
        // Verify ink at each pin independently of SVG primitive or path syntax.
        const image = new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128">
          <g transform="translate(32,64)" stroke="black" fill="none">${svg}</g>
        </svg>`, { font: { loadSystemFonts: false } }).render();
        const pixels = image.pixels;
        expect(def.netlistPins ?? ["start", "end"]).toEqual(Object.keys(pins));
        for (const [name, [x, y]] of Object.entries(pins)) {
          expect(def.anchors[name]).toEqual({ x, y });
          const at = part.anchors[name];
          const [tx, ty] = [[x, y], [-y, x], [-x, -y], [y, -x]][i];
          expect(at.x).toBeCloseTo(tx);
          expect(at.y).toBeCloseTo(ty);
          expect(at.x).toBeGreaterThanOrEqual(bounds.minX);
          expect(at.x).toBeLessThanOrEqual(bounds.maxX);
          expect(at.y).toBeGreaterThanOrEqual(bounds.minY);
          expect(at.y).toBeLessThanOrEqual(bounds.maxY);
          const touchesInk = [-1, 0].some(dx => [-1, 0].some(dy =>
            pixels[((64 + y + dy) * image.width + 32 + x + dx) * 4 + 3] > 0));
          expect(touchesInk, `${type}.${name} has no painted connection`).toBe(true);
        }
      }
    });
  }
});

it("escapes user-supplied text at every raw circuit symbol boundary", () => {
  const attack = "</text><script>alert(1)</script>&";
  const result = renderResult(`circuit\nU1: voltage_regulator model="${attack}"`);
  expect(result.ok).toBe(true);
  for (const svg of [
    result.svg,
    effectiveSymbolDef("terminal_block").svg(undefined, undefined, { pins: attack }),
    effectiveSymbolDef("enclosure").svg(attack),
    effectiveSymbolDef("plc").svg(undefined, undefined, { model: attack }),
  ]) {
    expect(svg).toContain(escapeXml(attack));
    expect(svg).not.toContain("<script>");
  }
});

it("uses one electrical terminal for explicit power symbols and honors authored direction", () => {
  const ast = parseCircuit("circuit netlist\nP1 VP type=vcc\nR1 VP 0 1k\nG1 0 type=ground");
  expect(ast.pinMap?.P1).toEqual({ start: "VP" });
  expect(ast.pinMap?.G1).toEqual({ start: "GND" });
  const result = renderResult("circuit netlist\nP1 VP type=vcc\nR1 VP 0 1k\nG1 0 type=ground");
  expect(result.svg).toContain('rotate(270)" data-id="P1"');
  expect(result.svg).toContain('rotate(90)" data-id="G1"');
  expect(layoutCircuit(parseCircuit("circuit\nground left")).items[0].rotation).toBe(180);
});
