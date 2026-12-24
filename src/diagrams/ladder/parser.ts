import type {
  LadderAST,
  LadderElement,
  LadderContact,
  LadderCoil,
  LadderFunctionBlock,
  LadderContactType,
  LadderCoilType,
  LadderFBType,
} from "../../core/types";
import { matchQuotedTitle } from "../../core/quotes";
import { didYouMean } from "../../core/dsl-suggest";
import { stripLineComment } from "../../core/dsl-preprocess";
import { isCompare, isMath, powerPins, type LadderSeries, type LadderTree, type LadderTreeRung } from "./model";

export class LadderParseError extends Error {
  constructor(
    message: string,
    public line?: number,
    public column?: number,
    public source?: string
  ) {
    super(line !== undefined ? `Line ${line}: ${message}` : message);
    this.name = "LadderParseError";
  }
}

const CONTACT_TYPES = new Set<LadderContactType>(["XIC", "XIO", "ONS", "OSF"]);
// IEC 61131-3 §6.7 coil types + Rockwell/Allen-Bradley extensions.
//   OTE/OTL/OTU/OTN — output energize / latch / unlatch / not (IEC + AB)
//   RES             — counter / timer reset (AB convention; IEC writes `R` on
//                     a reset rung). Visually a coil with `R` inscribed.
const COIL_TYPES = new Set<LadderCoilType>(["OTE", "OTL", "OTU", "OTN", "RES"]);
const FB_TYPES = new Set<LadderFBType>([
  "TON", "TOFF", "TP",
  "CTU", "CTD", "CTUD",
  "ADD", "SUB", "MUL", "DIV",
  "MOV",
  "EQU", "NEQ", "GRT", "LES", "GEQ", "LEQ",
]);

const ALL_ELEMENT_TYPES: string[] = [
  ...CONTACT_TYPES,
  ...COIL_TYPES,
  ...FB_TYPES,
];

