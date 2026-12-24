/**
 * Tiny SVG builder utility.
 *
 * Handles XML escaping, attribute formatting, and nesting.
 * Avoids raw string concatenation fragility.
 *
 * @example
 * ```ts
 * const svg = svgRoot({ width: 800, height: 600, viewBox: '0 0 800 600' }, [
 *   defs([
 *     pattern({ id: 'half-fill', ... }, [...]),
 *   ]),
 *   group({ class: 'schematex-generation-0', transform: 'translate(0, 0)' }, [
 *     rect({ x: 100, y: 50, width: 40, height: 40, class: 'schematex-node' }),
 *     text({ x: 120, y: 110, class: 'schematex-label' }, 'John'),
 *   ]),
 * ]);
 * ```
 */

// ─── XML Escaping ────────────────────────────────────────────

const ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

export function escapeXml(str: string): string {
  return str.replace(/[&<>"']/g, (ch) => ESCAPE_MAP[ch] ?? ch);
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", colon: ":", tab: "\t", newline: "\n",
};

/** Resolve the character references a browser would, so checks see what it sees. */
export function decodeEntities(str: string): string {
  if (!str.includes("&")) return str;
  return str.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));?/gi, (ref, hex?: string, dec?: string, name?: string) => {
    if (name !== undefined) return NAMED_ENTITIES[name.toLowerCase()] ?? ref;
    const code = hex !== undefined ? parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

// ─── Untrusted URLs and CSS ──────────────────────────────────
// DSL text is untrusted. Every engine builds its output with `el()`, so the
// rules below are enforced there and a new engine gets them without opting in.

const SAFE_URL_SCHEMES = new Set(["http", "https", "mailto"]);

/**
 * Returns the URL when it is safe to link to, otherwise `null`. Allowed:
 * http(s), mailto, `#fragment` and scheme-less relative URLs.
 */
export function sanitizeHref(url: string): string | null {
  const trimmed = url.trim();
  const decoded = decodeEntities(trimmed);
  // Browsers drop tabs and newlines inside a scheme (`java\nscript:`).
  // eslint-disable-next-line no-control-regex
  if (!trimmed || /[\u0000-\u001f\u007f-\u009f]/.test(decoded)) return null;
  const head = decoded.split(/[/?#]/, 1)[0]!;
  const colon = head.indexOf(":");
  if (colon >= 0 && !SAFE_URL_SCHEMES.has(head.slice(0, colon).toLowerCase())) return null;
  return trimmed;
}

/** `\75 rl(` is `url(` to a CSS parser: undo escapes that spell plain letters. */
function decodeCssLetterEscapes(css: string): string {
  if (!css.includes("\\")) return css;
  return css
    .replace(/\\([0-9a-f]{1,6})[ \t\r\n\f]?/gi, (escape, hex: string) => {
      const char = String.fromCharCode(parseInt(hex, 16));
      return /[a-z@(]/i.test(char) && parseInt(hex, 16) < 0x80 ? char : escape;
    })
    .replace(/\\([g-z])/gi, "$1");
}

// `url(#id)` refers to this SVG's own markers and patterns; anything else loads a resource.
const EXTERNAL_URL = /url\((?!\s*["']?\s*#)[^)]*\)?/gi;
const CSS_IMPORT = /@import[^;}]*;?/gi;
const CSS_ACTIVE_CALL = /(?:expression|image-set)\s*\([^)]*\)?/gi;

/** True when CSS can run script or fetch a resource. */
export function hasActiveCss(css: string): boolean {
  return [EXTERNAL_URL, CSS_IMPORT, CSS_ACTIVE_CALL].some(
    (pattern) => decodeCssLetterEscapes(css).search(pattern) >= 0
  );
}

/**
 * Returns an untrusted CSS value unchanged when it can only ever be a value,
 * otherwise `""`, so callers fall back to their default. Unsafe values are
 * rejected whole: removing pieces could join the rest into a new payload.
 */
export function sanitizeCssValue(val: string): string {
  const value = val.trim().replace(/[;\s]+$/, "");
  // eslint-disable-next-line no-control-regex
  if (/[<>{};@&\\\u0000-\u001f\u007f]|\/\*|\*\/|javascript:/i.test(value)) return "";
  if (/url\s*\(/i.test(value) || hasActiveCss(value)) return "";
  // An open quote or parenthesis would swallow the rules that follow it.
  const unquoted = value.replace(/"[^"]*"|'[^']*'/g, "");
  if (/["']/.test(unquoted)) return "";
  let depth = 0;
  for (const ch of unquoted) {
    if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) return "";
  }
  return depth === 0 ? value : "";
}

/** Declarations from untrusted `property: value` pairs; unsafe pairs are left out. */
export function safeCssDeclarations(props: Record<string, string>): string {
  return Object.entries(props)
    .map(([property, raw]) => [property, sanitizeCssValue(raw)] as const)
    .filter(([property, value]) => /^-{0,2}[a-z][a-z0-9-]*$/i.test(property) && value !== "")
    .map(([property, value]) => `${property}:${value}`)
    .join(";");
}

/** Escape an untrusted id for a CSS selector or a quoted attribute match. */
export function cssEscape(id: string): string {
  return id.replace(/[^\w\-\u0080-\uffff]/g, (ch) => `\\${ch.charCodeAt(0).toString(16)} `);
}

/**
 * Makes a whole stylesheet safe as `<style>` content: no tag can start inside
 * it and it cannot load or run anything. `el("style", …)` always applies this.
 */
export function safeStyleBlock(css: string): string {
  let out = css;
  // Removing one construct can expose another, so repeat until none is left.
  for (let pass = 0; hasActiveCss(out); pass++) {
    if (pass === 4) return "";
    out = decodeCssLetterEscapes(out)
      .replace(CSS_IMPORT, "")
      .replace(EXTERNAL_URL, "none")
      .replace(CSS_ACTIVE_CALL, "none");
  }
  return out
    .replace(/</g, "\\3c ")
    .replace(/\]\]>/g, "]]\\3e ")
    .replace(/&(?!(?:amp|lt|gt|quot|apos);)/g, "&amp;");
}

// ─── Attribute Formatting ────────────────────────────────────

type Attrs = Record<string, string | number | undefined>;

/** Attributes whose value is parsed as CSS, and so can carry `url(…)`. */
export const CSS_ATTRIBUTES: ReadonlySet<string> = new Set([
  "style", "fill", "stroke", "filter", "mask", "clip-path",
  "marker", "marker-start", "marker-mid", "marker-end", "cursor",
]);

function safeAttribute(name: string, value: string | number | undefined): string | undefined {
  if (value === undefined || !/^[a-z_][\w:.-]*$/i.test(name) || /^on/i.test(name)) return undefined;
  const str = String(value);
  if (name === "href" || name === "xlink:href") return sanitizeHref(str) ?? undefined;
  if (CSS_ATTRIBUTES.has(name) && hasActiveCss(str)) return "none";
  return str;
}

function formatAttrs(attrs: Attrs): string {
  const parts: string[] = [];
  for (const [name, raw] of Object.entries(attrs)) {
    const value = safeAttribute(name, raw);
    if (value !== undefined) parts.push(`${name}="${escapeXml(value)}"`);
  }
  return parts.join(" ");
}

// ─── Element Builders ────────────────────────────────────────

export function el(
  tag: string,
  attrs: Attrs,
  children?: string | string[]
): string {
  const attrStr = formatAttrs(attrs);
  const open = attrStr ? `<${tag} ${attrStr}` : `<${tag}`;

  if (children === undefined) {
    return `${open}/>`;
  }

  const joined = Array.isArray(children) ? children.join("\n") : children;
  const content = tag === "style" ? safeStyleBlock(joined) : joined;
  return `${open}>${content}</${tag}>`;
}

// Convenience wrappers for common SVG elements

export function svgRoot(attrs: Attrs, children: string[]): string {
  return el(
    "svg",
    {
      xmlns: "http://www.w3.org/2000/svg",
      "xmlns:xlink": "http://www.w3.org/1999/xlink",
      ...attrs,
    },
    children
  );
}

export function defs(children: string[]): string {
  return el("defs", {}, children);
}

export function group(attrs: Attrs, children: string[]): string {
  return el("g", attrs, children);
}

export function rect(attrs: Attrs): string {
  return el("rect", attrs);
}

export function circle(attrs: Attrs): string {
  return el("circle", attrs);
}

export function line(attrs: Attrs): string {
  return el("line", attrs);
}

export function path(attrs: Attrs): string {
  return el("path", attrs);
}

export function text(attrs: Attrs, content: string): string {
  return el("text", attrs, escapeXml(content));
}

interface Segment { text: string; bold: boolean; italic: boolean }

function parseInlineSegments(line: string): Segment[] {
  const out: Segment[] = [];
  let bold = false;
  let italic = false;
  let buf = "";
  let i = 0;
  while (i < line.length) {
    const rest = line.slice(i);
    const m = /^<(\/?)([bi])>/i.exec(rest);
    if (m) {
      if (buf) { out.push({ text: buf, bold, italic }); buf = ""; }
      const isClose = m[1] === "/";
      const tag = m[2]!.toLowerCase();
      if (tag === "b") bold = !isClose;
      else italic = !isClose;
      i += m[0].length;
    } else {
      buf += line[i];
      i++;
    }
  }
  if (buf) out.push({ text: buf, bold, italic });
  return out;
}

function segmentTspan(
  seg: Segment,
  extra: Attrs
): string {
  const a: Attrs = { ...extra };
  if (seg.bold) a["font-weight"] = "bold";
  if (seg.italic) a["font-style"] = "italic";
  return el("tspan", a, escapeXml(seg.text));
}

/** Splits on `<br/>`/`<br>`/`\n` into vertically centered `<tspan>` rows. Honors inline `<b>`/`<i>` per segment. */
export function multilineText(
  attrs: Attrs & { x: number | string },
  content: string,
  lineHeight = 14
): string {
  const lines = String(content).split(/<br\s*\/?>|\n/i);
  const total = (lines.length - 1) * lineHeight;
  const tspans: string[] = [];
  lines.forEach((ln, lineIdx) => {
    const segs = parseInlineSegments(ln);
    const rendered = segs.length === 0 ? [{ text: "", bold: false, italic: false }] : segs;
    rendered.forEach((seg, segIdx) => {
      // Only the first segment of each line carries x + dy (line break);
      // subsequent segments inherit position and continue inline.
      const extra: Attrs = {};
      if (segIdx === 0) {
        extra.x = attrs.x;
        extra.dy = lineIdx === 0 ? -total / 2 : lineHeight;
      }
      tspans.push(segmentTspan(seg, extra));
    });
  });
  return el("text", attrs, tspans.join(""));
}

export function title(content: string): string {
  return el("title", {}, escapeXml(content));
}

export function desc(content: string): string {
  return el("desc", {}, escapeXml(content));
}

export function pattern(attrs: Attrs, children: string[]): string {
  return el("pattern", attrs, children);
}

export function polygon(attrs: Attrs): string {
  return el("polygon", attrs);
}
