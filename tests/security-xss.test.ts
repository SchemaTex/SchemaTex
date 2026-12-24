import { describe, expect, it } from "vitest";
import { render, renderResult, sanitizeSvgMarkup } from "../src";
import { validateRenderedSvg } from "../src/core/svg-guard";
import { el, sanitizeCssValue, sanitizeHref, safeStyleBlock } from "../src/core/svg";
import { flowchart } from "../src/diagrams/flowchart";
import { mindmap } from "../src/diagrams/mindmap";
import { phylo } from "../src/diagrams/phylo";

const wrap = (inner: string) => `<svg viewBox="0 0 10 10">${inner}</svg>`;
const codes = (svg: string) => validateRenderedSvg(svg).map((d) => d.code);

describe("sanitizeHref", () => {
  it.each(["https://a.test/x?y=1#z", "http://a.test", "mailto:a@b.test", "#node", "docs/page.html", "/abs", "?q=a:b"])(
    "keeps %s", (url) => expect(sanitizeHref(url)).toBe(url)
  );
  it.each([
    "javascript:alert(1)", "JaVaScRiPt:alert(1)", "  javascript:alert(1)", "java\nscript:alert(1)",
    "java\tscript:alert(1)", "\u0001javascript:alert(1)", "javascript&#58;alert(1)", "javascript&colon;alert(1)",
    "vbscript:x", "data:text/html,<script>alert(1)</script>", "file:///etc/passwd", "",
  ])("rejects %j", (url) => expect(sanitizeHref(url)).toBeNull());
});

describe("CSS sanitizers", () => {
  it.each(["#f9f", "red", "rgb(1, 2, 3)", "4px", "5 5", '"Noto Sans", sans-serif'])(
    "keeps the value %s", (value) => expect(sanitizeCssValue(value)).toBe(value)
  );
  it.each([
    "red</style><script>", "red; } * { display:none", "url(https://evil.test)", "\\75 rl(https://evil.test)",
    "expression(alert(1))", "@import 'x'", "rgb(1", '"open', "red/*",
  ])("rejects the value %s", (value) => expect(sanitizeCssValue(value)).toBe(""));

  it("removes tags, imports and external resources from a stylesheet but keeps local references", () => {
    const css = safeStyleBlock(
      "@import url(https://evil.test/a.css); .a > .b { fill: url(https://evil.test/x); marker-end: url(#arrow); } </style><script>alert(1)</script>"
    );
    expect(css).not.toMatch(/<|@import|evil\.test/);
    expect(css).toContain(".a > .b");
    expect(css).toContain("marker-end: url(#arrow)");
  });

  it("applies to every element an engine builds", () => {
    expect(el("style", {}, "</style><script>")).toBe("<style>\\3c /style>\\3c script></style>");
    expect(el("a", { href: "javascript:alert(1)", onclick: "alert(1)", 'x" onload="y': 1 }, "t")).toBe("<a>t</a>");
    expect(el("rect", { fill: "url(https://evil.test/x)", stroke: "url(#p)" })).toBe('<rect fill="none" stroke="url(#p)"/>');
  });
});

