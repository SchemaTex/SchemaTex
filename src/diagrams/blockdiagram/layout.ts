import type { LabelBox } from "../../core/label-placement";
import { estimateMaxLineWidth, estimateTextWidth, wrapTextToWidth } from "../../core/text-metrics";
import { TITLE } from "../../core/theme";
import { placeWireLabels } from "./labels";
import type { BlockDiagramAST } from "./parser";
import { placeFlow, splitRanks, type Cell, type Placement } from "./place";
import { routeNets, type LatticePoint, type RoutedWire, type Terminal } from "./router";
import { analyseFlow, type FlowEdge, type FlowGraph, type FlowNode } from "./structure";

/** Where a branch taps the wire of its own signal. */
interface Branching {
  hasBranch?: boolean;
  branchPoint?: { x: number; y: number };
}

export interface LaidBlock extends Branching {
  kind: "block";
  id: string;
  label: string;
  labelLines: string[];
  role: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Carries a signal back to an earlier stage. */
  isReturn: boolean;
}

/** A named signal joining several wires, e.g. a supply rail or shared bus. */
export interface LaidSignal extends Branching {
  kind: "signal";
  id: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LaidSum extends Branching {
  kind: "sum";
  id: string;
  cx: number;
  cy: number;
  r: number;
}

export interface LaidPort extends Branching {
  kind: "port";
  id: string;
  label: string;
  /** The point its wire attaches to; the text runs away from it. */
  x: number;
  y: number;
  isInput: boolean;
}

export type LaidNode = LaidBlock | LaidSignal | LaidSum | LaidPort;

export interface LaidEdgePolarity {
  sign: "+" | "-";
  pin: "left" | "top" | "right" | "bottom";
  x: number;
  y: number;
}

export interface LaidEdge {
  from: string;
  to: string;
  label?: string;
  labelLines?: string[];
  labelWidth?: number;
  labelHeight?: number;
  discrete: boolean;
  path: string;
  midX: number;
  midY: number;
  isFeedback: boolean;
  /** Any leg of a return path, including the tap that feeds it. */
  isReturn: boolean;
  polarity?: LaidEdgePolarity;
}

export interface BlockDiagramLayout {
  width: number;
  height: number;
  nodes: LaidNode[];
  edges: LaidEdge[];
  /** Pickoff dots: every point where one signal splits. */
  junctions: { x: number; y: number; isReturn: boolean }[];
  /** Heading over declared elements that nothing connects to. */
  unconnected?: { x: number; y: number };
  title?: string;
  topOffset: number;
}

export interface BlockDiagramCollisions {
  nodeNode: string[];
  labelLabel: string[];
  labelNode: string[];
}

/** Blocks, pins and wires all sit on one lattice, so wires never run closer
 *  together than this. */
const PITCH = 16;
const BLOCK_FONT = 14;
const BLOCK_LINE_H = 16;
const BLOCK_TEXT_MAX = 190;
const EDGE_FONT = 12;
const EDGE_LINE_H = 14;
const EDGE_TEXT_MAX = 145;
const PORT_FONT = 13;
const TOP_PAD = 24;
const SIDE_PAD = 34;
const BOTTOM_PAD = 30;
/** A row wider than this no longer reads at page width. */
const PAGE_WIDTH = 1350;
/** Below this a single row is always the natural drawing. */
const COMPACT_WIDTH = 1200;
const MAX_ASPECT = 2.6;
const MIN_ASPECT = 1.1;
const MAX_BANDS = 6;
/** Tried in turn until no label touches anything: more space between columns
 *  and rows, then pins far enough apart for a label between their wires. */
const ROOMIER = [
  { slack: 0, pinPitch: 1 },
  { slack: 1, pinPitch: 1 },
  { slack: 1, pinPitch: 2 },
  { slack: 2, pinPitch: 2 },
];

function rectsOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number }
): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

