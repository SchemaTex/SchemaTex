/**
 * Netlist DSL parser — SPICE-subset text → CircuitAST.
 *
 * Grammar (line-oriented, after stripping `circuit "name" netlist` header):
 *
 *   R1 vin vout 10k              ← 2-terminal passive
 *   C1 out 0 100n                ← `0` / `gnd` / `GND` → ground net
 *   V1 vin 0 5V                  ← voltage source
 *   D1 vout 0 value="1N4007"     ← diode
 *   Q1 c b e npn                 ← 3-terminal, explicit model
 *   M1 d g s nmos
 *   # comment
 *
 *  Pin ordering by prefix (SPICE conventions):
 *    R/C/L/F(fuse)  → [p1, p2]
 *    D              → [anode, cathode]
 *    V/I            → [plus, minus]
 *    Q              → [c, b, e]
 *    M/J            → [d, g, s]
 *    S (switch)     → [p1, p2]
 *    U (IC)         → custom via pins="vcc,gnd,out,..." attr
 *
 *  After the pin list, trailing tokens can be:
 *    - a bare value (e.g. "10k")  → value
 *    - a bare model name (e.g. "npn", "1N4007") → componentType override or value
 *    - key=value pairs (value=, label=, type=, ...)
 */
import type {
  CircuitAST,
  CircuitGroup,
  CircuitBus,
  CircuitPinRole,
  CircuitComponent,
  CircuitComponentType,
  CircuitNet,
  SchematexDiagnostic,
} from "../../core/types";
import {
  effectiveSymbolDef,
  getGenericIcPinSides,
  getNetlistPinOrder,
  getSymbol,
  getTerminalBlockPinLabels,
  normalizePinName,
} from "./symbols";
import { CIRCUIT_TYPE_ALIASES } from "./aliases";

export class NetlistParseError extends Error {
  constructor(message: string, public readonly line?: number) {
    super(message);
    this.name = "NetlistParseError";
  }
}

/**
 * Map from SPICE prefix → default type + pin order.
 * Pin names MUST match the anchor names in the corresponding symbol definition
 * (symbols.ts). Passive 2-terminals use `start` / `end`; sources use
 * `plus` / `minus`; BJTs use `c/b/e`; FETs use `d/g/s`.
 */
const PREFIX_MAP: Record<string, { type: CircuitComponentType; pins: string[] }> = {
  R: { type: "resistor", pins: ["start", "end"] },
  C: { type: "capacitor", pins: ["start", "end"] },
  L: { type: "inductor", pins: ["start", "end"] },
  D: { type: "diode", pins: ["start", "end"] }, // anode → start, cathode → end
  V: { type: "voltage_source", pins: ["plus", "minus"] },
  I: { type: "current_source", pins: ["plus", "minus"] },
  Q: { type: "npn", pins: ["c", "b", "e"] },
  M: { type: "nmos", pins: ["d", "g", "s"] },
  J: { type: "jfet_n", pins: ["d", "g", "s"] },
  S: { type: "switch_spst", pins: ["start", "end"] },
  F: { type: "fuse", pins: ["start", "end"] },
  B: { type: "battery", pins: ["plus", "minus"] },
  K: { type: "relay_coil", pins: ["start", "end"] },
  U: { type: "generic_ic", pins: [] }, // pins declared via pins="..." attr
  X: { type: "generic_ic", pins: [] },
  W: { type: "wire", pins: ["start", "end"] }, // explicit wire (non-SPICE convention, common in EE textbooks)
  T: { type: "terminal_block", pins: [] }, // pins via pins="..."
};

const NETLIST_SPECIAL_TYPES = new Set<CircuitComponentType>([
  "wire",
  "dot",
  "label",
]);

/** Ground refs: SPICE "0", canonical aliases (GND/AGND/DGND/EARTH/PE/VSS/COM), and suffixed variants (GND_REF, AGND_DIG, EARTH1). */
const GROUND_REF = /^(0|gnd|ground|earth|pe|agnd|dgnd|gnda|gndd|vss|com)(_\w+|\d+)?$/i;

function isGroundRef(s: string): boolean {
  return GROUND_REF.test(s);
}

