import { afterEach, describe, expect, it, vi } from "vitest";
import { render, renderResult } from "../src";
import { validateRenderedSvg } from "../src/core/svg-guard";
import { mindmap } from "../src/diagrams/mindmap";

const DSL = "# Root\n## A";
const svg = (inner = "", root = 'viewBox="0 0 10 10"') => `<svg ${root}>${inner}</svg>`;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("broken geometry is never reported as valid", () => {
  it.each([
    ["NaN viewBox", svg("", 'viewBox="NaN 0 NaN 696"')],
    ["infinite viewBox", svg("", 'viewBox="0 0 Infinity 10"')],
    ["zero-width viewBox", svg("", 'viewBox="0 0 0 10"')],
    ["negative viewBox", svg("", 'viewBox="0 0 10 -5"')],
    ["short viewBox", svg("", 'viewBox="0 0 10"')],
    ["missing viewBox", svg("", 'width="10"')],
    ["path", svg('<path d="M0 0LNaN 5"/>')],
    ["points", svg('<polyline points="1,2 NaN,3"/>')],
    ["transform", svg('<g transform="translate(-Infinity 0)"></g>')],
    ["coordinate", svg('<circle cx="1" cy="NaN" r="2"/>')],
    ["undefined coordinate", svg('<text x="undefined" y="1">a</text>')],
    ["empty output", ""],
  ])("%s", (_, output) => {
    vi.spyOn(mindmap, "render").mockReturnValue(output);
    const result = renderResult(DSL, { type: "mindmap" });
    expect(result).toMatchObject({ ok: false, status: "invalid" });
    expect(result.diagnostics[0]).toMatchObject({ severity: "error", code: "INVALID_SVG_GEOMETRY" });
    // What the caller gets instead is itself a sound drawing.
    expect(validateRenderedSvg(result.svg)).toEqual([]);
    expect(() => render(DSL, { type: "mindmap" })).toThrow(/could not be drawn correctly/);
  });
});

it("accepts the words NaN and Infinity in labels", () => {
  expect(renderResult('flowchart TD\nA["NaN or Infinity"] --> B').status).toBe("valid");
});
