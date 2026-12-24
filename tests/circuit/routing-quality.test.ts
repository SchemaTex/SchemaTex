import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parseMachineSections } from "../../src/core/editing";
import {
  intersectsBox, orthogonalRouteDetailed, routeBudget, segmentEntersBox, type RoutedNet,
} from "../../src/core/layout/orthogonal-router";
import { layoutCircuitNetlist, type AutoLayoutResult } from "../../src/diagrams/circuit/autolayout";
import { measureRouting } from "../../src/diagrams/circuit/layout-quality";
import { parseCircuit } from "../../src/diagrams/circuit/parser";
import { renderCircuit } from "../../src/diagrams/circuit/renderer";
import { boxOf, captionLeader, labelBox } from "../../src/diagrams/circuit/schematic-layout";

test.each(["x", "y"] as const)("separates fallback tracks on the %s axis after grid exhaustion", axis => {
  const point = (t: number, offset = 0) => axis === "x" ? { x: t, y: offset } : { x: offset, y: t };
  const routes: RoutedNet[] = [{ net: "occupied", points: [point(-20), point(220)] }];
  const box = { left: -40, right: 40, top: 75, bottom: 125 };
  if (axis === "x") Object.assign(box, { left: 75, right: 125, top: -40, bottom: 40 });
  for (let i = 0; i < 10; i++) {
    const net = `branch-${i}`, start = point(i * 6), end = point(200 - i * 6);
    const result = orthogonalRouteDetailed(start, end, [box], routes, net, Infinity, routeBudget(0));
    expect(result.degradation).toBe("budget");
    expect(result.points[0]).toEqual(start);
    expect(result.points.at(-1)).toEqual(end);
    for (const [j, b] of result.points.slice(1).entries()) {
      const a = result.points[j]!;
      expect(a.x === b.x || a.y === b.y).toBe(true);
      expect(intersectsBox(a, b, box)).toBe(false);
      for (const route of routes) for (const [k, d] of route.points.slice(1).entries()) {
        const c = route.points[k]!;
        const fixed = a.x === b.x ? "x" : "y", along = fixed === "x" ? "y" : "x";
        if (a[fixed] !== c[fixed] || a[fixed] !== d[fixed]) continue;
        const overlap = Math.min(Math.max(a[along], b[along]), Math.max(c[along], d[along]))
          - Math.max(Math.min(a[along], b[along]), Math.min(c[along], d[along]));
        expect(overlap, `${route.net} and ${net}`).toBeLessThanOrEqual(0);
      }
    }
    routes.push({ net, points: result.points });
  }
});

test("escapes different occupied axes at two blocked ports without borrowing either net", () => {
  const start = { x: 0, y: 0 }, end = { x: 100, y: 100 };
  const routes = [
    { net: "row", points: [{ x: -10, y: 0 }, { x: 120, y: 0 }] },
    { net: "column", points: [{ x: 100, y: -10 }, { x: 100, y: 120 }] },
  ];
  const boxes = [{ left: -3, right: 3, top: -3, bottom: 3 }];
  const route = orthogonalRouteDetailed(start, end, boxes, routes, "signal");
  expect(route.degradation).toBe("blocked");
  expect(route.points[1]!.x).toBe(start.x);
  expect(route.points.at(-2)!.y).toBe(end.y);
  expect(orthogonalRouteDetailed(start, end, boxes, routes.reverse(), "renamed")).toEqual(route);
});

const cases = [
  "chatdiagram-2026-09-30-circuit-dual-analog-pi-control-with-esp32-monitoring",
  "circuit-professional-2026-09-20-remote-pump-control",
  "circuit-weekly-2026-09-20-ats-wiring",
];

function checkDrawing(layout: AutoLayoutResult, nets: string[]) {
  const captions = layout.items.filter(i => i.labelPos).map(item => {
    const box = labelBox(item.component, item.labelPos!);
    return { item, box, rect: { left: box.minX, right: box.maxX, top: box.minY, bottom: box.maxY } };
  });
  const obstacles = layout.items.map(item => {
    const b = boxOf(item, -1);
    return { left: b.minX, right: b.maxX, top: b.minY, bottom: b.maxY };
  });
  const quality = measureRouting(layout.routes, nets, { obstacles, captions: captions.map(c => c.rect) });
  expect(quality.overlap).toBe(0);
  expect(quality.captionHits).toBe(0);
  expect(quality.bodyHits).toBe(0);
  for (const { item, box } of captions) {
    const leader = captionLeader(boxOf(item, 0), box);
    if (leader) expect(Math.hypot(leader.from.x - leader.to.x, leader.from.y - leader.to.y),
      item.component.id).toBeLessThanOrEqual(120);
    for (const other of captions) {
      if (other.item === item) continue;
      const r = other.rect;
      if (box.minX < r.right && box.maxX > r.left && box.minY < r.bottom && box.maxY > r.top)
        throw new Error(`Overlapping captions: ${item.component.id}, ${other.item.component.id}`);
      if (leader && segmentEntersBox(leader.from, leader.to, r))
        throw new Error(`Leader from ${item.component.id} enters ${other.item.component.id}`);
    }
  }
}

for (const id of cases) {
  test.each(["original", "renamed", "reordered"])(
    `${id} keeps nets and labels separate before and after pin overrides (%s)`, variant => {
      let source = readFileSync(new URL(`../../visual-eval/cases/${id}/source.sx`, import.meta.url), "utf8");
      if (variant === "renamed") {
        // Preserve the SPICE type prefix and rename both declarations and overrides.
        source = source.replace(/^(pin )?([A-Z]+)(\d+) /gm, "$1$2x$3 ");
      }
      const { body, pins } = parseMachineSections(source);
      const [header, ...parts] = body.trim().split("\n");
      const ast = parseCircuit(variant === "reordered" ? [header, ...parts.reverse()].join("\n") : body);
      const layout = layoutCircuitNetlist(ast);
      const nets = ast.nets.map(n => n.id);
      expect(pins.size).toBeGreaterThan(0);
      checkDrawing(layout, nets);
      const svg = renderCircuit(ast, { __pins: pins }, layout);
      for (const [name, pin] of pins) {
        const item = layout.items.find(i => i.component.id === name)!;
        const anchors = Object.values(item.anchors);
        expect(Math.min(...anchors.map(a => a.x)) + layout.offsetX - 18).toBeCloseTo(pin.x);
        expect(Math.min(...anchors.map(a => a.y)) + layout.offsetY + (ast.title ? 24 : 0) - 22).toBeCloseTo(pin.y);
      }
      checkDrawing(layout, nets);
      const leaders = [...svg.matchAll(/<line x1="([^"]+)" y1="([^"]+)" x2="([^"]+)" y2="([^"]+)" class="schematex-circuit-label-leader"/g)];
      expect(leaders.length).toBeGreaterThan(0);
      for (const [, x, y, u, v] of leaders) {
        expect(Math.hypot(Number(x) - Number(u), Number(y) - Number(v))).toBeLessThanOrEqual(variant === "original" ? 96 : 120);
      }
    }, 20_000);
}
