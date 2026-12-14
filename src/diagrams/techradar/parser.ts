/**
 * Tech radar parser — brace-structured DSL (Thoughtworks ring vocabulary,
 * Zalando-style quadrant/ring geometry).
 *
 *   techradar "Engineering Strategy 2026" {
 *     rings: [ adopt { label: Adopt, color: #27ae60 }, ... ]
 *     items {
 *       Languages: Rust [ring: trial, movement: up, link: https://rust-lang.org]
 *     }
 *   }
 *
 * Inside `[...]` and `{...}` a field runs to the next comma, so values need
 * quotes only when they contain a comma or a closing bracket. Elsewhere `#`,
 * `//` and `%%` start a comment. The quadrants (sectors) are the prefixes of
 * the items, in first-use order; rings are resolved in rings.ts.
 */

import { didYouMean } from "../../core/dsl-suggest";
import { matchQuoted } from "../../core/quotes";
import { createSourceLocator } from "../../core/source-range";
import type { SourceRange } from "../../core/types";
import { HEX_COLOR } from "./color";
import { TechRadarParseError } from "./errors";
import { MAX_SECTORS } from "./sectors";
import { resolveRings, ringKey, type RingOverride } from "./rings";
import type { RadarItem, RadarMovement, TechRadarAst } from "./types";

