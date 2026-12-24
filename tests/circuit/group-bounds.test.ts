import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { renderResult } from "../../src/core/api";
import { parseCircuit } from "../../src/diagrams/circuit/parser";
import { schematicNetlistLayout } from "../../src/diagrams/circuit/schematic-layout";

function expectFiniteDrawing(source: string) {
  const result = renderResult(source, { scene: true });
  expect(result.ok).toBe(true);
  expect(result.svg).not.toMatch(/NaN|Infinity/);
  const viewBox = result.svg.match(/viewBox="([^"]+)"/)?.[1].split(/\s+/).map(Number) ?? [];
  expect(viewBox).toHaveLength(4);
  expect(viewBox.every(Number.isFinite)).toBe(true);
  expect(viewBox[2]).toBeGreaterThan(0);
  expect(viewBox[3]).toBeGreaterThan(0);
  for (const item of result.scene ?? []) {
    if (item.bbox) expect(Object.values(item.bbox).every(Number.isFinite)).toBe(true);
  }
  return result.svg;
}

it.each([
  ["T1", "ends", false], ["Jack", "ports", false],
  ["T1", "ends", true], ["Jack", "ports", true],
] as const)("keeps an isolated terminal group finite (%s, %s, reversed=%s)", (id, group, reverse) => {
  const parts = [`${id} a b type=terminal_block pins="1,2"`, "R1 a b 1k"];
  const source = ["circuit netlist", ...(reverse ? parts.reverse() : parts), `group ${group} "Field": ${id}`].join("\n");
  expect(expectFiniteDrawing(source)).toContain("Field");
  const layout = schematicNetlistLayout(parseCircuit(source))!;
  const block = layout.items.find(item => item.component.id === id)!;
  for (const pin of ["1", "2"]) {
    expect(layout.routes.some(route => route.points.some(p =>
      p.x === block.anchors[pin].x && p.y === block.anchors[pin].y))).toBe(true);
  }
});

it("lays out terminal-only banks, including when no interior component exists", () => {
  expectFiniteDrawing('circuit netlist\nT1 a b pins="1,2"\nT2 a b pins="1,2"\ngroup ends: T1 T2');
});

it("omits empty groups without a phantom caption or an invalid offset", () => {
  const ast = parseCircuit("circuit netlist\nR1 a b 1k\ngroup load: R1");
  ast.groups?.unshift({ id: "empty", label: "Empty", components: [] });
  const layout = schematicNetlistLayout(ast)!;
  expect(layout.flags?.some(flag => flag.label === "Empty")).toBe(false);
  expect([layout.width, layout.height, layout.offsetX, layout.offsetY].every(Number.isFinite)).toBe(true);
});

it("renders the full 24 V SafeControl dual-motor harness with all groups in the viewBox", () => {
  const source = readFileSync(new URL("../fixtures/regression/circuit-dual-motor-harness.sx", import.meta.url), "utf8");
  const svg = expectFiniteDrawing(source);
  for (const part of parseCircuit(source).components) expect(svg).toContain(`data-id="${part.id}"`);
  expect(svg).toContain("Y-Splitter Harness");
});

it("places a ground-only group once at its rail and retains the group caption", () => {
  const svg = expectFiniteDrawing('circuit netlist\nG1 0 type=ground\nR1 a 0 1k\ngroup return "Return": G1');
  expect(svg.match(/data-sx-key="node:G1"/g)).toHaveLength(1);
  expect(svg).toContain("Return");
});
