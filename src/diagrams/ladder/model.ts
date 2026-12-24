import type { LadderElement, LadderFBType } from "../../core/types";

/**
 * The rung tree the layout works on. It is the core `LadderAST` with one
 * widening: a branch may itself contain a parallel group. Every `LadderAST`
 * is a valid `LadderTree`.
 */
export interface LadderParallel {
  parallel: LadderSeries[];
}
export type LadderItem = LadderElement | LadderParallel;
export interface LadderSeries {
  elements: LadderItem[];
}
export interface LadderTreeRung extends LadderSeries {
  number: number;
  comment?: string;
}
export interface LadderTree {
  title?: string;
  rungs: LadderTreeRung[];
}

const COMPARE_TYPES: ReadonlySet<LadderFBType> = new Set<LadderFBType>([
  "EQU", "NEQ", "GRT", "LES", "GEQ", "LEQ",
]);
const MATH_TYPES: ReadonlySet<LadderFBType> = new Set<LadderFBType>([
  "ADD", "SUB", "MUL", "DIV", "MOV",
]);

export function isCompare(type: LadderFBType): boolean {
  return COMPARE_TYPES.has(type);
}

export function isMath(type: LadderFBType): boolean {
  return MATH_TYPES.has(type);
}

/** IEC 61131-3 pins that carry the rung's power flow through a block. */
export function powerPins(type: LadderFBType): { in: string; out: string } {
  switch (type) {
    case "TON":
    case "TOFF":
    case "TP":
      return { in: "IN", out: "Q" };
    case "CTU":
      return { in: "CU", out: "Q" };
    case "CTD":
      return { in: "CD", out: "Q" };
    case "CTUD":
      return { in: "CU", out: "QU" };
    default:
      return { in: "EN", out: "ENO" };
  }
}

function isBlock(item: LadderItem): boolean {
  return !("parallel" in item) && item.elementType === "function_block" && !isCompare(item.fbType);
}

function isCoil(item: LadderItem): boolean {
  return !("parallel" in item) && item.elementType === "coil";
}

/** Every branch of the group ends in an output, so the group itself is one. */
function isOutputGroup(item: LadderItem): boolean {
  return (
    "parallel" in item &&
    item.parallel.length > 0 &&
    item.parallel.every((branch) => {
      const last = branch.elements.at(-1);
      return last !== undefined && (isCoil(last) || isBlock(last) || isOutputGroup(last));
    })
  );
}

/**
 * Index where the trailing run of outputs starts. Blocks count as outputs only
 * when no coil follows: in `XIC, TON, OTE` the timer still feeds the coil.
 */
export function outputStart(items: LadderItem[]): number {
  const last = items.at(-1);
  if (!last) return 0;
  const isOutput = isBlock(last)
    ? isBlock
    : (item: LadderItem): boolean => isCoil(item) || isOutputGroup(item);
  let start = items.length;
  while (start > 0 && isOutput(items[start - 1]!)) start--;
  return start;
}