export function findBlockDiagramCollisions(
  layout: BlockDiagramLayout
): BlockDiagramCollisions {
  const nodeRects = layout.nodes.flatMap((node) => {
    if (node.kind === "block" || node.kind === "signal") {
      return [{ id: node.id, x: node.x, y: node.y, width: node.width, height: node.height }];
    }
    if (node.kind === "sum") {
      return [{
        id: node.id,
        x: node.cx - node.r,
        y: node.cy - node.r,
        width: node.r * 2,
        height: node.r * 2,
      }];
    }
    return [];
  });
  const labelRects = layout.edges.flatMap((edge, index) =>
    edge.label && edge.labelWidth && edge.labelHeight
      ? [{
          id: `${edge.from}->${edge.to}:${index}`,
          x: edge.midX - edge.labelWidth / 2,
          y: edge.midY - edge.labelHeight / 2,
          width: edge.labelWidth,
          height: edge.labelHeight,
        }]
      : []
  );

  const collisions = (
    entries: Array<{ id: string; x: number; y: number; width: number; height: number }>
  ): string[] => {
    const result: string[] = [];
    for (let left = 0; left < entries.length; left++) {
      for (let right = left + 1; right < entries.length; right++) {
        if (rectsOverlap(entries[left]!, entries[right]!)) {
          result.push(`${entries[left]!.id}|${entries[right]!.id}`);
        }
      }
    }
    return result;
  };

  return {
    nodeNode: collisions(nodeRects),
    labelLabel: collisions(labelRects),
    labelNode: labelRects.flatMap((label) =>
      nodeRects
        .filter((node) => rectsOverlap(label, node))
        .map((node) => `${label.id}|${node.id}`)
    ),
  };
}

interface Measure {
  lines: string[];
  w: number;
  h: number;
}

interface Net {
  source: string;
  edges: FlowEdge[];
}

const even = (px: number): number => Math.ceil(px / (PITCH * 2)) * 2;

/** Side length that seats `pins` pins, `pitch` apart, around its centre. */
const sideFor = (pins: number, pitch: number): number =>
  2 * (Math.ceil((pins - 1) / 2) * pitch + 1);

const isReturnLeg = (graph: FlowGraph, e: FlowEdge): boolean =>
  e.back || graph.returns.has(e.from) || graph.returns.has(e.to);

/**
 * Edges that carry the same signal share one wire with pickoff dots. A summing
 * junction, port or named signal has one output by definition; a block may
 * have several, told apart by their labels. A return path taps the main output.
 */
function groupNets(graph: FlowGraph): Net[] {
  const nets: Net[] = [];
  for (const [source, outs] of graph.outs) {
    const single = graph.nodes.get(source)!.kind !== "block";
    const main = outs.find((e) => e.spine) ?? outs.find((e) => !isReturnLeg(graph, e)) ?? outs[0];
    const groups = new Map<string, FlowEdge[]>();
    for (const e of outs) {
      const taps = single || graph.returns.has(e.to);
      const key = (taps ? main! : e).source.label ?? "";
      groups.set(key, [...(groups.get(key) ?? []), e]);
    }
    for (const edges of groups.values()) nets.push({ source, edges });
  }
  return nets;
}

function measureNodes(graph: FlowGraph, nets: Net[], pinPitch: number): Map<string, Measure> {
  const pins = (id: string): number => {
    const flows = (e: FlowEdge): boolean => !e.back || graph.returns.has(e.from);
    const outputs = nets.filter((n) => n.source === id && n.edges.some(flows)).length;
    const inputs = graph.ins.get(id)!.filter((e) => !e.back).length;
    return Math.max(1, outputs, inputs);
  };
  const measure = (node: FlowNode, count: number): Measure => {
    if (node.kind === "sum") {
      // One input per side up to three; beyond that, three rows of pins.
      const inputs = graph.ins.get(node.id)?.length ?? 0;
      let r = 1;
      while (r === 1 ? inputs > 3 : inputs > 3 * (2 * r - 1)) r++;
      return { lines: [], w: r * 2, h: r * 2 };
    }
    if (node.kind === "block") {
      const lines = wrapTextToWidth(node.label, BLOCK_FONT, BLOCK_TEXT_MAX, { fontWeight: 600 });
      const text = estimateMaxLineWidth(lines.join("\n"), BLOCK_FONT, { fontWeight: 600 });
      return {
        lines,
        w: Math.max(8, even(text + 24)),
        h: Math.max(4, even(lines.length * BLOCK_LINE_H + 20), sideFor(count, pinPitch)),
      };
    }
    const lines = wrapTextToWidth(node.label, PORT_FONT, EDGE_TEXT_MAX);
    const text = estimateMaxLineWidth(lines.join("\n"), PORT_FONT, { fontWeight: 600 });
    return {
      lines,
      w: Math.max(node.kind === "signal" ? 6 : 2, even(text + (node.kind === "signal" ? 24 : 6))),
      h: Math.max(2, even(lines.length * BLOCK_LINE_H), node.kind === "port" ? sideFor(count, pinPitch) : 2),
    };
  };
  return new Map([
    ...[...graph.nodes.values()].map((n) => [n.id, measure(n, pins(n.id))] as const),
    ...graph.orphans.map((n) => [n.id, measure(n, 1)] as const),
  ]);
}