// Plugins are exported on their own too, so these must hold without the exit check.
describe("engines given hostile DSL", () => {
  it("mindmap keeps the text of an unsafe link and drops the link (#135)", () => {
    const svg = mindmap.render("# Root\n## [bad](javascript:alert)\n## [good](https://a.test)");
    expect(svg).toContain("bad");
    expect(svg).not.toMatch(/javascript:/i);
    expect(svg.match(/<a /g)).toHaveLength(1);
    expect(svg).toContain('href="https://a.test"');
    expect(codes(svg)).toEqual([]);
  });

  it.each([
    "classDef evil fill:red</style><script>alert(1)</script>",
    "style A fill:red</style><svg onload=alert(1)>",
    "linkStyle 0 stroke:red</style><script>alert(1)</script>",
    "classDef evil fill:url(https://evil.test/x)",
    "classDef evil fill:red}*{display:none",
  ])("flowchart ignores %s", (statement) => {
    const svg = flowchart.render(`flowchart TD\nA --> B\n${statement}`);
    expect(svg).not.toMatch(/<script|onload|evil\.test|display:none/);
    expect(codes(svg)).toEqual([]);
  });

  it("flowchart still applies ordinary styles, including commas inside rgb()", () => {
    const svg = flowchart.render("flowchart TD\nA --> B\nclassDef hot fill:rgb(1,2,3),stroke:#333;\nstyle A stroke-width:4px");
    expect(svg).toContain(".sx-fc-class-hot > .sx-fc-node { fill:rgb(1,2,3);stroke:#333 }");
    expect(svg).toContain('g[data-node-id="A"] .sx-fc-node { stroke-width:4px }');
  });

  it("phylo falls back to the palette for an unsafe clade colour and escapes the clade id", () => {
    const clade = (id: string, color: string) =>
      phylo.render(`phylo\nnewick: "((A:1,B:1):1,C:2);"\nclade ${id} = (A, B) [color: "${color}"]`);
    const svg = clade("x}</style><script>", "red</style><script>alert(1)</script>");
    expect(svg).not.toMatch(/<script/);
    expect(svg.match(/<\/style>/g)).toHaveLength(1);
    expect(codes(svg)).toEqual([]);
    expect(clade("ok", "#123456")).toContain(".schematex-phylo-clade-ok { stroke: #123456; }");
  });

  it("ignores an unsafe fontFamily option", () => {
    expect(render("genogram\n  a [male]", { fontFamily: "x;}*{display:none" })).not.toContain("display:none");
  });
});

describe("exit check", () => {
  it.each([
    ["script", "<script>alert(1)</script>"],
    ["event handler", '<rect onload="alert(1)"/>'],
    ["event handler without a separating space", '<rect x="1"onclick="alert(1)"/>'],
    ["unquoted handler", "<rect/onload=alert(1)>"],
    ["javascript link", '<a href="javascript:alert(1)">x</a>'],
    ["entity-encoded javascript link", '<a xlink:href="&#106;avascript:alert(1)">x</a>'],
    ["foreignObject", "<foreignObject><p>x</p></foreignObject>"],
    ["animated link target", '<a><animate attributeName="href" to="javascript:alert(1)"/></a>'],
    ["external paint", '<rect fill="url(https://evil.test/x)"/>'],
    ["external stylesheet", "<style>@import 'https://evil.test/a.css';</style>"],
    ["markup in <desc>, which browsers parse as HTML", '<desc><style><a title="</style><img onerror=alert(1)>"></a></style></desc>'],
    ["early </svg>", "<g></svg><style></style>"],
    ["comment", "<!-- x -->"],
  ])("rejects and removes: %s", (_, payload) => {
    const svg = wrap(payload);
    expect(codes(svg)).toContain("SECURITY_VIOLATION");
    const clean = sanitizeSvgMarkup(svg);
    expect(codes(clean)).toEqual([]);
    expect(clean).not.toMatch(/alert\(1\)|evil\.test/);
  });

  it("does not mistake label text for markup", () => {
    const svg = render('flowchart TD\nA["online = yes, javascript: x, onload=1 < 2"] --> B');
    expect(codes(svg)).toEqual([]);
    expect(sanitizeSvgMarkup(svg)).toBe(svg);
  });

  it("never returns a payload as a successful render", () => {
    const original = mindmap.render;
    mindmap.render = () => wrap("<script>alert(1)</script>");
    try {
      const result = renderResult("# Root\n## A", { type: "mindmap" });
      expect(result).toMatchObject({ ok: false, status: "invalid", type: "mindmap" });
      expect(result.diagnostics[0]?.code).toBe("SECURITY_VIOLATION");
      expect(result.svg).not.toContain("<script");
      expect(() => render("# Root\n## A", { type: "mindmap" })).toThrow(/blocked/);
    } finally {
      mindmap.render = original;
    }
  });
});
