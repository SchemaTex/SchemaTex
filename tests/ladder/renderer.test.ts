import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { checkSvgIntegrity } from "../../scripts/visual-eval/svg-integrity";
import type { LadderItem } from "../../src/diagrams/ladder/model";
import { parseLadderDSL } from "../../src/diagrams/ladder/parser";
import { renderLadder } from "../../src/diagrams/ladder/renderer";
import { auditSvg, paintedText } from "./svg-audit";

const CASES = new URL("../../visual-eval/cases/", import.meta.url);
const caseIds = readdirSync(CASES).filter(
  (id) => /^(synth-)?ladder-/.test(id) && existsSync(new URL(`${id}/source.sx`, CASES)),
);

const EDGE_CASES: Record<string, string> = {
  "every block type": `ladder "Blocks"
rung 1 "Timers and counters":
  XIC(Run)
  TON(T1, IN=Enable, PT=T#5s, ET=ElapsedTimeSinceStart, name="On delay")
  TOFF(T2, PT=30s, name="Off delay")
  TP(T3, PT=500ms, name="Pulse")
rung 2:
  CTU(C1, PV=24, CV=0, R=Reset, name="A counter with a rather long description")
  CTD(C2, PV=24)
  CTUD(C3, CU=In, CD=Out, R=Reset, LD=Load, PV=500, CV=0)
rung 3:
  ADD(Total_Pallets, name="Total_Pallets := Total_Pallets + 1")
  SUB(Net, IN1=gross_weight_kg, IN2=tare_weight_kg)
  MUL(Area, name="Area := (Width + 2) * (Height - 2) * Scale_Factor_From_Recipe / 1000")
  DIV(Average)
  MOV(Speed, IN1=setpoint, name="Copy setpoint")
  OTE(Done)`,
  "every comparator": `ladder "Compare"
rung 1:
  GEQ(Total_Units, name="Total_Units >= 1000")
  LEQ(L, IN1=pressure_actual_bar, IN2=pressure_maximum_bar)
  EQU(E, IN2=5)
  NEQ(N, 7)
  GRT(G, IN1=a, IN2=b, name="Greater")
  LES(S, SP=12)
  OTE(Alarm)`,
  "output branches and nested OR": `ladder "Branches"
rung 1:
  XIC(Run)
  parallel:
    branch:
      XIC(Fast)
      OTE(HighSpeed, "OUT 1", name="High speed")
    branch:
      TON(Ramp, PT=5s)
      OTE(Ready_For_Production_Lamp, "OUT 2")
    branch:
      MOV(Speed, IN1=setpoint)
rung 2:
  parallel:
    branch:
      XIC(A)
      parallel:
        branch:
          XIC(B, "IN 1.0")
        branch:
          XIC(C, "IN 1.1", name="Alternative")
      XIC(D)
    branch:
      XIC(E, "IN 2.0")
  OTL(G)
  OTU(H)`,
  "long tags, CJK and a wide rung number": `ladder "一條非常長的標題，用來確認標題在兩條電源軌之間會自動換行，而不是超出畫布邊界或被裁切掉，並且保持置中"
rung 1234567 "緊急停止（主控盤、操作側、維修側）全部正常，且安全門鎖定、光柵未遮斷、氣壓正常、伺服無異常時，允許自動運轉；任一條件失效立即切斷輸出，並需人工復歸。":
  XIC(X0, name="緊急停止按鈕（主控盤）正常閉合信號，斷線時亦視為停止")
  XIO(Plant.Area51.Line3.Cell7.Robot2.Gripper.VacuumSensor.LowAlarm, name="Vakuumüberwachungssensor")
  TON(T0, PT=200ms, name="定位防抖延遲計時器")
  OTE(Y0, name="Pump #1 // <high> & dry")`,
};

function sourceOf(id: string): string {
  return readFileSync(new URL(`${id}/source.sx`, CASES), "utf8");
}

function authoredText(items: LadderItem[]): string[] {
  return items.flatMap((item) => {
    if ("parallel" in item) return item.parallel.flatMap((branch) => authoredText(branch.elements));
    if (item.elementType === "function_block") return [item.tag, ...Object.values(item.params).map(String)];
    return [item.tag, item.name ?? "", item.address ?? ""];
  });
}

test("the ten target cases are all present", () => {
  expect(caseIds).toEqual(
    expect.arrayContaining([
      "synth-ladder-nested-parallel-interlock",
      "synth-ladder-iec-timer-counter-math",
      "synth-ladder-multilingual-long-tags",
      "synth-ladder-12rung-pump-station-scale",
      "ladder-professional-2026-09-20-subroutines",
      "ladder-professional-2026-09-20-vision-trigger",
      "ladder-batch-counter-packaging",
      "ladder-conveyor-start-stop-jog",
      "ladder-safety-gate-interlock",
      "ladder-weekly-2026-09-20-conveyor-interlocks",
    ]),
  );
});

describe.each([
  ...caseIds.map((id): [string, string] => [id, sourceOf(id)]),
  ...Object.entries(EDGE_CASES),
])("%s", (_, source) => {
  test.each(["default", "dark", "monochrome"])("%s theme: valid SVG with no collisions", (theme) => {
    const svg = renderLadder(parseLadderDSL(source), { theme });
    expect(checkSvgIntegrity(svg).violations).toEqual([]);
    expect(auditSvg(svg)).toEqual([]);
  });

  test("paints every authored word", () => {
    const ast = parseLadderDSL(source);
    const painted = paintedText(renderLadder(ast));
    const authored = [
      ast.title ?? "",
      ...ast.rungs.flatMap((rung) => [rung.comment ?? "", ...authoredText(rung.elements)]),
    ];
    for (const words of authored) expect(painted).toContain(words.replace(/\s+/g, ""));
  });
});

test("the audit reports the collisions it is there to catch", () => {
  const svg = renderLadder(parseLadderDSL(`ladder "T"\nrung 1 "Comment":\n  XIC(A)\n  TON(B, PT=5s)\n  OTE(C)`));
  const move = (label: string, x: number): string =>
    svg.replace(new RegExp(`<text x="[^"]*"([^>]*>${label}</text>)`), `<text x="${x}"$1`);
  const rail = Number(svg.match(/<line x1="([\d.]+)"[^>]*lt-ladder-rail/)![1]);
  const blockX = Number(svg.match(/<rect x="([\d.]+)"[^>]*class="lt-ladder-fb"/)![1]);
  expect(auditSvg(move("A", rail))).toContain("text on rail: A");
  expect(auditSvg(move("5s", blockX + 4))).toContain("text on block border: 5s");
  expect(auditSvg(move("PT", blockX + 60)).join()).toMatch(/text on text: PT|text on text: 5s/);
  expect(auditSvg(move("C", -20))).toContain("outside viewBox: C");
});

test("dark theme paints its own background and no light-theme colours", () => {
  const svg = renderLadder(parseLadderDSL(EDGE_CASES["every block type"]!), { theme: "dark" });
  expect(svg).toMatch(/<rect x="0" y="0"[^>]*class="lt-ladder-bg"/);
  expect(svg).toContain(".lt-ladder-bg { fill: #0f172a; }");
  expect(svg).not.toMatch(/#(?:222222|111111|000000|000|333)\b|\b(?:black|white)\b/i);
});

test("the parameter key `name` is never painted as a label", () => {
  const svg = renderLadder(parseLadderDSL(`ladder\nrung 1:\n  TON(T, PT=5s, name="Purge Delay")\n  GEQ(U, name="U >= 5")`));
  expect(svg).not.toContain(">name</text>");
  expect(svg).toContain(">Purge Delay</text>");
});
