import { QUOTE_PAIRS } from "./quotes";
import { findFirstQuotedRange } from "./source-range";
import type { DiagramType } from "./types";

/**
 * DSL preprocessing shared across all diagram parsers.
 *
 * Three cross-cutting input features are normalized here so each
 * per-diagram parser sees a consistent surface:
 *
 *   1. **LLM wrappers** — Markdown fences, leaked `<artifact>` tags, and
 *      model tool-call framing are never diagram syntax. They are removed
 *      before detection so every parser and every public entry point inherits
 *      the same recovery behavior.
 *
 *   2. **Frontmatter** — Mermaid allows a YAML-style block at the top of
 *      the input:
 *
 *          ---
 *          title: My diagram
 *          ---
 *          flowchart TD
 *            ...
 *
 *      We strip the block before the parser runs and return the parsed
 *      keys as a metadata bag. {@link placeFrontmatterTitle} then writes the
 *      title where the diagram's own grammar expects one, unless the diagram
 *      already names itself.
 *
 *   3. **Comments** — different parsers historically supported different
 *      comment markers (`#`, `//`, Mermaid's `%%`). {@link stripLineComment}
 *      strips all three, respecting double-quoted regions so URLs with `//`
 *      and CSS-style values containing `#` don't get truncated.
 *      {@link commentLineRanges} finds lines that are nothing but a `//` or
 *      `#` comment, which every diagram accepts.
 *
 * These helpers are intentionally narrow: they only do what every parser
 * needs. Diagram-specific lexing stays in each parser.
 */

export interface DslRemovalRange {
  start: number;
  end: number;
}

const ANTHROPIC_CONTROL_TAG =
  /<\/?(?:antml:)?(?:function_calls|invoke|parameter)\b[^>]*>/gi;
const DEEPSEEK_CONTROL_TAG = /<[^<>]*｜[^<>]*>/g;
const SCALAR_PARAMETER_LINE =
  /^[ \t]*<(?:antml:)?parameter\b[^>]*>[ \t]*(?:true|false|null|undefined|-?\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')[ \t]*<\/(?:antml:)?parameter>[ \t]*(?:\r?\n|$)/gim;

function blankRange(text: string, start: number, end: number): string {
  return (
    text.slice(0, start) +
    text.slice(start, end).replace(/[^\r\n]/g, " ") +
    text.slice(end)
  );
}

function mergeRemovalRanges(ranges: DslRemovalRange[]): DslRemovalRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: DslRemovalRange[] = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (!previous || range.start > previous.end) {
      merged.push({ ...range });
      continue;
    }
    previous.end = Math.max(previous.end, range.end);
  }
  return merged;
}

function collectMatches(
  text: string,
  pattern: RegExp,
  ranges: DslRemovalRange[]
): string {
  let result = text;
  const quoted = [...text.matchAll(/"(?:[^"\\]|\\.)*"/gs)];
  pattern.lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    if (start === undefined || match[0].length === 0) continue;
    if (quoted.some((quote) => quote.index < start && start < quote.index + quote[0].length)) continue;
    const end = start + match[0].length;
    ranges.push({ start, end });
    result = blankRange(result, start, end);
  }
  return result;
}

/**
 * Locate wrappers that can never be valid Schematex DSL.
 *
 * The returned ranges refer to the original UTF-16 input. The core API blanks
 * them instead of deleting them so diagnostics and editing source ranges still
 * point at the authored text. {@link stripArtifactWrappers} uses the same
 * ranges for callers that want the compact, cleaned string.
 */
