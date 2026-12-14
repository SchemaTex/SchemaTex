import { describe, expect, it } from "vitest";
import { techradar, parseTechRadar, layoutTechRadar, renderTechRadar } from "../../src/diagrams/techradar";
import { RADAR } from "../../src/diagrams/techradar/layout";
import { inSector } from "../../src/diagrams/techradar/sectors";

const SRC = `techradar "Engineering Strategy 2026" {
  // rings default to adopt/trial/assess/hold
  items {
    Languages: "TypeScript" [ring: adopt]
    Languages: "Go"         [ring: adopt]
    Languages: "Rust"       [ring: trial, movement: up]
    Tools: "Jenkins"    [ring: hold, movement: down]
  }
}`;

describe("techradar parser", () => {
  it("parses sections, infers rings and numbers blips by quadrant/ring", () => {
    const ast = parseTechRadar(SRC);
    expect(ast.title).toBe("Engineering Strategy 2026");
    expect(ast.rings.map((r) => r.id)).toEqual(["adopt", "trial", "hold"]);
    expect(ast.items.map((i) => [i.name, i.number, i.movement])).toEqual([
      ["TypeScript", 1, "none"], ["Go", 2, "none"], ["Rust", 3, "up"], ["Jenkins", 4, "down"],
    ]);
  });

  it("takes quadrants from the items in first-use order, quoted names included", () => {
    const ast = parseTechRadar(`techradar { rings: ["a" { color: "#27ae60" }] items { qa: "X" [ring: a] "Tools & Infra": "Y" [ring: a] qa: "Z" [ring: a] } }`);
    expect(ast.rings[0]!.color).toBe("#27ae60");
    expect(ast.quadrants.map((q) => q.label)).toEqual(["qa", "Tools & Infra"]);
  });

  describe("rings", () => {
    const ringsOf = (dsl: string) => parseTechRadar(dsl).rings.map((r) => [r.id, r.label, r.color]);

    it("makes a ring per ring name the items use, so fewer names mean fewer rings", () => {
      const ast = parseTechRadar(`techradar { items { q: "A" [ring: Hold] q: "B" [ring: ADOPT] } }`);
      expect(ringsOf(`techradar { items { q: "A" [ring: Hold] q: "B" [ring: ADOPT] } }`)).toEqual([
        ["adopt", "Adopt", "#27ae60"],
        ["hold", "Hold", "#e74c3c"],
      ]);
      expect(ast.items.map((i) => i.ring)).toEqual(["adopt", "hold"]);
    });

    it("knows eight default rings by name and position", () => {
      const names = ["adopt", "trial", "assess", "hold", "ring5", "ring6", "ring7", "ring8"];
      const ast = parseTechRadar(`techradar { items { ${names.reverse().map((n, i) => `q: "T${i}" [ring: ${n}]`).join(" ")} } }`);
      expect(ast.rings.map((r) => r.label)).toEqual(["Adopt", "Trial", "Assess", "Hold", "Ring 5", "Ring 6", "Ring 7", "Ring 8"]);
      expect(new Set(ast.rings.map((r) => r.color)).size).toBe(8);
    });

    it("uses other names in first-use order and gives them the default colour of their position", () => {
      const ast = parseTechRadar(`techradar { items { q: "A" [ring: Now] q: "B" [ring: Next] q: "C" [ring: Later] q: "D" [ring: now] } }`);
      expect(ast.rings.map((r) => [r.label, r.color])).toEqual([
        ["Now", "#27ae60"],
        ["Next", "#2980b9"],
        ["Later", "#e69f00"],
      ]);
    });

    it("lets a partial rings section restyle rings without changing their order", () => {
      expect(
        ringsOf(`techradar { rings: [ "hold" { label: "Retire", color: #123456 } ] items { q: "A" [ring: adopt] q: "B" [ring: hold] } }`),
      ).toEqual([
        ["adopt", "Adopt", "#27ae60"],
        ["hold", "Retire", "#123456"],
      ]);
    });

    it("takes the order from the rings section when it lists every ring in use, and may add unused rings", () => {
      expect(
        ringsOf(`techradar { rings: [ "Now" { color: #111 }, "Next", "Later" ] items { q: "A" [ring: Later] q: "B" [ring: Now] } }`).map((r) => r[0]),
      ).toEqual(["Now", "Next", "Later"]);
    });

    it("treats a misspelt ring as a ring of its own and caps the count at 8", () => {
      expect(parseTechRadar(`techradar { items { q: "A" [ring: trail] q: "B" [ring: trial] } }`).rings.map((r) => r.id)).toEqual(["trail", "trial"]);
      const nine = Array.from({ length: 9 }, (_, i) => `q: "T${i}" [ring: Ring${i}]`).join(" ");
      expect(() => parseTechRadar(`techradar { items { ${nine} } }`)).toThrow(/at most 8 rings/);
    });
  });

  it("takes names, links and descriptions as plain text up to the next comma", () => {
    const ast = parseTechRadar(`techradar {
      rings: [ Needs Work { label: Needs work } ]
      items {
        Languages and Frameworks: Rust Lang [ring: Needs Work, movement: up, link: https://rust-lang.org/a#b, description: Pilot: two services],
        got it: "Go" [movement: new, ring: Needs Work]
      }
    }`);
    expect(ast.items.map((i) => [i.name, i.quadrant, i.ring, i.movement])).toEqual([
      ["Rust Lang", "Languages and Frameworks", "Needs Work", "up"],
      ["Go", "got it", "Needs Work", "new"],
    ]);
    expect(ast.items[0]).toMatchObject({ link: "https://rust-lang.org/a#b", description: "Pilot: two services" });
    expect(ast.rings[0]!.label).toBe("Needs work");
  });

  it("reads the quadrant from the Quadrant: prefix, quoted when it contains a colon", () => {
    const ast = parseTechRadar(`techradar { items {
      Languages: A [ring: adopt]
      "Tools: Infra": B [ring: adopt]
    } }`);
    expect(ast.items.map((i) => i.quadrant)).toEqual(["Languages", "Tools: Infra"]);
    expect(() => parseTechRadar(`techradar { items { A [ring: adopt] } }`)).toThrow(/without a quadrant prefix/);
    expect(() => parseTechRadar(`techradar { items { Languages: A [Tools, ring: adopt] } }`)).toThrow(/expected 'key: value'/);
    expect(() => parseTechRadar(`techradar { items { Languages: A [ring: adopt, quadrant: Tools] } }`)).toThrow(/unknown item attribute 'quadrant'/);
  });

  it("needs quotes only around values that contain a comma or a closing bracket", () => {
    const ast = parseTechRadar(`techradar { items { "Tools, Infra": "A" [ring: adopt, description: "Uses [brackets], and commas"] } }`);
    expect(ast.items[0]).toMatchObject({ quadrant: "Tools, Infra", description: "Uses [brackets], and commas" });
  });

  it("explains a missing ring", () => {
    expect(() => parseTechRadar(`techradar { items { Languages: "A" [movement: up] } }`)).toThrow(/needs a ring/);
  });

  it("accepts commas between items and after the last entry", () => {
    const ast = parseTechRadar(`techradar {
      rings: [ "a" { color: #fa0 }, ]
      items {
        Languages: "X" [ring: a],
        "Tools & Infra": "Y" [ring: a, movement: new],
      }
    }`);
    expect(ast.items.map((i) => i.name)).toEqual(["X", "Y"]);
  });

  it("rejects a quadrants section, since items name their quadrant", () => {
    expect(() => parseTechRadar(`techradar { quadrants: ["q1"] items {} }`)).toThrow(/name the quadrant in each item/);
    expect(() => parseTechRadar(`techradar { sectors: [] items {} }`)).toThrow(/name the quadrant in each item/);
  });

  it("parses movement new, link and description", () => {
    const ast = parseTechRadar(
      `techradar { items { q1: "Zig" [ring: assess, movement: new, link: "https://ziglang.org", description: "Evaluating"] } }`,
    );
    expect(ast.items[0]).toMatchObject({ movement: "new", link: "https://ziglang.org", description: "Evaluating" });
  });

  it("reads unquoted #hex ring colors (with optional alpha) after a colon but still treats other # as comments", () => {
    const ast = parseTechRadar(`techradar {
      rings: [ "a" { label: "A", color: #F0F8 }, "b" { color: "#00ff00" }, "c" { color: #0a0 } ] # trailing comment
      items {
        # q1: "C" [ring: a]
        q1: "X" [ring: a]
      }
    }`);
    expect(ast.rings.map((r) => r.color)).toEqual(["#F0F8", "#00ff00", "#0a0"]);
    expect(ast.items).toHaveLength(1);
    for (const bad of ["#GGG", "#12345"]) {
      expect(() => parseTechRadar(`techradar { rings: ["r" { color: ${bad} }] items {} }`)).toThrow(/color must be/);
    }
  });

  it("rejects an item color modifier", () => {
    expect(() => parseTechRadar(`techradar { items { q1: "A" [ring: adopt, color: #F0F] } }`)).toThrow(/unknown item attribute 'color'/);
  });

  it("rejects script links and unknown attributes", () => {
    expect(() => parseTechRadar(`techradar { items { q1: "X" [ring: adopt, link: "javascript:alert(1)"] } }`)).toThrow(/link must start/);
    expect(() => parseTechRadar(`techradar { items { q1: "X" [ring: adopt, colour: red] } }`)).toThrow(/unknown item attribute/);
  });

  it("requires hex ring colours and caps the item count", () => {
    expect(() => parseTechRadar(`techradar { rings: ["a" { color: "red" }] items {} }`)).toThrow(/color must be/);
    const many = Array.from({ length: 251 }, (_, i) => `q1: "T${i}" [ring: adopt]`).join(" ");
    expect(() => parseTechRadar(`techradar { items { ${many} } }`)).toThrow(/at most 250 items/);
  });

  it("rejects bad movement and more than 8 quadrants", () => {
    expect(() => parseTechRadar(SRC.replace("movement: up", "movement: left"))).toThrow(/movement must be/);
    const nine = Array.from({ length: 9 }, (_, i) => `q${i}: "T${i}" [ring: adopt]`).join(" ");
    expect(() => parseTechRadar(`techradar { items { ${nine} } }`)).toThrow(/at most 8/);
  });
});