function measureEdgeLabel(label: string | undefined): {
  lines: string[];
  width: number;
  height: number;
} | undefined {
  if (!label) return undefined;
  const lines = wrapTextToWidth(label, EDGE_FONT, EDGE_TEXT_MAX);
  return {
    lines,
    // Signal names are italic; allow a little beyond the upright estimate.
    width: Math.ceil(estimateMaxLineWidth(lines.join("\n"), EDGE_FONT) * 1.06) + 6,
    height: lines.length * EDGE_LINE_H + 2,
  };
}

/** Offsets from the centre pin, in the order the wires fan out. */
function assignPins<T>(
  items: { key: T; pull: number; centre: boolean }[],
  reach: number,
  pitch: number
): Map<T, number> {
  const sorted = [...items].sort((a, b) => a.pull - b.pull);
  const n = sorted.length;
  let centre = sorted.findIndex((i) => i.centre);
  if (centre < 0) centre = sorted.findIndex((i) => i.pull === 0);
  if (centre < 0 && n % 2) centre = (n - 1) / 2;
  const pins = new Map<T, number>();
  sorted.forEach((item, i) => {
    const offset = pitch * (centre >= 0 ? i - centre : i < n / 2 ? i - n / 2 : i - n / 2 + 1);
    if (Math.abs(offset) <= reach) pins.set(item.key, offset);
  });
  return pins;
}

type Side = "left" | "right" | "top" | "bottom";
const OUTWARD: Record<Side, [number, number]> = {
  left: [-1, 0],
  right: [1, 0],
  top: [0, -1],
  bottom: [0, 1],
};

function terminal(cell: Cell, side: Side, offset: number, cost: number): Terminal {
  const [dx, dy] = OUTWARD[side];
  return {
    at: {
      x: cell.x + (dx ? (dx * cell.w) / 2 : offset),
      y: cell.y + (dy ? (dy * cell.h) / 2 : offset),
    },
    dx,
    dy,
    cost,
  };
}

