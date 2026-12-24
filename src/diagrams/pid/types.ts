/**
 * P&ID (Piping & Instrumentation Diagram) types.
 * See docs/reference/22-PID-STANDARD.md for the full ISA-5.1 / ISO 10628 spec.
 *
 * Equipment is placed by process topology and every pipe and signal is routed
 * around the symbols by the shared orthogonal router.
 */

export type PidDirection = "LR" | "TB";

// ── Equipment ────────────────────────────────────────────────

export type PidEquipType =
  // Process equipment
  | "tank_atm"
  | "tank_cone_roof"
  | "vessel_v"
  | "vessel_h"
  | "sphere"
  | "column_tray"
  | "column_packed"
  | "hx_shell_tube"
  | "hx_air_cooled"
  | "reboiler"
  | "condenser"
  | "pump_general"
  | "pump_centrifugal"
  | "pump_diaphragm"
  | "pump_pd"
  | "compressor"
  | "blower"
  | "reactor_cstr"
  | "reactor_pfr"
  | "filter"
  | "cyclone"
  | "flare"
  | "cooling_tower"
  | "boiler"
  | "burner"
  | "generator"
  // Valves (in-line)
  | "valve_gate"
  | "valve_ball"
  | "valve_globe"
  | "valve_butterfly"
  | "valve_check"
  | "valve_control"
  | "valve_psv"
  // Graceful-degradation sentinel — an unrecognised type token, drawn as a
  // flagged placeholder rather than blanking the whole diagram.
  | "unknown";

export const PID_ACTUATOR_TYPES = [
  "diaphragm",
  "piston",
  "motor",
  "solenoid",
] as const;
export type PidActuatorType = (typeof PID_ACTUATOR_TYPES)[number];

export const PID_FAIL_POSITIONS = ["FC", "FO", "FL"] as const;
export type PidFailPosition = (typeof PID_FAIL_POSITIONS)[number];

export interface PidEquipment {
  id: string;
  equipType: PidEquipType;
  /** Original (unrecognised) type token, set only when `equipType === "unknown"`. */
  rawType?: string;
  /** Display tag (e.g. "P-101" or "Feed Tank") */
  tag?: string;
  attrs: Record<string, string>;
}

// ── Lines ────────────────────────────────────────────────────

export type PidLineType =
  | "process"
  | "process_minor"
  | "pneumatic"
  | "electric"
  | "hydraulic"
  | "capillary"
  | "software"
  | "mechanical";

export interface PidLine {
  id: string;
  from: PidAnchor;
  to: PidAnchor;
  lineType: PidLineType;
  /** Tag like `4"-PG-101-A1B` */
  tag?: string;
  /** Pipe size like `4"` */
  size?: string;
  service?: string;
  attrs: Record<string, string>;
}

/** Anchor refers to either an equipment+port or an instrument tag (or a virtual external label). */
export interface PidAnchor {
  /** Equipment id, instrument tag, or special label like "feed" / "dest" */
  id: string;
  /** Optional port — "in", "out", "top", "bottom", "left", "right", "feed", "reflux", etc. */
  port?: string;
}

// ── Instruments ──────────────────────────────────────────────

export type PidInstrumentCategory =
  | "field_discrete"
  | "field_shared"
  | "field_computer"
  | "field_plc"
  | "cr_discrete"
  | "cr_shared"
  | "cr_computer"
  | "cr_plc"
  | "local_discrete"
  | "local_shared";

export interface PidInstrument {
  /** Tag like "FT-101", "FIC-201" */
  tag: string;
  category: PidInstrumentCategory;
  /** Equipment ids or line ids this instrument measures. */
  measures: string[];
  /** Equipment ids (valves, pumps, …) this instrument controls. */
  controls: string[];
  attrs: Record<string, string>;
}

// ── AST root ─────────────────────────────────────────────────

export interface PidAST {
  type: "pid";
  title?: string;
  titleSourceRange?: import("../../core/types").SourceRange;
  direction: PidDirection;
  equipment: PidEquipment[];
  lines: PidLine[];
  instruments: PidInstrument[];
  metadata?: Record<string, string>;
}

// ── Layout types ─────────────────────────────────────────────

export interface PidPoint {
  x: number;
  y: number;
}

/** Axis-aligned box in canvas coordinates. */
export interface PidBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Wrapped text block; `y` is the first baseline. */
export interface PidLabel {
  lines: string[];
  x: number;
  y: number;
  anchor: "start" | "middle" | "end";
  box: PidBox;
}

export interface PidLayoutEquipment {
  equip: PidEquipment;
  /** Top-left of bounding box */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Center coords */
  cx: number;
  cy: number;
  /** Map of port-name → absolute coordinates */
  ports: Record<string, PidPoint>;
  /** Crown nozzles carry separate pipes, so their joining header is not drawn. */
  splitCrown: boolean;
  tag: PidLabel;
}

export interface PidLayoutInstrument {
  inst: PidInstrument;
  /** Center of the bubble */
  cx: number;
  cy: number;
  /** Bubble radius (for layout, all bubbles use the same radius) */
  r: number;
}

/**
 * A line end that is not declared on this sheet (`source`, `dest`, `Feed`,
 * `SteamHeader`). Drawn as a flag so the pipe never disappears.
 */
export interface PidLayoutOffPage {
  lineId: string;
  role: "from" | "to";
  /** The name written in the DSL. */
  ref: string;
  label: string[];
  cx: number;
  cy: number;
  width: number;
  height: number;
}

export interface PidLayoutLine {
  line: PidLine;
  /** Route in flow order, `from` first. */
  points: PidPoint[];
  /** SVG path d=, starting at `pathStart`. */
  path: string;
  /**
   * Signals sharing a bus are all drawn from the shared instrument outward, so
   * their dashes coincide on the common run instead of filling it in.
   */
  pathStart: "from" | "to";
  /** Size / service / tag annotation. Absent when nothing was authored or it cannot fit clear of the drawing. */
  callout?: PidLabel & { boxed: boolean };
}

/** Association implied by an instrument's `measures` / `controls` clause. */
export interface PidLayoutLink {
  tag: string;
  target: string;
  kind: "tap" | "electric" | "pneumatic";
  points: PidPoint[];
  path: string;
}

export interface PidLayoutResult {
  /** Canvas origin; pipes may run outside the equipment field, so it can be negative. */
  x: number;
  y: number;
  width: number;
  height: number;
  equipment: PidLayoutEquipment[];
  instruments: PidLayoutInstrument[];
  offPage: PidLayoutOffPage[];
  lines: PidLayoutLine[];
  links: PidLayoutLink[];
  /** Points where pipes of one hydraulic node branch or merge. */
  junctions: PidPoint[];
  title?: string;
  titleSourceRange?: import("../../core/types").SourceRange;
}