describe("techradar layout", () => {
  const RINGS = ["adopt", "trial", "assess", "hold"];
  const radarWith = (sectorCount: number, perSector = 7): string => {
    const items = Array.from({ length: sectorCount * perSector }, (_, i) => `s${i % sectorCount}: "T${i}" [ring: ${RINGS[(i * 3) % 4]}]`);
    return `techradar { items { ${items.join("\n")} } }`;
  };

  it.each([1, 2, 3, 4, 5, 6, 8])("places blips inside their ring and sector without overlap for %i sectors", (sectorCount) => {
    const layout = layoutTechRadar(parseTechRadar(radarWith(sectorCount)));
    const { blips, cx, cy, ringRadii, sectors } = layout;
    expect(sectors).toHaveLength(sectorCount);
    expect(blips).toHaveLength(sectorCount * 7);
    for (const [i, b] of blips.entries()) {
      const d = Math.hypot(b.x - cx, b.y - cy);
      const ri = layout.ast.rings.findIndex((r) => r.id === b.item.ring);
      expect(d).toBeLessThanOrEqual(ringRadii[ri]! - RADAR.BLIP_R);
      if (ri > 0) expect(d).toBeGreaterThanOrEqual(ringRadii[ri - 1]! + RADAR.BLIP_R);
      expect(inSector(Math.atan2(b.y - cy, b.x - cx), sectors[b.quadrantIndex]!)).toBe(true);
      for (const other of blips.slice(i + 1)) {
        expect(Math.hypot(b.x - other.x, b.y - other.y)).toBeGreaterThanOrEqual(2 * RADAR.BLIP_EXTENT);
      }
    }
  });

  it("numbers four sectors in reading order and draws one divider per sector boundary", () => {
    const { sectors, dividers } = layoutTechRadar(parseTechRadar(radarWith(4)));
    const sides = sectors.map((s) => [Math.sign(Math.round(Math.cos(s.mid) * 10)), Math.sign(Math.round(Math.sin(s.mid) * 10))]);
    expect(sides).toEqual([[-1, -1], [1, -1], [-1, 1], [1, 1]]);
    expect(dividers).toHaveLength(4);
    expect(layoutTechRadar(parseTechRadar(radarWith(1))).dividers).toHaveLength(0);
  });

  it("keeps blips off the ring names at 12 o'clock", () => {
    for (const n of [2, 3, 5, 8]) {
      const layout = layoutTechRadar(parseTechRadar(radarWith(n)));
      for (const b of layout.blips) {
        const nearTopAxis = Math.abs(b.x - layout.cx) < 18;
        const ringLabelBand = layout.ringRadii.some((r, i) => Math.abs((layout.cy - b.y) - ((layout.ringRadii[i - 1] ?? 0) + r) / 2) < 8);
        expect(nearTopAxis && (layout.cy - b.y) > 0 && ringLabelBand).toBe(false);
      }
    }
  });

  it("keeps every legend block on the canvas and out of the radar", () => {
    for (const n of [1, 2, 3, 5, 6, 8]) {
      const layout = layoutTechRadar(parseTechRadar(radarWith(n)));
      expect(layout.legend).toHaveLength(n);
      for (const block of layout.legend) {
        expect(block.x).toBeGreaterThanOrEqual(0);
        expect(block.headingY).toBeGreaterThan(0);
        expect(block.rings.at(-1)!.rows.at(-1)!.textY).toBeLessThanOrEqual(layout.height);
        const overlapsRadar = block.x > layout.cx - layout.radius && block.x < layout.cx + layout.radius;
        expect(overlapsRadar).toBe(false);
      }
    }
  });

  it("splits a long legend into columns and leaves a gap between ring sections", () => {
    const items = Array.from({ length: 60 }, (_, i) => `q: "T${i}" [ring: ${i % 2 ? "adopt" : "trial"}]`).join("\n");
    const layout = layoutTechRadar(parseTechRadar(`techradar { items { ${items} } }`));
    const xs = new Set(layout.legend[0]!.rings.map((r) => r.x));
    expect(xs.size).toBeGreaterThan(1);
    const short = layoutTechRadar(parseTechRadar(`techradar { items { q: A [ring: adopt] q: B [ring: trial] } }`));
    const [first, second] = short.legend[0]!.rings;
    expect(second!.labelY - first!.labelY).toBe(RADAR.LEGEND_RING_H + RADAR.LEGEND_ROW_H + RADAR.LEGEND_RING_GAP);
  });

  it("starts a new legend column at a ring boundary rather than inside a ring that fits", () => {
    const rows = (ring: string, n: number) => Array.from({ length: n }, (_, i) => `q: "${ring}${i}" [ring: ${ring}]`).join("\n");
    const layout = layoutTechRadar(parseTechRadar(`techradar { items { ${rows("adopt", 14)} ${rows("trial", 3)} ${rows("assess", 5)} ${rows("hold", 8)} } }`));
    const columns = new Map<number, string[]>();
    for (const r of layout.legend[0]!.rings) columns.set(r.x, [...(columns.get(r.x) ?? []), r.label]);
    const labels = [...columns.values()].flat();
    expect(labels).toEqual(["Adopt", "Trial", "Assess", "Hold"]);
    expect(columns.size).toBeGreaterThan(1);
  });

  it("grows the radar instead of dropping blips when a cell is crowded", () => {
    const many = Array.from({ length: 246 }, (_, i) => `q${i % 8}: "T${i}" [ring: adopt]`).join("\n");
    const layout = layoutTechRadar(parseTechRadar(`techradar { items { ${many} q0: A [ring: trial] q0: B [ring: assess] q0: C [ring: hold] q0: D [ring: hold] } }`));
    expect(layout.blips).toHaveLength(250);
    expect(layout.radius).toBeGreaterThan(RADAR.MIN_RADIUS);
  });
});

