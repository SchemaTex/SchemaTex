import { describe, expect, test } from "vitest";
import { render, renderResult, setLabel, type SceneItem } from "../../src";
import { escapeXml } from "../../src/core/svg";
import { parseTechRadar } from "../../src/diagrams/techradar";

function rendered(source: string) {
  const result = renderResult(source, { scene: true });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.diagnostics[0]?.message);
  return result;
}

function sceneItem(scene: SceneItem[] | undefined, key: string): SceneItem {
  const found = scene?.find((entry) => entry.key === key);
  expect(found, `missing scene item ${key}`).toBeDefined();
  return found!;
}

function tokenAt(source: string, item: SceneItem): string {
  return source.slice(item.sourceRange!.start, item.sourceRange!.end);
}

const SRC = [
  'techradar "Engineering Strategy" {',
  "  rings: [ adopt { label: Adopt }, trial { label: Trial } ]",
  "  items {",
  "    Languages: TypeScript [ring: adopt]",
  "    Languages: Go [ring: adopt]",
  "    Languages: Rust [ring: trial]",
  "    Tools: Jenkins [ring: trial]",
  "  }",
  "}",
].join("\n");

describe("techradar canvas editing", () => {
  test("default render has no interactive attributes and matches the scene render with hooks stripped", () => {
    const plain = render(SRC);
    expect(plain).not.toMatch(/data-sx-/);
    const withScene = rendered(SRC).svg;
    expect(withScene).toMatch(/data-sx-key=/);
    expect(withScene.replace(/ data-sx-(key|role)="[^"]*"/g, "")).toBe(plain);
  });

  test("the title scene item edits the exact authored token", () => {
    const base = rendered(SRC);
    const title = sceneItem(base.scene, "title");
    expect(title.editable.label).toBe(true);
    expect(tokenAt(SRC, title)).toBe('"Engineering Strategy"');
    const next = setLabel(SRC, title, "Platform Radar").source;
    expect(parseTechRadar(next).title).toBe("Platform Radar");
  });

  test("an unquoted title containing # round-trips because it is quoted on write", () => {
    const source = "techradar Stack {\n  items { Languages: Go [ring: adopt] }\n}";
    const title = sceneItem(rendered(source).scene, "title");
    expect(tokenAt(source, title)).toBe("Stack");
    const next = setLabel(source, title, "C# Radar").source;
    expect(next).toContain('"C# Radar"');
    expect(parseTechRadar(next).title).toBe("C# Radar");
  });

  test("item names edit only their own token and round-trip a comma by quoting it", () => {
    const base = rendered(SRC);
    const rust = base.scene!.find((item) => item.key.startsWith("item:") && item.label === "Rust")!;
    expect(tokenAt(SRC, rust)).toBe("Rust");
    expect(rust.bbox?.width).toBeGreaterThan(0);
    const next = setLabel(SRC, rust, "Rust, Inc").source;
    const ast = parseTechRadar(next);
    expect(ast.items.map((i) => i.name).sort()).toEqual(["Go", "Jenkins", "Rust, Inc", "TypeScript"]);
    expect(ast.items.find((i) => i.name === "Rust, Inc")?.ring).toBe("trial");
  });

  test("a replacement containing quote and backslash characters survives the round trip", () => {
    const base = rendered(SRC);
    const go = base.scene!.find((item) => item.label === "Go")!;
    const text = 'Go "1.22" \\ lang';
    const next = rendered(setLabel(SRC, go, text).source);
    expect(next.svg).toContain(escapeXml(text));
    expect(next.scene!.find((item) => item.key === go.key)?.label).toBe(text);
  });

  // Each string is typed, written by setLabel, and read back through renderResult,
  // the same path the editor uses. normalizeQuotePairs rewrites alternate quote
  // pairs in the source before parsing, so these only survive if quoting is kept.
  const TYPED = ["Rust, Inc", "rock 'n' roll", "Team 'A' radar", "Use “now”", "Dev 「工具」"];
  for (const text of TYPED) {
    test(`item name "${text}" is shown and parsed as typed after a canvas edit`, () => {
      const go = rendered(SRC).scene!.find((item) => item.label === "Go")!;
      const next = rendered(setLabel(SRC, go, text).source);
      expect(next.svg).toContain(escapeXml(text));
      expect(next.scene!.find((item) => item.key === go.key)?.label).toBe(text);
    });

    test(`radar title "${text}" is shown and parsed as typed after a canvas edit`, () => {
      const title = rendered(SRC).scene!.find((item) => item.key === "title")!;
      const next = rendered(setLabel(SRC, title, text).source);
      expect(next.svg).toContain(`<title>${escapeXml(text)}</title>`);
      expect(next.scene!.find((item) => item.key === "title")?.label).toBe(text);
    });
  }

  test("quadrant names update every occurrence, matched case-insensitively", () => {
    const source = [
      "techradar {",
      "  items {",
      "    Tools: Jenkins [ring: trial]",
      "    tools: Git [ring: adopt]",
      "    Languages: Go [ring: adopt]",
      "  }",
      "}",
    ].join("\n");
    const quadrant = sceneItem(rendered(source).scene, "quadrant:0");
    expect(quadrant.labelSourceRanges).toHaveLength(2);
    expect(quadrant.label).toBe("Tools");
    const ast = parseTechRadar(setLabel(source, quadrant, "Platform").source);
    expect(ast.items.filter((i) => i.quadrant === "Platform")).toHaveLength(2);
    expect(ast.items.find((i) => i.name === "Go")?.quadrant).toBe("Languages");
  });

  test("ring labels edit the authored rings: value, and a comma is quoted", () => {
    const base = rendered(SRC);
    const ring = sceneItem(base.scene, "ring:0");
    expect(tokenAt(SRC, ring)).toBe("Adopt");
    const ast = parseTechRadar(setLabel(SRC, ring, "Adopt, now").source);
    expect(ast.rings.map((r) => r.label)).toEqual(["Adopt, now", "Trial"]);
  });

  test("a ring without a rings: label gets no edit range", () => {
    const source = "techradar {\n  items { Languages: Go [ring: adopt] }\n}";
    const ring = sceneItem(rendered(source).scene, "ring:0");
    expect(ring.editable.label).toBe(false);
    expect(ring.sourceRange).toBeUndefined();
  });

  test("duplicate item names: the edit hits the source token, not the rendered blip number", () => {
    // Render order is quadrant → ring → declaration, so Languages/adopt "Same" is blip 1
    // even though the Tools "Same" is declared first in the source.
    const source = [
      "techradar {",
      "  items {",
      "    Tools: Same [ring: trial]",
      "    Languages: Same [ring: adopt]",
      "    Languages: Zig [ring: adopt]",
      "  }",
      "}",
    ].join("\n");
    const base = rendered(source);
    const sames = base.scene!.filter((item) => item.label === "Same");
    expect(sames).toHaveLength(2);
    const toolsSame = sames.find((item) => item.sourceRange!.start === source.indexOf("Same"))!;
    const ast = parseTechRadar(setLabel(source, toolsSame, "Renamed").source);
    expect(ast.items.find((i) => i.name === "Renamed")?.quadrant).toBe("Tools");
    expect(ast.items.find((i) => i.name === "Same")?.quadrant).toBe("Languages");
    expect(ast.items.map((i) => i.name).sort()).toEqual(["Renamed", "Same", "Zig"]);
  });

  test("an empty replacement is rejected without changing the source", () => {
    const go = rendered(SRC).scene!.find((item) => item.label === "Go")!;
    const result = setLabel(SRC, go, "   ");
    expect(result.source).toBe(SRC);
    expect(result.diagnostics[0]?.code).toBe("EDIT_LABEL_EMPTY");
  });
});
