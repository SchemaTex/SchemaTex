import { describe, expect, test } from "vitest";
import { layoutLadder, type LadderLayoutNode, type LadderLayoutResult } from "../../src/diagrams/ladder/layout";
import type { LadderItem } from "../../src/diagrams/ladder/model";
import { parseLadderDSL } from "../../src/diagrams/ladder/parser";

function layout(body: string): LadderLayoutResult {
  return layoutLadder(parseLadderDSL(`ladder "T"\n${body}`));
}

function find(result: LadderLayoutResult, tag: string): LadderLayoutNode {
  const node = result.nodes.find((n) => n.element.tag === tag);
  if (!node) throw new Error(`No element tagged ${tag}`);
  return node;
}

const centre = (node: LadderLayoutNode): number => node.x + node.width / 2;

/** Points where a horizontal wire run stops without meeting anything. */
function looseEnds(result: LadderLayoutResult): string[] {
  const buses = result.wires.filter((w) => w.x1 === w.x2);
  return result.wires
    .filter((w) => w.y1 === w.y2)
    .flatMap((w) => [[w.x1, w.y1], [w.x2, w.y2]] as Array<[number, number]>)
    .filter(
      ([x, y]) =>
        x !== result.leftRailX &&
        x !== result.rightRailX &&
        !buses.some((b) => b.x1 === x && y >= b.y1 && y <= b.y2) &&
        !result.nodes.some((n) => n.rungY === y && (n.x === x || n.x + n.width === x)),
    )
    .map(([x, y]) => `${x},${y}`);
}

describe("output column", () => {
  test("terminal coils share one column beside the right rail, whatever precedes them", () => {
    const result = layout(`rung 1:
  XIC(A)
  OTE(Short)
rung 2:
  XIC(A)
  XIO(B)
  TON(T, PT=5s)
  OTL(A_Much_Longer_Output_Tag)
rung 3:
  XIC(A)
  parallel:
    branch:
      OTE(P1)
    branch:
      XIC(C)
      OTU(P2)`);
    const coils = ["Short", "A_Much_Longer_Output_Tag", "P1", "P2"].map((tag) => centre(find(result, tag)));
    expect(new Set(coils).size).toBe(1);
    for (const input of result.nodes.filter((n) => n.kind === "contact")) {
      expect(centre(input)).toBeLessThan(coils[0]!);
    }
    expect(looseEnds(result)).toEqual([]);
  });

  test("a timer feeding a coil stays with the logic; a terminal block goes right", () => {
    const result = layout(`rung 1:
  XIC(A)
  TON(Feeding, PT=5s)
  OTE(A_Coil)
rung 2 "${"long comment ".repeat(8)}":
  XIC(A)
  CTU(Terminal, PV=5)`);
    const middle = (result.leftRailX + result.rightRailX) / 2;
    expect(centre(find(result, "Feeding"))).toBeLessThan(middle);
    expect(centre(find(result, "Terminal"))).toBeGreaterThan(middle);
  });

  test("consecutive outputs keep their order", () => {
    const result = layout(`rung 1:\n  XIC(A)\n  RES(R1)\n  RES(R2)\n  OTE(R3)`);
    const xs = ["A", "R1", "R2", "R3"].map((tag) => find(result, tag).x);
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
  });
});

