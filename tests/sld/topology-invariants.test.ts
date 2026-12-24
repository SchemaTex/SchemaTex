import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderResult } from "../../src";
import { layoutSLD, type SLDLayoutNode } from "../../src/diagrams/sld/layout";
import { parseSLDDSL } from "../../src/diagrams/sld/parser";

/** Drawings that must also stay near page proportions. */
const GALLERY = [
  "chatdiagram-2026-09-30-sld-pv-anlage-mit-haus-hallen-und-notstromverteilung",
  "chatdiagram-2026-09-30-sld-solar-pv-g99-grid-tied-single-line-diagram",
  "chatdiagram-2026-09-30-sld-utility-scale-pv-single-line-diagram",
  "chatdiagram-2026-09-30-sld-off-grid-solar-transfer-switch-system",
  "chatdiagram-2026-09-30-sld-transmission-interconnection-with-distributed-ge",
  "sld-data-centre-dual-feed",
  "synth-sld-ring-main-4sub",
  "synth-sld-12feeder-mcc",
  "synth-sld-dual-bus-microgrid-reversed",
  "synth-sld-hospital-3tier-redundant",
];
const gallery = (id: string) =>
  readFileSync(new URL(`../../visual-eval/cases/${id}/source.sx`, import.meta.url), "utf8");

const feeders = (bus: string, count: number) =>
  Array.from({ length: count }, (_, i) => [
    `${bus}F${i} = breaker [label: "Feeder ${i + 1}", rating: "100A"]`,
    `${bus}M${i} = motor [label: "Motor ${i + 1}"]`,
    `${bus} -> ${bus}F${i}`,
    `${bus}F${i} -> ${bus}M${i}`,
  ]).flat();

const EDGE_CASES: Record<string, string[]> = {
  "directed cycle": [
    "A = bus", "B = breaker", "C = bus", "D = breaker",
    "A -> B", "B -> C", "C -> D", "D -> A",
  ],
  "cycle without any bus": ["A = breaker", "B = breaker", "C = breaker", "A -> B", "B -> C", "C -> A"],
  "two-way pair": ["A = bus", "B = bus", "A -> B", "B -> A"],
  "self-loop": ["U = utility", "A = bus", "U -> A", "A -> A"],
  "repeated connection": ["U = utility", "A = bus", "U -> A", "U -> A"],
  "ring without a tie": [
    "U = utility", "S = bus", "U -> S",
    ...["R1", "R2", "R3"].flatMap((r) => [`${r} = bus`, `${r}L = load`, `${r} -> ${r}L`]),
    ...["K1", "K2", "K3", "K4"].map((k) => `${k} = switch_load`),
    "S -> K1", "K1 -> R1", "R1 -> K2", "K2 -> R2", "R2 -> K3", "K3 -> R3", "R3 -> K4", "K4 -> S",
  ],
  "chain of bus ties": [
    ...["A", "B", "C", "D"].flatMap((b) => [`U${b} = utility`, `${b} = bus`, `U${b} -> ${b}`, ...feeders(b, 2)]),
    ...["AB", "BC", "CD"].flatMap((t) => [`T${t} = bus_tie`, `${t[0]} -> T${t}`, `T${t} -> ${t[1]}`]),
  ],
  "closed triangle of bus ties": [
    ...["A", "B", "C"].flatMap((b) => [`U${b} = utility`, `${b} = bus`, `U${b} -> ${b}`, ...feeders(b, 1)]),
    ...["AB", "BC", "CA"].flatMap((t) => [`T${t} = bus_tie`, `${t[0]} -> T${t}`, `T${t} -> ${t[1]}`]),
  ],
  "tie parallel to a transformer": [
    "U = utility", "HV = bus", "TX = transformer_dy", "LV = bus", "T = bus_tie", "L = load",
    "U -> HV", "HV -> TX", "TX -> LV", "HV -> T", "T -> LV", "LV -> L",
  ],
  "twelve feeders on one bus": ["U = utility", "MCC = bus", "U -> MCC", ...feeders("MCC", 12)],
  "separate systems": ["U = utility", "A = bus", "U -> A", "G = generator", "B = bus", "G -> B", "X = load"],
  "relay and metering": [
    "U = utility", "CT = ct", "CB = breaker", "R = relay", "B = bus", "M = watthour_meter",
    "U -> CT", "CT -> CB", "CB -> B", "CT -> R", "R -> CB", "B -> M",
  ],
};

interface Box { left: number; right: number; top: number; bottom: number }
const body = (n: SLDLayoutNode): Box =>
  n.nodeType === "bus"
    ? { left: n.busLeft!, right: n.busRight!, top: n.y - 2, bottom: n.y + 2 }
    : { left: n.x - n.halfWidth, right: n.x + n.halfWidth, top: n.topY, bottom: n.bottomY };