/** Split comma-separated args respecting quoted strings. */
function splitArgs(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuote = false;
  for (const ch of s) {
    if (ch === '"') inQuote = !inQuote;
    if (ch === "," && !inQuote) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function stripQuotes(v: string): string {
  const t = v.trim();
  if (t.startsWith('"') && t.endsWith('"')) return t.slice(1, -1);
  return t;
}

/**
 * Split an element line into op + inner-arg-string, walking paren depth and
 * respecting double-quoted regions. Replaces the old `^OP\s*\(([^)]*)\)\s*$`
 * regex which broke on quoted names that themselves contained parens — e.g.
 * `XIC(SENSOR, name="الحساس (صغير)")` would terminate at the inner `)`.
 */
function splitOpAndArgs(line: string): { op: string; inside: string } | null {
  const opMatch = line.match(/^([A-Z][A-Z0-9_]*)\s*\(/);
  if (!opMatch) return null;
  const op = opMatch[1]!;
  const start = opMatch[0]!.length;
  let depth = 1;
  let inQuote = false;
  let end = -1;
  for (let i = start; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"' && line[i - 1] !== "\\") {
      inQuote = !inQuote;
      continue;
    }
    if (inQuote) continue;
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) return null;
  // Trailing chars after the closing `)` are only allowed if blank.
  if (line.slice(end + 1).trim() !== "") return null;
  return { op, inside: line.slice(start, end) };
}

/** `100`, `2.5s`, `T#5s`: a literal, as opposed to a tag reference. */
const LITERAL = /^(?:[A-Z\d]+#)?-?\d/i;

/**
 * Block arguments written without a key, as in `TON(T1, Run, T#5s)`. A quoted
 * one is the I/O address, like on contacts and coils. The rest become operands:
 * on the pin the standard assigns when that is unambiguous, otherwise numbered.
 */
function positionalParams(fbType: LadderFBType, args: string[]): Record<string, string> {
  const params: Record<string, string> = {};
  const bare: string[] = [];
  for (const arg of args) {
    if (arg.startsWith('"')) params.address = stripQuotes(arg);
    else if (arg) bare.push(arg);
  }
  bare.forEach((value, i) => {
    let key: string;
    if (isCompare(fbType)) key = bare.length === 1 ? "IN2" : `IN${i + 1}`;
    else if (isMath(fbType)) key = `arg ${i + 2}`;
    else if (LITERAL.test(value)) key = fbType.startsWith("CT") ? "PV" : "PT";
    else key = powerPins(fbType).in;
    params[key in params ? `arg ${i + 2}` : key] = value;
  });
  return params;
}

/** Parse one element line, e.g. XIC(START), TON(T1, PT=5000), OTE(MOTOR). */
function parseElement(line: string, lineNo: number): LadderElement {
  const m = splitOpAndArgs(line);
  if (!m) {
    throw new LadderParseError(`invalid element syntax: ${line}`, lineNo, undefined, line);
  }
  const op = m.op;
  const args = splitArgs(m.inside);
  if (args.length === 0 || !args[0]) {
    throw new LadderParseError(`element missing tag: ${line}`, lineNo, undefined, line);
  }
  const tag = args[0];

  if (CONTACT_TYPES.has(op as LadderContactType)) {
    const contact: LadderContact = {
      elementType: "contact",
      contactType: op as LadderContactType,
      tag,
    };
    // optional address as second positional or address=...
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      const kv = a.match(/^(\w+)\s*=\s*(.+)$/);
      if (kv) {
        const key = kv[1].toLowerCase();
        if (key === "address") contact.address = stripQuotes(kv[2]);
        else if (key === "name") contact.name = stripQuotes(kv[2]);
      } else {
        contact.address = stripQuotes(a);
      }
    }
    return contact;
  }

  if (COIL_TYPES.has(op as LadderCoilType)) {
    const coil: LadderCoil = {
      elementType: "coil",
      coilType: op as LadderCoilType,
      tag,
    };
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      const kv = a.match(/^(\w+)\s*=\s*(.+)$/);
      if (kv) {
        const key = kv[1].toLowerCase();
        if (key === "address") coil.address = stripQuotes(kv[2]);
        else if (key === "name") coil.name = stripQuotes(kv[2]);
      } else {
        coil.address = stripQuotes(a);
      }
    }
    return coil;
  }

  if (FB_TYPES.has(op as LadderFBType)) {
    const isKeyed = (a: string): boolean => /^\w+\s*=/.test(a);
    const params: Record<string, string | number> = positionalParams(
      op as LadderFBType,
      args.slice(1).filter((a) => !isKeyed(a)),
    );
    for (const a of args.slice(1)) {
      const kv = a.match(/^(\w+)\s*=\s*(.+)$/);
      if (kv) {
        const v = stripQuotes(kv[2]);
        const n = Number(v);
        params[kv[1]] = Number.isFinite(n) && v !== "" && /^-?\d+(\.\d+)?$/.test(v) ? n : v;
      }
    }
    const fb: LadderFunctionBlock = {
      elementType: "function_block",
      fbType: op as LadderFBType,
      tag,
      params,
    };
    return fb;
  }

  throw new LadderParseError(
    `unknown element type "${op}"${didYouMean(op, ALL_ELEMENT_TYPES)}`,
    lineNo,
    undefined,
    line
  );
}

/** An open `parallel:` block. Its branches close by indentation. */
interface OpenParallel {
  indent: number;
  branches: LadderSeries[];
  branchIndent?: number;
  /** Branch contents are written at the same indent as `branch:` itself. */
  flush?: boolean;
}

/** Strip a trailing comment, leaving `#` in quoted text and in `T#5s` literals. */
function stripComment(raw: string): string {
  const masked = raw.replace(/(\b(?:L?TIME|L?T|S5T|C))#(?=-?\d)/gi, "$1\uE000");
  return stripLineComment(masked).replace(/\uE000/g, "#");
}

export function parseLadderDSL(text: string): LadderAST {
  const rawLines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  let title: string | undefined;
  const rungs: LadderTreeRung[] = [];
  let currentRung: LadderTreeRung | null = null;
  const open: OpenParallel[] = [];

  /** Close the blocks a line at `indent` has left; return where it belongs. */
  function seriesAt(rung: LadderTreeRung, indent: number): LadderSeries {
    while (open.length > 0 && indent <= open.at(-1)!.indent) open.pop();
    const block = open.at(-1);
    if (!block) return rung;
    const branch = block.branches.at(-1);
    if (branch && block.branchIndent !== undefined) {
      if (indent === block.branchIndent && branch.elements.length === 0) block.flush = true;
      if (indent > block.branchIndent || block.flush) return branch;
    }
    // Directly under `parallel:`, without `branch:` — an alternative of its own.
    const implicit: LadderSeries = { elements: [] };
    block.branches.push(implicit);
    return implicit;
  }

  function closeRung(): void {
    if (!currentRung) return;
    if (currentRung.elements.length === 0) {
      throw new LadderParseError(`Rung ${currentRung.number}: empty rung`);
    }
    rungs.push(currentRung);
    open.length = 0;
  }

  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = i + 1;
    const stripped = stripComment(rawLines[i]!);
    if (!stripped.trim()) continue;

    // indentation = count of leading spaces/tabs (tab = 2)
    let indent = 0;
    for (const ch of stripped) {
      if (ch === " ") indent++;
      else if (ch === "\t") indent += 2;
      else break;
    }
    const line = stripped.trim();

    // Header: ladder "title"
    if (/^ladder\b/i.test(line)) {
      const t = matchQuotedTitle(line);
      if (t !== undefined) title = t;
      continue;
    }

    // Rung: `rung N "comment":` — the trailing colon is optional, since LLMs
    // routinely emit `rung 1` without it (Mermaid never uses a colon here, so
    // it's not in the training data). The optional quoted comment is unchanged.
    const rungMatch = line.match(/^rung\s+(\d+)(?:\s+"([^"]*)")?\s*:?\s*$/i);
    if (rungMatch) {
      closeRung();
      currentRung = { number: Number(rungMatch[1]), comment: rungMatch[2], elements: [] };
      continue;
    }

    if (!currentRung) {
      throw new LadderParseError(`element outside of rung: ${line}`, lineNo, undefined, line);
    }

    if (/^parallel\s*:\s*$/i.test(line)) {
      const branches: LadderSeries[] = [];
      seriesAt(currentRung, indent).elements.push({ parallel: branches });
      open.push({ indent, branches });
      continue;
    }

    if (/^branch\s*:\s*$/i.test(line)) {
      // Leave nested blocks this `branch:` is outside of; the outermost block
      // accepts it at any indent.
      while (open.length > 1) {
        const block = open.at(-1)!;
        if (indent > block.indent) break;
        if (indent === block.indent && (block.branchIndent ?? indent) === indent) break;
        open.pop();
      }
      const block = open.at(-1);
      if (!block) {
        throw new LadderParseError(`branch: without parallel:`, lineNo, undefined, line);
      }
      block.branches.push({ elements: [] });
      block.branchIndent = indent;
      block.flush = false;
      continue;
    }

    const element = parseElement(line, lineNo);
    seriesAt(currentRung, indent).elements.push(element);
  }

  closeRung();
  if (rungs.length === 0) {
    throw new LadderParseError("Ladder diagram has no rungs");
  }

  const tree: LadderTree = { title, rungs };
  // Core `LadderBranch` holds elements only; nested groups are the one place
  // the tree is wider, and the ladder layout reads it as a `LadderTree`.
  return { type: "ladder", ...tree } as LadderAST;
}
