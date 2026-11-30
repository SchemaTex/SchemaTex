import { circle, line, path, polygon, rect, text } from "../../core/svg";
import type { CircuitComponentType } from "../../core/types";
import type { SymbolDef } from "./symbols";

const body = "schematex-circuit-body";
const wire = "schematex-circuit-wire";
const fill = "schematex-circuit-fill";
const polarity = "schematex-circuit-pol";

const ink = (d: string) => path({ d, class: body });
const lead = (x1: number, y1: number, x2: number, y2: number) => line({ x1, y1, x2, y2, class: wire });
const box = (x: number, y: number, width: number, height: number) => rect({ x, y, width, height, class: body });
const triangle = (points: string) => polygon({ points, class: body });
const arrowhead = (points: string) => polygon({ points, class: fill });

function resistance(length: number, inset: number, halfHeight: number): string {
  return lead(0, 0, inset, 0) + box(inset, -halfHeight, length - 2 * inset, 2 * halfHeight)
    + lead(length - inset, 0, length, 0);
}

function dependentResistance(mark: string): string {
  return resistance(50, 10, 6) + ink("M 7 10 H 15 L 39 -10")
    + text({ x: 3, y: -9, class: polarity }, mark);
}

// S00583. Use four semicircles, the IEC winding shown in the standard.
const winding = "M 0 0 H 2 A 4.5 4.5 0 0 1 11 0 A 4.5 4.5 0 0 1 20 0 A 4.5 4.5 0 0 1 29 0 A 4.5 4.5 0 0 1 38 0 H 40";

function diode(length = 30, cathode = "M 22 -8 V 8"): string {
  return lead(0, 0, length, 0) + triangle("8,-8 8,8 22,0") + ink(cathode);
}

function radiation(outward: boolean): string {
  return [0, 7].map((dx) => ink(`M ${15 + dx} -10 L ${7 + dx} -19`)
    + arrowhead(outward
      ? `${7 + dx},-19 ${11 + dx},-17 ${8 + dx},-15`
      : `${15 + dx},-10 ${11 + dx},-12 ${14 + dx},-14`)).join("");
}

function fuse(slow = false): string {
  return lead(0, 0, 30, 0) + box(5, -5, 20, 10)
    + (slow ? text({ x: 11, y: -8, class: polarity }, "T") : "");
}

function opposedThyristors(length: number, gated: boolean): string {
  const left = length / 2 - 7;
  const right = length / 2 + 7;
  return (gated ? lead(0, 0, left, 0) + lead(right, 0, length, 0) : lead(0, 0, length, 0))
    + ink(`M ${left} -9 V 9 M ${right} -9 V 9`)
    + triangle(`${right},-9 ${right},0 ${left},-4.5`)
    + triangle(`${left},0 ${left},9 ${right},4.5`)
    + (gated ? ink(`M ${left} 5 L 6 9 V 16`) : "");
}

function source(current: boolean): string {
  return circle({ cx: 20, cy: 0, r: 12, fill: "white", class: body })
    + (current
      ? lead(0, 0, 8, 0) + lead(32, 0, 40, 0) + ink("M 20 -12 V 12 M 31 -8 H 38")
        + arrowhead("39,-8 35,-10 35,-6")
      : lead(0, 0, 40, 0) + ink("M 13 4 H 17 M 23 -5 H 27 M 25 -7 V -3"));
}

function amplifierBody(): string {
  return rect({ x: 5, y: -16, width: 40, height: 32, fill: "white", class: body })
    + ink("M 0 -10 H 5 M 0 10 H 5 M 45 0 H 50");
}

