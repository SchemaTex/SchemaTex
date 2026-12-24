import { describe, expect, it } from "vitest";
import { checkSvgIntegrity, isRealUserCase } from "../scripts/visual-eval/svg-integrity";

describe("eval hard-gate svg integrity checker", () => {
  it("accepts a clean valid SVG even if text labels contain Nano or Infinity", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200">
      <rect x="10" y="10" width="120" height="40" />
      <text x="20" y="35">Arduino Nano / Infinity Power</text>
    </svg>`;
    const res = checkSvgIntegrity(svg);
    expect(res.ok).toBe(true);
    expect(res.violations).toEqual([]);
    expect(res.metrics.viewBox).toEqual([0, 0, 400, 200]);
    expect(res.metrics.nanCount).toBe(0);
  });

  it("flags NaN in viewBox and path coordinates", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="NaN 0 NaN 696">
      <path d="M NaN 10 L 50 Infinity" />
    </svg>`;
    const res = checkSvgIntegrity(svg);
    expect(res.ok).toBe(false);
    const codes = res.violations.map((v) => v.code);
    expect(codes).toContain("INVALID_VIEWBOX");
    expect(codes).toContain("NON_FINITE_NUMBER");
    expect(res.metrics.nanCount).toBeGreaterThanOrEqual(4);
  });

  it("flags <script>, inline event handlers, and javascript: href XSS vectors", () => {
    const xssScript = `<svg viewBox="0 0 100 100"><script>alert(1)</script></svg>`;
    expect(checkSvgIntegrity(xssScript).violations.map((v) => v.code)).toContain("XSS_SCRIPT_TAG");

    const xssOnload = `<svg viewBox="0 0 100 100"><rect width="10" height="10" onload="alert(1)"/></svg>`;
    expect(checkSvgIntegrity(xssOnload).violations.map((v) => v.code)).toContain("XSS_EVENT_HANDLER");

    const xssHref = `<svg viewBox="0 0 100 100"><a href="  java\tscript:alert(1)"><text>x</text></a></svg>`;
    expect(checkSvgIntegrity(xssHref).violations.map((v) => v.code)).toContain("XSS_UNSAFE_HREF");
  });

  it("identifies real user cases by id prefix or provenance kind", () => {
    expect(isRealUserCase({ id: "chatdiagram-2026-09-30-circuit-test" })).toBe(true);
    expect(isRealUserCase({ id: "custom", provenance: { kind: "production-output-replay" } })).toBe(true);
    expect(isRealUserCase({ id: "circuit-basic-rc" })).toBe(false);
  });
});
