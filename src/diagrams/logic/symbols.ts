import type { LogicGateType } from "../../core/types";

// Normalized gate geometry: combinational gates fit in 100×60; sequential in 60×80.
export interface GateGeometry {
  width: number;
  height: number;
  inputPins: Array<{ id: string; x: number; y: number; label?: string }>;
  /** `overline` marks a complemented signal; the renderer draws the bar itself, since fonts misplace a combining one. */
  outputPins: Array<{ id: string; x: number; y: number; label?: string; overline?: boolean; bubble?: boolean }>;
  /** Body SVG path (ANSI) */
  ansiPath: string;
  /** Layout expands crowded pin rows; bake this factor into artwork coordinates. */
  bodyScaleY?: number;
  /** Output bubble? */
  outputBubble?: boolean;
  /** Clock triangle pin id (sequential) */
  clockPin?: string;
  /** IEC label inside rectangle */
  iecLabel?: string;
}

/** Output bubble radius; the output pin sits one diameter past the gate nose. */
export const OUTPUT_BUBBLE_R = 4;

/** X where an input wire meets a curved OR-family back (XOR's separate arc sits further left); null for straight backs. */
export function curvedBackX(gateType: string, pinY: number, height: number, hasXorArc: boolean): number | null {
  if (gateType !== "OR" && gateType !== "NOR" && !hasXorArc) return null;
  const t = pinY / height;
  return (hasXorArc ? 6 : 12) + 32 * t * (1 - t);
}

/** Artwork only: dimensions and connection anchors remain owned by getGateGeometry. */
export function getGatePaths(
  gateType: string,
  width: number,
  height: number,
  scaleY = 1
): { body: string; xorArc?: string; xorGap?: string } {
  const y = (value: number): number => value * scaleY;
  switch (gateType) {
    case "AND":
    case "NAND": {
      const nose = width - (gateType === "NAND" ? 8 : 0);
      const shoulder = nose - 30;
      return { body: `M 20,0 H ${shoulder} A 30 ${y(30)} 0 0 1 ${shoulder},${y(60)} H 20 Z` };
    }
    case "OR":
    case "NOR":
    case "XOR":
    case "XNOR": {
      const nose = width - (gateType === "NOR" || gateType === "XNOR" ? 8 : 0);
      const span = nose - 12;
      const c1 = 12 + span * 26 / 60;
      const c2 = 12 + span * 46 / 60;
      const body = `M 12,0 Q 28,${y(30)} 12,${y(60)} C ${c1},${y(57.5)} ${c2},${y(47.5)} ${nose},${y(30)} C ${c2},${y(12.5)} ${c1},${y(2.5)} 12,0 Z`;
      if (gateType === "XOR" || gateType === "XNOR") {
        return {
          body,
          xorArc: `M 6,0 Q 22,${y(30)} 6,${y(60)}`,
          // Mask routed wire ends that lie beyond the outer curve. The extra
          // arc itself stays open and unfilled, including on dark themes.
          xorGap: `M 6,0 Q 22,${y(30)} 6,${y(60)} L 12,${y(60)} Q 28,${y(30)} 12,0 Z`,
        };
      }
      return { body };
    }
    case "MUX":
      return { body: `M 0,0 L ${width},${height / 4} V ${height * 3 / 4} L 0,${height} Z` };
    case "NOT":
    case "BUF":
    case "SCHMITT":
    case "TRISTATE_BUF":
    case "TRISTATE_INV":
    case "OPEN_DRAIN": {
      const nose = width - (gateType === "NOT" || gateType === "TRISTATE_INV" ? 8 : 0);
      return { body: `M 10,${y(55)} L ${nose},${y(30)} L 10,${y(5)} Z` };
    }
    default:
      return { body: `M 0,0 H ${width} V ${height} H 0 Z` };
  }
}

function combPins(nInputs: number, _width: number, leftX: number): Array<{ id: string; x: number; y: number }> {
  const pins: Array<{ id: string; x: number; y: number }> = [];
  if (nInputs === 1) {
    pins.push({ id: "in1", x: leftX, y: 30 });
  } else if (nInputs === 2) {
    pins.push({ id: "in1", x: leftX, y: 15 });
    pins.push({ id: "in2", x: leftX, y: 45 });
  } else {
    const step = 50 / (nInputs - 1);
    for (let i = 0; i < nInputs; i++) {
      pins.push({ id: `in${i + 1}`, x: leftX, y: 5 + step * i });
    }
  }
  return pins;
}

// Pin identity follows argument position, never the spelling of a signal.
const sequential = {
  DFF: { pins: ["D", "CLK"], label: "DFF" },
  JKFF: { pins: ["J", "CLK", "K"], label: "JK" },
  TFF: { pins: ["T", "CLK"], label: "T" },
  SRFF: { pins: ["S", "R"], label: "SR" },
  LATCH_SR: { pins: ["S", "R"], label: "SR" },
  LATCH_D: { pins: ["D", "E"], label: "D" },
};