export const IEC_SYMBOLS: Partial<Record<CircuitComponentType, SymbolDef["svg"]>> = {
  resistor: () => resistance(40, 5, 5),
  rheostat: () => resistance(50, 10, 6) + ink("M 12 11 L 39 -12") + arrowhead("39,-12 33,-10 37,-6"),
  potentiometer: () => resistance(50, 10, 6) + lead(25, -22, 25, -10) + arrowhead("25,-6 21,-13 29,-13"),
  thermistor_ntc: () => dependentResistance("−θ"),
  thermistor_ptc: () => dependentResistance("+θ"),
  varistor: () => resistance(40, 6, 6) + ink("M 6 9 H 12 L 31 -10")
    + text({ x: 3, y: -7, class: polarity }, "U"),
  ldr: () => resistance(50, 10, 6) + radiation(false),
  electrolytic_cap: () => ink("M 0 0 H 8 M 8 -10 V 10 M 12 -10 V 10 M 12 0 H 20")
    + text({ x: 6, y: -12, class: polarity }, "+"),
  inductor: () => ink(winding),
  variable_inductor: () => ink(winding + " M 7 10 L 32 -14") + arrowhead("32,-14 25,-12 30,-7"),
  inductor_iron: () => ink(winding + " M 4 -9 H 36"),
  inductor_ferrite: () => ink(winding + " M 4 -9 H 36"),
  ferrite_bead: () => lead(0, 0, 30, 0) + ink("M 7 6 V -6 H 23 V 6"),
  fuse: () => fuse(),
  fuse_slow: () => fuse(true),
  diode: () => diode(),
  zener: () => diode(30, "M 18 8 H 22 V -8"),
  schottky: () => diode(30, "M 18 -4 V -8 H 22 V 8 H 26 V 4"),
  led: () => diode() + radiation(true),
  photodiode: () => diode() + radiation(false),
  phototransistor: () => ink("M 0 0 H 14 M 14 -10 V 10 M 14 -6 L 40 -16 M 14 6 L 40 16")
    + arrowhead("34,13.7 27,13.9 29.4,8.1")
    + ink("M 1 -21 L 7 -15 M 7 -22 L 13 -16")
    + arrowhead("7,-15 3,-16 6,-19") + arrowhead("13,-16 9,-17 12,-20"),
  varactor: () => lead(0, 0, 32, 0) + triangle("8,-4 8,4 22,0")
    + ink("M 22 -4 V 4 M 8 -8 H 13 M 13 -10 V -6 M 17 -10 V -6 M 17 -8 H 22"),
  tvs_diode: () => lead(0, 0, 36, 0) + triangle("6,-7 6,7 18,0") + triangle("30,-7 30,7 18,0")
    + ink("M 22 -8 H 18 V 8 H 14"),
  scr: () => diode(36) + ink("M 22 4 H 25 L 30 12 V 16"),
  diac: () => opposedThyristors(36, false),
  triac: () => opposedThyristors(40, true),
  bridge_rectifier: () => [
    polygon({ points: "0,0 24,-24 48,0 24,24", fill: "white", class: body }),
    triangle("18,5 30,5 24,-5"),
    ink("M 18 -5 H 30 M 24 -9 V 9"),
    text({ x: 24, y: -12, "text-anchor": "middle", class: polarity }, "+"),
    text({ x: 24, y: 18, "text-anchor": "middle", class: polarity }, "−"),
  ].join(""),
  voltage_source: () => source(false),
  current_source: () => source(true),
  ground: () => lead(0, 0, 8, 0) + ink("M 8 -8 V 8 M 11 -5 V 5 M 14 -2 V 2"),
  solar_cell: () => lead(0, 0, 15, 0) + lead(21, 0, 36, 0)
    + ink("M 15 -6 V 6 M 21 -10 V 10 M 3 -20 L 11 -12 M 10 -20 L 18 -12")
    + arrowhead("11,-12 7,-14 10,-16") + arrowhead("18,-12 14,-14 17,-16"),
  opamp: (_label, _value, _attrs, pins) => amplifierBody()
    + (pins?.["supply+"] ? lead(25, -20, 25, -16) : "")
    + (pins?.["supply-"] ? lead(25, 20, 25, 16) : "")
    + triangle("24,-11 24,-3 31,-7") + text({ x: 33, y: -3, class: polarity }, "∞")
    + text({ x: 9, y: -7, class: polarity }, "+") + text({ x: 9, y: 13, class: polarity }, "−"),
  comparator: () => amplifierBody()
    + text({ x: 26, y: -6, "text-anchor": "middle", class: polarity }, "UCOMP")
    + text({ x: 8, y: 1, class: polarity }, "X") + text({ x: 8, y: 13, class: polarity }, "Y")
    + text({ x: 23, y: 9, class: polarity }, "X>Y"),
  schmitt_buffer: () => lead(0, 0, 8, 0) + box(8, -12, 28, 24) + lead(36, 0, 44, 0)
    + text({ x: 12, y: 3, class: polarity }, "1")
    + ink("M 21 3 H 28 V -3 H 32 M 21 3 H 24 V -3 H 32"),
  tri_state_buffer: () => lead(0, 0, 8, 0) + box(8, -10, 28, 22) + lead(36, 0, 44, 0)
    + lead(19, -14, 19, -10) + triangle("27,-4 34,-4 30.5,3")
    + text({ x: 19, y: 8, "text-anchor": "middle", class: polarity }, "1")
    + text({ x: 19, y: -1, "text-anchor": "middle", class: polarity }, "EN"),
  buzzer: () => ink("M 8 -8 H 32 A 12 12 0 0 1 8 -8 Z")
    + ink("M 0 0 V 10 H 14 V 2.4 M 40 0 V 10 H 26 V 2.4"),
  speaker: () => box(9, -6, 9, 12) + ink("M 18 -6 L 30 -13 V 13 L 18 6")
    + ink("M 0 0 H 4 V -3 H 9 M 40 0 V 15 H 5 V 3 H 9"),
  microphone: () => circle({ cx: 20, cy: 0, r: 9, class: body })
    + ink("M 29 -9 V 9") + lead(0, 0, 11, 0) + lead(29, 0, 40, 0),
  optocoupler: () => [
    rect({ x: 8, y: -21, width: 40, height: 42, fill: "white", class: body }),
    ink("M 0 -12 H 17 V 12 H 0 M 11 6 H 23"),
    triangle("11,-5 23,-5 17,6"),
    ink("M 24 -3 H 29 M 24 3 H 29"),
    arrowhead("30,-3 27,-5 27,-1"),
    arrowhead("30,3 27,1 27,5"),
    ink("M 34 -8 V 8 M 34 -4 L 45 -12 H 56 M 34 4 L 45 12 H 56 M 38 9 L 42 10 L 41 6"),
  ].join(""),
};