const meet = (a: Box, b: Box) =>
  a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;

function expectSound(source: string) {
  const result = renderResult(source, { type: "sld" });
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  expect(result.ok).toBe(true);
  const svg = result.svg!;
  expect(svg).not.toMatch(/NaN|Infinity|undefined/);
  const view = /viewBox="([^"]+)"/.exec(svg)![1]!.split(/\s+/).map(Number);
  expect(view).toHaveLength(4);
  expect(view.every(Number.isFinite) && view[2]! > 0 && view[3]! > 0).toBe(true);

  const ast = parseSLDDSL(source);
  for (const n of ast.nodes) expect(svg, `device ${n.id}`).toContain(`data-id="${n.id}"`);
  const drawn = [...svg.matchAll(/<[^>]*data-from="([^"]+)"[^>]*data-to="([^"]+)"/g)].map((m) => `${m[1]} -> ${m[2]}`);
  for (const link of new Set(ast.connections.map((e) => `${e.from} -> ${e.to}`)))
    expect(drawn.filter((d) => d === link).length, link)
      .toBeGreaterThanOrEqual(ast.connections.filter((e) => `${e.from} -> ${e.to}` === link).length);

  const layout = layoutSLD(ast), crossings: string[] = [];
  for (const e of layout.edges) {
    const points = [...e.path.matchAll(/[ML] (\S+) (\S+)/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));
    expect(points.length, `${e.from} -> ${e.to}`).toBeGreaterThan(1);
    points.slice(1).forEach((b, i) => {
      const a = points[i]!;
      const wire = {
        left: Math.min(a.x, b.x) - 0.6, right: Math.max(a.x, b.x) + 0.6,
        top: Math.min(a.y, b.y) - 0.6, bottom: Math.max(a.y, b.y) + 0.6,
      };
      for (const n of layout.nodes)
        if (n.node.id !== e.from && n.node.id !== e.to && meet(wire, body(n))) crossings.push(`${e.from} -> ${e.to} over ${n.node.id}`);
    });
  }
  expect(crossings).toEqual([]);
  layout.nodes.forEach((a, i) => layout.nodes.slice(i + 1).forEach((b) =>
    expect(meet(body(a), body(b)), `${a.node.id} on ${b.node.id}`).toBe(false)));
  return { ratio: view[2]! / view[3]!, layout, result };
}

/** Deterministic shuffle: a source line order nobody chose on purpose. */
function shuffled(lines: string[], seed: number): string[] {
  const out = [...lines];
  let state = seed;
  for (let i = out.length - 1; i > 0; i--) {
    state = (state * 48271) % 2147483647;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

describe("SLD topology invariants", () => {
  it.each(GALLERY)("%s is complete, uncrossed and page-shaped", (id) => {
    const { ratio, result } = expectSound(gallery(id));
    expect(result.diagnostics).toEqual([]);
    expect(ratio).toBeGreaterThanOrEqual(0.4);
    expect(ratio).toBeLessThanOrEqual(2.5);
  });

  describe.each(Object.entries(EDGE_CASES))("%s", (_name, lines) => {
    const declarations = lines.filter((l) => !l.includes("->")), links = lines.filter((l) => l.includes("->"));
    it("draws every device and connection", () => {
      expectSound(["sld", ...declarations, ...links].join("\n"));
    });
    it("draws them in any declaration order", () => {
      expectSound(["sld", ...[...declarations].reverse(), ...[...links].reverse()].join("\n"));
      for (const seed of [7, 1234]) expectSound(["sld", ...shuffled(declarations, seed), ...shuffled(links, seed)].join("\n"));
    });
  });

  it("names a connection that joins a device to itself", () => {
    const { result } = expectSound(["sld", ...EDGE_CASES["self-loop"]!].join("\n"));
    expect(result.diagnostics.map((d) => d.code)).toContain("SLD_SELF_CONNECTION");
  });

  it("puts bus sections joined by ties at one height", () => {
    const { layout } = expectSound(["sld", ...EDGE_CASES["chain of bus ties"]!].join("\n"));
    expect(new Set(["A", "B", "C", "D"].map((id) => layout.nodeById.get(id)!.y)).size).toBe(1);
  });

  it("hangs twelve feeders from one busbar at one height", () => {
    const { layout } = expectSound(["sld", ...EDGE_CASES["twelve feeders on one bus"]!].join("\n"));
    const bus = layout.nodeById.get("MCC")!, taps = Array.from({ length: 12 }, (_, i) => layout.nodeById.get(`MCCF${i}`)!);
    expect(new Set(taps.map((n) => n.y)).size).toBe(1);
    expect(new Set(taps.map((n) => n.x)).size).toBe(12);
    for (const n of taps) expect(n.x >= bus.busLeft! && n.x <= bus.busRight!).toBe(true);
  });
});
