import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { layoutPid } from "../../src/diagrams/pid/layout";
import { lintPid } from "../../src/diagrams/pid/lint";
import { parsePid } from "../../src/diagrams/pid/parser";
import { renderPid } from "../../src/diagrams/pid/renderer";
import { PID_LIGHT_TOKENS, resolvePidTokens } from "../../src/diagrams/pid/tokens";
import type { PidLayoutResult, PidPoint } from "../../src/diagrams/pid/types";

const CASES = [
  "pid-chemical-dosing-package",
  "pid-professional-2026-09-20-dual-storage",
  "pid-professional-2026-09-20-solar-heating",
  "pid-distillation-column",
  "pid-compressor-anti-surge",
  "pid-duty-standby-pumps",
  "synth-pid-dark-theme-reactor",
  "synth-pid-multi-recycle-ammonia",
  "synth-pid-reversed-decl-filtration",
  "synth-pid-scale-ro-water-plant",
];

const sourceOf = (id: string) =>
  readFileSync(resolve(__dirname, `../../visual-eval/cases/${id}/source.sx`), "utf8");

interface Box { id: string; left: number; right: number; top: number; bottom: number }

function symbolBoxes(layout: PidLayoutResult): Box[] {
  return [
    ...layout.equipment.map((e) => ({ id: e.equip.id, left: e.x, right: e.x + e.width, top: e.y, bottom: e.y + e.height })),
    ...layout.instruments.map((i) => ({ id: i.inst.tag, left: i.cx - i.r, right: i.cx + i.r, top: i.cy - i.r, bottom: i.cy + i.r })),
  ];
}

/** Points the renderer actually draws, read back from the path data. */
function drawnPoints(path: string): PidPoint[] {
  return [...path.matchAll(/[ML] (-?[\d.]+) (-?[\d.]+)/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));
}

function enters(a: PidPoint, b: PidPoint, box: Box): boolean {
  const slack = 0.5;
  return Math.max(a.x, b.x) > box.left + slack && Math.min(a.x, b.x) < box.right - slack &&
    Math.max(a.y, b.y) > box.top + slack && Math.min(a.y, b.y) < box.bottom - slack;
}

function crossings(layout: PidLayoutResult): string[] {
  const boxes = symbolBoxes(layout);
  const routes = [
    ...layout.lines.map((l) => ({ name: l.line.id, ends: [l.line.from.id, l.line.to.id], path: l.path })),
    ...layout.links.map((l) => ({ name: `${l.tag}~${l.target}`, ends: [l.tag, l.target], path: l.path })),
  ];
  return routes.flatMap(({ name, ends, path }) => {
    const points = drawnPoints(path);
    expect(points.length).toBeGreaterThan(1);
    return boxes
      .filter((box) => !ends.includes(box.id) && points.slice(1).some((p, i) => enters(points[i]!, p, box)))
      .map((box) => `${name} x ${box.id}`);
  });
}

describe.each(CASES)("%s", (id) => {
  const source = sourceOf(id);
  const ast = parsePid(source);
  const layout = layoutPid(ast);

  test("no pipe or signal passes through a symbol it does not connect to", () => {
    expect(crossings(layout)).toEqual([]);
  });

  test("the canvas keeps a balanced shape", () => {
    const ratio = layout.width / layout.height;
    expect(ratio).toBeGreaterThanOrEqual(0.5);
    expect(ratio).toBeLessThanOrEqual(2.8);
  });

  test("every declaration is drawn", () => {
    const svg = renderPid(source);
    const drawn = (attribute: string) => new Set([...svg.matchAll(new RegExp(` ${attribute}="([^"]*)"`, "g"))].map((m) => m[1]));
    const missing = (ids: string[], attribute: string) => ids.filter((name) => !drawn(attribute).has(name));
    expect(missing(ast.equipment.map((e) => e.id), "data-id")).toEqual([]);
    expect(missing(ast.instruments.map((i) => i.tag), "data-tag")).toEqual([]);
    expect(missing(ast.lines.map((l) => l.id), "data-line-id")).toEqual([]);
    const declared = new Set([
      ...ast.equipment.map((e) => e.id), ...ast.instruments.map((i) => i.tag), ...ast.lines.map((l) => l.id),
    ]);
    const offPageEnds = ast.lines.flatMap((l) => [l.from.id, l.to.id]).filter((ref) => !declared.has(ref));
    expect(svg.match(/class="lt-pid-offpage-wrap"/g)?.length ?? 0).toBe(offPageEnds.length);
  });

  test("a correct drawing raises no warnings", () => {
    expect(lintPid(source)).toEqual([]);
  });
});

