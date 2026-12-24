/** Deterministic SVG integrity, safety, and honesty checks for the eval hard gate.
 *
 * Designed to be zero-dependency, fast (sub-millisecond per SVG), and free of
 * false positives on legitimate text labels (such as "Nano" or "Infinity").
 */

export type SvgViolationCode =
  | "EMPTY_OR_NON_SVG"
  | "INVALID_VIEWBOX"
  | "NON_FINITE_NUMBER"
  | "XSS_SCRIPT_TAG"
  | "XSS_EVENT_HANDLER"
  | "XSS_UNSAFE_HREF";

export interface SvgViolation {
  code: SvgViolationCode;
  message: string;
  sample?: string;
}

export interface SvgIntegrityResult {
  ok: boolean;
  violations: SvgViolation[];
  metrics: {
    viewBox: [number, number, number, number] | null;
    elementCount: number;
    nanCount: number;
    byteLength: number;
  };
}

const NUMERIC_ATTR_RE =
  /\b(viewBox|width|height|x|y|x1|y1|x2|y2|cx|cy|r|rx|ry|dx|dy|d|points|transform)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

const NON_FINITE_TOKEN_RE = /(?:^|[\s,()+\-/])(?:NaN|Infinity)(?=$|[\s,()+\-/])/g;

const OPENING_TAG_RE = /<[a-zA-Z][^>]*>/g;
const EVENT_HANDLER_ATTR_RE = /\s+on[a-z]+\s*=/i;
const UNSAFE_HREF_RE = /\b(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

export function checkSvgIntegrity(svg: string): SvgIntegrityResult {
  const violations: SvgViolation[] = [];
  const trimmed = (svg ?? "").trim();

  if (!trimmed || !/<svg\b/i.test(trimmed) || !/<\/svg>/i.test(trimmed)) {
    violations.push({
      code: "EMPTY_OR_NON_SVG",
      message: "Output is empty or does not contain a complete <svg>...</svg> root element.",
    });
    return {
      ok: false,
      violations,
      metrics: { viewBox: null, elementCount: 0, nanCount: 0, byteLength: trimmed.length },
    };
  }

  // 1. Check root viewBox validity
  let parsedViewBox: [number, number, number, number] | null = null;
  const rootMatch = trimmed.match(/<svg\b[^>]*>/i);
  const rootTag = rootMatch?.[0] ?? "";
  const vbMatch = rootTag.match(/\bviewBox\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  if (!vbMatch) {
    violations.push({
      code: "INVALID_VIEWBOX",
      message: "Root <svg> is missing a viewBox attribute.",
    });
  } else {
    const rawVb = (vbMatch[1] ?? vbMatch[2] ?? "").trim();
    const parts = rawVb.split(/[\s,]+/).map(Number);
    if (
      parts.length !== 4 ||
      parts.some((n) => !Number.isFinite(n)) ||
      parts[2] <= 0 ||
      parts[3] <= 0
    ) {
      violations.push({
        code: "INVALID_VIEWBOX",
        message: `Invalid root viewBox="${rawVb}". Expected 4 finite numbers with positive width/height.`,
        sample: rawVb,
      });
    } else {
      parsedViewBox = [parts[0], parts[1], parts[2], parts[3]];
    }
  }

  // 2. Check numeric attributes for NaN / Infinity
  let nanCount = 0;
  let firstNanSample: string | undefined;
  NUMERIC_ATTR_RE.lastIndex = 0;
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = NUMERIC_ATTR_RE.exec(trimmed)) !== null) {
    const attrName = attrMatch[1];
    const attrVal = attrMatch[2] ?? attrMatch[3] ?? "";
    const hits = attrVal.match(NON_FINITE_TOKEN_RE);
    if (hits && hits.length > 0) {
      nanCount += hits.length;
      if (!firstNanSample) {
        firstNanSample = `${attrName}="${attrVal.slice(0, 80)}"`;
      }
    }
  }
  if (nanCount > 0) {
    violations.push({
      code: "NON_FINITE_NUMBER",
      message: `Found ${nanCount} non-finite coordinate(s) (NaN/Infinity) in SVG attributes.`,
      sample: firstNanSample,
    });
  }

  // 3. Check for executable XSS vectors
  const scriptMatch = trimmed.match(/<script\b[^>]*>/i);
  if (scriptMatch) {
    violations.push({
      code: "XSS_SCRIPT_TAG",
      message: "SVG contains a <script> tag.",
      sample: scriptMatch[0].slice(0, 80),
    });
  }

  OPENING_TAG_RE.lastIndex = 0;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = OPENING_TAG_RE.exec(trimmed)) !== null) {
    const tag = tagMatch[0];
    if (EVENT_HANDLER_ATTR_RE.test(tag)) {
      violations.push({
        code: "XSS_EVENT_HANDLER",
        message: "SVG element contains an inline on* event handler attribute.",
        sample: tag.slice(0, 100),
      });
      break;
    }
  }

  UNSAFE_HREF_RE.lastIndex = 0;
  let hrefMatch: RegExpExecArray | null;
  while ((hrefMatch = UNSAFE_HREF_RE.exec(trimmed)) !== null) {
    const rawHref = (hrefMatch[1] ?? hrefMatch[2] ?? "").replace(/[\u0000-\u001f\s]+/g, "").toLowerCase();
    if (
      rawHref.startsWith("javascript:") ||
      rawHref.startsWith("vbscript:") ||
      rawHref.startsWith("data:text/html") ||
      rawHref.startsWith("data:image/svg+xml")
    ) {
      violations.push({
        code: "XSS_UNSAFE_HREF",
        message: `SVG contains unsafe href scheme: "${(hrefMatch[1] ?? hrefMatch[2] ?? "").slice(0, 60)}"`,
        sample: (hrefMatch[1] ?? hrefMatch[2] ?? "").slice(0, 80),
      });
      break;
    }
  }

  const elementCount = (trimmed.match(/<[a-zA-Z][^/!?>]*/g) ?? []).length;

  return {
    ok: violations.length === 0,
    violations,
    metrics: {
      viewBox: parsedViewBox,
      elementCount,
      nanCount,
      byteLength: trimmed.length,
    },
  };
}

export function isRealUserCase(goal: { id: string; provenance?: { kind?: string } }): boolean {
  return (
    goal.id.startsWith("chatdiagram-") ||
    goal.provenance?.kind === "production-output-replay"
  );
}
