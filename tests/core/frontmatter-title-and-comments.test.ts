import { describe, expect, it } from "vitest";
import { getExamples, listDiagrams } from "../../src/ai";
import { parse, renderResult } from "../../src/core/api";
import { commentLineRanges, placeFrontmatterTitle } from "../../src/core/dsl-preprocess";
import type { DiagramType } from "../../src/core/types";

const TITLE = "Zq Quarterly Review";
const FRONT = `---\ntitle: ${TITLE}\n---\n`;
const visibleText = (svg: string) =>
  [...svg.matchAll(/<text\b[^>]*>([\s\S]*?)<\/text>/g)].map(m => m[1]!.replace(/<[^>]+>/g, ""));
const isHeader = (line: string) => line.trim() !== "" && !/^\s*(?:%%|#|\/\/)/.test(line);

describe("frontmatter title, every diagram type", () => {
  for (const { type } of listDiagrams()) {
    // A mindmap's title is its central topic, covered separately below.
    if (type === "mindmap") continue;
    const lines = getExamples(type, { limit: 1 }).examples[0]!.dsl.split("\n");
    const header = lines.findIndex(isHeader);
    const untitled = lines
      .map((line, i) => i === header ? line.replace(/\s*"[^"]*"/, "") : line)
      .filter(line => !/^\s*title\s*:/i.test(line)).join("\n");

    it(`${type}: names a diagram that has no title of its own`, () => {
      const result = renderResult(FRONT + untitled, { type });
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      // IDEF0 also repeats it in its title block, but it must never leak into another label.
      const shown = visibleText(result.svg).filter(text => text.includes("Zq"));
      expect(new Set(shown)).toEqual(new Set([TITLE]));
    });

    if (untitled === lines.join("\n")) continue;
    it(`${type}: yields to an inline title`, () => {
      const plain = renderResult(lines.join("\n"), { type });
      expect(renderResult(FRONT + lines.join("\n"), { type }).svg).toBe(plain.svg);
    });
  }
});

describe("frontmatter title placement", () => {
  const place = (text: string, type: DiagramType) => placeFrontmatterTitle(text, "T", type)
    .reduce((out, e) => out.slice(0, e.start) + e.text + out.slice(e.end), text);

  it("goes before the brace of a header that opens a block", () => {
    expect(place("\n\nlogic {\n  x\n}", "logic")).toBe('\n\nlogic "T" {\n  x\n}');
  });

  it("goes before a comment that trails the header", () => {
    expect(place("logic # draft\ninput A", "logic")).toBe('logic "T" # draft\ninput A');
    expect(place("logic { // draft\n}", "logic")).toBe('logic "T" { // draft\n}');
  });

  it("never lands inside statements that share the header line", () => {
    expect(place("graph TD; A --> B", "flowchart")).toBe("graph TD; A --> B");
  });

  it("names a relationship diagram, not its first relationship", () => {
    const erd = parse(`${FRONT}Customer ||--o{ Order : places`, { type: "erd" });
    expect(erd).toMatchObject({ title: TITLE });
    expect(JSON.stringify(erd)).not.toContain(`places \\"`);
  });

  it("skips a comment above the header", () => {
    expect(parse(`${FRONT}# for the reader\nlogic\ninput A\noutput Y\nY = NOT(A)`)).toMatchObject({ title: TITLE });
  });

  it("becomes a mindmap's central topic only when none is written", () => {
    expect(visibleText(renderResult(`${FRONT}mindmap\n- Growth\n- Retention`).svg).sort()).toEqual(["Growth", "Retention", TITLE]);
    expect(visibleText(renderResult(`${FRONT}# Strategy\n## Growth`).svg).sort()).toEqual(["Growth", "Strategy"]);
  });

  it.each<[DiagramType, string]>([
    ["erd", "erd\ntable A {\n  id int [pk]\n}\nnonsense here"],
    ["prisma", "prisma\nnonsense here"],
    ["logic", "logic\nmodule \"M\" {\nY = NOT(A)"],
  ])("leaves %s error lines where the author wrote them", (type, body) => {
    const line = (front: string) => renderResult(front + body, { type }).diagnostics[0];
    expect(line(FRONT)).toBeDefined();
    expect(line(FRONT)!.line).toBe(line("---\ntheme: x\n---\n")!.line);
    expect(line(FRONT)!.message).toBe(line("---\ntheme: x\n---\n")!.message);
  });
});

describe("full-line comments, every diagram type", () => {
  for (const { type } of listDiagrams()) {
    const lines = getExamples(type, { limit: 1 }).examples[0]!.dsl.split("\n");
    const header = lines.findIndex(isHeader);
    const base = renderResult(lines.join("\n"), { type }).svg;
    for (const marker of type === "mindmap" ? ["//"] : ["//", "#"]) {
      it(`${type}: ignores ${marker} lines above, below the header and indented`, () => {
        const source = [
          `${marker} zz above`, ...lines.slice(0, header + 1), `${marker} zz it's "below`, ...lines.slice(header + 1), `    ${marker} zz last`,
        ].join("\n");
        expect(renderResult(source, { type }).svg).toBe(base);
      });
    }
  }
});

describe("what looks like a comment but is content", () => {
  const stripped = (text: string, type?: DiagramType) => commentLineRanges(text, type).map(r => text.slice(r.start, r.end));

  it("never takes hex colours, ids or trailing text", () => {
    const text = "#ff0000\n  #fff\n#primary\nstyle A fill:#ff0000\nA -> B // later\nurl https://x.dev\n#";
    expect(stripped(text, "flowchart")).toEqual(["#"]);
  });

  it("keeps mindmap headings and UML protected members", () => {
    expect(stripped("# Root\n## Branch\n// note", "mindmap")).toEqual(["// note"]);
    expect(stripped("# note\nclass A {\n  # secret: int\n}\n# note 2", "umlclass")).toEqual(["# note", "# note 2"]);
  });

  it("keeps lines inside a multi-line quoted label", () => {
    expect(stripped('A["first\n# second\n// third"]\n# note', "flowchart")).toEqual(["# note"]);
  });

  it("leaves # alone until the diagram type is known", () => {
    expect(stripped("# Root\n// note")).toEqual(["// note"]);
  });

  it.each<[DiagramType, string, string]>([
    ["flowchart", "flowchart TD\nA[One] --> B[Two]\nstyle A fill:#ff0000", "#ff0000"],
    ["phylo", 'phylo\nnewick: "((A,B),C);"\nclade Red = (A, B) [color: "#e53935"]', "#e53935"],
  ])("%s still paints its hex colours", (type, source, colour) => {
    const result = renderResult(source.replace("\n", "\n# palette #123456\n"), { type });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.svg).toContain(colour);
    expect(result.svg).toBe(renderResult(source, { type }).svg);
  });
});