test.each(["pid-distillation-column", "synth-pid-scale-ro-water-plant"])("%s also routes cleanly top to bottom", (id) => {
  const ast = parsePid(sourceOf(id));
  ast.direction = "TB";
  expect(crossings(layoutPid(ast))).toEqual([]);
});

test("unrelated pipes never run on top of each other", () => {
  for (const id of CASES) {
    const layout = layoutPid(parsePid(sourceOf(id)));
    const nozzles = (l: (typeof layout.lines)[number]) =>
      [l.points[0]!, l.points[l.points.length - 1]!].map((p) => `${p.x},${p.y}`);
    // Pipes joined through any chain of shared nozzles are one header and may share a run.
    const parent = new Map<string, string>();
    const root = (n: string): string => (parent.has(n) && parent.get(n) !== n ? root(parent.get(n)!) : n);
    const pipes = layout.lines.filter((l) => l.line.lineType.startsWith("process"));
    for (const pipe of pipes) {
      const [a, b] = nozzles(pipe);
      parent.set(root(a!), root(pipe.line.id));
      parent.set(root(b!), root(pipe.line.id));
    }
    const segments = pipes.flatMap((l) => l.points.slice(1).map((b, i) => ({ net: root(l.line.id), a: l.points[i]!, b })));
    for (const [i, p] of segments.entries()) {
      for (const q of segments.slice(i + 1)) {
        if (p.net === q.net) continue;
        for (const [along, across] of [["x", "y"], ["y", "x"]] as const) {
          if (p.a[across] !== p.b[across] || q.a[across] !== q.b[across] || p.a[across] !== q.a[across]) continue;
          const overlap = Math.min(Math.max(p.a[along], p.b[along]), Math.max(q.a[along], q.b[along])) -
            Math.max(Math.min(p.a[along], p.b[along]), Math.min(q.a[along], q.b[along]));
          expect(overlap, id).toBeLessThanOrEqual(0);
        }
      }
    }
  }
});

describe("themes", () => {
  const source = sourceOf("synth-pid-dark-theme-reactor");
  const colours = (svg: string) => new Set((svg.match(/#[0-9a-f]{3,8}\b/gi) ?? []).map((c) => c.toLowerCase()));

  test("dark uses the dark tokens throughout and no light-only colour", () => {
    const dark = resolvePidTokens("dark");
    const svg = renderPid(source, { theme: "dark" });
    const used = colours(svg);
    expect(svg).toContain(`.lt-pid-bg { fill: ${dark.bg}; }`);
    expect(svg).toMatch(/<rect[^>]*class="lt-pid-bg"/);
    for (const colour of ["#000", "#000000", "#fff", "#ffffff", ...Object.values(PID_LIGHT_TOKENS)]) {
      if (Object.values(dark).includes(colour)) continue;
      expect(used).not.toContain(colour.toLowerCase());
    }
  });

  test("dark strokes and text stay legible on the canvas and on symbols", () => {
    const luminance = (hex: string) => {
      const full = hex.length === 4 ? `#${[...hex.slice(1)].map((c) => c + c).join("")}` : hex;
      const [r, g, b] = [1, 3, 5].map((i) => {
        const c = parseInt(full.slice(i, i + 2), 16) / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const contrast = (a: string, b: string) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((p, q) => q - p);
      return (hi! + 0.05) / (lo! + 0.05);
    };
    for (const theme of ["default", "dark", "monochrome"]) {
      const { bg, paper, ink, detail, muted, error } = resolvePidTokens(theme);
      for (const surface of [bg, paper]) {
        expect(contrast(ink, surface)).toBeGreaterThan(7);
        for (const minor of [detail, muted, error]) expect(contrast(minor, surface)).toBeGreaterThan(3);
      }
    }
  });
});