describe("techradar renderer", () => {
  it("emits semantic svg with legend and movement data", () => {
    const svg = renderTechRadar(SRC);
    expect(svg).toContain('data-diagram-type="techradar"');
    expect(svg).toContain("<title>Engineering Strategy 2026</title>");
    expect(svg).toMatch(/<g[^>]*data-blip="3"[^>]*data-movement="up"/);
    expect(svg).not.toContain("style=");
  });

  it("fills blips with their ring colour and picks the shape from movement", () => {
    const dsl = `techradar { items { q1: "A" [ring: adopt] q1: "B" [ring: adopt, movement: up] q1: "C" [ring: hold, movement: down] q1: "D" [ring: trial, movement: new] } }`;
    const svg = renderTechRadar(dsl);
    const ringColor = (id: string) => parseTechRadar(dsl).rings.find((r) => r.id === id)!.color!;
    const blip = (n: number) => svg.match(new RegExp(`<g[^>]*data-blip="${n}"[^>]*>[\\s\\S]*?</g>`))![0];
    expect(blip(1)).toMatch(new RegExp(`<circle[^>]*fill="${ringColor("adopt")}"`));
    expect(blip(2)).toMatch(new RegExp(`<polygon[^>]*fill="${ringColor("adopt")}"`));
    expect(blip(3)).toMatch(new RegExp(`<polygon[^>]*fill="${ringColor("trial")}"`));
    expect(blip(4)).toMatch(new RegExp(`<polygon[^>]*fill="${ringColor("hold")}"`));
    expect(blip(3).match(/points="([^"]+)"/)![1]).not.toBe(blip(4).match(/points="([^"]+)"/)![1]);
  });

  it("tints each tooltip with the colour of the ring its blip is in", () => {
    const svg = renderTechRadar(`techradar { rings: [ "a" { color: #ff0000 }, "b" { color: #0000ff } ] items { q1: "A" [ring: a] q1: "B" [ring: b] } }`);
    const tips = svg.match(/<g class="sx-tr-tips">([\s\S]*)<\/g>\s*<\/g>\s*<\/svg>/)![1]!;
    const boxes = [...tips.matchAll(/class="sx-tr-tip-box" fill="(#[0-9a-f]{6})"/g)].map((m) => m[1]);
    expect(boxes).toEqual(["#ff0000", "#0000ff"]);
  });

  it("splits ring alpha into opacity attributes and uses it as the tooltip transparency", () => {
    const svg = renderTechRadar(`techradar { rings: [ "a" { color: #ff00ff80 } ] items { q1: "A" [ring: a] } }`);
    expect(svg).not.toContain("#ff00ff80");
    expect(svg).toMatch(/<circle[^>]*fill="#ff00ff" fill-opacity="0.5"/);
    expect(svg).toMatch(/class="sx-tr-tip-base" opacity="0.5"/);
    expect(svg).toMatch(/class="sx-tr-tip-box" fill="#ff00ff" opacity="0.5" stroke="#ff00ff"/);
  });

  it("never repeats a ring colour when default and custom ring names are mixed", () => {
    const colors = parseTechRadar(`techradar { items { q: A [ring: trial] q: B [ring: felon] q: C [ring: convict] } }`).rings.map((r) => r.color);
    expect(new Set(colors).size).toBe(3);
  });

  it("capitalises ring names in the legend unless rings: defines them", () => {
    const labels = (dsl: string) => parseTechRadar(dsl).rings.map((r) => r.label);
    expect(labels(`techradar { items { q: A [ring: now] q: B [ring: later] } }`)).toEqual(["Now", "Later"]);
    expect(labels(`techradar { rings: [ now, "later" { label: soon } ] items { q: A [ring: now] q: B [ring: later] } }`)).toEqual(["now", "soon"]);
  });

  it("keeps ring colours distinct when a rings: entry adds a custom ring beside default ones", () => {
    const colors = parseTechRadar(`techradar { rings: [ foo, adopt ] items { q: X [ring: adopt] } }`).rings.map((r) => r.color);
    expect(new Set(colors).size).toBe(2);
  });

  it("does not merge an item missing its [ ] into the next line", () => {
    expect(() => parseTechRadar(`techradar {\n items {\n Languages: Rust\n Tools: Docker [ring: adopt]\n }\n}`)).toThrow(/expected '\['/);
  });

  it("keeps # and // inside a quoted title and ends an unquoted title at a comment", () => {
    expect(parseTechRadar(`techradar "#1 // radar" # note\n{ items { q: A [ring: a] } }`).title).toBe("#1 // radar");
    expect(parseTechRadar(`techradar Eng radar # note\n{ items { q: A [ring: a] } }`).title).toBe("Eng radar");
    expect(parseTechRadar(`techradar "A" // note\n{ items { q: A [ring: a] } }`).title).toBe("A");
  });

  it("matches quadrant names case-insensitively and keeps the first spelling", () => {
    const ast = parseTechRadar(`techradar { items { Tools: A [ring: a] tools: B [ring: a] } }`);
    expect(ast.quadrants.map((q) => q.label)).toEqual(["Tools"]);
    expect(ast.items.map((i) => i.quadrant)).toEqual(["Tools", "Tools"]);
  });

  it("warns about a rings: entry that no item uses, and gives document errors no line", () => {
    expect(parseTechRadar(`techradar { rings: [ trail, adopt ] items { q: A [ring: adopt] } }`).warnings.join()).toMatch(/"trail".*no item uses it/);
    expect(() => parseTechRadar(`techradar {\n items {}\n}`)).toThrow(/^a tech radar needs at least one item$/);
  });

  it("reports line, column and source line on a parse error", () => {
    let err: { line?: number; column?: number; source?: string } | undefined;
    try {
      parseTechRadar(`techradar {\n  items {\n    Tools: A [ring: a, movment: up]\n  }\n}`);
    } catch (e) {
      err = e as typeof err;
    }
    expect(err).toMatchObject({ line: 3, column: 24, source: "    Tools: A [ring: a, movment: up]" });
  });

  it("suggests the closest attribute name for a typo", () => {
    expect(() => parseTechRadar(`techradar { items { q: A [ring: a, movment: up] } }`)).toThrow(/did you mean 'movement'/);
  });

  it("rejects protocol-relative links", () => {
    expect(() => parseTechRadar(`techradar { items { q: A [ring: a, link: //evil.com] } }`)).toThrow(/link must start/);
  });

  it("makes the tooltip 20% see-through when the ring colour has no alpha", () => {
    const svg = renderTechRadar(`techradar { rings: [ "a" { color: #ff00ff } ] items { q1: "A" [ring: a] } }`);
    expect(svg).toMatch(/class="sx-tr-tip-base" opacity="0.8"/);
  });

  it("picks the number colour with the higher contrast", () => {
    const svg = renderTechRadar(`techradar { rings: ["a" { color: "#ffffff" }, "b" { color: "#000000" }] items { q1: "X" [ring: a] q1: "Y" [ring: b] } }`);
    expect(svg).toMatch(/data-blip="1"[\s\S]*?class="sx-tr-blip-num" fill="#1f2933"/);
    expect(svg).toMatch(/data-blip="2"[\s\S]*?class="sx-tr-blip-num" fill="#ffffff"/);
  });

  it("draws a key for every shape", () => {
    const svg = renderTechRadar(SRC);
    for (const m of ["none", "up", "down", "new"]) expect(svg).toContain(`class="sx-tr-key" data-movement="${m}"`);
  });

  it("makes linked blips clickable in a new tab", () => {
    const svg = renderTechRadar(`techradar { items { q1: "Rust" [ring: trial, link: "https://rust-lang.org"] } }`);
    expect(svg).toMatch(/<a href="https:\/\/rust-lang.org" target="_blank" rel="noopener">\s*<g[^>]*data-blip="1"/);
  });

  it("draws a hover tooltip per blip in a layer above all blips, shown by a CSS rule", () => {
    const svg = renderTechRadar(
      `techradar { items { Languages: "Rust" [ring: trial, description: "Pilot"] Languages: "Go" [ring: adopt] } }`,
    );
    const tips = svg.match(/<g class="sx-tr-tips">([\s\S]*?)<\/g>\s*<\/g>\s*<\/svg>/)![1]!;
    expect(svg.indexOf('class="sx-tr-tips"')).toBeGreaterThan(svg.lastIndexOf('class="sx-tr-blip"'));
    expect(tips).toContain("Rust");
    expect(tips).toContain("Trial");
    expect(tips).toContain("Languages");
    expect(tips).toContain("Pilot");
    expect(svg).toContain(".sx-tr-blips:has(> :nth-child(2):hover) ~ .sx-tr-tips > :nth-child(2)");
    expect(svg).not.toContain("<title>Rust");
  });

  it("detects only techradar sources", () => {
    expect(techradar.detect(SRC)).toBe(true);
    expect(techradar.detect("eventtree x")).toBe(false);
  });
});
