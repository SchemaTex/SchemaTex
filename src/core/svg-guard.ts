/**
 * The last check on every SVG before it leaves the library.
 *
 * `el()` already makes unsafe markup hard to produce. This module does not rely
 * on that: it reads the finished string the way a browser would, so an engine
 * that bypasses the builder or computes a broken coordinate is still caught.
 */
import {
  CSS_ATTRIBUTES,
  decodeEntities,
  escapeXml,
  hasActiveCss,
  safeStyleBlock,
  sanitizeHref,
} from "./svg";
import type { SchematexDiagnostic } from "./types";

interface Attribute {
  name: string;
  /** Raw value, or `undefined` for a bare attribute. */
  value: string | undefined;
}

type Token =
  | { kind: "text"; raw: string }
  | { kind: "open"; raw: string; name: string; attrs: Attribute[]; selfClosing: boolean }
  | { kind: "close"; raw: string; name: string }
  /** Comments, declarations and unterminated tags: engines never emit these. */
  | { kind: "other"; raw: string };

const SPACE = /\s/;

function* tokenize(svg: string): Generator<Token> {
  let pos = 0;
  while (pos < svg.length) {
    const open = svg.indexOf("<", pos);
    if (open < 0) {
      yield { kind: "text", raw: svg.slice(pos) };
      return;
    }
    if (open > pos) yield { kind: "text", raw: svg.slice(pos, open) };
    const next = svg[open + 1] ?? "";
    if (/[a-z]/i.test(next)) {
      const token = readOpenTag(svg, open);
      yield token;
      pos = open + token.raw.length;
    } else if (next === "/" || next === "!" || next === "?") {
      const comment = svg.startsWith("<!--", open);
      const end = svg.indexOf(comment ? "-->" : ">", open);
      const stop = end < 0 ? svg.length : end + (comment ? 3 : 1);
      const raw = svg.slice(open, stop);
      yield next === "/" && end >= 0
        ? { kind: "close", raw, name: raw.slice(2, -1).trim().toLowerCase() }
        : { kind: "other", raw };
      pos = stop;
    } else {
      yield { kind: "text", raw: "<" };
      pos = open + 1;
    }
  }
}

function readOpenTag(svg: string, start: number): Token {
  const readUntil = (from: number, stop: RegExp): number => {
    let i = from;
    while (i < svg.length && !stop.test(svg[i]!)) i++;
    return i;
  };
  const skipSpace = (from: number): number => readUntil(from, /\S/);

  let i = readUntil(start + 1, /[\s/>]/);
  const name = svg.slice(start + 1, i).toLowerCase();
  const attrs: Attribute[] = [];
  let selfClosing = false;
  while (i < svg.length) {
    const ch = svg[i]!;
    if (ch === ">") {
      return { kind: "open", raw: svg.slice(start, i + 1), name, attrs, selfClosing };
    }
    selfClosing = ch === "/";
    if (selfClosing || SPACE.test(ch)) {
      i++;
      continue;
    }
    const nameEnd = readUntil(i + 1, /[\s/>=]/);
    const attrName = svg.slice(i, nameEnd);
    i = skipSpace(nameEnd);
    if (svg[i] !== "=") {
      attrs.push({ name: attrName, value: undefined });
      continue;
    }
    i = skipSpace(i + 1);
    const quote = svg[i];
    if (quote === '"' || quote === "'") {
      const end = svg.indexOf(quote, i + 1);
      if (end < 0) break;
      attrs.push({ name: attrName, value: svg.slice(i + 1, end) });
      i = end + 1;
    } else {
      const end = readUntil(i, /[\s>]/);
      attrs.push({ name: attrName, value: svg.slice(i, end) });
      i = end;
    }
  }
  return { kind: "other", raw: svg.slice(start) };
}

// ─── Security ────────────────────────────────────────────────

/** Static drawing elements. Anything else can embed, load, animate or run something. */
const ALLOWED_ELEMENTS = new Set([
  "svg", "g", "defs", "symbol", "use", "title", "desc", "style", "a",
  "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
  "text", "tspan", "textpath", "marker", "pattern", "clippath", "mask",
  "lineargradient", "radialgradient", "stop", "filter",
]);

function isAllowedElement(name: string): boolean {
  return ALLOWED_ELEMENTS.has(name) || (/^fe[a-z]+$/.test(name) && name !== "feimage");
}

/** Why an attribute is unsafe, or `undefined` when it is fine. */
function attributeViolation({ name, value }: Attribute): string | undefined {
  const lower = name.toLowerCase();
  if (!/^[a-z_][\w:.-]*$/.test(lower)) return `a malformed attribute ${JSON.stringify(name)}`;
  if (lower.startsWith("on")) return `an event handler attribute "${name}"`;
  if (lower === "href" || lower.endsWith(":href")) {
    return sanitizeHref(decodeEntities(value ?? "")) === null ? `an unsafe link target in "${name}"` : undefined;
  }
  if (CSS_ATTRIBUTES.has(lower) && hasActiveCss(decodeEntities(value ?? ""))) {
    return `an external resource or script in "${name}"`;
  }
  return undefined;
}

// ─── Geometry ────────────────────────────────────────────────

const GEOMETRY_ATTRIBUTES = new Set([
  "viewbox", "width", "height", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy",
  "r", "rx", "ry", "dx", "dy", "d", "points", "transform", "stroke-width", "font-size",
]);