export function getGateGeometry(
  gateType: LogicGateType,
  inputCount: number
): GateGeometry {
  switch (gateType) {
    case "AND":
    case "NAND": {
      const bubble = gateType === "NAND";
      return {
        width: bubble ? 90 : 80,
        height: 60,
        inputPins: combPins(inputCount, 80, 20).map((p) => ({ ...p, x: 20 })),
        outputPins: [{ id: "out", x: bubble ? 90 : 80, y: 30, bubble }],
        ansiPath: getGatePaths(gateType, bubble ? 90 : 80, 60).body,
        outputBubble: bubble,
        iecLabel: "&",
      };
    }
    case "OR":
    case "NOR": {
      const bubble = gateType === "NOR";
      return {
        width: bubble ? 80 : 70,
        height: 60,
        inputPins: combPins(inputCount, 80, 18).map((p) => ({ ...p, x: 18 })),
        outputPins: [{ id: "out", x: bubble ? 80 : 70, y: 30, bubble }],
        ansiPath: getGatePaths(gateType, bubble ? 80 : 70, 60).body,
        outputBubble: bubble,
        iecLabel: "≥1",
      };
    }
    case "XOR":
    case "XNOR": {
      const bubble = gateType === "XNOR";
      return {
        width: bubble ? 80 : 70,
        height: 60,
        inputPins: combPins(inputCount, 80, 12).map((p) => ({ ...p, x: 12 })),
        outputPins: [{ id: "out", x: bubble ? 80 : 70, y: 30, bubble }],
        ansiPath: getGatePaths(gateType, bubble ? 80 : 70, 60).body,
        outputBubble: bubble,
        iecLabel: "=1",
      };
    }
    case "NOT": {
      return {
        width: 70,
        height: 60,
        inputPins: combPins(Math.max(1, inputCount), 60, 10),
        outputPins: [{ id: "out", x: 70, y: 30, bubble: true }],
        ansiPath: getGatePaths(gateType, 70, 60).body,
        outputBubble: true,
        iecLabel: "1",
      };
    }
    case "BUF":
    case "SCHMITT": {
      return {
        width: 60,
        height: 60,
        inputPins: combPins(Math.max(1, inputCount), 60, 10),
        outputPins: [{ id: "out", x: 60, y: 30 }],
        ansiPath: "M 10,55 L 60,30 L 10,5 Z",
        iecLabel: "1",
      };
    }
    case "TRISTATE_BUF":
    case "TRISTATE_INV":
    case "OPEN_DRAIN": {
      const bubble = gateType === "TRISTATE_INV";
      const [data, ...extra] = combPins(Math.max(1, inputCount - 1), 60, 10);
      return {
        width: bubble ? 70 : 60,
        height: 70,
        inputPins: [data, { id: "en", x: 35, y: 65, label: "EN" }, ...extra],
        outputPins: [{ id: "out", x: bubble ? 70 : 60, y: 30, bubble }],
        ansiPath: getGatePaths(gateType, bubble ? 70 : 60, 70).body,
        outputBubble: bubble,
        iecLabel: "1",
      };
    }
    case "MUX": {
      const dataCount = Math.max(2, inputCount - 1);
      const height = Math.max(80, dataCount * 20);
      return {
        width: 100,
        height,
        inputPins: [
          ...Array.from({ length: dataCount }, (_, i) => ({
            id: `in${i + 1}`, x: 0, y: height * (i + 1) / (dataCount + 1), label: `I${i}`,
          })),
          { id: "S", x: 50, y: height, label: "S" },
        ],
        outputPins: [{ id: "out", x: 100, y: height / 2 }],
        ansiPath: getGatePaths(gateType, 100, height).body,
        iecLabel: "MUX",
      };
    }
    case "DFF":
    case "JKFF":
    case "TFF":
    case "SRFF":
    case "LATCH_SR":
    case "LATCH_D": {
      const { pins, label } = sequential[gateType];
      const count = Math.max(pins.length, inputCount);
      const height = Math.max(80, 20 * (count + 1));
      const clockPin = pins.includes("CLK") ? "CLK" : undefined;
      const inputPins = Array.from({ length: count }, (_, i) => {
        const extra = i - pins.length;
        const id = pins[i] ?? (extra === 0 && clockPin ? "RST" : `in${i + 1}`);
        const y = count === 2 ? (i ? (clockPin ? 50 : 60) : 20)
          : 15 + i * (height - 30) / (count - 1);
        return { id, x: 0, y, label: id === clockPin ? undefined : id };
      });
      return {
        width: 60, height, inputPins,
        outputPins: [
          { id: "Q", x: 60, y: 20, label: "Q" },
          { id: "Qn", x: 60, y: height - 20, label: "Q", overline: true, bubble: true },
        ],
        ansiPath: getGatePaths(gateType, 60, height).body,
        clockPin, iecLabel: label,
      };
    }
    case "unknown": {
      // Visibly-flagged placeholder for an unrecognised gate token. A box with
      // a "?" label — never a real gate shape, so it can't be mistaken for one.
      const ins = Math.max(inputCount, 1);
      const inputPins = combPins(ins, 90, 0).map((p) => ({ ...p, x: 0 }));
      return {
        width: 90,
        height: 70,
        inputPins,
        outputPins: [{ id: "out", x: 90, y: 35 }],
        ansiPath: "M 0,0 H 90 V 70 H 0 Z",
        iecLabel: "?",
      };
    }
    default: {
      // Generic box for MUX/DEMUX/DECODER/ENCODER/COUNTER/SHIFT_REG
      const ins = Math.max(inputCount, 2);
      const inputPins = combPins(ins, 100, 0).map((p, i) => ({
        ...p,
        x: 0,
        label: `I${i}`,
      }));
      return {
        width: 100,
        height: 80,
        inputPins,
        outputPins: [{ id: "out", x: 100, y: 40 }],
        ansiPath: "M 0,0 H 100 V 80 H 0 Z",
        iecLabel: gateType,
      };
    }
  }
}
