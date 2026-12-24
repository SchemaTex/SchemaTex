import type {
  PidAST,
  PidAnchor,
  PidDirection,
  PidEquipType,
  PidEquipment,
  PidInstrument,
  PidInstrumentCategory,
  PidLine,
  PidLineType,
} from "./types";
import { IDENTIFIER_SOURCE } from "../../core/identifier";
import { createSourceLocator } from "../../core/source-range";

const EQUIPMENT_DECL_RE = new RegExp(
  `^equip\\s+(${IDENTIFIER_SOURCE})\\s*:\\s*(.+)$`,
  "u"
);
const LINE_DECL_RE = new RegExp(
  `^line\\s+(${IDENTIFIER_SOURCE})\\s+from\\s+(\\S+)\\s+to\\s+(\\S+)\\s*(.*)$`,
  "u"
);
const INSTRUMENT_DECL_RE = new RegExp(
  `^inst\\s+(${IDENTIFIER_SOURCE})\\s*:\\s*(.+)$`,
  "u"
);

export class PidParseError extends Error {
  constructor(message: string, public line?: number) {
    super(line !== undefined ? `Line ${line}: ${message}` : message);
    this.name = "PidParseError";
  }
}

const EQUIP_TYPES = new Set<PidEquipType>([
  "tank_atm", "tank_cone_roof",
  "vessel_v", "vessel_h", "sphere",
  "column_tray", "column_packed",
  "hx_shell_tube", "hx_air_cooled", "reboiler", "condenser",
  "pump_general", "pump_centrifugal", "pump_diaphragm", "pump_pd",
  "compressor", "blower",
  "reactor_cstr", "reactor_pfr",
  "filter", "cyclone", "flare", "cooling_tower",
  "boiler", "burner", "generator",
  "valve_gate", "valve_ball", "valve_globe", "valve_butterfly",
  "valve_check", "valve_control", "valve_psv",
]);

const LINE_TYPES = new Set<PidLineType>([
  "process", "process_minor", "pneumatic", "electric",
  "hydraulic", "capillary", "software", "mechanical",
]);

const INST_CATEGORIES = new Set<PidInstrumentCategory>([
  "field_discrete", "field_shared", "field_computer", "field_plc",
  "cr_discrete", "cr_shared", "cr_computer", "cr_plc",
  "local_discrete", "local_shared",
]);

interface RawLine {
  text: string;
  indent: number;
  line: number;
  start: number;
}

/**
 * Index of every character that sits outside a double-quoted string. `\"`
 * inside a string is a literal inch mark (`"3\""`), not a closing quote.
 */
function unquotedIndices(text: string): number[] {
  const out: number[] = [];
  let inQuote = false;
  for (let i = 0; i < text.length; i++) {
    if (inQuote && text[i] === "\\") i++;
    else if (text[i] === '"') inQuote = !inQuote;
    else if (!inQuote) out.push(i);
  }
  return out;
}

function preprocess(src: string): RawLine[] {
  const out: RawLine[] = [];
  const lines = src.split(/\r?\n/);
  let absoluteStart = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw === undefined) continue;
    const lineStart = absoluteStart;
    absoluteStart += raw.length + (i < lines.length - 1 ? (src[lineStart + raw.length] === "\r" ? 2 : 1) : 0);
    const comment = unquotedIndices(raw).find((index) => raw[index] === "#");
    const stripped = comment === undefined ? raw : raw.slice(0, comment);
    const trimmed = stripped.trim();
    if (!trimmed) continue;
    const indent = stripped.length - stripped.replace(/^\s+/, "").length;
    out.push({ text: trimmed, indent, line: i + 1, start: lineStart + stripped.indexOf(trimmed) });
  }
  return out;
}

function unquote(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    // Handle escaped quotes \" → "
    return t.slice(1, -1).replace(/\\"/g, '"');
  }
  return t;
}

function parseAttrList(inside: string): Record<string, string> {
  const out: Record<string, string> = {};
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (const i of unquotedIndices(inside)) {
    if (inside[i] === "[") depth++;
    if (inside[i] === "]") depth--;
    if (depth === 0 && inside[i] === ",") {
      parts.push(inside.slice(start, i));
      start = i + 1;
    }
  }
  if (inside.slice(start).trim()) parts.push(inside.slice(start));
  for (const p of parts) {
    const idx = p.indexOf(":");
    if (idx < 0) continue;
    const key = p.slice(0, idx).trim();
    const val = unquote(p.slice(idx + 1).trim());
    out[key] = val;
  }
  return out;
}

function extractAttrs(text: string): { rest: string; attrs: Record<string, string> } {
  // Find a trailing [...] (respecting quotes & brackets).
  let depth = 0;
  let openIdx = -1;
  for (const i of unquotedIndices(text)) {
    const ch = text[i];
    if (ch === "[") {
      if (depth === 0) openIdx = i;
      depth++;
    } else if (ch === "]") {
      depth--;
      if (depth === 0 && i === text.length - 1) {
        const inside = text.slice(openIdx + 1, i);
        return {
          rest: text.slice(0, openIdx).trim(),
          attrs: parseAttrList(inside),
        };
      }
    }
  }
  return { rest: text, attrs: {} };
}

function parseAnchor(tok: string): PidAnchor {
  const dot = tok.indexOf(".");
  if (dot < 0) return { id: tok };
  return { id: tok.slice(0, dot), port: tok.slice(dot + 1) };
}

