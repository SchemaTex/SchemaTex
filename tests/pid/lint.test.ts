import { describe, test, expect } from "vitest";
import { lintPid } from "../../src/diagrams/pid/lint";
import { parseResult } from "../../src/index";

// ─── B-3: ISA-5.1 instrument-loop completeness lint ────────────

describe("loop completeness", () => {
  test("transmitter that measures but reaches no receiver is flagged", () => {
    const diags = lintPid(
      `pid "Test"\nequip T-1 : tank_atm\ninst FT-1 : field_discrete\n  measures L1`
    );
    expect(diags).toHaveLength(1);
    expect(diags[0].code).toBe("PID_LOOP_INCOMPLETE");
    expect(diags[0].message).toBe(
      "transmitter FT-1 has no signal path to a receiving instrument"
    );
    expect(diags[0].severity).toBe("warning");
    expect(diags[0].fatal).toBe(false);
  });

  test("a complete transmitter→controller loop produces no warning", () => {
    const diags = lintPid(
      `pid "Test"\ninst FT-1 : field_discrete\n  measures L1\ninst FIC-1 : cr_shared\nline s1 from FT-1 to FIC-1 [type: electric]`
    );
    expect(diags).toHaveLength(0);
  });

  test("a transmitter may feed an alarm instead of a controller", () => {
    const diags = lintPid(
      `pid "Test"\ninst PT-1 : field_discrete\n  measures V-1\ninst PAHH-1 : cr_shared\nline s1 from PT-1 to PAHH-1 [type: electric]`
    );
    expect(diags).toHaveLength(0);
  });

  test("a standalone process switch does not promise an outgoing signal", () => {
    const diags = lintPid(
      `pid "Test"\ninst PSHH-1 : field_discrete\n  measures V-1`
    );
    expect(diags).toHaveLength(0);
  });

  test("controllers themselves are not required to reach another controller", () => {
    const diags = lintPid(
      `pid "Test"\nequip V-1 : valve_control\ninst FIC-1 : cr_shared\n  controls V-1`
    );
    expect(diags.filter((d) => d.code === "PID_LOOP_INCOMPLETE")).toHaveLength(0);
  });
});

describe("signal-type vs device-type consistency", () => {
  test("transmitter→controller on a pneumatic line is flagged (should be electric)", () => {
    const diags = lintPid(
      `pid "Test"\ninst FT-1 : field_discrete\n  measures L1\ninst FIC-1 : cr_shared\nline s1 from FT-1 to FIC-1 [type: pneumatic]`
    );
    const mismatch = diags.find((d) => d.code === "PID_SIGNAL_TYPE_MISMATCH");
    expect(mismatch).toBeDefined();
    expect(mismatch!.message).toContain("should be 'electric'");
  });

  test("controller→control-valve on an electric line is flagged (should be pneumatic)", () => {
    const diags = lintPid(
      `pid "Test"\nequip V-1 : valve_control\ninst FIC-1 : cr_shared\n  controls V-1\ninst FT-1 : field_discrete\n  measures L1\nline s0 from FT-1 to FIC-1 [type: electric]\nline s1 from FIC-1 to V-1 [type: electric]`
    );
    const mismatch = diags.find(
      (d) =>
        d.code === "PID_SIGNAL_TYPE_MISMATCH" &&
        d.message.includes("should be 'pneumatic'")
    );
    expect(mismatch).toBeDefined();
  });

  test("a correctly-typed loop produces no mismatch warnings", () => {
    const diags = lintPid(
      `pid "Test"\nequip V-1 : valve_control\ninst FT-1 : field_discrete\n  measures L1\ninst FIC-1 : cr_shared\n  controls V-1\nline s0 from FT-1 to FIC-1 [type: electric]\nline s1 from FIC-1 to V-1 [type: pneumatic]`
    );
    expect(diags).toHaveLength(0);
  });

  test("an electric controller link is correct for a motor actuator", () => {
    const diags = lintPid(
      `pid "Test"\nequip XV-1 : valve_control [actuator: motor]\ninst FIC-1 : cr_shared\n  controls XV-1\nline s1 from FIC-1 to XV-1.signal [type: electric]`
    );
    expect(diags).toHaveLength(0);
  });

  test("a pneumatic controller link is wrong for a solenoid actuator", () => {
    const diags = lintPid(
      `pid "Test"\nequip XV-1 : valve_control [actuator: solenoid]\ninst FIC-1 : cr_shared\n  controls XV-1\nline s1 from FIC-1 to XV-1.signal [type: pneumatic]`
    );
    expect(diags.some((d) => d.code === "PID_SIGNAL_TYPE_MISMATCH" && d.message.includes("should be 'electric'"))).toBe(true);
  });
});