function tokenize(line: string): string[] {
  // Split on whitespace, respecting key="quoted values with spaces"
  const tokens: string[] = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    if (ch === '"') {
      const end = line.indexOf('"', i + 1);
      tokens.push(line.slice(i, end < 0 ? line.length : end + 1));
      i = end < 0 ? line.length : end + 1;
      continue;
    }
    let j = i;
    while (j < line.length && line[j] !== " " && line[j] !== "\t") {
      if (line[j] === "=" && line[j + 1] === '"') {
        const end = line.indexOf('"', j + 2);
        j = end < 0 ? line.length : end + 1;
        break;
      }
      j++;
    }
    tokens.push(line.slice(i, j));
    i = j;
  }
  return tokens;
}

function isKeyEqVal(tok: string): boolean {
  const eq = tok.indexOf("=");
  return eq > 0 && /^[a-zA-Z_][\w]*$/.test(tok.slice(0, eq));
}

function parseKV(tok: string): [string, string] {
  const eq = tok.indexOf("=");
  const key = tok.slice(0, eq).trim();
  let val = tok.slice(eq + 1).trim();
  if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
  return [key, val];
}

const PIN_ROLE_SIDE: Record<CircuitPinRole, "left" | "right" | "top" | "bottom"> = {
  input: "left",
  output: "right",
  bidirectional: "right",
  power: "top",
  return: "bottom",
};

function parsePinSpec(
  rawPins: string,
  line?: number
): {
  labels: string[];
  roles?: Record<string, CircuitPinRole>;
  sides: { left: string[]; right: string[]; top: string[]; bottom: string[] };
} {
  let orderedLabels = rawPins
    .split(",")
    .map((label) => label.trim())
    .filter(Boolean);
  const sides: { left: string[]; right: string[]; top: string[]; bottom: string[] } = {
    left: [],
    right: [],
    top: [],
    bottom: [],
  };
  let roles: Record<string, CircuitPinRole> | undefined;
  if (orderedLabels.some((label) => label.includes(":"))) {
    roles = {};
    orderedLabels = orderedLabels.map((entry, index) => {
      const [label, role, extra] = entry.split(":").map((value) => value.trim());
      if (!label || !role || extra !== undefined || !Object.hasOwn(PIN_ROLE_SIDE, role)) {
        throw new NetlistParseError(
          `Pin "${entry}" needs a role: input, output, bidirectional, power, or return`,
          line
        );
      }
      const pinRole = role as CircuitPinRole;
      roles![normalizePinName(label, `pin_${index + 1}`)] = pinRole;
      sides[PIN_ROLE_SIDE[pinRole]].push(label);
      return label;
    });
  } else {
    const leftCount = Math.ceil(orderedLabels.length / 2);
    sides.left = orderedLabels.slice(0, leftCount);
    sides.right = orderedLabels.slice(leftCount).reverse();
  }
  return { labels: orderedLabels, roles, sides };
}

function looksLikeBareValue(token: string): boolean {
  // Numeric values with optional SI/engineering units (10k, 4k7, 100n, 12V, 24Vdc, 10mVac, 3A, 625W)
  if (/^[+-]?(\d+(\.\d+)?|\.\d+)([pnuµmkMG]?[A-Za-zΩω%]*)?$/i.test(token)) return true;
  if (/^\d+[rRkKmMuUnNpP]\d+$/.test(token)) return true;
  // Standard semiconductor / component part numbers (1N4007, 2N3904, LM7805, IRLZ44N, BC547, NE555)
  if (/^([12][Nn]\d{3,}|[A-Z]{1,4}\d{2,}[A-Z0-9-]*)$/.test(token)) return true;
  return false;
}

/**
 * Parse a netlist body (lines after `circuit "name" netlist` header).
 * Returns components + nets + pinMap.
 */
