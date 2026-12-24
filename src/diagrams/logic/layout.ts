import type { RouteDegradation } from "../../core/layout/orthogonal-router";
import type { LogicGateAST } from "../../core/types";
import { getGateGeometry, type GateGeometry } from "./symbols";
import { assignColumns, signalId } from "./columns";
import { placeRows, type RowItem, type RowLink } from "./rows";
import { routeLogicWires } from "./routing";
import { estimateTextWidth } from "../../core/text-metrics";

export interface LogicLayoutNode {
  id: string;
  kind: "input" | "gate" | "output";
  x: number;
  y: number;
  layer: number;
  geometry?: GateGeometry;
  gateType?: string;
  /** Original (unrecognised) gate token, set only when `gateType === "unknown"`. */
  rawType?: string;
  label: string;
  isActiveLow?: boolean;
  portWidth?: number;
}

export interface LogicLayoutWire {
  fromNode: string;
  fromX: number;
  fromY: number;
  toNode: string;
  toX: number;
  toY: number;
  isActiveLow?: boolean;
  path: string;
}

export interface LogicLayoutModule {
  id: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LogicLayoutResult {
  degradation?: RouteDegradation;
  width: number;
  height: number;
  nodes: LogicLayoutNode[];
  wires: LogicLayoutWire[];
  modules: LogicLayoutModule[];
}

const CHANNEL = 80; // minimum horizontal space between columns
const TRACK = 10; // extra channel width per signal turning in it
const STUB = 18; // straight run the router keeps beside every pin
const PORT_SIZE = 40; // input/output port pseudo-box width
const PORT_H = 30;
const ROW_MARGIN = 40; // half the gap between two gates, caption included
const PORT_MARGIN = 12; // half the gap between two port labels or lanes

/** Height of a group's title band. Wires never enter it. */
export const MODULE_HEADER = 24;
const MODULE_LABEL_SIZE = 11;
const MODULE_SIDE = 24;
const MODULE_TOP = MODULE_HEADER + 20;
const MODULE_BOTTOM = 44; // gate caption plus clearance
const MODULE_MARGIN = 20;

/** A group, one loose gate, or one input. */
interface Block {
  moduleId?: string;
  members: string[];
  first: number;
  last: number;
}

/** Side padding that keeps a group's title inside its frame. */
function frameSide(label: string, contentWidth: number): number {
  return Math.max(MODULE_SIDE, (estimateTextWidth(label, MODULE_LABEL_SIZE) + 28 - contentWidth) / 2);
}

const pathPoints = (path: string) =>
  [...path.matchAll(/[ML] ([\d.-]+),([\d.-]+)/g)].map(m => ({ x: +m[1]!, y: +m[2]! }));

/** Slide frame borders off wires that run along them. Titles stay put. */
function settleFrames(modules: LogicLayoutModule[], wires: LogicLayoutWire[]): void {
  const segments = wires.flatMap(w => {
    const points = pathPoints(w.path);
    return points.slice(1).map((b, i) => ({ a: points[i]!, b }));
  });
  const CLEARANCE = 5, SLIDE = 10;
  for (const m of modules) {
    /** Offset nearest zero whose border clears every parallel wire beside it. */
    const free = (vertical: boolean, at: number, from: number, to: number) => {
      const parallel = segments.flatMap(({ a, b }) => {
        const [p, q, across, other] = vertical ? [a.y, b.y, a.x, b.x] : [a.x, b.x, a.y, b.y];
        return across === other && Math.max(p, q) > from && Math.min(p, q) < to ? [across] : [];
      });
      const clearance = (offset: number) => Math.min(CLEARANCE, ...parallel.map(v => Math.abs(v - at - offset)));
      let best = 0;
      for (let step = 1; step <= SLIDE && clearance(best) < CLEARANCE; step++) {
        for (const offset of [step, -step]) if (clearance(offset) > clearance(best)) best = offset;
      }
      return best;
    };
    const left = free(true, m.x, m.y, m.y + m.height);
    const right = free(true, m.x + m.width, m.y, m.y + m.height);
    const bottom = free(false, m.y + m.height, m.x, m.x + m.width);
    m.x += left;
    m.width += right - left;
    m.height += bottom;
  }
}

export function layoutLogic(ast: LogicGateAST): LogicLayoutResult {
  const { order, column, links } = assignColumns(ast);
  const outputLayer = Math.max(0, ...column.values()) + 1;
  // Outputs get their own terminal ids: `output Y; Y = AND(A,B)` names both.
  const portOutputs = ast.outputs.map(o => ({ ...o, termId: `$out$${o.id}`, source: o.from }));

  const gateGeoms = new Map<string, GateGeometry>();
  const inputWidth = Math.max(PORT_SIZE, ...ast.inputs.map(input => estimateTextWidth(input.label, 13) + 20));
  for (const g of ast.gates) {
    const geometry = getGateGeometry(g.gateType, g.inputs.length);
    const rows = [...new Set(geometry.inputPins.map(pin => pin.y))].sort((a,b) => a - b);
    const spacing = Math.min(Infinity, ...rows.slice(1).map((y,i) => y - rows[i]!));
    if (spacing < 14) {
      const factor = Math.ceil(30 * 14 / spacing) / 30; // keeps the output pin on a whole pixel
      geometry.bodyScaleY = factor;
      geometry.height *= factor;
      geometry.inputPins = geometry.inputPins.map(pin => ({ ...pin, y: pin.y * factor }));
      geometry.outputPins = geometry.outputPins.map(pin => ({ ...pin, y: pin.y * factor }));
    }
    // Whole pixels throughout, so level pins give exactly straight wires.
    geometry.inputPins = geometry.inputPins.map(pin => ({ ...pin, y: Math.round(pin.y) }));
    if (ast.style === "iec") {
      geometry.inputPins = geometry.inputPins.map(pin => ({ ...pin, x: pin.y >= geometry.height ? pin.x : 0 }));
    }
    gateGeoms.set(g.id, geometry);
  }

  // Blocks: one per input, non-empty group and loose gate, in drawing order.
  const inputsOf = new Map(ast.gates.map(g => [g.id, g.inputs]));
  const moduleOf = new Map(ast.gates.map(g => [g.id, g.moduleId]));
  const moduleLabel = new Map((ast.modules ?? []).map(m => [m.id, m.label]));
  const blocks: Block[] = ast.inputs.map(i => ({ members: [i.id], first: 0, last: 0 }));
  const blockOf = new Map(blocks.map(block => [block.members[0]!, block]));
  const blockOfModule = new Map<string, Block>();
  for (const id of order) {
    const moduleId = moduleOf.get(id);
    let block = moduleId === undefined ? undefined : blockOfModule.get(moduleId);
    if (!block) {
      block = { moduleId, members: [], first: Infinity, last: 0 };
      blocks.push(block);
      if (moduleId !== undefined) blockOfModule.set(moduleId, block);
    }
    block.members.push(id);
    block.first = Math.min(block.first, column.get(id)!);
    block.last = Math.max(block.last, column.get(id)!);
    blockOf.set(id, block);
  }

  // Columns are as wide as their widest node; channels between them grow with
  // the signals that turn there and with the group frames that end there.
  const widths = Array.from({ length: outputLayer + 1 }, () => 60);
  widths[0] = Math.max(60, inputWidth);
  widths[outputLayer] = Math.max(60, ...ast.outputs.map(o => estimateTextWidth(o.label, 13) + 16));
  for (const id of order) widths[column.get(id)!] = Math.max(widths[column.get(id)!]!, gateGeoms.get(id)!.width);
  const turning = widths.map(() => new Set<string>());
  for (const g of ast.gates) for (const input of g.inputs) {
    const from = signalId(input);
    turning[column.get(g.id)! - 1]!.add(from);
    turning[column.get(from) ?? 0]!.add(from);
  }
  for (const o of portOutputs) turning[outputLayer - 1]!.add(o.source);
  const sidePad = (block: Block): number => block.moduleId === undefined ? STUB
    : frameSide(moduleLabel.get(block.moduleId)!,
      widths.slice(block.first, block.last + 1).reduce((sum, w) => sum + w, (block.last - block.first) * CHANNEL));
  const columnX = [20];
  for (let c = 0; c < outputLayer; c++) {
    const right = Math.max(STUB, ...blocks.filter(b => b.last === c).map(sidePad));
    const left = Math.max(STUB, ...blocks.filter(b => b.first === c + 1).map(sidePad));
    columnX.push(columnX[c]! + widths[c]! + Math.max(CHANNEL, right + left + TRACK * turning[c]!.size));
  }
  const totalW = columnX[outputLayer]! + widths[outputLayer]! + 20;

  const outputPinY = (id: string) => gateGeoms.get(id)?.outputPins[0]!.y ?? 0;
  const inputPinY = (id: string, pin: number) => gateGeoms.get(id)!.inputPins[pin]?.y ?? 0;
  const forward = [
    ...order.flatMap(to => inputsOf.get(to)!.flatMap((input, pin) =>
      gateGeoms.has(signalId(input)) ? [] : [{ from: signalId(input), to, pin }])),
    ...links.filter(l => !l.feedback),
  ];

  // Rows: inputs, gates and outputs settle together. A signal that skips
  // columns also reserves a straight corridor through them.
  const signals = [...ast.inputs.map(i => i.id).filter(id => !gateGeoms.has(id)), ...order];
  const slot = new Map(signals.map((id, i) => [id, i]));
  const port = (first: number, last: number): RowItem => ({ first, last, above: PORT_MARGIN, below: PORT_MARGIN });
  const items: RowItem[] = signals.map(id => {
    const layer = column.get(id);
    return layer === undefined ? port(0, 0) : {
      first: layer, last: layer, above: ROW_MARGIN, below: gateGeoms.get(id)!.height + ROW_MARGIN, group: blockOf.get(id)!.moduleId,
    };
  });
  const rowLinks: RowLink[] = forward.map(({ from, to, pin }) =>
    ({ a: slot.get(from)!, aOffset: outputPinY(from), b: slot.get(to)!, bOffset: inputPinY(to, pin) }));
  const firstOutput = items.length;
  for (const o of portOutputs) {
    const a = slot.get(o.source);
    if (a === undefined) throw new Error(`Cannot connect logic output "${o.id}" to "${o.source}"`);
    const link = { a, aOffset: outputPinY(o.source), b: items.push(port(outputLayer, outputLayer)) - 1, bOffset: 0 };
    rowLinks.push(link, link); // counts double, so terminal wires are the straightest
  }
  const corridorItem = new Map<string, { first: number; item: number }>();
  for (const id of signals) {
    const first = blockOf.get(id)!.last + 1;
    const skipping = forward.filter(l => l.from === id && blockOf.get(l.to)!.first > first);
    const last = Math.max(0, ...skipping.map(l => blockOf.get(l.to)!.first - 1));
    const output = portOutputs.findIndex(o => o.source === id);
    if (!column.has(id)) { items[slot.get(id)!]!.last = last; continue; }
    if (output < 0 && !skipping.length) continue;
    // The corridor of a declared output is the output itself.
    let corridor = firstOutput + output;
    if (output >= 0) items[corridor]!.first = first;
    else {
      corridor = items.push(port(first, last)) - 1;
      rowLinks.push({ a: slot.get(id)!, aOffset: outputPinY(id), b: corridor, bOffset: 0 });
    }
    corridorItem.set(id, { first, item: corridor });
    for (const l of skipping) rowLinks.push({ a: corridor, aOffset: 0, b: slot.get(l.to)!, bOffset: inputPinY(l.to, l.pin) });
  }
  const rows = placeRows(items, rowLinks, {
    above: MODULE_TOP + MODULE_MARGIN - ROW_MARGIN, below: MODULE_BOTTOM + MODULE_MARGIN - ROW_MARGIN,
  });
  const top = (id: string) => rows[slot.get(id)!]!;

  const nodes: LogicLayoutNode[] = [];
  const nodeInfo = new Map<string, LogicLayoutNode>();
  const add = (node: LogicLayoutNode) => { nodes.push(node); nodeInfo.set(node.id, node); };
  for (const input of ast.inputs) {
    add({
      id: input.id, kind: "input", x: columnX[0]!, y: top(input.id) - PORT_H / 2, layer: 0,
      label: input.label, isActiveLow: input.isActiveLow, portWidth: inputWidth,
    });
  }
  for (const g of ast.gates) {
    const layer = column.get(g.id)!;
    add({
      id: g.id, kind: "gate", x: columnX[layer]!, y: top(g.id), layer,
      geometry: gateGeoms.get(g.id), gateType: g.gateType, rawType: g.rawType, label: g.id,
    });
  }

  // Frames are fixed before routing so that wires can keep out of the titles.
  const modules: LogicLayoutModule[] = [];
  for (const { id, label } of ast.modules ?? []) {
    const block = blockOfModule.get(id);
    if (!block) continue;
    const members = block.members.map(member => nodeInfo.get(member)!);
    const left = Math.min(...members.map(n => n.x)), right = Math.max(...members.map(n => n.x + n.geometry!.width));
    const upper = Math.min(...members.map(n => n.y)), lower = Math.max(...members.map(n => n.y + n.geometry!.height));
    const side = frameSide(label, right - left);
    modules.push({ id, label, x: left - side, y: upper - MODULE_TOP, width: right - left + 2 * side, height: lower - upper + MODULE_TOP + MODULE_BOTTOM });
  }

  // Placement and wiring must resolve the same physical terminal. An invalid
  // geometry is a layout error, never permission to omit an authored edge.
  const terminal = (id: string, index: number) => {
    const target = nodeInfo.get(id);
    const pin = target?.geometry?.inputPins[index];
    if (!target || !pin) throw new Error(`Missing input ${index + 1} on logic gate "${id}"`);
    return { target, pin };
  };

  portOutputs.forEach((o, i) => add({
    id: o.termId, kind: "output", x: columnX[outputLayer]!, y: rows[firstOutput + i]! - PORT_H / 2, layer: outputLayer,
    label: o.label, isActiveLow: o.isActiveLow,
  }));

  // Wires
  const wires: LogicLayoutWire[] = [];
  const getSourcePoint = (id: string) => {
    const n = nodeInfo.get(id);
    if (!n) return null;
    if (n.kind === "input") return { x: n.x + (n.portWidth ?? PORT_SIZE), y: n.y + PORT_H / 2 };
    if (n.kind === "gate" && n.geometry) {
      const out = n.geometry.outputPins[0];
      return { x: n.x + out.x, y: n.y + out.y };
    }
    return null;
  };

  for (const g of ast.gates) {
    g.inputs.forEach((rawInp, idx) => {
      const isLow = rawInp.startsWith("~");
      const srcId = isLow ? rawInp.slice(1) : rawInp;
      const src = getSourcePoint(srcId);
      if (!src) throw new Error(`Unknown logic driver "${srcId}" for "${g.id}"`);
      const { target, pin } = terminal(g.id, idx);
      const toX = target.x + pin.x;
      const toY = target.y + pin.y;
      wires.push({
        fromNode: srcId,
        fromX: src.x,
        fromY: src.y,
        toNode: g.id,
        toX,
        toY,
        isActiveLow: isLow,
        path: "", // Filled once by obstacle-aware routing below.
      });
    });
  }

  // Output port wires
  for (const o of portOutputs) {
    const src = getSourcePoint(o.source);
    const target = nodeInfo.get(o.termId);
    if (!src || !target || target.kind !== "output") {
      throw new Error(`Cannot connect logic output "${o.id}" to "${o.source}"`);
    }
    const toX = target.x;
    const toY = target.y + PORT_H / 2;
    wires.push({
      fromNode: o.source,
      fromX: src.x,
      fromY: src.y,
      toNode: o.termId,
      toX,
      toY,
      path: "",
    });
  }

  const corridors = new Map([...corridorItem].map(([id, { first, item }]) =>
    [id, { x: columnX[first]! - STUB, y: rows[item]! }]));
  const degradation = routeLogicWires(nodes, wires, modules, corridors);
  settleFrames(modules, wires);

  const points = wires.flatMap(w => pathPoints(w.path));
  const shiftX = Math.max(0, 12 - Math.min(12, ...points.map(p => p.x)));
  const shiftY = 24 - Math.min(...nodes.map(n => n.y), ...modules.map(m => m.y), ...points.map(p => p.y));
  if (shiftX || shiftY) {
    for (const node of nodes) { node.x += shiftX; node.y += shiftY; }
    for (const module of modules) { module.x += shiftX; module.y += shiftY; }
    for (const wire of wires) {
      wire.fromX += shiftX; wire.fromY += shiftY; wire.toX += shiftX; wire.toY += shiftY;
      wire.path = wire.path.replace(/([ML]) ([\d.-]+),([\d.-]+)/g, (_, command, x, y) => `${command} ${+x + shiftX},${+y + shiftY}`);
    }
  }
  return { degradation, width: Math.ceil(Math.max(totalW, ...points.map(p => p.x + 12)) + shiftX), height: Math.ceil(Math.max(...nodes.map(n=>n.y+(n.geometry?.height??PORT_H)+30), ...modules.map(m=>m.y+m.height+12), ...points.map(p => p.y + shiftY + 12))), nodes, wires, modules };
}
