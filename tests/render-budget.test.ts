import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { renderResult } from "../src";
import { checkRenderBudget, isRenderBudgetExceeded, runWithRenderBudget } from "../src/core/budget";
import { mindmap } from "../src/diagrams/mindmap";

/** An anonymised real case: three generations with every relationship crossing the same few people. */
const FAMILY = readFileSync(new URL("./fixtures/genogram-dense-relationships.sx", import.meta.url), "utf8");
const relationships = (svg: string) =>
  (svg.match(/<g class="schematex-genogram-emotional [^>]*>/g) ?? []).map((tag) => tag.replace(/ data-sx.*/, "")).sort();

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runWithRenderBudget", () => {
  it("stops a search at the limit and names it", () => {
    const report = runWithRenderBudget(5, () => {
      let steps = 0;
      while (checkRenderBudget("endless search")) steps++;
      return steps;
    });
    expect(report.value).toBeGreaterThan(0);
    expect(report).toMatchObject({ exceeded: true, cutShort: ["endless search"], budgetMs: 5 });
  });

  it("never limits code that runs without a budget, also after a throw", () => {
    expect(() => runWithRenderBudget(0, () => { throw new Error("x"); })).toThrow("x");
    expect(isRenderBudgetExceeded()).toBe(false);
    expect(checkRenderBudget()).toBe(true);
  });

  it("does not let a nested run outlive the outer one", () => {
    const outer = runWithRenderBudget(0, () => runWithRenderBudget(Infinity, () => checkRenderBudget("inner")));
    expect(outer.value.value).toBe(false);
    expect(outer).toMatchObject({ exceeded: true, cutShort: ["inner"] });
  });
});

describe("renderResult budget", () => {
  it("reports a slow render as partial even when the engine never checks the budget", () => {
    const original = mindmap.render;
    vi.spyOn(mindmap, "render").mockImplementation((text, config) => {
      const until = performance.now() + 20;
      while (performance.now() < until);
      return original(text, config);
    });
    const result = renderResult("# Root\n## A", { type: "mindmap", renderBudgetMs: 10 });
    expect(result).toMatchObject({ ok: true, status: "partial" });
    expect(result.diagnostics).toMatchObject([{ severity: "warning", code: "RENDER_BUDGET_EXCEEDED" }]);
  });

  it("renders a dense real genogram quickly and completely", () => {
    // Best of two, so a busy machine does not fail the test.
    const times = [1, 2].map(() => {
      const started = performance.now();
      expect(renderResult(FAMILY, { renderBudgetMs: Infinity }).status).toBe("valid");
      return performance.now() - started;
    });
    expect(Math.min(...times)).toBeLessThan(3000);
  });

  it("returns every relationship when the genogram search is cut short", () => {
    const full = renderResult(FAMILY, { renderBudgetMs: Infinity });
    const cut = renderResult(FAMILY, { renderBudgetMs: 1 });
    expect(cut.status).toBe("partial");
    expect(cut.diagnostics[0]?.message).toContain("genogram relationship routing");
    expect(relationships(full.svg)).toHaveLength(16);
    expect(relationships(cut.svg)).toEqual(relationships(full.svg));
  });

  it("rejects circular ancestry instead of looping forever", () => {
    const result = renderResult("genogram\n  a [male]\n  b [female]\n  a -- b\n    c [female]\n  a -- c\n    d [male]");
    expect(result.status).toBe("invalid");
    expect(result.diagnostics[0]?.message).toContain("circular");
  });
});