export function findArtifactWrapperRanges(text: string): DslRemovalRange[] {
  if (!text) return [];

  const ranges: DslRemovalRange[] = [];
  let working = text;

  // Only line-delimited, outermost fences are candidates. Quoted DSL labels
  // (including physical multiline labels) can contain literal fence lines.
  const quoted = [...working.matchAll(/"(?:[^"\\]|\\.)*"/gs)];
  const fences: Array<{ start: number; end: number; preferred: boolean }> = [];
  let opening: { marker: string; start: number; preferred: boolean } | undefined;
  const diagramLanguage = /^(?:mermaid|schematex|dsl|diagram|flowchart|graph|genogram|ecomap|pedigree|phylo|sociogram|timing|logic|circuit|blockdiagram|ladder|sld|entity(?:-structure)?|fishbone|venn|mindmap|matrix|orgchart|decisiontree|timeline|state|pid|erd|erDiagram|breadboard|bpmn|fbd|sfc|prisma|usecase|pert|sequence|petri|network|umlclass|faulttree|bowtie|eventtree|fmea|rbd|comparison|causalloop|markov|gitgraph|epc|idef0|threatmodel|welding|floorplan|evacuation|stageplot|siteplan|playbook)$/i;
  for (const match of working.matchAll(/^[ \t\uFEFF]*(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm)) {
    if (quoted.some((quote) => quote.index < match.index && match.index < quote.index + quote[0].length)) continue;
    const marker = match[1]!;
    const info = match[2]!.trim();
    if (!opening) {
      opening = {
        marker,
        start: match.index + match[0].length,
        preferred: info === "" || diagramLanguage.test(info.split(/\s+/)[0]!),
      };
    } else if (marker[0] === opening.marker[0] && marker.length >= opening.marker.length && info === "") {
      fences.push({ start: opening.start, end: match.index, preferred: opening.preferred });
      opening = undefined;
    }
  }
  if (opening) fences.push({ start: opening.start, end: working.length, preferred: opening.preferred });
  const preferred = fences.filter((fence) => fence.preferred);
  const selected = (preferred.length > 0 ? preferred : fences)
    .sort((a, b) => (b.end - b.start) - (a.end - a.start))[0];
  if (selected) {
    // Exclude all prose/other blocks, retaining original offsets and newlines.
    ranges.push({ start: 0, end: selected.start }, { start: selected.end, end: working.length });
    working = blankRange(working, 0, selected.start);
    working = blankRange(working, selected.end, working.length);
  }

  // Only treat <artifact> as a wrapper when it is the first significant token.
  // Angle-bracket syntax elsewhere (for example circuit <ep>) stays untouched.
  const artifactOpen = /^\uFEFF?\s*<artifact\b[^>]*>[ \t]*(?:\r?\n)?/i.exec(
    working
  );
  if (artifactOpen) {
    ranges.push({ start: 0, end: artifactOpen[0].length });
    working = blankRange(working, 0, artifactOpen[0].length);

    const artifactClose = /(?:\r?\n)?[ \t]*<\/artifact>[ \t\r\n]*$/i.exec(
      working
    );
    if (artifactClose) {
      ranges.push({
        start: artifactClose.index,
        end: artifactClose.index + artifactClose[0].length,
      });
      working = blankRange(
        working,
        artifactClose.index,
        artifactClose.index + artifactClose[0].length
      );
    }
  }

  // A standalone scalar parameter line contains control metadata, not DSL.
  // Removing only its tags would leave e.g. `false` as a bogus diagram line.
  working = collectMatches(working, SCALAR_PARAMETER_LINE, ranges);
  working = collectMatches(working, ANTHROPIC_CONTROL_TAG, ranges);
  collectMatches(working, DEEPSEEK_CONTROL_TAG, ranges);

  return mergeRemovalRanges(ranges);
}

/**
 * Strip model-authored wrappers from DSL text.
 *
 * Clean input is returned byte-for-byte unchanged. This pure helper mirrors
 * the shared core preprocessing behavior and is useful to downstream callers
 * that need the normalized source itself.
 */
export function stripArtifactWrappers(text: string): string {
  const ranges = findArtifactWrapperRanges(text);
  if (ranges.length === 0) return text;
  let result = text;
  for (const range of [...ranges].reverse()) {
    result = result.slice(0, range.start) + result.slice(range.end);
  }
  return result;
}

export interface DslFrontmatter {
  /** Parsed key/value pairs from the `---` block. Empty if no block found. */
  data: Record<string, string>;
  /** Input with the frontmatter block removed, ready for the diagram parser. */
  body: string;
  /** Original offsets, used to blank the block without shifting diagnostics. */
  range?: DslRemovalRange;
  titleRange?: DslRemovalRange;
}

const FRONTMATTER_DELIM = /^-{3,}\s*$/;

/**
 * Strip a Mermaid-style YAML frontmatter block from the start of `text`.
 *
 * Accepts any whitespace-only or blank lines before the opening `---`. The
 * metadata reader is deliberately tiny: one `key: value` per line. Other
 * YAML content is stripped with the block without being interpreted.
 * An unclosed block is returned unchanged.
 */
export function parseFrontmatter(text: string): DslFrontmatter {
  const lines = text.split(/\r?\n/);
  let i = 0;
  while (i < lines.length && lines[i]!.trim() === "") i++;
  if (i >= lines.length || !FRONTMATTER_DELIM.test(lines[i]!)) {
    return { data: {}, body: text };
  }
  i++;
  const data: Record<string, string> = {};
  let titleRange: DslRemovalRange | undefined;
  while (i < lines.length && !FRONTMATTER_DELIM.test(lines[i]!)) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      i++;
      continue;
    }
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) {
      i++;
      continue;
    }
    const key = trimmed.slice(0, colonIdx).trim();
    let value = trimmed.slice(colonIdx + 1).trim();
    if (key === "title" && value) {
      const lineStart = text.split(/(?<=\n)/).slice(0, i).join("").length;
      const start = lineStart + line.indexOf(value, line.indexOf(":") + 1);
      titleRange = { start, end: start + value.length };
    }
    // Strip matching surrounding quotes (single, double, or smart) without
    // pulling in the full quotes.ts helpers — frontmatter values are dumb.
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")) ||
        (value.startsWith("“") && value.endsWith("”")))
    ) {
      value = value.slice(1, -1);
    }
    data[key] = value;
    i++;
  }
  if (i >= lines.length) {
    // Opened a `---` block but never closed it — leave input untouched.
    return { data: {}, body: text };
  }
  // Slice the original source to preserve CRLF and trailing whitespace.
  const end = text.split(/(?<=\n)/).slice(0, i + 1).join("").length;
  return { data, body: text.slice(end), range: { start: 0, end }, titleRange };
}