/** Decide which pins every wire may use, then route all signals. */
function routeFlow(graph: FlowGraph, nets: Net[], placement: Placement, pinPitch: number): {
  wires: Map<number, RoutedWire>;
  shared: number;
} {
  const { nodes, edges, returns, ins } = graph;
  const { cells } = placement;
  const cell = (id: string): Cell => cells.get(id)!;
  const outSide = (id: string): Side => (returns.has(id) ? "left" : "right");
  const inSide = (id: string): Side => (returns.has(id) ? "right" : "left");
  const flows = (e: FlowEdge): boolean => !e.back || returns.has(e.from);
  const pull = (from: string, to: string): number => cell(to).y - cell(from).y;

  const outPin = new Map<Net, Terminal>();
  const inPin = new Map<FlowEdge, Terminal>();
  const used = new Map<string, Set<string>>([...nodes.keys()].map((id) => [id, new Set()]));
  const take = (id: string, side: Side, offset: number): Terminal => {
    used.get(id)!.add(`${side}${offset}`);
    return terminal(cell(id), side, offset, 0);
  };

  for (const id of nodes.keys()) {
    const kind = nodes.get(id)!.kind;
    const reach = cell(id).h / 2 - 1;
    const leaving = nets.filter((n) => n.source === id && n.edges.some(flows));
    const pins = assignPins(
      leaving.map((net) => ({
        key: net,
        pull: Math.min(...net.edges.filter(flows).map((e) => pull(id, e.to))),
        centre: net.edges.some((e) => e.spine),
      })),
      reach,
      pinPitch
    );
    for (const [net, offset] of pins) outPin.set(net, take(id, outSide(id), offset));

    const incoming = ins.get(id)!;
    if (kind === "sum") {
      const main =
        incoming.find((e) => e.spine) ??
        [...incoming]
          .filter((e) => !isReturnLeg(graph, e))
          .sort((a, b) => Math.abs(pull(id, a.from)) - Math.abs(pull(id, b.from)))[0];
      const rows = Array.from({ length: cell(id).h / 2 }, (_, i) => (i ? [-i, i] : [0])).flat();
      const free = (sides: Side[]): Terminal => {
        for (const offset of rows) {
          for (const side of sides) {
            if (!used.get(id)!.has(`${side}${offset}`)) return take(id, side, offset);
          }
        }
        return terminal(cell(id), "left", 0, 0);
      };
      if (main) inPin.set(main, take(id, "left", 0));
      const rest = incoming.filter((e) => e !== main);
      for (const e of [...rest].sort((a, b) => Number(isReturnLeg(graph, b)) - Number(isReturnLeg(graph, a)))) {
        const over = isReturnLeg(graph, e) ? returns.get(e.from) === "above" : pull(id, e.from) < 0;
        inPin.set(e, free(over ? ["top", "bottom", "left"] : ["bottom", "top", "left"]));
      }
      continue;
    }
    const pinned = assignPins(
      incoming.filter((e) => !e.back).map((e) => ({
        key: e,
        pull: pull(id, e.from),
        centre: e.spine,
      })),
      reach,
      pinPitch
    );
    for (const [e, offset] of pinned) inPin.set(e, take(id, inSide(id), offset));
  }

  const openPins = (id: string, sides: [Side, number][]): Terminal[] =>
    sides.flatMap(([side, cost]) => {
      const c = cell(id);
      const reach = (side === "left" || side === "right" ? c.h : c.w) / 2 - 1;
      return Array.from({ length: reach * 2 + 1 }, (_, i) => i - reach)
        .filter((offset) => !used.get(id)!.has(`${side}${offset}`))
        .map((offset) => {
          const crowded = pinPitch > 1 && [-1, 1].some((d) => used.get(id)!.has(`${side}${offset + d}`));
          return terminal(c, side, offset, cost + 0.1 + Math.abs(offset) * 0.3 + (crowded ? 4 : 0));
        });
    });
  const flexible = (id: string): boolean => ["block", "signal"].includes(nodes.get(id)!.kind);

  const startsOf = (net: Net): Terminal[] => {
    const pin = outPin.get(net);
    const trunk = net.edges[0]!;
    if (!flexible(net.source)) return [pin ?? terminal(cell(net.source), "right", 0, 0)];
    if (trunk.spine || returns.has(net.source)) return pin ? [pin] : openPins(net.source, [["left", 0], ["bottom", 3]]);
    if (!pin) {
      return openPins(net.source, trunk.back ? [["right", 1], ["bottom", 0], ["top", 0], ["left", 1]] : [["bottom", 0], ["top", 0]]);
    }
    // Return blocks are placed for a pickoff just outside the output pin.
    if (net.edges.some((e) => returns.has(e.to))) return [pin];
    if (cell(trunk.to).x === cell(net.source).x) {
      return [pin, ...openPins(net.source, [["bottom", -1], ["top", -1]])];
    }
    const step = cell(trunk.to).band === cell(net.source).band ? 7 : 3;
    return [pin, ...openPins(net.source, [["bottom", step], ["top", step]])];
  };
  const goalsOf = (e: FlowEdge): Terminal[] => {
    const pin = inPin.get(e);
    if (!flexible(e.to)) return [pin ?? terminal(cell(e.to), "left", 0, 0)];
    if (pin && (e.spine || returns.has(e.to))) return [pin];
    if (e.back) return openPins(e.to, [["bottom", 0], ["top", 0], ["left", 1], ["right", 2]]);
    const step = cell(e.to).x === cell(e.from).x ? -1 : cell(e.to).band === cell(e.from).band ? 6 : 2;
    const open = openPins(e.to, [["bottom", pin ? step : 0], ["top", pin ? step : 0]]);
    return pin ? [pin, ...open] : open;
  };

  const reachOf = (e: FlowEdge): number =>
    Math.abs(cell(e.from).x - cell(e.to).x) + Math.abs(cell(e.from).y - cell(e.to).y);
  for (const net of nets) {
    net.edges.sort((a, b) =>
      Number(b.spine) - Number(a.spine) ||
      Number(isReturnLeg(graph, a)) - Number(isReturnLeg(graph, b)) ||
      reachOf(a) - reachOf(b) || a.index - b.index);
  }
  const ordered = [...nets].sort((a, b) =>
    Number(b.edges[0]!.spine) - Number(a.edges[0]!.spine) ||
    reachOf(a.edges[0]!) - reachOf(b.edges[0]!) || a.edges[0]!.index - b.edges[0]!.index);

  const riseNear = (e: FlowEdge): number | undefined => {
    if (e.back || e.spine) return undefined;
    const from = cell(e.from);
    const to = cell(e.to);
    return graph.outs.get(e.from)!.length > 1 ? from.x + from.w / 2 + 2 : to.x - to.w / 2 - 2;
  };
  // A forward wire between rows runs in the channel between them.
  const rows = new Map<number, { top: number; bottom: number }>();
  for (const c of cells.values()) {
    const row = rows.get(c.band) ?? { top: Infinity, bottom: -Infinity };
    rows.set(c.band, {
      top: Math.min(row.top, c.y - c.h / 2),
      bottom: Math.max(row.bottom, c.y + c.h / 2),
    });
  }
  const corridor = (e: FlowEdge): { top: number; bottom: number } | undefined => {
    const from = cell(e.from).band;
    const to = cell(e.to).band;
    if (from === to) return undefined;
    return { top: rows.get(Math.min(from, to))!.top, bottom: rows.get(Math.max(from, to))!.bottom };
  };
  const lanes = 5 + Math.min(12, edges.filter((e) => e.back || cell(e.from).band !== cell(e.to).band).length);
  const boxes = [...cells.values()].map((c) => ({
    left: c.x - c.w / 2,
    right: c.x + c.w / 2,
    top: c.y - c.h / 2,
    bottom: c.y + c.h / 2,
  }));
  const bounds = {
    left: Math.min(...boxes.map((b) => b.left)) - lanes,
    right: Math.max(...boxes.map((b) => b.right)) + lanes,
    top: Math.min(...boxes.map((b) => b.top)) - lanes,
    bottom: Math.max(...boxes.map((b) => b.bottom)) + lanes,
  };
  return routeNets(
    boxes,
    bounds,
    ordered.map((net) => ({
      wires: net.edges.map((e) => ({
        id: e.index,
        starts: startsOf(net),
        goals: goalsOf(e),
        riseNear: riseNear(e),
        corridor: corridor(e),
      })),
    }))
  );
}

