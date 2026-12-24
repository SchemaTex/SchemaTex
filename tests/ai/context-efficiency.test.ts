/**
 * What a model pays to use Schematex: payload sizes, search quality, and
 * whether a repair response says each thing once.
 */
import { describe, it, expect } from "vitest";
import {
  DIAGRAM_REGISTRY,
  SCHEMATEX_TOOL_DEFINITIONS,
  getExamples,
  getSyntax,
  listDiagrams,
  renderDsl,
  validateDsl,
  type ValidateDslResult,
} from "../../src/ai";
import { schematexTools } from "../../src/ai/ai-sdk";

const size = (value: unknown): number => JSON.stringify(value).length;
const types = (query: string): string[] => listDiagrams({ query }).map((d) => d.type);
const issues = (result: ValidateDslResult) => (result.ok ? result.warnings : result.errors);

/** Run a tool the way an agent does, with only the arguments the model sent. */
async function callTool(name: keyof typeof schematexTools, input: Record<string, unknown>) {
  const execute = schematexTools[name].execute as unknown as (
    input: Record<string, unknown>,
    options: Record<string, unknown>
  ) => Promise<unknown>;
  return execute(input, {});
}

describe("listDiagrams discovery", () => {
  it("still returns every diagram in full when called without arguments", () => {
    const all = listDiagrams();
    expect(all.map((d) => d.type)).toEqual(DIAGRAM_REGISTRY.map((d) => d.type));
    expect(all.every((d) => d.useWhen && d.interactive)).toBe(true);
    expect(listDiagrams({ detail: "full" })).toEqual(all);
  });

  it("keeps the compact index under 12,000 characters", () => {
    const compact = listDiagrams({ detail: "compact" });
    expect(compact).toHaveLength(DIAGRAM_REGISTRY.length);
    expect(Object.keys(compact[0]!).sort()).toEqual(["cluster", "name", "standard", "tagline", "type"]);
    expect(size(compact)).toBeLessThan(12_000);
    expect(size(compact)).toBeLessThan(size(listDiagrams()) / 4);
  });

  it.each([
    ["electrical", "sld"],
    ["one-line", "sld"],
    ["P&ID", "pid"],
    ["family", "genogram"],
    ["family tree", "genogram"],
    ["plc", "ladder"],
    ["PLC ladder diagram", "ladder"],
    ["control loops", "blockdiagram"],
    ["梯形图", "ladder"],
    ["画一个事件树分析", "eventtree"],
  ])("ranks the right type first for %j", (query, expected) => {
    expect(types(query)[0]).toBe(expected);
  });

  it("answers any search in under 2,500 characters", () => {
    for (const query of ["electrical", "family", "plc", "system", "analysis", "process flow", "single-line"]) {
      const result = listDiagrams({ query, detail: "compact" });
      expect(result.length, query).toBeGreaterThan(0);
      expect(size(result), query).toBeLessThan(2_500);
    }
  });

  it("matches at word starts, and returns nothing rather than noise", () => {
    expect(types("ats")).toEqual(["sld"]);
    expect(types("zzz")).toEqual([]);
  });

  it("treats a query made only of filler words as no query", () => {
    expect(listDiagrams({ query: "make a diagram" })).toHaveLength(DIAGRAM_REGISTRY.length);
  });

  it("filters by cluster, alone or with a query", () => {
    const uml = listDiagrams({ cluster: "software-uml" });
    expect(uml.length).toBeGreaterThan(0);
    expect(uml.every((d) => d.cluster === "software-uml")).toBe(true);
    expect(listDiagrams({ cluster: "electrical-industrial", query: "plc" })[0]!.type).toBe("ladder");
    expect(listDiagrams({ cluster: "sports", query: "plc" })).toEqual([]);
  });

  it("names the valid clusters when given an unknown one", () => {
    expect(() => listDiagrams({ cluster: "electrical" as never })).toThrow(/electrical-industrial/);
  });
});