/** `controls V-1, V-2` names several targets; so do repeated clauses. */
function clauseTargets(value: string): string[] {
  return value.split(",").map((target) => target.trim()).filter(Boolean);
}

export function parsePid(src: string): PidAST {
  const locator = createSourceLocator(src);
  const lines = preprocess(src);
  if (lines.length === 0) {
    throw new PidParseError("Empty document");
  }

  const header = lines[0]!;
  if (!/^pid\b/i.test(header.text)) {
    throw new PidParseError(`Expected 'pid' header, got '${header.text}'`, header.line);
  }

  let title: string | undefined;
  let titleSourceRange: import("../../core/types").SourceRange | undefined;
  let direction: PidDirection = "LR";

  // header: pid "title" [direction: LR]
  const headerRest = header.text.replace(/^pid\b/i, "").trim();
  const { rest, attrs: headerAttrs } = extractAttrs(headerRest);
  if (headerAttrs.direction === "TB") direction = "TB";
  if (headerAttrs.direction === "LR") direction = "LR";
  if (rest) title = unquote(rest);
  const titleToken = /"[^"]*"/.exec(header.text);
  if (titleToken?.index !== undefined) {
    titleSourceRange = locator.range(
      header.start + titleToken.index,
      header.start + titleToken.index + titleToken[0].length
    );
  }

  const equipment: PidEquipment[] = [];
  const linesAst: PidLine[] = [];
  const instruments: PidInstrument[] = [];

  // Track current statement context (e.g. instrument followed by indented `measures`/`controls`).
  let currentInst: PidInstrument | undefined;

  for (let idx = 1; idx < lines.length; idx++) {
    const ln = lines[idx]!;
    const text = ln.text;

    // ── Indented continuation for an instrument ───────────
    const measuresMatch = text.match(/^measures\s+(.+)$/);
    if (measuresMatch && currentInst) {
      currentInst.measures.push(...clauseTargets(measuresMatch[1]));
      continue;
    }
    const controlsMatch = text.match(/^controls\s+(.+)$/);
    if (controlsMatch && currentInst) {
      currentInst.controls.push(...clauseTargets(controlsMatch[1]));
      continue;
    }
    // Reset the contextual instrument on any non-continuation line.
    currentInst = undefined;

    // ── equip ID : type [attrs] ───────────────────────────
    const equipMatch = text.match(EQUIPMENT_DECL_RE);
    if (equipMatch) {
      const id = equipMatch[1];
      const tail = equipMatch[2];
      const { rest: typeRest, attrs } = extractAttrs(tail);
      const rawEquip = typeRest.trim();
      // Graceful degradation: an unrecognised equipment type is NOT fatal. Keep
      // the equipment with the `unknown` sentinel + the raw token so the
      // renderer draws a flagged placeholder and the lint pass warns. Blanking
      // the whole P&ID on one bad type word violates the "professionals
      // actually use" pillar.
      const known = EQUIP_TYPES.has(rawEquip as PidEquipType);
      equipment.push({
        id,
        equipType: known ? (rawEquip as PidEquipType) : "unknown",
        ...(known ? {} : { rawType: rawEquip }),
        tag: attrs.tag ?? id,
        attrs,
      });
      continue;
    }

    // ── line ID from X.port to Y.port [attrs] ─────────────
    const lineMatch = text.match(LINE_DECL_RE);
    if (lineMatch) {
      const id = lineMatch[1];
      const fromTok = lineMatch[2];
      const toTok = lineMatch[3];
      const tail = lineMatch[4];
      const { attrs } = extractAttrs(tail);
      const rawLt = (attrs.type ?? "process") as PidLineType;
      // A line type is a modifier, not a node — an unrecognised one degrades to
      // the neutral `process` pipe (a line still draws) instead of blanking.
      const lt = LINE_TYPES.has(rawLt) ? rawLt : "process";
      linesAst.push({
        id,
        from: parseAnchor(fromTok),
        to: parseAnchor(toTok),
        lineType: lt,
        tag: attrs.tag,
        size: attrs.size,
        service: attrs.service,
        attrs,
      });
      continue;
    }

    // ── inst TAG : category [attrs] ───────────────────────
    // The tag accepts ISA loop tags with OR without a dash (`FT-101`, `PLC`,
    // `XV101`) — LLMs frequently emit dashless tags, and rejecting them blanked
    // the whole diagram.
    const instMatch = text.match(INSTRUMENT_DECL_RE);
    if (instMatch) {
      const tag = instMatch[1];
      const { rest: catRest, attrs } = extractAttrs(instMatch[2]);
      const rawCat = catRest.trim() as PidInstrumentCategory;
      // An unrecognised category degrades to a plain field-mounted discrete
      // bubble rather than blanking — the instrument still draws.
      const category = INST_CATEGORIES.has(rawCat) ? rawCat : "field_discrete";
      const inst: PidInstrument = {
        tag,
        category,
        measures: [],
        controls: [],
        attrs,
      };
      instruments.push(inst);
      currentInst = inst;
      continue;
    }

    throw new PidParseError(`Unparseable line: ${text}`, ln.line);
  }

  return {
    type: "pid",
    title,
    titleSourceRange,
    direction,
    equipment,
    lines: linesAst,
    instruments,
  };
}