const px = (p: LatticePoint): { x: number; y: number } => ({ x: p.x * PITCH, y: p.y * PITCH });

/** Sign beside the arrowhead, in the quadrant its wire arrives from. */
function polarityAt(
  sign: "+" | "-",
  goal: Terminal,
  end: { x: number; y: number },
  stacked: boolean
): LaidEdgePolarity {
  if (goal.dx) {
    // Stacked pins leave only the space between two wires.
    const lift = stacked ? 4 : 8;
    return { sign, pin: goal.dx < 0 ? "left" : "right", x: end.x + goal.dx * 9, y: end.y - lift };
  }
  return goal.dy < 0
    ? { sign, pin: "top", x: end.x - 10, y: end.y - 6 }
    : { sign, pin: "bottom", x: end.x - 10, y: end.y + 15 };
}

const signBox = (p: LaidEdgePolarity): LabelBox => ({ x: p.x - 5, y: p.y - 10, width: 10, height: 11 });

function draw(
  graph: FlowGraph,
  nets: Net[],
  placement: Placement,
  measures: Map<string, Measure>,
  pinPitch: number
): { layout: BlockDiagramLayout; clashes: number } {
  const { cells } = placement;
  const routing = routeFlow(graph, nets, placement, pinPitch);

  const taps = new Map<string, { x: number; y: number }>();
  const junctions = new Map<string, BlockDiagramLayout["junctions"][number]>();
  const edges = new Map<number, LaidEdge & { points: { x: number; y: number }[] }>();
  for (const net of nets) {
    const named = new Set<string>();
    for (const e of net.edges) {
      const wire = routing.wires.get(e.index);
      if (!wire) continue;
      const points = wire.points.map(px);
      const isReturn = isReturnLeg(graph, e);
      const end = points[points.length - 1]!;
      const target = cells.get(e.to)!;
      if (graph.nodes.get(e.to)!.kind === "sum") {
        // Off-centre pins stop at the box; carry the wire on to the circle.
        const r = (target.w / 2) * PITCH;
        const off = wire.goal.dx ? end.y - target.y * PITCH : end.x - target.x * PITCH;
        const inset = r - Math.sqrt(r * r - off * off);
        end.x -= wire.goal.dx * inset;
        end.y -= wire.goal.dy * inset;
      }
      if (wire.tap) {
        const at = px(wire.tap);
        if (!taps.has(e.from)) taps.set(e.from, at);
        const key = `${at.x},${at.y}`;
        const known = junctions.get(key);
        junctions.set(key, { ...at, isReturn: isReturn && (known?.isReturn ?? true) });
      }
      // One signal is named once, however many loads it feeds.
      const text = e.source.label && !named.has(e.source.label) ? e.source.label : undefined;
      if (text) named.add(text);
      const label = measureEdgeLabel(text);
      edges.set(e.index, {
        from: e.from,
        to: e.to,
        label: label?.lines.join("\n"),
        labelLines: label?.lines,
        labelWidth: label?.width,
        labelHeight: label?.height,
        discrete: !!e.source.discrete,
        path: "",
        points,
        midX: 0,
        midY: 0,
        isFeedback: e.back,
        isReturn,
        polarity: e.sign ? polarityAt(e.sign, wire.goal, end, target.h > 2) : undefined,
      });
    }
  }

  const nodes = [...graph.nodes.values()].map((node) =>
    layNode(node, cells.get(node.id)!, measures.get(node.id)!, graph, taps.get(node.id)));
  const solids = [
    ...[...cells.values()].map((c): LabelBox => ({
      x: (c.x - c.w / 2) * PITCH,
      y: (c.y - c.h / 2) * PITCH,
      width: c.w * PITCH,
      height: c.h * PITCH,
    })),
    ...[...edges.values()].flatMap((e) => (e.polarity ? [signBox(e.polarity)] : [])),
  ];
  const laid = [...edges.entries()].sort(([a], [b]) => a - b).map(([, e]) => e);
  const labelled = laid.filter((e) => e.label);
  const spots = placeWireLabels(
    labelled.map((e) => ({ points: e.points, width: e.labelWidth!, height: e.labelHeight! })),
    laid.map((e) => e.points),
    solids
  );
  labelled.forEach((e, i) => {
    e.midX = spots[i]!.x;
    e.midY = spots[i]!.y;
  });

  const layout: BlockDiagramLayout = {
    width: 0,
    height: 0,
    nodes,
    edges: laid,
    junctions: [...junctions.values()],
    topOffset: TOP_PAD,
  };
  const ink: LabelBox[] = [
    ...solids,
    ...laid.flatMap((e) => e.points.map((p) => ({ ...p, width: 0, height: 0 }))),
    ...labelled.map((e) => ({
      x: e.midX - e.labelWidth! / 2,
      y: e.midY - e.labelHeight! / 2,
      width: e.labelWidth!,
      height: e.labelHeight!,
    })),
  ];
  fitCanvas(layout, ink);
  for (const e of laid) {
    e.path = e.points.map((p, i) => `${i ? "L" : "M"} ${round(p.x)} ${round(p.y)}`).join(" ");
  }
  return {
    layout: { ...layout, edges: laid.map(({ points: _, ...edge }) => edge) },
    clashes: spots.filter((s) => s.overlap > 0).length + routing.shared,
  };
}

