import type { SchematexDiagnostic } from "../../core/diagnostics";
import type { PidAST, PidInstrument, PidLineType } from "./types";
import { PID_ACTUATOR_TYPES, PID_FAIL_POSITIONS } from "./types";
import { parsePid } from "./parser";
import { GEOMETRY, normalizePidActuator } from "./symbols";

/**
 * ISA-5.1 instrument-loop completeness lint.
 *
 * The engine never *invents* missing loop elements (that would be guessing at
 * the engineer's intent) — it only flags loops the DSL describes incompletely
 * so a control engineer can trust the diagram at the element level:
 *
 *  1. PID_LOOP_INCOMPLETE — a transmitter that `measures` a variable but has no
 *     signal path reaching anything that uses it. Controllers, indicators,
 *     recorders, alarms, switches, relays, shared displays, PLCs and off-page
 *     receivers all complete the measurement leg.
 *  2. PID_SIGNAL_TYPE_MISMATCH — a signal line whose type contradicts ISA-5.1
 *     §5.2 convention for the devices it connects (transmitter→controller is
 *     electric; controller→control-valve is pneumatic). Self-actuated
 *     controllers drive their valve through the capillary of a filled bulb.
 */
export function lintPid(text: string): SchematexDiagnostic[] {
  let ast: PidAST;
  try {
    ast = parsePid(text);
  } catch {
    // Parse failures are reported by the normal error path; lint stays silent.
    return [];
  }
  return lintPidAst(ast);
}

// Instrument signal lines (everything that isn't a process pipe).
const SIGNAL_TYPES = new Set<PidLineType>([
  "pneumatic",
  "electric",
  "software",
  "capillary",
  "hydraulic",
  "mechanical",
]);

/** Identification letters (the part before the tag number, e.g. `FIC` of `FIC-201`). */
function idLetters(tag: string): string {
  const head = tag.split("-")[0] ?? tag;
  return head.replace(/[^A-Za-z]/g, "").toUpperCase();
}

/** ISA succeeding-letter `C` = controller (FIC, FC, LIC, PIC, TIC, …). */
function isController(tag: string): boolean {
  return idLetters(tag).slice(1).includes("C");
}

/** ISA succeeding-letter `T` = transmitter (FT, LT, PT, TT, FIT, …). */
function isTransmitter(tag: string): boolean {
  return idLetters(tag).slice(1).includes("T");
}

/**
 * Whether an instrument uses the signal it is sent. What it is (a control-room,
 * shared, PLC or computer function) and what it does (`controls`) count as much
 * as its letters: heating and package drawings tag a controller `R-101`.
 */
function receivesSignal(inst: PidInstrument): boolean {
  const pureTransmitter = isTransmitter(inst.tag) && !isController(inst.tag);
  return inst.controls.length > 0 ||
    /[CIRASYZ]/.test(idLetters(inst.tag).slice(1)) ||
    (!pureTransmitter && (inst.category.startsWith("cr_") || /_(shared|plc|computer)$/.test(inst.category)));
}

/** Field and locally mounted controllers can be driven by the process itself. */
function isSelfActuated(inst: PidInstrument): boolean {
  return inst.category.startsWith("field_") || inst.category.startsWith("local_");
}