/** A line-comment marker. Each begins a "rest of line is a comment" region. */
export type CommentMarker = "%%" | "//" | "#";

/**
 * The historical default marker set. Kept as the default so existing callers
 * (`isBlankOrComment`, `firstContentLine`, and the handful of per-diagram
 * parsers that import `stripLineComment` directly) are unchanged.
 */
export const DEFAULT_COMMENT_MARKERS: readonly CommentMarker[] = ["%%", "//", "#"];

/**
 * `%%` comments are stripped across diagrams. Parser-owned directive lines
 * (declared by DiagramPlugin.isDirective) are retained by the core API before
 * this lexical comment stripper is called.
 */
export const UNIVERSAL_COMMENT_MARKERS: readonly CommentMarker[] = ["%%"];

/**
 * Strip an inline comment from a line.
 *
 * Recognized markers default to {@link DEFAULT_COMMENT_MARKERS} (`%%`, `//`,
 * `#`) but can be narrowed by the caller — the shared preprocess pass passes
 * {@link UNIVERSAL_COMMENT_MARKERS} so it only removes `%%`, leaving `#`/`//`
 * to diagrams where they are content (e.g. `#` headings in mindmap).
 *
 * Markers inside double-quoted and smart-quoted strings are preserved.
 */
export function stripLineComment(
  line: string,
  markers: readonly CommentMarker[] = DEFAULT_COMMENT_MARKERS,
): string {
  let close = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (close) {
      if (close === '"' && ch === "\\") { i++; continue; }
      if (ch === close) close = "";
      continue;
    }
    // Apostrophes in unquoted labels are ordinary text, not string openers.
    if (ch === '"' || ch === "“" || ch === "「" || ch === "『" || ch === "«") {
      close = QUOTE_PAIRS[ch]!;
      continue;
    }
    for (const marker of markers) {
      if (line.startsWith(marker, i)) return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Strip comments from every line of a block, preserving line positions:
 * comment-only lines become blank rather than being removed, so downstream
 * parser diagnostics keep stable line numbers. Used by the shared preprocess
 * pass with {@link UNIVERSAL_COMMENT_MARKERS}.
 */
export function stripComments(
  text: string,
  markers: readonly CommentMarker[] = DEFAULT_COMMENT_MARKERS,
): string {
  return text
    .split("\n")
    .map((line) => stripLineComment(line, markers))
    .join("\n");
}

/**
 * Where a line that starts with `# ` is content instead of a comment: mindmap
 * headings anywhere, UML protected members inside a class body.
 */
const HASH_LINE_CONTENT: Partial<Record<DiagramType, "always" | "inside-braces">> = {
  mindmap: "always",
  umlclass: "inside-braces",
};

/**
 * Lines that hold only a `//` or `#` comment. `#` counts when whitespace or the
 * end of the line follows, so `#ff0000` and `#id` are never touched, and only
 * once the diagram type is known. Trailing comments stay with each grammar.
 * Lines inside a multi-line quoted label are content.
 */
export function commentLineRanges(text: string, type?: DiagramType): DslRemovalRange[] {
  const hashContent = type && HASH_LINE_CONTENT[type];
  const ranges: DslRemovalRange[] = [];
  let quoted = false, depth = 0, start = 0;
  for (const line of text.split("\n")) {
    const hash = type !== undefined && hashContent !== "always" && !(hashContent && depth > 0);
    if (!quoted && (/^\s*\/\//.test(line) || (hash && /^\s*#+(?:\s|$)/.test(line)))) {
      ranges.push({ start, end: start + line.length });
    } else {
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quoted && ch === "\\") i++;
        else if (ch === '"') quoted = !quoted;
        else if (!quoted && ch === "{") depth++;
        else if (!quoted && ch === "}") depth = Math.max(0, depth - 1);
      }
    }
    start += line.length + 1;
  }
  return ranges;
}

/** Grammars that name the diagram on a `title:` line instead of the header. */
const TITLE_LINE_TYPES: ReadonlySet<DiagramType> = new Set<DiagramType>(["breadboard", "erd", "bpmn", "prisma"]);

export interface TitleEdit {
  start: number;
  end: number;
  text: string;
  /** Where the title itself sits inside `text`. */
  title?: DslRemovalRange;
}

/**
 * Edits that write a frontmatter title into `text` in the diagram's own syntax,
 * last one first. Empty when the diagram already has a title. Expects comments
 * to be blanked. The number of lines never changes, so diagnostics keep
 * pointing at the authored line.
 */
export function placeFrontmatterTitle(text: string, title: string, type: DiagramType): TitleEdit[] {
  let offset = 0;
  const lines = text.split("\n").map(raw => {
    const start = offset;
    offset += raw.length + 1;
    return { start, text: raw.trimEnd(), end: start + raw.trimEnd().length };
  });
  const isContent = (line: string) => line.trim() !== "" && !line.trim().startsWith("%%");
  const at = lines.findIndex(line => isContent(line.text));
  const header = lines[at];
  if (!header) return [];
  const token = `"${title.replace(/"/g, '\\"')}"`;
  const insert = (position: number, before: string, value: string, after = ""): TitleEdit => ({
    start: position, end: position, text: before + value + after,
    title: { start: before.length, end: before.length + value.length },
  });

  if (type === "mindmap") {
    // The central topic is the title, so an authored one always wins.
    const topics = lines.filter(line => isContent(line.text) && line.text.trim().toLowerCase() !== "mindmap");
    const blank = lines[at - 1];
    if (!blank || !topics.length || topics.some(line => !/^\s*(?:[-*+]|#{2,})\s/.test(line.text))) return [];
    return [insert(blank.start, "# ", title)];
  }

  if (TITLE_LINE_TYPES.has(type)) {
    if (lines.some(line => /^\s*title\s*:/i.test(line.text))) return [];
    // Reuse a blank line beside the header; the frontmatter always left some.
    const spare = [at - 1, at + 1].find(i => lines[i]?.text === "");
    const edits = [insert(header.end, "\n", `title: ${token}`)];
    edits[0]!.title = { start: 8, end: 8 + token.length };
    if (spare !== undefined && spare + 1 < lines.length) {
      const removal = { start: lines[spare]!.start, end: lines[spare + 1]!.start, text: "" };
      if (spare < at) edits.push(removal); else edits.unshift(removal);
    }
    return edits;
  }

  // An authored title, or statements on the header line that it would corrupt.
  if (findFirstQuotedRange(header.text) || header.text.includes(";")) return [];
  // Ahead of a trailing comment and of the brace that opens the body.
  const position = header.start + header.text.replace(/\s(?:#|\/\/)\s.*$/, "").replace(/\s*\{?\s*$/, "").length;
  return [insert(position, " ", token)];
}

/** Returns true if the trimmed line is blank or a pure comment. */
export function isBlankOrComment(line: string): boolean {
  return stripLineComment(line).trim() === "";
}

/** Return the first non-blank, non-comment line after comment stripping. */
export function firstContentLine(text: string): string | undefined {
  for (const raw of text.split(/\r?\n/)) {
    const line = stripLineComment(raw).trim();
    if (line !== "") return line;
  }
  return undefined;
}

/** Shared input normalization. Blanking preserves original line/column offsets. */
export function normalizeDslInput(source: string): {
  text: string;
  data: Record<string, string>;
  titleRange?: DslRemovalRange;
} {
  let text = source;
  for (const range of findArtifactWrapperRanges(source)) {
    text = blankRange(text, range.start, range.end);
  }
  const frontmatter = parseFrontmatter(text);
  if (frontmatter.range) {
    text = blankRange(text, frontmatter.range.start, frontmatter.range.end);
  }
  return { text, data: frontmatter.data, titleRange: frontmatter.titleRange };
}