describe("agent-facing tool defaults", () => {
  it("gives a bare listDiagrams call the compact index, and full detail on request", async () => {
    expect(await callTool("listDiagrams", {})).toEqual(listDiagrams({ detail: "compact" }));
    expect(await callTool("listDiagrams", { detail: "full" })).toEqual(listDiagrams());
  });

  it("strips gallery metadata from examples", async () => {
    const { examples } = (await callTool("getExamples", { type: "sld" })) as {
      examples: Record<string, unknown>[];
    };
    expect(examples).toHaveLength(2);
    expect(Object.keys(examples[0]!).sort()).toEqual(["description", "dsl", "slug", "title"]);
  });

  it("declares every argument the tools accept", () => {
    const properties = (name: "listDiagrams" | "getSyntax" | "getExamples") =>
      Object.keys(SCHEMATEX_TOOL_DEFINITIONS[name].inputSchema.properties);
    expect(properties("listDiagrams")).toEqual(["query", "cluster", "detail"]);
    expect(properties("getSyntax")).toContain("examples");
    expect(properties("getExamples")).toContain("query");
  });
});

describe("getSyntax with examples", () => {
  it("leaves examples out unless asked", () => {
    expect(getSyntax("sld")).not.toHaveProperty("examples");
    expect(getSyntax("sld", { examples: 0 })).not.toHaveProperty("examples");
  });

  it("returns the card and a working example in one call", () => {
    const result = getSyntax("blockdiagram", { examples: 1 });
    expect(result.syntax).toEqual(getSyntax("blockdiagram").syntax);
    expect(result.examples).toHaveLength(1);
    expect(validateDsl("blockdiagram", result.examples![0]!.dsl).ok).toBe(true);
  });

  it("caps examples at three", () => {
    expect(getSyntax("sld", { examples: 9 }).examples).toHaveLength(3);
  });
});

describe("getExamples", () => {
  it("returns two complete examples by default and more on request", () => {
    const { examples } = getExamples("sld");
    expect(examples).toHaveLength(2);
    expect(examples[0]).toHaveProperty("notes");
    expect(getExamples("sld", { limit: 5 }).examples).toHaveLength(5);
  });

  it("puts the examples closest to the query first", () => {
    expect(getExamples("sld", { query: "solar pv" }).examples[0]!.slug).toContain("solar");
    expect(getExamples("sld", { query: "data center UPS" }).examples[0]!.slug).toContain("data-center");
  });

  it("falls back to the usual order when nothing matches the query", () => {
    expect(getExamples("sld", { query: "zzz" })).toEqual(getExamples("sld"));
  });
});

describe("validateDsl repair hints", () => {
  it("finds the profile repair for a structured diagnostic code", () => {
    const result = validateDsl("blockdiagram", 'blockdiagram "t"\nA = block("a")\nB = block("b")\nin -> A -> out');
    expect(issues(result)[0]).toMatchObject({
      code: "blockdiagram/unconnected-element",
      token: "B",
      hint: expect.stringMatching(/connect the named element/),
    });
  });

  it("gives a self-connected device its specific repair", () => {
    const result = validateDsl("sld", 'sld "t"\nU = utility\nB = bus\nU -> B\nB -> B');
    expect(issues(result)).toHaveLength(1);
    expect(issues(result)[0]).toMatchObject({
      code: "SLD_SELF_CONNECTION",
      hint: expect.stringMatching(/other device/),
    });
  });

  it("states each hint once across many diagnostics", () => {
    const loose = ["B", "C", "D", "E"].map((id) => `${id} = block("${id}")`).join("\n");
    const found = issues(validateDsl("blockdiagram", `blockdiagram "t"\nA = block("a")\n${loose}\nin -> A -> out`));
    expect(found.map((issue) => issue.token)).toEqual(["B", "C", "D", "E"]);
    expect(found.filter((issue) => issue.hint)).toHaveLength(1);
    expect(JSON.stringify(found)).not.toMatch(/validateDsl again/);
  });

  it("puts the fix first, without repeating the message, and the retry reminder once", () => {
    const found = issues(validateDsl("ladder", 'ladder "T"\nrung 1:\n  BOGUS(TAG)'));
    expect(found[0]!.hint).toMatch(/^replace with the closest canonical name/);
    expect(found[0]!.hint).not.toContain("unknown element type");
    expect(JSON.stringify(found).match(/validateDsl again/g)).toHaveLength(1);
  });

  it("omits fields it has no value for", () => {
    const result = validateDsl("sld", 'sld "t"\nU = utility\nB = bus\nU -> B\nB -> B');
    for (const issue of issues(result)) expect(Object.values(issue)).not.toContain(undefined);
  });
});