const round = (v: number): number => Math.round(v * 100) / 100;

function layNode(
  node: FlowNode,
  c: Cell,
  measure: Measure,
  graph: FlowGraph,
  tap: { x: number; y: number } | undefined
): LaidNode {
  const branch = tap ? { hasBranch: true, branchPoint: { ...tap } } : { hasBranch: false };
  const x = (c.x - c.w / 2) * PITCH;
  const y = (c.y - c.h / 2) * PITCH;
  const width = c.w * PITCH;
  const height = c.h * PITCH;
  const label = measure.lines.join("\n");
  switch (node.kind) {
    case "block":
      return {
        kind: "block", id: node.id, label, labelLines: measure.lines, role: node.role,
        x, y, width, height, isReturn: graph.returns.has(node.id), ...branch,
      };
    case "signal":
      return { kind: "signal", id: node.id, label, x, y, width, height, ...branch };
    case "sum":
      return { kind: "sum", id: node.id, cx: c.x * PITCH, cy: c.y * PITCH, r: width / 2, ...branch };
    case "port": {
      const isInput = graph.outs.get(node.id)!.length > 0;
      return { kind: "port", id: node.id, label, x: isInput ? x + width : x, y: c.y * PITCH, isInput, ...branch };
    }
  }
}

/** Shift the drawing to the page margins and size the page around it. */
function fitCanvas(
  layout: BlockDiagramLayout & { edges: (LaidEdge & { points?: { x: number; y: number }[] })[] },
  ink: LabelBox[]
): void {
  const dx = SIDE_PAD - Math.min(...ink.map((b) => b.x));
  const dy = TOP_PAD - Math.min(...ink.map((b) => b.y));
  const move = (p: { x: number; y: number }): void => {
    p.x += dx;
    p.y += dy;
  };
  for (const node of layout.nodes) {
    if (node.kind === "sum") {
      node.cx += dx;
      node.cy += dy;
    } else {
      move(node);
    }
    if (node.branchPoint) move(node.branchPoint);
  }
  for (const e of layout.edges) {
    e.points?.forEach(move);
    if (e.label) {
      e.midX += dx;
      e.midY += dy;
    }
    if (e.polarity) move(e.polarity);
  }
  layout.junctions.forEach(move);
  layout.width = Math.max(...ink.map((b) => b.x + b.width)) + dx + SIDE_PAD;
  layout.height = Math.max(...ink.map((b) => b.y + b.height)) + dy + BOTTOM_PAD;
}

