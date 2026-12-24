import type { LadderCoil, LadderContact, LadderElement, LadderFunctionBlock } from "../../core/types";
import {
  isCompare,
  isMath,
  outputStart,
  powerPins,
  type LadderItem,
  type LadderParallel,
  type LadderTree,
  type LadderTreeRung,
} from "./model";
import { textWidth, wrapBalanced, wrapCaption, wrapText, type TextRole } from "./typography";

const SYMBOL_WIDTH = 32;
const SYMBOL_HEIGHT = 24;
const COMPARE_WIDTH = 44;
/** Clearance between an element's widest text and the edge of its slot. */
const SLOT_PAD = 6;
/** Bare wire between neighbouring slots. */
const SLOT_GAP = 14;
/** Bare wire between a rail (or branch bus) and the nearest slot. */
const EDGE_GAP = 14;
const BRANCH_GAP = 16;
const LABEL_LINE = 13;

/** Height of the opcode band at the top of a function block. */
export const BLOCK_HEADER = 20;
const BLOCK_ROW = 15;
const BLOCK_PAD_X = 8;
const BLOCK_PAD_BOTTOM = 7;
const BLOCK_COLUMN_GAP = 16;
const BLOCK_MIN_WIDTH = 84;
/** Formulas and operand values stay on one line up to this width. */
const FORMULA_MEASURE = 210;

const MIN_LEFT_RAIL_X = 62;
const RIGHT_MARGIN = 28;
const TOP_MARGIN = 14;
const TITLE_LINE = 22;
const MIN_RAIL_SPAN = 360;
/** Rails widen up to this span to keep long comments and titles compact. */
const READING_SPAN = 640;

const COMMENT_INSET = 12;
const COMMENT_LINE = 16;
const COMMENT_PAD_Y = 5;
const RUNG_PAD_TOP = 14;
const RUNG_PAD_BOTTOM = 20;

export type LadderElementKind = "contact" | "coil" | "function_block" | "compare";

/** A single painted line of text. `x` is the anchor point, `y` the baseline. */
export interface LadderText {
  role: TextRole;
  text: string;
  x: number;
  y: number;
}

export interface LadderLayoutNode {
  id: string;
  rungIndex: number;
  element: LadderElement;
  kind: LadderElementKind;
  /** Element body, excluding its labels. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Y of the wire the element sits on. */
  rungY: number;
  texts: LadderText[];
}