describe("cards of the 1.3 engines", () => {
  const card = (type: string): string => getSyntax(type).syntax.content;

  it("ladder: every documented block form validates and draws", () => {
    const dsl = `ladder "Forms"
rung 1 "Nested OR":
  parallel:
    branch:
      XIC(A)
      parallel:
        branch:
          XIC(B)
        branch:
          XIC(C)
    branch:
      XIC(D)
  TON(T1, PT=T#5s)
  TON(T2, Run, T#5s)
  TON(T3, PT=500ms)
  CTU(C1, PV=10)
  ADD(Total, name="Total := Total + 1")
  OTE(M)`;
    expect(validateDsl("ladder", dsl)).toMatchObject({ ok: true, status: "valid" });
    const { svg } = renderDsl("ladder", dsl);
    for (const text of ["T#5s", "500ms", "Total := Total + 1"]) expect(svg).toContain(text);
    expect(card("ladder")).toContain("T#5s");
    expect(getSyntax("ladder", { detail: "reference" }).syntax.content).not.toMatch(/T#5s.*LadderParseError/);
  });

  it("sld: connections may precede declarations, rings included", () => {
    const dsl = `sld "Ring"
U -> B1
B1 -> S1
S1 -> B2
B2 -> S2
S2 -> B1
U = utility
B1 = bus
B2 = bus
S1 = breaker
S2 = breaker`;
    expect(validateDsl("sld", dsl)).toMatchObject({ ok: true, status: "valid" });
    expect(renderDsl("sld", dsl).ok).toBe(true);
  });

  it("genogram: a child may be declared before its parents and keep a pin", () => {
    const dsl = `genogram "Order"
  kid [female, 2005]
  mom [female, 1977]
  dad [male, 1975]
  mom -- dad
    kid`;
    expect(validateDsl("genogram", dsl)).toMatchObject({ ok: true, status: "valid" });
    const pinned = `${dsl}\n@overrides\npin kid 300,200\n`;
    expect(validateDsl("genogram", pinned)).toMatchObject({ ok: true, status: "valid" });
    expect(renderDsl("genogram", pinned).ok).toBe(true);
  });

  it("blockdiagram: a long chain written as one chain folds into rows", () => {
    const ids = Array.from({ length: 14 }, (_, i) => `B${i}`);
    const dsl = ['blockdiagram "Long"', ...ids.map((id) => `${id} = block("Stage ${id}")`), `in -> ${ids.join(" -> ")} -> out`].join("\n");
    const result = renderDsl("blockdiagram", dsl);
    expect(result.ok).toBe(true);
    const [, width, height] = result.svg.match(/viewBox="\S+ \S+ (\S+) (\S+)"/)!;
    expect(Number(width) / Number(height)).toBeLessThan(5);
  });

  it("pid: the dark theme changes the drawing", () => {
    const dsl = 'pid "t"\nequip T-101 : tank_atm\nequip P-101 : pump_centrifugal\nline L1 from T-101 to P-101';
    expect(renderDsl("pid", dsl, { theme: "dark" }).svg).not.toBe(renderDsl("pid", dsl).svg);
  });
});