/** Declared elements that nothing connects to, in rows under the diagram. */
function addShelf(layout: BlockDiagramLayout, orphans: FlowNode[], measures: Map<string, Measure>): void {
  if (!orphans.length) return;
  const wired = layout.nodes.length > 0;
  const right = Math.max(layout.width - SIDE_PAD, wired ? 480 : 900);
  let x = SIDE_PAD;
  let y = wired ? layout.height + 14 : TOP_PAD;
  if (wired) layout.unconnected = { x: SIDE_PAD, y: layout.height };
  let rowHeight = 0;
  let edge = 0;
  for (const node of orphans) {
    const measure = measures.get(node.id)!;
    const width = measure.w * PITCH;
    const height = measure.h * PITCH;
    if (x > SIDE_PAD && x + width > right) {
      x = SIDE_PAD;
      y += rowHeight + 24;
      rowHeight = 0;
    }
    const label = measure.lines.join("\n");
    if (node.kind === "block") {
      layout.nodes.push({
        kind: "block", id: node.id, label, labelLines: measure.lines, role: node.role,
        x, y, width, height, isReturn: false,
      });
    } else if (node.kind === "sum") {
      layout.nodes.push({ kind: "sum", id: node.id, cx: x + width / 2, cy: y + height / 2, r: width / 2 });
    } else {
      layout.nodes.push({ kind: "signal", id: node.id, label, x, y, width, height });
    }
    x += width + 24;
    edge = Math.max(edge, x - 24);
    rowHeight = Math.max(rowHeight, height);
  }
  layout.width = Math.max(layout.width, edge + SIDE_PAD);
  layout.height = y + rowHeight + BOTTOM_PAD;
}