const MAX_ITEMS = 250;
const MOVEMENTS: readonly RadarMovement[] = ["none", "up", "down", "new"];
const ITEM_ATTRIBUTES = ["ring", "movement", "link", "description"];
const SAFE_LINK = /^(https?:\/\/|mailto:|\/(?![/\\])|\.\.?\/|#)/i;

/** A token's trimmed text and its exact span in the source (`end` exclusive; quotes included). */
interface Field {
  text: string;
  pos: number;
  end: number;
}

interface RawItem {
  name: string;
  nameRange: Field;
  quadrant: Field;
  ring: Field;
  movement: RadarMovement;
  link?: string;
  description?: string;
}

class Scanner {
  pos = 0;
  constructor(readonly text: string) {}

  get done(): boolean {
    return this.pos >= this.text.length;
  }

  /** 1-based line and column of an offset, and the text of that line. */
  locate(pos: number): { line: number; column: number; source: string } {
    const at = Math.min(pos, this.text.length);
    const lineStart = this.text.lastIndexOf("\n", at - 1) + 1;
    const lineEnd = this.text.indexOf("\n", at);
    return {
      line: this.text.slice(0, lineStart).split("\n").length,
      column: at - lineStart + 1,
      source: this.text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).replace(/\r$/, ""),
    };
  }

  fail(message: string, pos = this.pos): never {
    const { line, column, source } = this.locate(pos);
    throw new TechRadarParseError(message, line, column, source);
  }

  /**
   * The optional title between the keyword and `{`: a quoted string, or plain
   * text up to a comment, a newline or the `{`.
   */
  title(): Field {
    while (!this.done && /[ \t]/.test(this.text[this.pos]!)) this.pos++;
    const start = this.pos;
    const quoted = matchQuoted(this.text.slice(this.pos));
    if (quoted) {
      this.pos += quoted.length;
      return { text: quoted.value, pos: start, end: start + quoted.length };
    }
    while (!this.done && !/[{\n#]/.test(this.text[this.pos]!) && !/^(\/\/|%%)/.test(this.text.slice(this.pos, this.pos + 2))) this.pos++;
    const raw = this.text.slice(start, this.pos);
    return { text: raw.trim(), pos: start, end: start + raw.trimEnd().length };
  }

  /** Skips whitespace and `#`, `//`, `%%` comments. */
  skipTrivia(): void {
    while (!this.done) {
      const ch = this.text[this.pos]!;
      if (/\s/.test(ch)) this.pos++;
      else if (ch === "#" || this.text.startsWith("//", this.pos) || this.text.startsWith("%%", this.pos)) {
        while (!this.done && this.text[this.pos] !== "\n") this.pos++;
      } else break;
    }
  }

  peek(): string | undefined {
    this.skipTrivia();
    return this.text[this.pos];
  }

  eat(ch: string): boolean {
    if (this.peek() === ch) {
      this.pos++;
      return true;
    }
    return false;
  }

  expect(ch: string, context: string): void {
    this.skipTrivia();
    if (this.text[this.pos] !== ch) {
      const found = this.done ? "the end of the input" : `'${this.text[this.pos]}'`;
      this.fail(`expected '${ch}' ${context} but found ${found}`);
    }
    this.pos++;
  }

  /** A bare word such as a section keyword. */
  word(): string {
    this.skipTrivia();
    const start = this.pos;
    while (!this.done && /[A-Za-z0-9_-]/.test(this.text[this.pos]!)) this.pos++;
    return this.text.slice(start, this.pos);
  }

  /** After `key:`, steps over a quoted value that is followed by the end of the field. */
  private skipQuotedValue(stops: string): void {
    let at = this.pos;
    while (at < this.text.length && /[ \t]/.test(this.text[at]!)) at++;
    const quoted = matchQuoted(this.text.slice(at));
    if (!quoted) return;
    let after = at + quoted.length;
    while (after < this.text.length && /[ \t]/.test(this.text[after]!)) after++;
    if (after >= this.text.length || stops.includes(this.text[after]!)) this.pos = after;
  }

  /**
   * Reads one field up to (not including) the first unquoted stop character.
   * A field that begins with a quote is the quoted string; anywhere else a
   * quote is just a character.
   */
  field(stops: string): Field {
    while (!this.done && /\s/.test(this.text[this.pos]!)) this.pos++;
    const start = this.pos;
    const quoted = matchQuoted(this.text.slice(start));
    if (quoted) {
      let after = start + quoted.length;
      while (after < this.text.length && /[ \t]/.test(this.text[after]!)) after++;
      if (after >= this.text.length || stops.includes(this.text[after]!)) {
        this.pos = after;
        return { text: quoted.value, pos: start, end: start + quoted.length };
      }
    }
    let seenColon = false;
    while (!this.done && !stops.includes(this.text[this.pos]!)) {
      const ch = this.text[this.pos++];
      if (ch === ":" && !seenColon) {
        seenColon = true;
        this.skipQuotedValue(stops);
      }
    }
    const raw = this.text.slice(start, this.pos);
    return { text: raw.trim(), pos: start, end: start + raw.trimEnd().length };
  }
}

export function parseTechRadar(text: string): TechRadarAst {
  const s = new Scanner(text);
  if (s.word().toLowerCase() !== "techradar") s.fail("a tech radar must start with the 'techradar' keyword", 0);

  const locator = createSourceLocator(text);
  const range = (f: Field): SourceRange => locator.range(f.pos, f.end);
  const ast: TechRadarAst = { type: "techradar", rings: [], quadrants: [], items: [], warnings: [] };
  const title = s.title();
  if (title.text) {
    ast.title = title.text;
    ast.titleSourceRange = range(title);
  }
  s.expect("{", "to open the radar");

  const rawItems: RawItem[] = [];
  let ringOverrides: RingOverride[] = [];
  while (!s.eat("}")) {
    if (s.done) s.fail("missing closing '}'");
    const keyPos = s.pos;
    const key = s.word();
    switch (key.toLowerCase()) {
      case "rings":
        s.eat(":");
        ringOverrides = parseRings(s, range);
        break;
      case "items":
        s.eat(":");
        s.expect("{", "to open the items");
        while (!s.eat("}")) {
          if (s.done) s.fail("missing closing '}' for items");
          rawItems.push(parseItem(s));
          s.eat(",");
        }
        break;
      case "quadrants":
      case "sectors":
        s.fail(`'${key}' is not declared: name the quadrant in each item, e.g. Languages: Rust [ring: trial]`, keyPos);
        break;
      default:
        s.fail(key ? `unknown section '${key}'${didYouMean(key, ["rings", "items"])} — expected rings or items` : `unexpected '${s.text[s.pos] ?? ""}'`, keyPos);
    }
    s.eat(",");
  }

  // Quadrant names match case-insensitively; the first spelling is the label.
  const quadrantOf = new Map<string, string>();
  const quadrantRanges = new Map<string, SourceRange[]>();
  for (const it of rawItems) {
    const key = it.quadrant.text.toLowerCase();
    if (!quadrantOf.has(key)) {
      quadrantOf.set(key, it.quadrant.text);
      ast.quadrants.push({ id: it.quadrant.text, label: it.quadrant.text });
    }
    quadrantRanges.set(key, [...(quadrantRanges.get(key) ?? []), range(it.quadrant)]);
  }
  for (const quadrant of ast.quadrants) {
    quadrant.sourceRanges = quadrantRanges.get(quadrant.id.toLowerCase());
  }
  if (rawItems.length > MAX_ITEMS) throw new TechRadarParseError(`a tech radar has at most ${MAX_ITEMS} items (got ${rawItems.length})`);
  if (ast.quadrants.length === 0) throw new TechRadarParseError("a tech radar needs at least one item");
  if (ast.quadrants.length > MAX_SECTORS) {
    throw new TechRadarParseError(`a tech radar has at most ${MAX_SECTORS} quadrants (got ${ast.quadrants.length})`);
  }
  const { rings, idByKey, warnings } = resolveRings(rawItems.map((it) => ({ value: it.ring.text })), ringOverrides);
  ast.rings = rings;
  ast.warnings.push(...warnings);

  const seenNames = new Set<string>();
  const items: Omit<RadarItem, "number">[] = [];
  for (const it of rawItems) {
    if (seenNames.has(it.name)) ast.warnings.push(`duplicate item "${it.name}"`);
    seenNames.add(it.name);
    items.push({
      name: it.name,
      quadrant: quadrantOf.get(it.quadrant.text.toLowerCase())!,
      ring: idByKey.get(ringKey(it.ring.text))!,
      movement: it.movement,
      sourceRange: range(it.nameRange),
      ...(it.link ? { link: it.link } : {}),
      ...(it.description ? { description: it.description } : {}),
    });
  }

  let n = 0;
  for (const quadrant of ast.quadrants) {
    for (const ring of rings) {
      for (const it of items) if (it.quadrant === quadrant.id && it.ring === ring.id) ast.items.push({ ...it, number: ++n });
    }
  }
  return ast;
}

/**
 * `Quadrant: Name [ring: Y, movement: up, link: ..., description: ...]`, the
 * same `prefix: item [attributes]` shape as timeline and ecomap lines.
 */
function parseItem(s: Scanner): RawItem {
  const quadrant = s.field(":[\n");
  if (s.peek() !== ":") {
    s.fail(`expected 'Quadrant: Name [ring: ...]' but found '${quadrant.text}' without a quadrant prefix`, quadrant.pos);
  }
  s.pos++;
  if (!quadrant.text) s.fail("expected a quadrant name before ':'", quadrant.pos);
  const name = s.field("[\n");
  if (!name.text) s.fail("expected an item name after the quadrant", name.pos);
  s.expect("[", `after the item name "${name.text}"`);

  const item: Partial<RawItem> & { name: string; movement: RadarMovement } = { name: name.text, nameRange: name, quadrant, movement: "none" };
  for (const field of commaFields(s, "]", `item "${name.text}"`)) {
    const [key, value] = keyValue(s, field);
    switch (key.toLowerCase()) {
      case "ring":
        item.ring = { text: value, pos: field.pos, end: field.end };
        break;
      case "movement": {
        const movement = MOVEMENTS.find((m) => m === value.toLowerCase());
        if (!movement) s.fail(`movement must be ${MOVEMENTS.join(", ")} (got '${value}'${didYouMean(value, MOVEMENTS)})`, field.pos);
        item.movement = movement;
        break;
      }
      case "link":
        if (!SAFE_LINK.test(value)) s.fail(`link must start with http(s)://, mailto:, /, ./ or # (got '${value}')`, field.pos);
        item.link = value;
        break;
      case "description":
        item.description = value;
        break;
      default:
        s.fail(`unknown item attribute '${key}'${didYouMean(key, ITEM_ATTRIBUTES)} — expected ${ITEM_ATTRIBUTES.join(", ")}`, field.pos);
    }
  }
  if (!item.ring?.text) s.fail(`item "${name.text}" needs a ring: [ring: ...]`, name.pos);
  return item as RawItem;
}

/** `[ name { label: X, color: #hex }, name, ... ]` */
function parseRings(s: Scanner, range: (f: Field) => SourceRange): RingOverride[] {
  s.expect("[", "to open the rings");
  const out: RingOverride[] = [];
  while (!s.eat("]")) {
    if (s.done) s.fail("missing closing ']' for rings");
    const name = s.field("{,]");
    if (!name.text) s.fail("expected a ring name", name.pos);
    const entry: RingOverride = { id: name.text };
    if (s.eat("{")) {
      for (const prop of commaFields(s, "}", `ring "${name.text}"`)) {
        const [key, value, span] = keyValue(s, prop);
        if (key.toLowerCase() === "label") {
          entry.label = value;
          if (span?.text) entry.labelSourceRange = range(span);
        }
        else if (key.toLowerCase() === "color") {
          if (!HEX_COLOR.test(value)) s.fail(`color must be #rgb, #rgba, #rrggbb or #rrggbbaa (got '${value}')`, prop.pos);
          entry.color = value;
        } else s.fail(`unknown ring property '${key}'${didYouMean(key, ["label", "color"])} — expected label or color`, prop.pos);
      }
    }
    out.push(entry);
    s.eat(",");
  }
  return out;
}

/** Comma-separated fields up to the closing bracket; empty fields (a trailing comma) are dropped. */
function commaFields(s: Scanner, close: string, context: string): Field[] {
  const fields: Field[] = [];
  for (;;) {
    fields.push(s.field(`,${close}`));
    if (s.done) s.fail(`missing closing '${close}' for ${context}`);
    const ch = s.text[s.pos++];
    if (ch === close) return fields.filter((f) => f.text !== "");
  }
}

/** `key: value`, split at the first colon so values such as URLs keep theirs. */
function keyValue(s: Scanner, field: Field): [string, string, Field | undefined] {
  const colon = field.text.indexOf(":");
  if (colon < 0) s.fail(`expected 'key: value' but found '${field.text}'`, field.pos);
  return [field.text.slice(0, colon).trim(), unquote(field.text.slice(colon + 1).trim()), valueSpan(s, field)];
}

/**
 * The exact source span of a `key: value` value (quotes included). Only a
 * field that starts with an unquoted key has a source colon we can locate;
 * a field that starts with a quote has none, so it gets no span.
 */
function valueSpan(s: Scanner, field: Field): Field | undefined {
  const raw = s.text.slice(field.pos, field.end);
  if (/^["'“‘«「『]/.test(raw)) return undefined;
  const colon = raw.indexOf(":");
  if (colon < 0) return undefined;
  let start = field.pos + colon + 1;
  while (start < field.end && /\s/.test(s.text[start]!)) start++;
  return { text: s.text.slice(start, field.end), pos: start, end: field.end };
}

function unquote(value: string): string {
  const quoted = matchQuoted(value);
  return quoted && quoted.length === value.length ? quoted.value : value;
}