export interface LadderLayoutWire {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface LadderLayoutRung {
  rung: LadderTreeRung;
  index: number;
  /** Y of the rung's main wire. */
  y: number;
  top: number;
  height: number;
  number: LadderText;
  /** Comment band spanning rail to rail; absent when the rung has no comment. */
  comment?: { y: number; height: number; lines: LadderText[] };
}

export interface LadderLayoutResult {
  width: number;
  height: number;
  leftRailX: number;
  rightRailX: number;
  railTop: number;
  railBottom: number;
  title: LadderText[];
  rungs: LadderLayoutRung[];
  nodes: LadderLayoutNode[];
  wires: LadderLayoutWire[];
}

// ─── Measurement ─────────────────────────────────────────────

interface Extent {
  /** Horizontal slot, text included. */
  width: number;
  /** Space needed over / under the wire. */
  above: number;
  below: number;
}

/** An element measured around the point where its centre meets the wire. */
interface MeasuredElement extends Extent {
  kind: "element";
  element: LadderElement;
  body: { width: number; height: number; top: number };
  texts: LadderText[];
}

interface MeasuredSeries extends Extent {
  items: Measured[];
  /** Items from here on are packed against the output column. */
  outputFrom: number;
}

interface MeasuredGroup extends Extent {
  kind: "group";
  branches: MeasuredSeries[];
  /** Wire Y of each branch relative to the first, which stays on the rung. */
  offsets: number[];
}

type Measured = MeasuredElement | MeasuredGroup;

function evenCeil(value: number): number {
  return Math.ceil(value / 2) * 2;
}

/** Stack caption lines upward from a body top, nearest line last. */
function stackAbove(bodyTop: number, lines: Array<[TextRole, string]>): LadderText[] {
  return lines.map(([role, text], i) => ({
    role,
    text,
    x: 0,
    y: bodyTop - 5 - (lines.length - 1 - i) * LABEL_LINE,
  }));
}

function stackBelow(bodyBottom: number, lines: Array<[TextRole, string]>): LadderText[] {
  return lines.map(([role, text], i) => ({ role, text, x: 0, y: bodyBottom + 11 + i * LABEL_LINE }));
}

function caption(name: string | undefined, tag: string, measure = 0): Array<[TextRole, string]> {
  const lines = name ? wrapCaption(name, Math.max(measure, textWidth("tag", tag))) : [];
  return [...lines.map((line): [TextRole, string] => ["name", line]), ["tag", tag]];
}

function finishElement(
  element: LadderElement,
  body: MeasuredElement["body"],
  outside: LadderText[],
  inside: LadderText[] = [],
): MeasuredElement {
  const widest = Math.max(body.width, ...outside.map((t) => textWidth(t.role, t.text)));
  return {
    kind: "element",
    element,
    body,
    texts: [...outside, ...inside],
    width: evenCeil(widest) + 2 * SLOT_PAD,
    above: Math.max(-body.top, ...outside.map((t) => 10 - t.y)),
    below: Math.max(body.top + body.height, ...outside.map((t) => t.y + 3)),
  };
}

function measureSymbol(element: LadderContact | LadderCoil): MeasuredElement {
  const body = { width: SYMBOL_WIDTH, height: SYMBOL_HEIGHT, top: -SYMBOL_HEIGHT / 2 };
  const address = element.address && element.address !== element.tag ? element.address : undefined;
  return finishElement(element, body, [
    ...stackAbove(body.top, caption(element.name, element.tag)),
    ...stackBelow(SYMBOL_HEIGHT / 2, address ? [["address", address]] : []),
  ]);
}

/** `name` and `address` are labels; everything else in `params` is an operand. */
function splitParams(block: LadderFunctionBlock): {
  name?: string;
  address?: string;
  operands: Array<[string, string]>;
} {
  const operands: Array<[string, string]> = [];
  let name: string | undefined;
  let address: string | undefined;
  for (const [key, raw] of Object.entries(block.params)) {
    const value = String(raw);
    if (key.toLowerCase() === "name") name = value || undefined;
    else if (key.toLowerCase() === "address") address = value !== block.tag ? value : undefined;
    else operands.push([key, value]);
  }
  return { name, address, operands };
}

function measureCompare(block: LadderFunctionBlock): MeasuredElement {
  const { name, address, operands } = splitParams(block);
  const body = { width: COMPARE_WIDTH, height: SYMBOL_HEIGHT, top: -SYMBOL_HEIGHT / 2 };
  // IN1 reads above the symbol and IN2 below it, whatever order the DSL used.
  const above = operands.filter(([key, value]) => key.toUpperCase() === "IN1" && value !== block.tag);
  const below = operands.filter(([key]) => key.toUpperCase() === "IN2");
  const rest = operands.filter(([key]) => !/^IN[12]$/i.test(key));
  return finishElement(block, body, [
    ...stackAbove(body.top, [
      ...caption(name, block.tag, name && /[<>=≤≥≠]/.test(name) ? FORMULA_MEASURE : 0),
      ...above.map(([, value]): [TextRole, string] => ["operand", value]),
    ]),
    ...stackBelow(SYMBOL_HEIGHT / 2, [
      ...below.map(([, value]): [TextRole, string] => ["operand", value]),
      ...rest.map(([key, value]): [TextRole, string] => ["operand", `${key} = ${value}`]),
      ...(address ? [["address", address] as [TextRole, string]] : []),
    ]),
  ]);
}

const EXPRESSION = /=|[+*×÷]|\s[-/]\s/;

function measureBlock(block: LadderFunctionBlock): MeasuredElement {
  const { name, address, operands } = splitParams(block);
  const pins = powerPins(block.fbType);
  // A formula such as `Total := Total + 1` is what the block does, so it goes
  // inside the box; any other name is a caption over the tag.
  const formula = name && isMath(block.fbType) && EXPRESSION.test(name) ? name : undefined;
  const formulaLines = formula ? wrapText("expression", formula, FORMULA_MEASURE) : [];

  // An operand on the power pin (`IN=Enable`) shares the pin row.
  const enable = operands.find(([key]) => key.toUpperCase() === pins.in);
  const rows = operands
    .filter((operand) => operand !== enable)
    .map(([key, value]) => ({ key, lines: wrapText("paramValue", value, FORMULA_MEASURE) }));

  const pinOutWidth = textWidth("pinOut", pins.out);
  const enableWidth = enable ? textWidth("paramValue", enable[1]) + BLOCK_COLUMN_GAP : 0;
  const inner = Math.max(
    textWidth("blockType", block.fbType),
    textWidth("pinIn", pins.in) + BLOCK_COLUMN_GAP + enableWidth + pinOutWidth,
    ...formulaLines.map((line) => textWidth("expression", line)),
    ...rows.map(
      (row) =>
        textWidth("paramName", row.key) +
        BLOCK_COLUMN_GAP +
        Math.max(...row.lines.map((line) => textWidth("paramValue", line))),
    ),
  );
  const width = Math.max(BLOCK_MIN_WIDTH, evenCeil(inner) + 2 * BLOCK_PAD_X);
  const rowCount = 1 + formulaLines.length + rows.reduce((sum, row) => sum + Math.max(1, row.lines.length), 0);
  // The wire enters at the power pin row, directly under the header.
  const top = -(BLOCK_HEADER + BLOCK_ROW / 2 + 2);
  const height = BLOCK_HEADER + 4 + rowCount * BLOCK_ROW + BLOCK_PAD_BOTTOM - 2;

  const left = -width / 2 + BLOCK_PAD_X;
  const right = width / 2 - BLOCK_PAD_X;
  const inside: LadderText[] = [
    { role: "blockType", text: block.fbType, x: left, y: top + 14.5 },
    { role: enable ? "paramName" : "pinIn", text: enable?.[0] ?? pins.in, x: left, y: 3.5 },
    { role: "pinOut", text: pins.out, x: right, y: 3.5 },
  ];
  if (enable) {
    inside.push({ role: "paramValue", text: enable[1], x: right - pinOutWidth - BLOCK_COLUMN_GAP, y: 3.5 });
  }
  let baseline = 3.5 + BLOCK_ROW;
  for (const line of formulaLines) {
    inside.push({ role: "expression", text: line, x: left, y: baseline });
    baseline += BLOCK_ROW;
  }
  for (const row of rows) {
    inside.push({ role: "paramName", text: row.key, x: left, y: baseline });
    for (const line of row.lines) {
      inside.push({ role: "paramValue", text: line, x: right, y: baseline });
      baseline += BLOCK_ROW;
    }
    if (row.lines.length === 0) baseline += BLOCK_ROW;
  }

  return finishElement(
    block,
    { width, height, top },
    [
      ...stackAbove(top, caption(formula ? undefined : name, block.tag)),
      ...stackBelow(top + height, address ? [["address", address]] : []),
    ],
    inside,
  );
}

function measureElement(element: LadderElement): MeasuredElement {
  if (element.elementType !== "function_block") return measureSymbol(element);
  return isCompare(element.fbType) ? measureCompare(element) : measureBlock(element);
}

/** The run ending at the right rail: its last item sits in the output column. */
interface OutputColumn {
  coilWidth: number;
}

function lastCoil(items: LadderItem[]): LadderCoil[] {
  const last = items.at(-1);
  if (!last || outputStart(items) === items.length) return [];
  if ("parallel" in last) return last.parallel.flatMap((branch) => lastCoil(branch.elements));
  return last.elementType === "coil" ? [last] : [];
}

function terminalDepth(items: LadderItem[]): number {
  const last = items.at(-1);
  if (!last || !("parallel" in last) || outputStart(items) === items.length) return 0;
  return 1 + Math.max(...last.parallel.map((branch) => terminalDepth(branch.elements)));
}

function measureItem(item: LadderItem, column?: OutputColumn): Measured {
  if ("parallel" in item) return measureGroup(item, column);
  const measured = measureElement(item);
  return column && item.elementType === "coil" ? { ...measured, width: column.coilWidth } : measured;
}

function seriesWidth(widths: number[]): number {
  return widths.reduce((sum, w) => sum + w, 0) + SLOT_GAP * Math.max(0, widths.length - 1);
}

function measureSeries(items: LadderItem[], column?: OutputColumn): MeasuredSeries {
  const outputFrom = column ? outputStart(items) : items.length;
  const measured = items.map((item, i) =>
    measureItem(item, i === items.length - 1 && outputFrom < items.length ? column : undefined),
  );
  return {
    items: measured,
    outputFrom,
    width: items.length > 0 ? seriesWidth(measured.map((m) => m.width)) : SYMBOL_WIDTH,
    above: Math.max(4, ...measured.map((m) => m.above)),
    below: Math.max(4, ...measured.map((m) => m.below)),
  };
}

function measureGroup(group: LadderParallel, column?: OutputColumn): MeasuredGroup {
  const branches = group.parallel.map((branch) => measureSeries(branch.elements, column));
  if (!column) {
    // Line up the n-th element of every branch so OR alternatives read as a grid.
    const columns: number[] = [];
    for (const branch of branches) {
      branch.items.forEach((item, i) => {
        columns[i] = Math.max(columns[i] ?? 0, item.width);
      });
    }
    for (const branch of branches) {
      branch.items.forEach((item, i) => {
        if (item.kind === "element") item.width = columns[i]!;
      });
      branch.width = Math.max(branch.width, seriesWidth(columns.slice(0, branch.items.length)));
    }
  }
  const offsets: number[] = [];
  branches.forEach((branch, i) => {
    const previous = branches[i - 1];
    offsets.push(previous ? offsets[i - 1]! + Math.ceil(previous.below + BRANCH_GAP + branch.above) : 0);
  });
  return {
    kind: "group",
    branches,
    offsets,
    width: Math.max(SYMBOL_WIDTH, ...branches.map((b) => b.width)) + (column ? EDGE_GAP : 2 * EDGE_GAP),
    above: branches[0]?.above ?? 4,
    below: (offsets.at(-1) ?? 0) + (branches.at(-1)?.below ?? 4),
  };
}

// ─── Placement ───────────────────────────────────────────────

interface Canvas {
  rungIndex: number;
  nodes: LadderLayoutNode[];
  wires: LadderLayoutWire[];
}

function wire(canvas: Canvas, x1: number, y1: number, x2: number, y2: number): void {
  if (x1 !== x2 || y1 !== y2) canvas.wires.push({ x1, y1, x2, y2 });
}

function elementKind(element: LadderElement): LadderElementKind {
  if (element.elementType !== "function_block") return element.elementType;
  return isCompare(element.fbType) ? "compare" : "function_block";
}

function placeElement(canvas: Canvas, m: MeasuredElement, id: string, slotX: number, y: number): [number, number] {
  const cx = slotX + m.width / 2;
  const x = cx - m.body.width / 2;
  canvas.nodes.push({
    id,
    rungIndex: canvas.rungIndex,
    element: m.element,
    kind: elementKind(m.element),
    x,
    y: y + m.body.top,
    width: m.body.width,
    height: m.body.height,
    rungY: y,
    texts: m.texts.map((t) => ({ ...t, x: t.x + cx, y: t.y + y })),
  });
  return [x, x + m.body.width];
}

/** Where a terminal series ends: slots stop at `outputX`, its wire at `endX`. */
interface Terminal {
  outputX: number;
  endX: number;
}

function placeGroup(
  canvas: Canvas,
  group: MeasuredGroup,
  id: string,
  x: number,
  y: number,
  terminal?: Terminal,
): [number, number] {
  const endX = terminal ? terminal.endX - EDGE_GAP : x + group.width;
  group.branches.forEach((branch, i) => {
    placeSeries(canvas, branch, `${id}_B${i}`, x, y + group.offsets[i]!, terminal ? { ...terminal, endX } : { outputX: endX, endX });
  });
  const bottom = y + (group.offsets.at(-1) ?? 0);
  wire(canvas, x, y, x, bottom);
  wire(canvas, endX, y, endX, bottom);
  return [x, endX];
}

/** Lay a series between two bus/rail positions and wire it end to end. */
function placeSeries(
  canvas: Canvas,
  series: MeasuredSeries,
  id: string,
  startX: number,
  y: number,
  terminal: Terminal,
): void {
  const { items, outputFrom } = series;
  const slots: number[] = [];
  let x = startX + EDGE_GAP;
  for (let i = 0; i < outputFrom; i++) {
    slots[i] = x;
    x += items[i]!.width + SLOT_GAP;
  }
  const inputsEnd = x;
  x = terminal.outputX;
  for (let i = items.length - 1; i >= outputFrom; i--) {
    slots[i] = x - items[i]!.width;
    x = slots[i]! - SLOT_GAP;
  }

  let from = startX;
  items.forEach((item, i) => {
    const isLastOutput = i === items.length - 1 && i >= outputFrom;
    let ports: [number, number];
    if (item.kind === "element") {
      ports = placeElement(canvas, item, `${id}_E${i}`, slots[i]!, y);
    } else if (isLastOutput) {
      // Branches with their own conditions open right after the shared logic;
      // branches of bare outputs stay next to the output column.
      const hasInputs = item.branches.some((branch) => branch.outputFrom > 0);
      const openAt = hasInputs && i === outputFrom ? inputsEnd : slots[i]!;
      ports = placeGroup(canvas, item, `${id}_P${i}`, openAt, y, terminal);
    } else {
      ports = placeGroup(canvas, item, `${id}_P${i}`, slots[i]!, y);
    }
    wire(canvas, from, y, ports[0], y);
    from = ports[1];
  });
  wire(canvas, from, y, terminal.endX, y);
}

function centredTitle(title: string | undefined, centreX: number, maxWidth: number): LadderText[] {
  if (!title) return [];
  return wrapBalanced("title", title, maxWidth).map((text, i) => ({
    role: "title",
    text,
    x: centreX,
    y: TOP_MARGIN + 14 + i * TITLE_LINE,
  }));
}

function rungLabel(rung: LadderTreeRung): string {
  return `Rung ${String(rung.number).padStart(3, "0")}`;
}

export function layoutLadder(ast: LadderTree): LadderLayoutResult {
  const coilWidth = Math.max(
    SYMBOL_WIDTH,
    ...ast.rungs.flatMap((rung) => lastCoil(rung.elements).map((coil) => measureElement(coil).width)),
  );
  // Output groups close on their own bus inside the rail; every rung reserves
  // that room so all outputs share one column.
  const outputInset =
    EDGE_GAP * (1 + Math.max(0, ...ast.rungs.map((rung) => terminalDepth(rung.elements))));

  const measured = ast.rungs.map((rung) => measureSeries(rung.elements, { coilWidth }));

  const leftRailX = Math.max(
    MIN_LEFT_RAIL_X,
    ...ast.rungs.map((rung) => Math.ceil(textWidth("rungNumber", rungLabel(rung))) + 16),
  );
  const span = Math.max(
    MIN_RAIL_SPAN,
    ...measured.map((series) => EDGE_GAP + series.width + SLOT_GAP + outputInset),
    ...ast.rungs.map((rung) =>
      Math.min(READING_SPAN, evenCeil(textWidth("comment", rung.comment ?? "")) + 2 * COMMENT_INSET + 16),
    ),
    Math.min(READING_SPAN, evenCeil(textWidth("title", ast.title ?? ""))),
  );
  const rightRailX = leftRailX + span;
  const width = rightRailX + RIGHT_MARGIN;

  const title = centredTitle(ast.title, (leftRailX + rightRailX) / 2, span);
  const railTop = TOP_MARGIN + (title.length > 0 ? title.length * TITLE_LINE + 8 : 0);

  const nodes: LadderLayoutNode[] = [];
  const wires: LadderLayoutWire[] = [];
  const rungs: LadderLayoutRung[] = [];
  let top = railTop;

  ast.rungs.forEach((rung, index) => {
    const series = measured[index]!;
    const lines = rung.comment ? wrapText("comment", rung.comment, span - 2 * COMMENT_INSET) : [];
    const bandHeight = lines.length > 0 ? lines.length * COMMENT_LINE + 2 * COMMENT_PAD_Y : 0;
    const y = Math.round(top + bandHeight + RUNG_PAD_TOP + series.above);
    const height = y + Math.ceil(series.below) + RUNG_PAD_BOTTOM - top;

    placeSeries({ rungIndex: index, nodes, wires }, series, `R${rung.number}`, leftRailX, y, {
      outputX: rightRailX - outputInset,
      endX: rightRailX,
    });

    rungs.push({
      rung,
      index,
      y,
      top,
      height,
      number: { role: "rungNumber", text: rungLabel(rung), x: leftRailX - 8, y: y + 3.5 },
      comment:
        lines.length > 0
          ? {
              y: top,
              height: bandHeight,
              lines: lines.map((text, i) => ({
                role: "comment",
                text,
                x: leftRailX + COMMENT_INSET,
                y: top + COMMENT_PAD_Y + 12 + i * COMMENT_LINE,
              })),
            }
          : undefined,
    });
    top += height;
  });

  return {
    width,
    height: top + TOP_MARGIN,
    leftRailX,
    rightRailX,
    railTop,
    railBottom: top,
    title,
    rungs,
    nodes,
    wires,
  };
}