/** Lower is better: page width, proportions, and how often the eye must return. */
function foldScore(width: number, height: number, bands: number): number {
  const aspect = width / height;
  return (
    Math.max(0, width - PAGE_WIDTH) / 200 +
    Math.max(0, aspect - MAX_ASPECT) * 2 +
    Math.max(0, MIN_ASPECT - aspect) * 3 +
    (bands - 1) * 0.35
  );
}

/** Row starts for every sensible fold, best proportions first. */
function foldOptions(
  graph: FlowGraph,
  place: (starts: number[], slack: number) => Placement,
  titleHeight: number
): number[][] {
  const pageWidth = (p: Placement): number => p.width * PITCH + SIDE_PAD * 2;
  const flat = place([0], 0);
  if (pageWidth(flat) <= COMPACT_WIDTH) return [[0]];
  const count = Math.max(0, ...graph.rank.values()) + 1;
  // A column's share of the row: its own width plus the gutter after it.
  const centres = Array.from({ length: count }, (_, c) => {
    const id = [...graph.rank].find(([, r]) => r === c)?.[0];
    return id ? flat.cells.get(id)!.x : 0;
  });
  const span = centres.map((x, c) => (centres[c + 1] ?? flat.width + 4) - x);
  return Array.from({ length: Math.min(MAX_BANDS, count) }, (_, i) => splitRanks(graph, span, i + 1))
    .map((starts) => {
      const p = place(starts, 0);
      const height = p.height * PITCH + TOP_PAD + BOTTOM_PAD + titleHeight;
      return { starts, score: foldScore(pageWidth(p), height, starts.length) };
    })
    .sort((a, b) => a.score - b.score)
    .map((o) => o.starts);
}

export function layoutBlockDiagram(ast: BlockDiagramAST): BlockDiagramLayout {
  const graph = analyseFlow(ast);
  const nets = groupNets(graph);
  const measures = measureNodes(graph, nets, 1);
  const titleHeight = ast.title ? TITLE.bandH : 0;
  let layout: BlockDiagramLayout = {
    width: 0, height: 0, nodes: [], edges: [], junctions: [], topOffset: TOP_PAD,
  };

  if (graph.nodes.size) {
    const netIndex = new Map(nets.flatMap((net, i) => net.edges.map((e) => [e, i] as const)));
    const labelWidth = new Map(
      graph.edges.map((e) => [e, Math.ceil((measureEdgeLabel(e.source.label)?.width ?? 0) / PITCH)]));
    const place = (starts: number[], slack: number, sizes = measures): Placement =>
      placeFlow(graph, starts, {
        sizes,
        labelWidth: (e) => labelWidth.get(e)!,
        netOf: (e) => netIndex.get(e)!,
        slack,
      });
    const [starts] = foldOptions(graph, place, titleHeight);
    let best: ReturnType<typeof draw> | undefined;
    for (const { slack, pinPitch } of ROOMIER) {
      const sizes = pinPitch === 1 ? measures : measureNodes(graph, nets, pinPitch);
      const attempt = draw(graph, nets, place(starts!, slack, sizes), sizes, pinPitch);
      if (!best || attempt.clashes < best.clashes) best = attempt;
      if (!best.clashes) break;
    }
    layout = best!.layout;
  }

  addShelf(layout, graph.orphans, measures);
  const titleWidth = ast.title
    ? estimateTextWidth(ast.title, TITLE.size, { fontWeight: TITLE.weight }) + SIDE_PAD * 2
    : 0;
  layout.width = Math.ceil(Math.max(360, titleWidth, layout.width));
  layout.height = Math.ceil(Math.max(TOP_PAD + BOTTOM_PAD, layout.height));
  layout.title = ast.title;
  return layout;
}