function viewBoxProblem(viewBox: string | undefined): string | undefined {
  if (viewBox === undefined) return "The root <svg> has no viewBox.";
  const values = viewBox.trim().split(/[\s,]+/).map(Number);
  const [, , width, height] = values;
  return values.length === 4 && values.every(Number.isFinite) && width! > 0 && height! > 0
    ? undefined
    : `The root <svg> has an unusable viewBox (${JSON.stringify(viewBox.slice(0, 60))}).`;
}

// ─── Inspection ──────────────────────────────────────────────

interface Inspection {
  /** First security problem found. */
  security?: string;
  /** First geometry problem found. */
  geometry?: string;
  /** The input without anything that counts as a security problem. */
  clean: string;
}

/**
 * One pass serves both the validator and the sanitizer, so what one reports the
 * other removes. Nesting is tracked because a browser leaves SVG parsing at a
 * stray `</svg>` and inside <title>/<desc>, where the same characters can mean
 * something else.
 */
function inspectSvg(svg: string): Inspection {
  const result: Inspection = { clean: "" };
  const out: string[] = [];
  const openElements: string[] = [];
  let skipping: { name: string; depth: number } | undefined;
  let sawElement = false;

  for (const token of tokenize(svg)) {
    if (token.kind === "open") {
      for (const { name, value } of token.attrs) {
        if (GEOMETRY_ATTRIBUTES.has(name.toLowerCase()) && /NaN|Infinity|undefined/.test(value ?? "")) {
          result.geometry ??= `<${token.name}> has a non-numeric "${name}" value.`;
        }
      }
      if (!sawElement) {
        sawElement = true;
        result.geometry ??= token.name === "svg"
          ? viewBoxProblem(token.attrs.find((attr) => attr.name === "viewBox")?.value)
          : "The output does not start with an <svg> element.";
      }
    }

    if (skipping) {
      if (token.kind === "open" && token.name === skipping.name && !token.selfClosing) skipping.depth++;
      if (token.kind === "close" && token.name === skipping.name && --skipping.depth === 0) skipping = undefined;
      continue;
    }

    const parent = openElements[openElements.length - 1];
    if (token.kind === "text") {
      if (parent === undefined && token.raw.trim()) {
        result.security ??= "text outside the <svg> element";
      } else if (parent === "style" && hasActiveCss(decodeEntities(token.raw))) {
        result.security ??= "an external resource or script in <style>";
        out.push(safeStyleBlock(decodeEntities(token.raw)));
      } else {
        out.push(token.raw === "<" ? "&lt;" : token.raw);
      }
    } else if (token.kind === "other") {
      result.security ??= "a comment, declaration or unterminated tag";
    } else if (token.kind === "close") {
      if (token.name === parent) {
        openElements.pop();
        out.push(token.raw);
      } else {
        result.security ??= `a mismatched closing tag </${token.name.slice(0, 40)}>`;
      }
    } else {
      const { name, attrs, selfClosing } = token;
      const misplaced = parent === undefined
        ? name !== "svg"
        : parent === "title" || parent === "desc" || parent === "style";
      if (misplaced || !isAllowedElement(name)) {
        result.security ??= `a ${misplaced ? "misplaced" : "forbidden"} <${name.slice(0, 40)}> element`;
        if (!selfClosing) skipping = { name, depth: 1 };
        continue;
      }
      if (!selfClosing) openElements.push(name);
      const problems = attrs.map(attributeViolation);
      const firstProblem = problems.find((problem) => problem !== undefined);
      if (firstProblem === undefined) {
        out.push(token.raw);
        continue;
      }
      result.security ??= firstProblem;
      const tag = token.raw.slice(1, 1 + name.length);
      const kept = attrs
        .filter((_, index) => problems[index] === undefined)
        .map((attr) => ` ${attr.name}="${escapeXml(decodeEntities(attr.value ?? ""))}"`);
      out.push(`<${tag}${kept.join("")}${selfClosing ? "/" : ""}>`);
    }
  }
  if (!sawElement) result.geometry ??= "The output contains no <svg> element.";
  if (openElements.length > 0) {
    result.security ??= `an unclosed <${openElements[openElements.length - 1]}> element`;
    out.push(...openElements.reverse().map((name) => `</${name}>`));
  }
  result.clean = out.join("");
  return result;
}

// ─── Public API ──────────────────────────────────────────────

/**
 * Reports what makes a finished SVG unsafe or undrawable. An empty result means
 * it passed. At most one diagnostic of each kind, naming the first problem found.
 */
export function validateRenderedSvg(svg: string): SchematexDiagnostic[] {
  const { security, geometry } = inspectSvg(svg);
  const diagnostics: SchematexDiagnostic[] = [];
  if (security) {
    diagnostics.push({
      severity: "error",
      code: "SECURITY_VIOLATION",
      message: `The rendered SVG was blocked because it contains ${security}.`,
      hint: "Remove markup, scripts and external resources from the DSL. If it has none, this is a Schematex bug: please file an issue with the DSL.",
      fatal: true,
    });
  }
  if (geometry) {
    diagnostics.push({
      severity: "error",
      code: "INVALID_SVG_GEOMETRY",
      message: `The diagram could not be drawn correctly: ${geometry}`,
      hint: "Check numeric values in the DSL. If they are all valid, this is a Schematex bug: please file an issue with the DSL.",
      fatal: true,
    });
  }
  return diagnostics;
}

/**
 * Removes everything `validateRenderedSvg` reports as a security problem and
 * returns SVG that can be injected into a page. Safe input comes back unchanged.
 * Use it where SVG enters the DOM; render results have already been validated.
 */
export function sanitizeSvgMarkup(svg: string): string {
  return inspectSvg(svg).clean;
}