export function parseNetlist(
  body: string,
  title?: string,
  lineOffset = 0
): CircuitAST {
  const components: CircuitComponent[] = [];
  const netByName = new Map<string, CircuitNet>();
  const pinMap: Record<string, Record<string, string>> = {};
  let autoGnd = 0;
  const componentLines = new Map<string, number>();
  const underspecified: { id: string; type: string; expected: number; got: number }[] = [];
  const overspecified: {
    id: string;
    type: string;
    expected: number;
    got: number;
    extraNets: string[];
  }[] = [];
  const bareTailCandidates: Array<{
    comp: CircuitComponent;
    expected: number;
    got: number;
    tail: string[];
  }> = [];
  const warnings: SchematexDiagnostic[] = [];
  const groups: CircuitGroup[] = [];
  const flow: Array<[string, string]> = [];
  const buses: CircuitBus[] = [];
  const structureLines = new Map<object, number>();

  const ensureNet = (name: string): CircuitNet => {
    let n = netByName.get(name);
    if (!n) {
      n = { id: name, anchors: [] };
      netByName.set(name, n);
    }
    return n;
  };

  const lines = body.split("\n").map((l) => l.replace(/\r$/, ""));

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const raw = lines[lineIdx];
    // SPICE full-line comment: a line whose first non-blank char is `*`. The
    // grammar advertises "SPICE-style netlist", and `*` is SPICE's canonical
    // full-line comment marker; it can never begin a valid component id, so
    // skipping these lines is unambiguous. (`#` and `;` inline comments are
    // stripped just below; `%%` is handled in the shared preprocess pass.)
    if (/^\s*\*/.test(raw)) continue;
    // Strip inline comments. `#` is the schematex extension; `;` is SPICE's
    // in-line comment marker (netlist mode has no `;` statement syntax, so it is
    // unambiguous here) — models with a strong SPICE prior write `; note` lines,
    // which used to hard-fail as `Invalid component id: ";"`.
    const stripped = raw.replace(/[#;].*$/, "").trim();
    if (!stripped) continue;

    const group = /^group\s+(\w+)(?:\s+"([^"]*)")?\s*:\s*(.+)$/i.exec(stripped);
    const bus = /^bus\s+([^:]+):\s*(.+)$/i.exec(stripped);
    const path = /^flow\s+(.+)$/i.exec(stripped);
    if (group) {
      const entry = { id: group[1], label: group[2], components: group[3].split(/[\s,]+/).filter(Boolean) };
      groups.push(entry); structureLines.set(entry, lineIdx + 1 + lineOffset); continue;
    }
    if (bus) {
      const entry = { nets: bus[1].split(",").map(n => n.trim()), components: bus[2].split(/\s*->\s*/) };
      buses.push(entry); structureLines.set(entry, lineIdx + 1 + lineOffset); continue;
    }
    if (path) {
      const sequence = path[1].split(/\s*->\s*/);
      if (sequence.length < 2) throw new NetlistParseError("flow needs at least two groups", lineIdx + 1 + lineOffset);
      for (let i = 1; i < sequence.length; i++) {
        const edge: [string, string] = [sequence[i - 1], sequence[i]];
        flow.push(edge); structureLines.set(edge, lineIdx + 1 + lineOffset);
      }
      continue;
    }
    if (/^(group|flow|bus)\b/i.test(stripped)) {
      throw new NetlistParseError("Expected group id: components, flow a -> b, or bus nets: components in order", lineIdx + 1 + lineOffset);
    }

    const tokens = tokenize(stripped);
    if (tokens.length < 2) {
      throw new NetlistParseError(
        `Netlist line must have at least ID + one net: "${stripped}"`,
        lineIdx + 1
      );
    }

    const id = tokens[0];
    componentLines.set(id, lineIdx + 1 + lineOffset);
    if (!/^[a-zA-Z_][\w]*$/.test(id)) {
      throw new NetlistParseError(`Invalid component id: "${id}"`, lineIdx + 1);
    }

    // Separate net refs from trailing attrs. Net refs are the positional
    // (non key=value) tokens immediately after the id.
    let cursor = 1;
    const netRefs: string[] = [];
    while (cursor < tokens.length && !isKeyEqVal(tokens[cursor])) {
      netRefs.push(tokens[cursor]);
      cursor++;
    }

    // Collect key=value pairs
    const kv: Record<string, string> = {};
    for (; cursor < tokens.length; cursor++) {
      if (!isKeyEqVal(tokens[cursor])) {
        throw new NetlistParseError(
          `Expected key=value after nets, got "${tokens[cursor]}"`,
          lineIdx + 1
        );
      }
      const [k, v] = parseKV(tokens[cursor]);
      kv[k] = v;
    }

    // Determine component type + pin order
    const prefix = id[0].toUpperCase();
    const defaults = PREFIX_MAP[prefix];
    let cType: CircuitComponentType;
    let pinOrder: string[];
    let hasExplicitPins = false;

    if (kv.type) {
      const t = kv.type.toLowerCase();
      const normalized = (CIRCUIT_TYPE_ALIASES[t] ?? t) as CircuitComponentType;
      if (!NETLIST_SPECIAL_TYPES.has(normalized) && !getSymbol(normalized)) {
        warnings.push({
          severity: "warning",
          code: "circuit/unknown-component-type",
          message: `unknown component type "${kv.type}"; rendered as a generic labeled box`,
          token: kv.type,
          line: lineIdx + 1 + lineOffset,
          fatal: false,
        });
        cType = "generic_ic";
        kv.ic_label = kv.label ?? kv.type;
      } else {
        cType = normalized;
      }
      pinOrder = getNetlistPinOrder(cType) ?? defaults?.pins ?? ["start", "end"];
    } else if (defaults) {
      cType = defaults.type;
      pinOrder = defaults.pins;
    } else if (isGroundRef(id)) {
      cType = "ground";
      pinOrder = ["start"];
    } else {
      throw new NetlistParseError(
        `Cannot infer type from id "${id}". ` +
          `Either rename to a SPICE-prefix id (R*, C*, L*, D*, V*, I*, Q*, M*, J*, S*, F*, B*, K*, U*, X*, W*, T*) ` +
          `or pass an explicit \`type=<name>\` attribute (e.g. \`${id} ... type=resistor\`). ` +
          `Schematex circuit covers electrical schematics only — hydraulic/pneumatic prefixes (EV*, BOMBA*, TANK*, etc.) are not supported.`,
        lineIdx + 1
      );
    }

    // If the author explicitly declared pins="..." on a fixed-pin symbol that
    // does not natively support dynamic pins (other than 5-pin transformer),
    // preserve every declared pin via a generic IC box instead of silently
    // dropping pins.
    const supportsDynamicPins =
      cType === "generic_ic" ||
      cType === "terminal_block" ||
      cType === "plc" ||
      cType === "motor" ||
      (cType === "transformer" && kv.pins === "5");
    if (!supportsDynamicPins && (kv.pins !== undefined || kv.pins_left !== undefined || kv.pins_right !== undefined)) {
      kv.ic_label = kv.ic_label ?? kv.model ?? kv.type ?? cType;
      cType = "generic_ic";
    }

    // Dynamic-pin devices (generic_ic, and plc/motor when explicit pins= is
    // authored) resolve their pin sides and anchors from the exact same spec.
    let pinRoles: Record<string, CircuitPinRole> | undefined;
    if (
      cType === "generic_ic" ||
      ((cType === "plc" || cType === "motor") &&
        (kv.pins !== undefined || kv.pins_left !== undefined || kv.pins_right !== undefined))
    ) {
      if (kv.pins_top !== undefined || kv.pins_bottom !== undefined) {
        throw new NetlistParseError(
          'Declare pin roles with pins="name:role,..."; the engine chooses pin sides',
          lineIdx + 1 + lineOffset
        );
      }
      if (cType === "generic_ic") {
        // Exterior captions do not determine the empty interior of a device box.
        // An explicit body marking still contributes to the symbol footprint.
        kv.ic_label = kv.ic_label ?? "";
      }
      let orderedLabels: string[];
      if (kv.pins !== undefined) {
        const parsed = parsePinSpec(kv.pins, lineIdx + 1 + lineOffset);
        orderedLabels = parsed.labels;
        pinRoles = parsed.roles;
        hasExplicitPins = true;
        kv.pins = orderedLabels.join(",");
        for (const [side, labels] of Object.entries(parsed.sides)) {
          kv[`pins_${side}`] = labels.join(",");
        }
      } else if (kv.pins_left !== undefined || kv.pins_right !== undefined) {
        const sides = getGenericIcPinSides(kv);
        kv.pins_left = sides.left.join(",");
        kv.pins_right = sides.right.join(",");
        orderedLabels = [...sides.left, ...[...sides.right].reverse()];
        if (cType !== "generic_ic") kv.pins = orderedLabels.join(",");
        hasExplicitPins = true;
      } else {
        orderedLabels = Array.from({ length: netRefs.length }, (_, index) => `${index + 1}`);
        const leftCount = Math.ceil(orderedLabels.length / 2);
        kv.pins_left = orderedLabels.slice(0, leftCount).join(",");
        kv.pins_right = orderedLabels.slice(leftCount).reverse().join(",");
      }
      pinOrder = orderedLabels.map((label, index) =>
        normalizePinName(label, `pin_${index + 1}`)
      );
    }

    // Terminal blocks are also per-instance symbols. Resolve their pin order
    // before tail/value handling so T-prefix, type=terminal_block, pins=, and
    // terminals= all bind against the same labels used by the rendered legs.
    // Strip optional `:role` suffixes so painted legends show clean pin names
    // and power/return roles inform supply classification.
    if (cType === "terminal_block") {
      const rawTerminalPins = kv.pins ?? kv.terminals;
      if (rawTerminalPins !== undefined) {
        hasExplicitPins = true;
        if (rawTerminalPins.includes(":")) {
          const parsed = parsePinSpec(rawTerminalPins, lineIdx + 1 + lineOffset);
          pinRoles = parsed.roles;
          if (kv.pins !== undefined) kv.pins = parsed.labels.join(",");
          else kv.terminals = parsed.labels.join(",");
        }
      }
      pinOrder = getTerminalBlockPinLabels(kv).map((label, index) =>
        normalizePinName(label, `t${index + 1}`)
      );
    }

    // An explicit value leaves five transformer positions unambiguously nets;
    // keep the winding order and the painted centre tap in agreement.
    if (cType === "transformer" && netRefs.length === 5 && kv.value !== undefined) {
      kv.pins = "5";
      pinOrder = effectiveSymbolDef(cType, kv).netlistPins!;
    }

    // Net refs consumption depends on type: last net ref may actually be the
    // "value" / "model" if it doesn't look like a net name.
    // Heuristic: if we have more refs than expected pins+0, last one is value.
    // Model override: Q/D/M can have a model name at the end (e.g. "Q1 c b e npn")
    const expectedPins = pinOrder.length;
    let valueFromTail: string | undefined;
    let recordedTail: { expected: number; got: number; tail: string[] } | undefined;

    if (hasExplicitPins && netRefs.length > expectedPins) {
      const got = netRefs.length;
      const extraNets = netRefs.slice(expectedPins);
      netRefs.length = expectedPins;
      if (
        cType !== "generic_ic" &&
        kv.value === undefined &&
        extraNets.length === 1 &&
        looksLikeBareValue(extraNets[0]!) &&
        !isGroundRef(extraNets[0]!)
      ) {
        valueFromTail = extraNets[0];
        recordedTail = { expected: expectedPins, got, tail: extraNets };
      } else {
        overspecified.push({
          id,
          type: cType,
          expected: expectedPins,
          got,
          extraNets,
        });
      }
    } else if (netRefs.length > expectedPins && expectedPins > 0) {
      const got = netRefs.length;
      // tail contains model/value
      const tail = netRefs.slice(expectedPins);
      netRefs.length = expectedPins;
      // Try to interpret first tail token as type override (model name)
      const first = tail[0].toLowerCase();
      if (CIRCUIT_TYPE_ALIASES[first]) {
        cType = CIRCUIT_TYPE_ALIASES[first];
        pinOrder = getNetlistPinOrder(cType) ?? pinOrder;
      } else if (
        first === "npn" || first === "pnp" ||
        first === "nmos" || first === "pmos" ||
        first === "jfet_n" || first === "jfet_p" ||
        first === "zener" || first === "schottky" || first === "led" ||
        first === "photodiode"
      ) {
        cType = first as CircuitComponentType;
        pinOrder = getNetlistPinOrder(cType) ?? pinOrder;
      } else if (kv.value !== undefined) {
        // Author already provided explicit value=... — extra positional tokens
        // are unbound nets, never a second value.
        overspecified.push({
          id,
          type: cType,
          expected: expectedPins,
          got,
          extraNets: tail,
        });
      } else {
        // Treat as value for now, and cross-check after all lines are parsed so
        // an extra net shared with another component is never silently swallowed.
        valueFromTail = tail.join(" ");
        recordedTail = { expected: expectedPins, got, tail };
      }
      // If there are more trailing tokens after the model, those are value
      if (tail.length > 1 && !valueFromTail && kv.value === undefined) {
        valueFromTail = tail.slice(1).join(" ");
        recordedTail = { expected: expectedPins, got, tail: tail.slice(1) };
      }
    }

    // Ground auto-connection: if this is a ground symbol, one net slot is
    // implicit. The parser supports `GND1 gnd_net` as a 1-pin component.
    if (cType === "ground" || cType === "gnd_signal" || cType === "gnd_chassis" || cType === "gnd_digital") {
      pinOrder = ["start"];
    }

    if (netRefs.length < pinOrder.length) {
      // Degrade rather than blanking the whole schematic: bind the missing pins
      // to per-component floating "no-connect" nets so the symbol still renders
      // with its declared connections, and flag it for the lint pass. A common
      // LLM mistake is to under-specify a multi-terminal part (e.g. a 4-pin
      // transformer given only 2 nets).
      const got = netRefs.length;
      for (let k = got; k < pinOrder.length; k++) {
        netRefs.push(`${id}_nc${k + 1}`);
      }
      underspecified.push({ id, type: cType, expected: pinOrder.length, got });
    }

    if (new Set(pinOrder).size !== pinOrder.length) {
      throw new NetlistParseError(`Component "${id}" has duplicate pin names after normalization: ${pinOrder.join(", ")}`, lineIdx + 1 + lineOffset);
    }

    // Build pinMap entry, binding each pin to a net. Ground net aliases are
    // normalized to a shared canonical name.
    const pins: Record<string, string> = {};
    for (let p = 0; p < pinOrder.length; p++) {
      let net = netRefs[p];
      if (isGroundRef(net)) net = "GND";
      pins[pinOrder[p]] = net;
      ensureNet(net).anchors.push(`${id}.${pinOrder[p]}`);
    }

    // Auto-synthesize a ground component whenever GND net is referenced so the
    // symbol shows up. We emit one per GND reference pin later, or a single
    // floor — keep it simple: one ground symbol attached to the GND net.
    // (Done below, after the main component scan.)

    pinMap[id] = pins;

    // Optional L2 orientation hint: `dir=`/`orient=` (right|left|up|down).
    // Absent → auto-layout chooses by role; present → respected verbatim.
    const dirHint = (kv.dir ?? kv.orient ?? kv.direction)?.toLowerCase();
    const explicitDir =
      dirHint === "right" || dirHint === "left" || dirHint === "up" || dirHint === "down"
        ? dirHint
        : undefined;

    const comp: CircuitComponent = {
      id,
      stableId: true,
      componentType: cType,
      pinRoles,
      direction: explicitDir ?? "right",
      label: kv.label ?? id,
      value: kv.value ?? valueFromTail,
      attrs: explicitDir ? { dirExplicit: "true" } : {},
    };
    // Propagate extra key=value attrs (skip well-known keys)
    for (const [k, v] of Object.entries(kv)) {
      if (k === "label" || k === "value" || k === "type") continue;
      if (k === "dir" || k === "orient" || k === "direction") continue;
      comp.attrs![k] = v;
    }
    components.push(comp);
    if (recordedTail) {
      bareTailCandidates.push({ comp, ...recordedTail });
    }
  }

  // Resolve wire pin references after all components exist (forward references
  // are valid). A dotted net is literal when declared on a non-wire component;
  // an existing component prefix always denotes a pin and must validate.
  const byId = new Map(components.map((component) => [component.id, component]));
  const declaredNets = new Set(components.filter((component) => component.componentType !== "wire")
    .flatMap((component) => Object.values(pinMap[component.id]!)));
  const aliases = new Map<string, string>();
  const rootNet = (net: string): string => {
    while (aliases.has(net)) net = aliases.get(net)!;
    return net;
  };
  const joinNets = (a: string, b: string): void => {
    const from = rootNet(a), to = rootNet(b);
    if (from !== to) aliases.set(from === "GND" ? to : from, from === "GND" ? from : to);
  };
  const wires = components.filter((component) => component.componentType === "wire");
  const wireNets = new Map<string, string>();
  for (const wire of wires) {
    const endpoints = Object.values(pinMap[wire.id]!);
    for (const endpoint of endpoints) {
      const dot = endpoint.indexOf(".");
      if (dot < 0) continue;
      const id = endpoint.slice(0, dot), requestedPin = endpoint.slice(dot + 1);
      const target = byId.get(id);
      if (!target && declaredNets.has(endpoint)) continue;
      if (!target) {
        throw new NetlistParseError(`Unknown component "${id}" in endpoint "${endpoint}". Available components and pins: ` +
          components.filter((component) => component.componentType !== "wire").map((component) =>
            `${component.id}: ${Object.keys(effectiveSymbolDef(component.componentType, component.attrs).anchors).join(", ")}`).join("; "),
          componentLines.get(wire.id));
      }
      const anchors = effectiveSymbolDef(target.componentType, target.attrs).anchors;
      const pin = Object.keys(anchors).find((name) => name === requestedPin) ??
        Object.keys(anchors).find((name) => name === normalizePinName(requestedPin, requestedPin));
      if (!pin) {
        throw new NetlistParseError(`Unknown pin "${requestedPin}" on component "${id}". Available pins: ${Object.keys(anchors).join(", ")}`,
          componentLines.get(wire.id));
      }
      // Alias anchors (e.g. collector/c) are the same physical terminal.
      const anchor = anchors[pin]!;
      const boundPin = Object.keys(pinMap[id]!).find((name) =>
        anchors[name]?.x === anchor.x && anchors[name]?.y === anchor.y);
      const targetPin = boundPin ?? pin;
      const net = pinMap[id]![targetPin] ?? endpoint;
      pinMap[id]![targetPin] = net;
      joinNets(endpoint, net);

    }
    joinNets(endpoints[1]!, endpoints[0]!);
    wireNets.set(wire.id, endpoints[0]!);
  }
  // Every ideal conductor joins its endpoint nets, including redundant bonds.
  for (let index = components.length - 1; index >= 0; index--) {
    if (!wireNets.has(components[index]!.id)) continue;
    Reflect.deleteProperty(pinMap, components[index]!.id);
    components.splice(index, 1);
  }
  netByName.clear();
  for (const [id, pins] of Object.entries(pinMap)) {
    for (const [pin, net] of Object.entries(pins)) {
      pins[pin] = rootNet(net);
      ensureNet(pins[pin]!).anchors.push(`${id}.${pin}`);
    }
  }

  for (const wire of wires) {
    const net = ensureNet(rootNet(wireNets.get(wire.id)!));
    (net.conductors ??= []).push({ id: wire.id, label: wire.label, value: wire.value });
  }

  // Cross-check bare trailing tokens against the full net table so an extra
  // net on a fixed-pin part (e.g. a 3rd net passed to a 2-pin motor without
  // explicit `pins=`) is never silently swallowed as a component value.
  for (const candidate of bareTailCandidates) {
    const { comp, expected, got, tail } = candidate;
    if (!components.includes(comp)) continue;
    const isDcAcPair = tail.length === 2 && /^(dc|ac)$/i.test(tail[0]!) && looksLikeBareValue(tail[1]!);
    const hasDroppedNet = tail.some((tok) => {
      if (isGroundRef(tok)) return true;
      if (/^\d+(\.\d+)?$/.test(tok)) return false;
      const canonical = rootNet(tok);
      const net = netByName.get(canonical);
      return !!net && net.anchors.some((anchor) => !anchor.startsWith(`${comp.id}.`));
    });
    const hasUnexplainedMultiTail = tail.length > 1 && !isDcAcPair && tail.some((tok) => !looksLikeBareValue(tok));
    if (hasDroppedNet || hasUnexplainedMultiTail) {
      comp.value = undefined;
      overspecified.push({
        id: comp.id,
        type: comp.componentType,
        expected,
        got,
        extraNets: tail,
      });
    }
  }

  // Auto-emit ground symbols for the GND net if any component pin references it
  // but no explicit ground component exists.
  if (netByName.has("GND")) {
    const hasGroundSym = components.some((c) =>
      c.componentType === "ground" ||
      c.componentType === "gnd_signal" ||
      c.componentType === "gnd_chassis" ||
      c.componentType === "gnd_digital"
    );
    if (!hasGroundSym) {
      const gId = `_GND${autoGnd++}`;
      components.push({
        id: gId,
        stableId: false,
        componentType: "ground",
        direction: "down",
        label: undefined,
        value: undefined,
        attrs: { auto: "true" },
      });
      pinMap[gId] = { start: "GND" };
      ensureNet("GND").anchors.push(`${gId}.start`);
    }
  }

  const groupIds = new Set<string>();
  const owner = new Map<string, string>();
  for (const group of groups) {
    if (groupIds.has(group.id)) throw new NetlistParseError(`Duplicate group "${group.id}"`, structureLines.get(group));
    groupIds.add(group.id);
    const resolvedMembers: string[] = [];
    for (const id of group.components) {
      // Declared ideal conductors (`type=wire` / `W*`) are folded onto their
      // nets rather than placed as components; listing them in a group is valid.
      if (wireNets.has(id)) continue;
      if (!components.some(c => c.id === id)) throw new NetlistParseError(`Unknown component "${id}" in group "${group.id}"`, structureLines.get(group));
      if (owner.has(id)) throw new NetlistParseError(`Component "${id}" belongs to more than one group`, structureLines.get(group));
      owner.set(id, group.id);
      resolvedMembers.push(id);
    }
    group.components = resolvedMembers;
  }
  for (const edge of flow) for (const id of edge) {
    if (!groupIds.has(id)) throw new NetlistParseError(`Unknown group "${id}" in flow`, structureLines.get(edge));
  }
  const pending = new Set(groupIds);
  while (pending.size) {
    const ready = [...pending].filter(id => !flow.some(([a, b]) => b === id && pending.has(a)));
    if (!ready.length) throw new NetlistParseError("Functional flow contains a cycle; declare feedback as electrical nets", structureLines.get(flow[0]));
    ready.forEach(id => pending.delete(id));
  }
  const busMembers = new Set<string>();
  const physicalNets = new Set<string>();
  for (const bus of buses) {
    bus.nets = bus.nets.map(net => rootNet(isGroundRef(net) ? "GND" : net));
    if (bus.components.length < 2 || new Set(bus.components).size !== bus.components.length ||
        new Set(bus.nets).size !== bus.nets.length) throw new NetlistParseError("A physical bus needs distinct nets and at least two distinct components", structureLines.get(bus));
    for (const net of bus.nets) {
      if (physicalNets.has(net)) throw new NetlistParseError(`Net "${net}" occurs on more than one physical bus`, structureLines.get(bus));
      physicalNets.add(net);
    }
    for (const id of bus.components) {
      if (!components.some(c => c.id === id)) throw new NetlistParseError(`Unknown component "${id}" on bus`, structureLines.get(bus));
      if (busMembers.has(id)) throw new NetlistParseError(`Component "${id}" occurs on more than one physical bus`, structureLines.get(bus));
      busMembers.add(id);
      for (const net of bus.nets) if (!Object.values(pinMap[id] ?? {}).includes(net)) {
        throw new NetlistParseError(`Bus component "${id}" is not connected to "${net}"`, structureLines.get(bus));
      }
    }
    const owners = new Set(bus.components.map(id => owner.get(id)));
    if (owners.size > 1) throw new NetlistParseError("A physical bus must be contained in one functional group, or left ungrouped", structureLines.get(bus));
  }

  const nets: CircuitNet[] = Array.from(netByName.values());

  const ast: CircuitAST = {
    type: "circuit",
    title,
    components,
    nets,
    pinMap,
    mode: "netlist",
    groups: groups.length ? groups : undefined,
    flow: flow.length ? flow : undefined,
    buses: buses.length ? buses : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
  if (underspecified.length || overspecified.length) {
    ast.recovered = {};
    if (underspecified.length) ast.recovered.underspecified = underspecified;
    if (overspecified.length) ast.recovered.overspecified = overspecified;
  }
  return ast;
}