describe("receivers and self-actuated loops", () => {
  const loop = (receiver: string, tail = "") =>
    `pid "Test"\nequip V-1 : vessel_v\nequip P-1 : pump_centrifugal\ninst TT-1 : field_discrete\n  measures V-1\ninst ${receiver}\nline s1 from TT-1 to ${receiver.split(" ")[0]} [type: electric]${tail}`;

  test.each([
    "R-101 : cr_shared",
    "PLC-1 : cr_plc",
    "DCS-1 : cr_computer",
    "X-1 : cr_discrete",
    "H-1 : local_shared",
    "AI-1 : field_discrete",
    "R-7 : field_discrete\n  controls P-1",
  ])("%s completes the measurement leg", (receiver) => {
    expect(lintPid(loop(receiver))).toEqual([]);
  });

  test("a transmitter wired only to another transmitter is still incomplete", () => {
    const diags = lintPid(loop("PT-9 : field_discrete"));
    expect(diags.map((d) => d.code)).toEqual(["PID_LOOP_INCOMPLETE"]);
    expect(diags[0]!.message).toContain("TT-1");
  });

  test("only a self-actuated controller may drive a pneumatic operator by capillary", () => {
    const valve = (category: string) => lintPid(
      `pid "Test"\nequip TV-1 : valve_control [actuator: piston]\ninst TC-1 : ${category}\n  controls TV-1\nline c from TC-1 to TV-1.signal [type: capillary]`
    ).map((d) => d.code);
    expect(valve("local_discrete")).toEqual([]);
    expect(valve("cr_shared")).toEqual(["PID_SIGNAL_TYPE_MISMATCH"]);
  });
});

describe("references", () => {
  const codes = (line: string) =>
    lintPid(`pid "Test"\nequip TK-1 : tank_atm\n${line}`).map((d) => [d.code, d.message] as const);

  test("plain names are off-page connections, not mistakes", () => {
    expect(codes("line a from SteamHeader to TK-1.top [type: process]")).toEqual([]);
    expect(codes("line a from source to TK-1.top [type: process]")).toEqual([]);
  });

  test.each(["TK-9", "Tank.out"])("%s is reported by name because it was meant to be declared", (ref) => {
    const [[code, message]] = codes(`line a from ${ref} to TK-1.top [type: process]`) as [readonly [string, string]];
    expect(code).toBe("PID_UNKNOWN_REFERENCE");
    expect(message).toContain(ref.split(".")[0]!);
  });

  test("a repeated ID is reported by name", () => {
    expect(codes("equip TK-1 : tank_atm")).toEqual([["PID_DUPLICATE_ID", expect.stringContaining("TK-1")]]);
  });
});

describe("equipment modifiers and named ports", () => {
  test("a valid filter drain and backwash port stay warning-free", () => {
    const diags = lintPid(
      `pid "Test"\nequip F-1 : filter\nequip S : tank_atm\nline d from F-1.drain to S.top [type: process_minor]\nline b from S.bottom to F-1.backwash [type: process_minor]`
    );
    expect(diags).toHaveLength(0);
  });

  test("a misspelled explicit port is visible instead of silently trusted", () => {
    const diags = lintPid(
      `pid "Test"\nequip F-1 : filter\nequip S : tank_atm\nline d from F-1.drian to S.top [type: process_minor]`
    );
    expect(diags.some((d) => d.code === "PID_UNKNOWN_PORT" && d.message.includes("F-1.drian"))).toBe(true);
  });

  test("unsupported actuator and fail values each produce a repair hint", () => {
    const diags = lintPid(
      `pid "Test"\nequip XV-1 : valve_control [actuator: servo, fail: sideways]`
    );
    expect(diags.some((d) => d.code === "PID_UNKNOWN_ACTUATOR")).toBe(true);
    expect(diags.some((d) => d.code === "PID_UNKNOWN_FAIL_POSITION")).toBe(true);
  });
});

describe("integration via parseResult", () => {
  test("warnings surface as diagnostics with status 'partial'", () => {
    const r = parseResult(
      `pid "Test"\nequip T-1 : tank_atm\ninst FT-1 : field_discrete\n  measures L1`
    );
    expect(r.ok).toBe(true);
    expect(r.status).toBe("partial");
    expect(r.diagnostics.some((d) => d.code === "PID_LOOP_INCOMPLETE")).toBe(true);
  });

  test("a clean diagram stays 'valid'", () => {
    const r = parseResult(
      `pid "Test"\ninst FT-1 : field_discrete\n  measures L1\ninst FIC-1 : cr_shared\nline s1 from FT-1 to FIC-1 [type: electric]`
    );
    expect(r.status).toBe("valid");
    expect(r.diagnostics).toHaveLength(0);
  });
});
