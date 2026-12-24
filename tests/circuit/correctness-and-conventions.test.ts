import { describe, expect, test } from "vitest";
import { renderResult } from "../../src/core/api";
import { parseCircuit } from "../../src/diagrams/circuit/parser";
import { layoutCircuitNetlist } from "../../src/diagrams/circuit/autolayout";
import { schematicNetlistLayout } from "../../src/diagrams/circuit/schematic-layout";

describe("Circuit Phase 1 correctness", () => {
  test("group referencing type=wire IDs succeeds without CIRCUIT_UNKNOWN_GROUP_MEMBER", () => {
    const src = `
circuit "Wire In Group" netlist
V1 pv_p 0 24V type=dc_supply
W1 pv_p pv_a type=wire label="4 mm2 PV+"
F1 pv_a pv_b 32A type=fuse
W2 pv_b load_in type=wire label="4 mm2 feed"
R1 load_in 0 100
group src "PV Source": V1 W1 F1 W2
group load "Load": R1
flow src -> load
`;
    const res = renderResult(src);
    expect(res.ok).toBe(true);
    expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(res.svg).toContain("4 mm2 PV+");
    expect(res.svg).toContain("4 mm2 feed");
  });

  test("multi-pin plc and motor preserve all pins and strip :role suffixes", () => {
    const src = `
circuit "PLC + Motor" netlist
V1 pos 0 24Vdc type=dc_supply
U1 pos 0 pwm type=plc pins="VCC:power,GND:return,PWM:output" label="Controller"
M1 pos 0 pwm type=motor pins="A:power,B:return,C:input" label="Motor 1"
`;
    const ast = parseCircuit(src);
    expect(Object.keys(ast.pinMap?.U1 ?? {})).toEqual(["vcc", "gnd", "pwm"]);
    expect(Object.keys(ast.pinMap?.M1 ?? {})).toEqual(["a", "b", "c"]);

    const res = renderResult(src);
    expect(res.ok).toBe(true);
    expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(res.svg).toContain(">VCC<");
    expect(res.svg).toContain(">GND<");
    expect(res.svg).toContain(">PWM<");
    expect(res.svg).not.toContain(":power");
    expect(res.svg).not.toContain(":return");
    expect(res.svg).not.toContain(":output");
    expect(res.svg).not.toContain(":input");
  });

  test("terminal_block strips :role suffixes from rendered pin labels", () => {
    const src = `
circuit "Terminal Roles" netlist
V1 pos 0 24V type=dc_supply
T1 pos 0 sig type=terminal_block pins="1:power,2:return,SIG:bidirectional" label="Plug"
R1 sig 0 1k
`;
    const res = renderResult(src);
    expect(res.ok).toBe(true);
    expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(res.svg).toContain(">1<");
    expect(res.svg).toContain(">2<");
    expect(res.svg).toContain(">SIG<");
    expect(res.svg).not.toContain(":bidirectional");
    expect(res.svg).not.toContain(":power");
  });

  test("overspecified component pins emit CIRCUIT_PIN_OVERSPECIFIED error instead of silently dropping", () => {
    const src = `
circuit "Overspecified" netlist
V1 a 0 5V
R1 a b c 10k
`;
    const res = renderResult(src);
    expect(res.ok).toBe(false);
    const err = res.diagnostics.find((d) => d.code === "CIRCUIT_PIN_OVERSPECIFIED");
    expect(err).toBeDefined();
    expect(err?.severity).toBe("error");
    expect(err?.message).toContain("R1");
  });
});

