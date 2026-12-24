import type { RouteDegradation } from "../../core/layout/orthogonal-router";
import type { LogicGateAST } from "../../core/types";
import { getGateGeometry, type GateGeometry } from "./symbols";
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

const LAYER_GAP = 80; // extra horizontal gap between layers
const ROW_GAP = 80;   // includes a readable signal channel between gate captions
const PORT_SIZE = 40; // input/output port pseudo-box width
const PORT_H = 30;

export function layoutLogic(ast: LogicGateAST): LogicLayoutResult {
  // Determine layer per signal id using longest-path layering
  const layerOf = new Map<string, number>();
  for (const inp of ast.inputs) layerOf.set(inp.id, 0);

  // Build dependency map for gates
  const pending = new Set(ast.gates.map((g) => g.id));
  let safety = 0;
  while (pending.size > 0 && safety++ < 1000) {
    for (const g of ast.gates) {
      if (!pending.has(g.id)) continue;
      let maxDep = 0;
      let ready = true;
      for (const inp of g.inputs) {
        const clean = inp.startsWith("~") ? inp.slice(1) : inp;
        const l = layerOf.get(clean);
        if (l === undefined) {
          ready = false;
          break;
        }
        if (l > maxDep) maxDep = l;
      }
      if (ready) {
        layerOf.set(g.id, maxDep + 1);
        pending.delete(g.id);
      }
    }
  }
  if (pending.size > 0) {
    // cycle or unresolved: force layer 1
    for (const id of pending) layerOf.set(id, 1);
  }

  const outputLayer =
    Math.max(0, ...Array.from(layerOf.values())) + 1;
  // All outputs get a terminal label node. Use synthetic id to avoid colliding
  // with a gate that shares the output's name (e.g. `output Y; Y = AND(A,B)`).
  const outTermId = (o: { id: string }) => `$out$${o.id}`;
  const portOutputs = ast.outputs.map((o) => ({
    ...o,
    termId: outTermId(o),
    source: o.from,
  }));
  for (const o of portOutputs) layerOf.set(o.termId, outputLayer);

  // Group ids by layer
  const layers = new Map<number, string[]>();
  const addToLayer = (id: string, layer: number) => {
    if (!layers.has(layer)) layers.set(layer, []);
    layers.get(layer)!.push(id);
  };
  for (const i of ast.inputs) addToLayer(i.id, 0);
  for (const g of ast.gates) addToLayer(g.id, layerOf.get(g.id)!);
  for (const o of portOutputs) addToLayer(o.termId, outputLayer);

  // Compute sizes per node (precompute geometries for gates)
  const gateGeoms = new Map<string, GateGeometry>();
  const inputWidth = Math.max(PORT_SIZE, ...ast.inputs.map(input => estimateTextWidth(input.label, 13) + 20));
  for (const g of ast.gates) {
    const geometry = getGateGeometry(g.gateType, g.inputs.length);
    const rows = [...new Set(geometry.inputPins.map(pin => pin.y))].sort((a,b) => a - b);
    const spacing = Math.min(Infinity, ...rows.slice(1).map((y,i) => y - rows[i]!));
    if (spacing < 14) {
      const factor = 14 / spacing;
      geometry.bodyScaleY = factor;
      geometry.height *= factor;
      geometry.inputPins = geometry.inputPins.map(pin => ({ ...pin, y: pin.y * factor }));
      geometry.outputPins = geometry.outputPins.map(pin => ({ ...pin, y: pin.y * factor }));
    }
    if (ast.style === "iec") {
      geometry.inputPins = geometry.inputPins.map(pin => ({ ...pin, x: pin.y >= geometry.height ? pin.x : 0 }));
    }
    gateGeoms.set(g.id, geometry);
  }

  // Assign coordinates
  const nodes: LogicLayoutNode[] = [];
  const sortedLayers = Array.from(layers.keys()).sort((a, b) => a - b);

  // compute each layer's widest node
  const layerWidth = new Map<number, number>();
  for (const [layerIdx, ids] of layers) {
    let maxW = 60;
    for (const id of ids) {
      const g = gateGeoms.get(id);
      if (g && g.width > maxW) maxW = g.width;
      if (!g && layerIdx === 0) maxW = Math.max(maxW, inputWidth);
      if (!g && layerIdx === outputLayer) maxW = Math.max(maxW, ...ast.outputs.map(output => estimateTextWidth(output.label, 13) + 16));
    }
    layerWidth.set(layerIdx, maxW);
  }

  let cursorX = 20;
  const layerStartMap = new Map<number, number>();
  for (const layerIdx of sortedLayers) {
    layerStartMap.set(layerIdx, cursorX);
    cursorX += (layerWidth.get(layerIdx) ?? 60) + LAYER_GAP;
  }
  const totalW = cursorX;

  // Compute vertical placement per layer
  const heightOf = (id: string): number => {
    const g = gateGeoms.get(id);
    if (g) return g.height;
    return PORT_H;
  };

  // find max column height
  let maxColH = 0;
  for (const ids of layers.values()) {
    const total = ids.reduce((s, id) => s + heightOf(id), 0) + (ids.length - 1) * ROW_GAP;
    if (total > maxColH) maxColH = total;
  }

  const nodeInfo = new Map<string, LogicLayoutNode>();
  for (const [layerIdx, ids] of layers) {
    const xStart = layerStartMap.get(layerIdx)!;
    const total = ids.reduce((s, id) => s + heightOf(id), 0) + (ids.length - 1) * ROW_GAP;
    let y = 40 + (maxColH - total) / 2;
    for (const id of ids) {
      const h = heightOf(id);
      const g = gateGeoms.get(id);
      let node: LogicLayoutNode;
      if (layerIdx === 0) {
        const inp = ast.inputs.find((i) => i.id === id)!;
        node = {
          id,
          kind: "input",
          x: xStart,
          y,
          layer: 0,
          label: inp.label,
          isActiveLow: inp.isActiveLow,
          portWidth: inputWidth,
        };
      } else if (layerIdx === outputLayer && !g && id.startsWith("$out$")) {
        const out = portOutputs.find((o) => o.termId === id)!;
        node = {
          id,
          kind: "output",
          x: xStart,
          y,
          layer: outputLayer,
          label: out.label,
          isActiveLow: out.isActiveLow,
        };
      } else {
        node = {
          id,
          kind: "gate",
          x: xStart,
          y,
          layer: layerIdx,
          geometry: g,
          gateType: ast.gates.find((gg) => gg.id === id)!.gateType,
          rawType: ast.gates.find((gg) => gg.id === id)!.rawType,
          label: id,
        };
      }
      nodes.push(node);
      nodeInfo.set(id, node);
      y += h + ROW_GAP;
    }
  }

  // Align single-node stages and terminal outputs to their driving gates.
  // Multi-node columns keep separate rows; labels no longer introduce arbitrary
  // output elbows simply because the preceding column contains fewer gates.
  for (const layer of sortedLayers) {
    const column = nodes.filter(n => n.layer === layer && n.kind === "gate");
    if (column.length !== 1) continue;
    const node = column[0]!;
    const gate = ast.gates.find(g => g.id === node.id)!;
    const drivers = gate.inputs.map(id => nodeInfo.get(id.replace(/^~/,""))).filter(n => n?.geometry);
    if (drivers.length) node.y = drivers.reduce((sum,n) => sum+n!.y+n!.geometry!.outputPins[0]!.y,0)/drivers.length-node.geometry!.outputPins[0]!.y;
  }
  for (const output of portOutputs) {
    const source = nodeInfo.get(output.source), target = nodeInfo.get(output.termId)!;
    if (source?.geometry) target.y = source.y+source.geometry.outputPins[0]!.y-PORT_H/2;
  }
  let outputBottom = -Infinity;
  for (const output of nodes.filter(n=>n.kind==="output").sort((a,b)=>a.y-b.y)) {
    output.y=Math.max(output.y,outputBottom);outputBottom=output.y+PORT_H+10;
  }
  let bypassY = Math.max(...nodes.filter(n=>n.geometry).map(n=>n.y+n.geometry!.height+48),40);
  // Placement and wiring must resolve the same physical terminal. An invalid
  // geometry is a layout error, never permission to omit an authored edge.
  const terminal = (id: string, index: number) => {
    const target = nodeInfo.get(id);
    const pin = target?.geometry?.inputPins[index];
    if (!target || !pin) throw new Error(`Missing input ${index + 1} on logic gate "${id}"`);
    return { target, pin };
  };
  let inputBottom = 0;
  for (const input of ast.inputs) {
    const consumers = ast.gates.filter(g=>g.inputs.some(id=>id.replace(/^~/,"")===input.id))
      .sort((a,b)=>(layerOf.get(a.id)??0)-(layerOf.get(b.id)??0));
    const first = consumers[0], node = nodeInfo.get(input.id);
    if (!first) continue;
    if (!node) throw new Error(`Missing logic input "${input.id}"`);
    const { target, pin } = terminal(first.id, first.inputs.findIndex(id => id.replace(/^~/, "") === input.id));
    const center = target.layer>1 ? (bypassY+=24) : target.y+pin.y;
    node.y = Math.max(center,inputBottom)-PORT_H/2;
    inputBottom = node.y+PORT_H/2+14;
  }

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

  const degradation = routeLogicWires(nodes, wires);

  // Module bounding boxes (dashed enclosure for sub-circuits)
  const modules: LogicLayoutModule[] = [];
  if (ast.modules && ast.modules.length > 0) {
    const PAD = 24;
    for (const mod of ast.modules) {
      const memberIds = new Set(
        ast.gates.filter((g) => g.moduleId === mod.id).map((g) => g.id)
      );
      if (memberIds.size === 0) continue;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const n of nodes) {
        if (!memberIds.has(n.id)) continue;
        const w = n.geometry?.width ?? 60;
        const h = (n.geometry?.height ?? 60) + 20;
        if (n.x < minX) minX = n.x;
        if (n.y < minY) minY = n.y;
        if (n.x + w > maxX) maxX = n.x + w;
        if (n.y + h > maxY) maxY = n.y + h;
      }
      if (!isFinite(minX)) continue;
      modules.push({
        id: mod.id,
        label: mod.label,
        x: minX - PAD,
        y: minY - PAD - 4,
        width: maxX - minX + PAD * 2,
        height: maxY - minY + PAD * 2 + 4,
      });
    }
  }

  const points = wires.flatMap(w => [...w.path.matchAll(/[ML] ([\d.-]+),([\d.-]+)/g)].map(m => ({ x: +m[1]!, y: +m[2]! })));
  const shiftX = Math.max(0, 12 - Math.min(12, ...points.map(p => p.x)));
  const shiftY = 24 - Math.min(maxColH + 40, ...nodes.map(n => n.y), ...modules.map(m => m.y), ...points.map(p => p.y));
  if (shiftX || shiftY) {
    for (const node of nodes) { node.x += shiftX; node.y += shiftY; }
    for (const module of modules) { module.x += shiftX; module.y += shiftY; }
    for (const wire of wires) {
      wire.fromX += shiftX; wire.fromY += shiftY; wire.toX += shiftX; wire.toY += shiftY;
      wire.path = wire.path.replace(/([ML]) ([\d.-]+),([\d.-]+)/g, (_, command, x, y) => `${command} ${+x + shiftX},${+y + shiftY}`);
    }
  }
  return { degradation, width: Math.max(totalW, ...points.map(p => p.x + 12)) + shiftX, height: Math.max(...nodes.map(n=>n.y+(n.geometry?.height??PORT_H)+30), ...modules.map(m=>m.y+m.height+12), ...points.map(p => p.y + shiftY + 12)), nodes, wires, modules };
}