export function lintPidAst(ast: PidAST): SchematexDiagnostic[] {
  const out: SchematexDiagnostic[] = [];

  // ── Rule 0: unrecognised equipment types ────────────────────────
  // Kept (drawn as a flagged placeholder) but warned about so the partial
  // render is analyzable. The engine never silently substitutes a real glyph.
  for (const eq of ast.equipment) {
    if (eq.equipType !== "unknown") continue;
    out.push({
      severity: "warning",
      code: "PID_UNKNOWN_EQUIP",
      message: `equipment "${eq.id}" has unrecognised type "${eq.rawType ?? ""}"; drawn as a flagged placeholder`,
      hint: `"${eq.rawType ?? ""}" is not an ISA-5.1 / ISO 10628 equipment type. Pick a catalog type (e.g. tank_atm, vessel_v, hx_shell_tube, pump_centrifugal, reactor_cstr). See docs/reference/22-PID-STANDARD.md.`,
      fatal: false,
    });
  }

  const equipById = new Map(ast.equipment.map((eq) => [eq.id, eq]));

  // ── Rule 0b: explicit equipment ports must exist ───────────────
  // A misspelled port must never be routed through a plausible-looking
  // default inlet/outlet. The renderer still draws a partial result, while
  // the diagnostic makes the semantic substitution visible.
  for (const line of ast.lines) {
    for (const [role, anchor] of [["from", line.from], ["to", line.to]] as const) {
      if (!anchor.port) continue;
      const eq = equipById.get(anchor.id);
      if (!eq || eq.equipType === "unknown") continue;
      const ports = GEOMETRY[eq.equipType].ports;
      if (anchor.port in ports) continue;
      out.push({
        severity: "warning",
        code: "PID_UNKNOWN_PORT",
        message: `line ${line.id} ${role} anchor ${anchor.id}.${anchor.port} is not a supported port`,
        hint: `${eq.equipType} supports: ${Object.keys(ports).join(", ")}. Fix the named port; the partial preview uses the normal ${role === "from" ? "outlet" : "inlet"} only to keep the diagram inspectable.`,
        fatal: false,
      });
    }
  }

  // ── References that name something this sheet never declares ─
  // Plain names (Feed, SteamHeader) are off-page connections and are drawn as
  // flags. A port or an equipment-style tag shows a declaration was intended.
  const allIds = [...ast.equipment.map((eq) => eq.id), ...ast.instruments.map((inst) => inst.tag), ...ast.lines.map((line) => line.id)];
  const declared = new Set(allIds);
  for (const line of ast.lines) {
    for (const [role, anchor] of [["from", line.from], ["to", line.to]] as const) {
      if (declared.has(anchor.id) || (!anchor.port && !/^[A-Z]{1,5}-\d+[A-Z]?$/.test(anchor.id))) continue;
      out.push({
        severity: "warning",
        code: "PID_UNKNOWN_REFERENCE",
        message: `line ${line.id} ${role} anchor ${anchor.id} is not declared on this sheet; drawn as an off-page connection`,
        hint: `Declare it (e.g. \`equip ${anchor.id} : tank_atm\`) or fix the ID. For a real battery-limit connection use a plain name such as SteamHeader.`,
        fatal: false,
      });
    }
  }

  // ── One ID, one item ──────────────────────────────────
  for (const id of new Set(allIds.filter((id, index) => allIds.indexOf(id) !== index))) {
    out.push({
      severity: "warning",
      code: "PID_DUPLICATE_ID",
      message: `"${id}" is declared more than once`,
      hint: `Every equipment, instrument and line needs its own ID; references to ${id} are ambiguous.`,
      fatal: false,
    });
  }

  // ── Rule 0c: control-valve modifiers use a small typed contract ─
  for (const eq of ast.equipment) {
    if (eq.equipType !== "valve_control") continue;
    if (eq.attrs.actuator && !normalizePidActuator(eq.attrs.actuator)) {
      out.push({
        severity: "warning",
        code: "PID_UNKNOWN_ACTUATOR",
        message: `control valve ${eq.id} has unsupported actuator '${eq.attrs.actuator}'`,
        hint: `Use one of: ${PID_ACTUATOR_TYPES.join(", ")}. The partial preview uses diaphragm.`,
        fatal: false,
      });
    }
    if (
      eq.attrs.fail &&
      !PID_FAIL_POSITIONS.includes(eq.attrs.fail.trim().toUpperCase() as (typeof PID_FAIL_POSITIONS)[number])
    ) {
      out.push({
        severity: "warning",
        code: "PID_UNKNOWN_FAIL_POSITION",
        message: `control valve ${eq.id} has unsupported fail position '${eq.attrs.fail}'`,
        hint: `Use FC (fail closed), FO (fail open), or FL (fail in last position).`,
        fatal: false,
      });
    }
  }

  const instByTag = new Map<string, PidInstrument>();
  for (const inst of ast.instruments) instByTag.set(inst.tag, inst);

  const controlValves = new Map(
    ast.equipment
      .filter((e) => e.equipType === "valve_control")
      .map((e) => [e.id, e])
  );

  // ── Signal paths ───────────────────────────────────────────────
  const signalLines = ast.lines.filter((line) => SIGNAL_TYPES.has(line.lineType));
  const signalAdj = new Map<string, string[]>();
  for (const { from, to } of signalLines) {
    signalAdj.set(from.id, [...(signalAdj.get(from.id) ?? []), to.id]);
    signalAdj.set(to.id, [...(signalAdj.get(to.id) ?? []), from.id]);
  }
  const lineIds = new Set(ast.lines.map((line) => line.id));
  const reachesReceiver = (start: string): boolean => {
    const seen = new Set([start]);
    const queue = [start];
    for (const current of queue) {
      const inst = instByTag.get(current);
      if (current !== start) {
        // A name that is not on this sheet is drawn as an off-page receiver.
        if (inst ? receivesSignal(inst) : !equipById.has(current) && !lineIds.has(current)) return true;
        if (!inst) continue;
      }
      for (const next of signalAdj.get(current) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    return false;
  };

  // ── Rule 1: loop completeness ───────────────────────────────────
  for (const inst of ast.instruments) {
    // Only a transmitter promises an outgoing signal. A local indicator or a
    // standalone process switch may measure something without another node.
    if (!inst.measures.length || !isTransmitter(inst.tag) || isController(inst.tag)) continue;
    if (reachesReceiver(inst.tag)) continue;
    const wired = signalAdj.has(inst.tag);
    out.push({
      severity: "warning",
      code: "PID_LOOP_INCOMPLETE",
      message: `transmitter ${inst.tag} has no signal path to a receiving instrument`,
      hint: `${inst.tag} measures '${inst.measures.join(", ")}' but ${wired
        ? "its signal lines do not lead"
        : "no signal line (electric/pneumatic/…) connects it"
      } to a controller, indicator, recorder, alarm, switch, relay, or final driver. Add the intended receiving instrument and signal line.`,
      fatal: false,
    });
  }

  // ── Rule 2: signal-line type vs device-type consistency ─────────
  for (const ln of signalLines) {
    const a = ln.from.id;
    const b = ln.to.id;
    const aInst = instByTag.get(a);
    const bInst = instByTag.get(b);

    // transmitter ↔ controller → expect electric (4–20 mA analog signal)
    const txToCtrl =
      (aInst && isTransmitter(a) && !isController(a) && bInst && isController(b)) ||
      (bInst && isTransmitter(b) && !isController(b) && aInst && isController(a));
    if (txToCtrl && ln.lineType !== "electric") {
      out.push({
        severity: "warning",
        code: "PID_SIGNAL_TYPE_MISMATCH",
        message: `signal line ${a}→${b} is '${ln.lineType}' but a transmitter→controller link should be 'electric' (ISA-5.1 §5.2)`,
        hint: `Set [type: electric] on this line, or rename the devices if the connection is not a transmitter→controller measurement signal.`,
        fatal: false,
      });
      continue;
    }

    // Controller ↔ control valve follows the authored actuator energy source.
    const valve =
      aInst && isController(a) ? controlValves.get(b) :
      bInst && isController(b) ? controlValves.get(a) : undefined;
    const actuator = valve
      ? (normalizePidActuator(valve.attrs.actuator) ?? (valve.attrs.actuator ? undefined : "diaphragm"))
      : undefined;
    const expectedSignal = actuator === "motor" || actuator === "solenoid"
      ? "electric"
      : actuator === "diaphragm" || actuator === "piston"
        ? "pneumatic"
        : undefined;
    const controller = instByTag.get(controlValves.has(a) ? b : a);
    const selfActuated = ln.lineType === "capillary" && expectedSignal === "pneumatic" &&
      controller !== undefined && isSelfActuated(controller);
    if (valve && expectedSignal && ln.lineType !== expectedSignal && !selfActuated) {
      out.push({
        severity: "warning",
        code: "PID_SIGNAL_TYPE_MISMATCH",
        message: `signal line ${a}→${b} is '${ln.lineType}' but a ${actuator} actuator should be '${expectedSignal}'`,
        hint: `Set [type: ${expectedSignal}] on this line, or change the valve's actuator attribute to match the actual final control element.`,
        fatal: false,
      });
    }
  }

  return out;
}