describe("Circuit Phase 2 EE drawing conventions", () => {
  test("multi-group circuit wraps bands to balanced aspect ratio with local flags, net ports, and section headers", () => {
    const src = `
circuit "Control Harness" netlist
V1 pos 0 24Vdc type=dc_supply label="24V PSU"
F1 pos ctrl_pos 5A label="5A ctrl"
F2 pos m1_pos 20A label="20A m1"
F3 pos m2_pos 20A label="20A m2"
T1 ctrl_pos 0 type=terminal_block pins="1:power,2:return" label="Power Plug"
U1 ctrl_pos 0 pwm type=plc pins="VCC:power,GND:return,PWM:output" label="Controller"
T2 pwm spare_a spare_b type=terminal_block pins="C:output,A:bidirectional,B:bidirectional" label="Outlet"
T3 spare_a spare_b type=terminal_block pins="A:bidirectional,B:bidirectional" label="Capped"
T4 pwm pwm1 pwm2 type=terminal_block pins="IN:input,OUT1:output,OUT2:output" label="Y-Splitter"
M1 m1_pos 0 pwm1 type=motor pins="A:power,B:return,C:input" label="Motor 1"
M2 m2_pos 0 pwm2 type=motor pins="A:power,B:return,C:input" label="Motor 2"
group supply "24V DC Supply": V1 F1 F2 F3
group control "SafeControl Controller": U1 T1 T2 T3
group splitter "Y-Splitter Harness": T4
group motors "Pressuriser Motors": M1 M2
flow supply -> control -> splitter -> motors
`;
    const ast = parseCircuit(src);
    const layout = layoutCircuitNetlist(ast);

    // Balanced aspect ratio (not an ultra-wide single strip)
    expect(layout.width / layout.height).toBeLessThanOrEqual(2.2);

    // Local supply flags (pos / ground) + named net ports (m1_pos, m2_pos, pwm)
    expect(layout.flags.some((f) => f.purpose === "local" && f.kind === "vcc")).toBe(true);
    expect(layout.flags.some((f) => f.purpose === "local" && f.kind === "ground")).toBe(true);
    expect(layout.flags.some((f) => f.kind === "port" && f.label === "m1_pos")).toBe(true);
    expect(layout.flags.some((f) => f.kind === "port" && f.label === "pwm")).toBe(true);

    // Section headers with full-width dividers
    const headers = layout.flags.filter((f) => f.kind === "label" && f.purpose === "group");
    expect(headers.length).toBeGreaterThanOrEqual(4);
    expect(headers.some((h) => (h.dividerWidth ?? 0) > 100)).toBe(true);
  });

  test("unknown fallback ICs display semantic pin names derived from connected nets", () => {
    const src = `
circuit "Semantic IC Pins" netlist
V1 v5 0 5V type=dc_supply
U1 v5 0 sda scl type=esp32 label="MCU"
U2 v5 0 sda scl type=lcd_i2c label="Display"
R1 v5 sda 4k7
R2 v5 scl 4k7
`;
    const res = renderResult(src, { mode: "preview" });
    expect(res.ok).toBe(true);
    expect(res.svg).toContain(">VCC<");
    expect(res.svg).toContain(">GND<");
    expect(res.svg).toContain(">SDA<");
    expect(res.svg).toContain(">SCL<");
  });

  test("large ungrouped multi-subsystem netlist auto-bands into stacked subsystems with net ports", () => {
    const src = `
circuit "Auto-Banded System" netlist
V1 vraw 0 12V type=dc_supply
C1 vraw 0 470u
F1 vraw v12 3A
C2 v12 0 100u
U1 v12 0 v5 type=voltage_regulator label="LM7805"
C3 v5 0 10u
C4 v5 0 100n
U2 v5 0 s1_raw type=sensor_mod label="Sensor A"
R1 s1_raw s1_div 10k
R2 s1_div 0 10k
U3 s1_div s1_fb s1_out type=opamp label="Amp A"
R3 s1_out s1_fb 20k
R7 s1_out g1 100
R8 g1 0 10k
Q1 d1 g1 0 type=nmos label="FET A"
R9 v12 d1 120
U4 v5 0 s2_raw type=sensor_mod label="Sensor B"
R4 s2_raw s2_div 10k
R5 s2_div 0 10k
U5 s2_div s2_fb s2_out type=opamp label="Amp B"
R6 s2_out s2_fb 20k
R10 s2_out g2 100
R11 g2 0 10k
Q2 d2 g2 0 type=nmos label="FET B"
R12 v12 d2 120
U6 v5 0 s1_mon s2_mon type=mcu_mod label="Monitor MCU"
R13 s1_out s1_mon 22k
R14 s1_mon 0 15k
R15 s2_out s2_mon 22k
R16 s2_mon 0 15k
`;
    const ast = parseCircuit(src);
    const layout = schematicNetlistLayout(ast, { collectStats: true })!;
    expect(layout.stats?.banded).toBe(true);
    expect(layout.flags.some((f) => f.kind === "port")).toBe(true);
    expect(layout.flags.some((f) => f.kind === "label" && f.purpose === "group" && f.label === "Power Supply")).toBe(true);
    expect(Math.max(layout.width / layout.height, layout.height / layout.width)).toBeLessThanOrEqual(2.5);
  });
});