describe("branches", () => {
  test("the first branch continues the rung and the others hang below it", () => {
    const result = layout(`rung 1:
  parallel:
    branch:
      XIC(A)
    branch:
      XIC(B, name="A caption that needs more than a single line")
    branch:
      XIC(C)
  OTE(Y)`);
    expect(find(result, "A").rungY).toBe(find(result, "Y").rungY);
    expect(find(result, "B").rungY).toBeGreaterThan(find(result, "A").rungY);
    expect(find(result, "C").rungY).toBeGreaterThan(find(result, "B").rungY);
    expect(looseEnds(result)).toEqual([]);
  });

  test("series elements line up in columns across branches", () => {
    const result = layout(`rung 1:
  parallel:
    branch:
      XIC(A)
      XIC(Long_Tag_In_The_Second_Column)
    branch:
      XIC(Long_Tag_In_The_First_Column)
      XIC(D)
  OTE(Y)`);
    expect(centre(find(result, "A"))).toBe(centre(find(result, "Long_Tag_In_The_First_Column")));
    expect(centre(find(result, "D"))).toBe(centre(find(result, "Long_Tag_In_The_Second_Column")));
  });

  test("a nested group stays inside its branch", () => {
    const source = `rung 1:
  parallel:
    branch:
      XIC(A)
      parallel:
        branch:
          XIC(B)
        branch:
          XIC(C)
      XIC(D)
    branch:
      XIC(E)
  OTE(Y)`;
    const [outer, coil] = parseLadderDSL(`ladder\n${source}`).rungs[0]!.elements as LadderItem[];
    expect(coil).toMatchObject({ tag: "Y" });
    expect(outer).toMatchObject({
      parallel: [
        {
          elements: [
            { tag: "A" },
            { parallel: [{ elements: [{ tag: "B" }] }, { elements: [{ tag: "C" }] }] },
            { tag: "D" },
          ],
        },
        { elements: [{ tag: "E" }] },
      ],
    });
    const result = layout(source);
    expect(find(result, "E").rungY).toBeGreaterThan(find(result, "C").rungY);
    expect(looseEnds(result)).toEqual([]);
  });

  test("contacts written directly under parallel: are alternatives, not a series", () => {
    const [group] = parseLadderDSL(`ladder\nrung 1:\n  parallel:\n    XIC(A)\n    branch:\n      XIC(B)\n  OTE(Y)`).rungs[0]!.elements;
    expect(group).toMatchObject({ parallel: [{ elements: [{ tag: "A" }] }, { elements: [{ tag: "B" }] }] });
  });
});

describe("function blocks", () => {
  test("grow with their content", () => {
    const small = find(layout("rung 1:\n  TON(T, PT=5s)"), "T");
    const wide = find(layout("rung 1:\n  TON(T, PT=Recipe_Purge_Time_Setpoint)"), "T");
    const tall = find(layout("rung 1:\n  TON(T, PT=5s, ET=0, R=x, M=y)"), "T");
    expect(wide.width).toBeGreaterThan(small.width);
    expect(tall.height).toBeGreaterThan(small.height);
  });

  test("a formula goes inside a math block; a description sits above it", () => {
    const y = (block: LadderLayoutNode, text: string): number => block.texts.find((t) => t.text === text)!.y;
    const formula = find(layout(`rung 1:\n  ADD(N, name="N := N + 1")`), "N");
    expect(y(formula, "N := N + 1")).toBeGreaterThan(formula.y);
    const described = find(layout(`rung 1:\n  MOV(N, IN1=5, name="Copy preset")`), "N");
    expect(y(described, "Copy preset")).toBeLessThan(described.y);
  });

  test.each([
    ["TON(T, Run, T#5s)", { IN: "Run", PT: "T#5s" }],
    ["CTU(T, 100)", { PV: "100" }],
    ["GEQ(T, 100)", { IN2: "100" }],
    ["TON(T, \"T4:0\", PT=5000)", { address: "T4:0", PT: 5000 }],
  ])("%s keeps its positional arguments", (source, params) => {
    expect(parseLadderDSL(`ladder\nrung 1:\n  ${source}`).rungs[0]!.elements[0]).toMatchObject({ params });
  });
});

describe("rungs", () => {
  test("a comment reserves its wrapped height above the elements", () => {
    const [short, long] = ["Short", "A much longer sentence about interlocks. ".repeat(6)].map(
      (comment) => layout(`rung 1 "${comment}":\n  XIC(A)\n  OTE(Y)`),
    ) as [LadderLayoutResult, LadderLayoutResult];
    const band = long.rungs[0]!.comment!;
    expect(band.lines.length).toBeGreaterThan(1);
    expect(find(long, "A").y - band.y).toBeGreaterThan(find(short, "A").y - short.rungs[0]!.comment!.y);
  });

  test("a rung without elements is a parse error, and a bare wire if built by hand", () => {
    expect(() => parseLadderDSL("ladder\nrung 1:\nrung 2:\n  OTE(Y)")).toThrow(/empty rung/);
    const result = layoutLadder({ rungs: [{ number: 1, elements: [] }] });
    expect(result.wires).toEqual([
      { x1: result.leftRailX, y1: result.rungs[0]!.y, x2: result.rightRailX, y2: result.rungs[0]!.y },
    ]);
  });

  test("comment markers inside quotes are text", () => {
    const rung = parseLadderDSL(`ladder\nrung 1:\n  XIC(A, name="Pump #1 // east") # trailing note`).rungs[0]!;
    expect(rung.elements).toMatchObject([{ tag: "A", name: "Pump #1 // east" }]);
  });
});
