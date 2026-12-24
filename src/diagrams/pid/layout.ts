import { applyPins } from "../../core/editing";
import { estimateTextWidth } from "../../core/text-metrics";
import { TITLE } from "../../core/theme";
import {
  bodyContact, boxAround, boxesOverlap, onCrownNozzle, OUTWARD, padBox, portRef, runLength, segmentBox, segmentsOf, SIDES,
  tapOffset, undersideContact, unionBoxes,
  type PortRef, type Side,
} from "./geometry";
import { placeCallouts, TAG_FONT, TAG_LINE, TAG_WRAP, textBlock, wrapBold } from "./labels";
import { placeNodes, type PlacementEdge, type PlacementNode } from "./placement";
import { findJunctions, Router, toPath, type Contact, type Obstacle } from "./routing";
import { GEOMETRY, normalizePidActuator } from "./symbols";
import { rankFromInstruments, rankNodes, resolveConnections, type Connection, type Endpoint } from "./topology";
import type {
  PidAST, PidBox, PidEquipment, PidInstrument, PidLabel, PidLayoutEquipment, PidLayoutInstrument,
  PidLayoutLine, PidLayoutLink, PidLayoutOffPage, PidLayoutResult, PidPoint,
} from "./types";

const PADDING = 30;
const INST_RADIUS = 14;
const INST_PITCH = 40;
/** Bubble offset that keeps a nozzle in the middle of the symbol open. */
const INST_ASIDE = 36;
/** Bubble centre below the symbol edge; leaves room for the tap line and the tag. */
const FIELD_OFFSET = 60;
/** Bubble centre above the symbol edge. */
const CONTROL_OFFSET = 48;
const EQUIP_CLEARANCE = 14;
const BUBBLE_CLEARANCE = 8;
const FLAG_FONT = 10;
const FLAG_LINE = 12;
/** Drop below a nozzle before a pipe turns towards its neighbour. */
const ELBOW = 26;

/** Unnamed battery-limit ends; the flag shows what the line carries instead. */
const GENERIC_REF = /^(source|dest|destination|sink|in|out|inlet|outlet)$/i;

/** Symbol, tag and hosted bubbles, all relative to the symbol centre. */
interface EquipmentCell {
  equip: PidEquipment;
  tag: PidLabel;
  bubbles: Array<{ inst: PidInstrument; dx: number; dy: number }>;
  extent: PidBox;
}

/** Where an instrument bubble belongs before exact coordinates are known. */
type Host =
  | { kind: "above" | "below"; equipId: string }
  | { kind: "pipe"; lineId: string }
  | { kind: "band"; equipIds: string[] }
  | { kind: "free" };

const targetId = (ref: string, known: { has(id: string): boolean }): string =>
  known.has(ref) ? ref : ref.split(".")[0]!;

function hostOf(inst: PidInstrument, equipIds: Set<string>, pipeIds: Set<string>): Host {
  const controls = [...new Set(inst.controls.map((ref) => targetId(ref, equipIds)))].filter((id) => equipIds.has(id));
  const measured = inst.measures.map((ref) => targetId(ref, equipIds)).find((id) => equipIds.has(id));
  const pipe = inst.measures.find((id) => pipeIds.has(id));
  const field = inst.category.startsWith("field_");
  if (field && measured) return { kind: "below", equipId: measured };
  if (field && pipe) return { kind: "pipe", lineId: pipe };
  if (controls.length > 1) return { kind: "band", equipIds: controls };
  if (controls.length === 1) return { kind: "above", equipId: controls[0]! };
  if (measured) return { kind: inst.category.startsWith("local_") ? "below" : "above", equipId: measured };
  if (pipe) return { kind: "pipe", lineId: pipe };
  return { kind: "free" };
}

function buildCell(
  equip: PidEquipment,
  piped: Set<Side>,
  wired: Set<Side>,
  above: PidInstrument[],
  below: PidInstrument[],
  /** Where the lowest pipe leaves the underside. */
  nozzleX: number
): EquipmentCell {
  const { width, height } = GEOMETRY[equip.equipType];
  const half = { x: width / 2, y: height / 2 };
  const topFree = !piped.has("top") && !wired.has("top") && above.length === 0;
  const bottomFree = !piped.has("bottom") && !wired.has("bottom") && below.length === 0;
  // With the lower nozzle in use, bubbles hang on the side that is still open.
  const aside = piped.has("left") && !piped.has("right") ? 1 : -1;

  // Keep the tag off whichever nozzle carries a line: below, else above,
  // else beside the lower nozzle, opposite the bubbles.
  const lines = wrapBold(equip.tag ?? equip.id, TAG_FONT, TAG_WRAP);
  const under = half.y + 16;
  // An off-centre nozzle leaves the room under the symbol on its inner side.
  const beside = nozzleX ? -Math.sign(nozzleX) : -aside;
  const tag = bottomFree
    ? textBlock(lines, 0, under, "middle", TAG_FONT, TAG_LINE, 600)
    : topFree
      ? textBlock(lines, 0, -half.y - 8 - (lines.length - 1) * TAG_LINE, "middle", TAG_FONT, TAG_LINE, 600)
      : textBlock(lines, nozzleX + beside * 11, under, beside > 0 ? "start" : "end", TAG_FONT, TAG_LINE, 600);

  const offsets = (count: number, side: "top" | "bottom"): number[] => {
    if (!piped.has(side)) return Array.from({ length: count }, (_, i) => (i - (count - 1) / 2) * INST_PITCH);
    const first = (side === "bottom" ? tapOffset(equip.equipType, INST_ASIDE, INST_RADIUS + BUBBLE_CLEARANCE) : undefined)
      ?? Math.max(INST_ASIDE, half.x + EQUIP_CLEARANCE);
    return Array.from({ length: count }, (_, i) => aside * (first + i * INST_PITCH));
  };
  const fieldY = half.y + FIELD_OFFSET;
  const controlY = -half.y - CONTROL_OFFSET;
  const bubbles = [
    ...offsets(below.length, "bottom").map((dx, i) => ({ inst: below[i]!, dx, dy: fieldY })),
    ...offsets(above.length, "top").map((dx, i) => ({ inst: above[i]!, dx, dy: controlY })),
  ];
  const extent = unionBoxes([
    boxAround(0, 0, half.x, half.y),
    tag.box,
    ...(equip.attrs.fail ? [{ left: 0, right: 34, top: -22, bottom: 0 }] : []),
    ...bubbles.map((b) => boxAround(b.dx, b.dy, INST_RADIUS + 4)),
  ]);
  return { equip, tag, bubbles, extent };
}

interface Flag {
  key: string;
  lineId: string;
  role: "from" | "to";
  ref: string;
  label: string[];
  width: number;
  height: number;
}

function buildFlag(connection: Connection, role: "from" | "to", end: Extract<Endpoint, { kind: "offpage" }>): Flag {
  const { line } = connection;
  const text = GENERIC_REF.test(end.ref) ? line.service ?? (role === "from" ? "From" : "To") : end.ref;
  const label = wrapBold(text, FLAG_FONT, 84);
  const width = Math.round(Math.max(...label.map((l) => estimateTextWidth(l, FLAG_FONT, { fontWeight: 600 })))) + 26;
  return { key: end.key, lineId: line.id, role, ref: end.ref, label, width, height: label.length * FLAG_LINE + 10 };
}

/** Flags point along the flow: pipes leave a source at its tip and enter a destination at its tail. */
function flagPort(flag: Flag): PortRef {
  return flag.role === "from"
    ? { x: flag.width / 2, y: 0, side: "right" }
    : { x: -flag.width / 2, y: 0, side: "left" };
}

/** Cross-axis distance between two nodes that leaves the pipe with the fewest bends. */
function alignmentOffset(from: PortRef, to: PortRef, drop: number, vertical: boolean): number {
  if (vertical) return Math.round(from.x - to.x);
  const lead = (port: PortRef, step: number) => (port.side === "top" ? -step : port.side === "bottom" ? step : 0);
  const offset = from.side === to.side
    ? from.y - to.y
    : from.y + lead(from, drop) - (to.y + lead(to, ELBOW));
  return Math.round(offset);
}

export function layoutPid(ast: PidAST, pins?: Map<string, PidPoint>): PidLayoutResult {
  const vertical = ast.direction === "TB";
  const connections = resolveConnections(ast);
  const equipIds = new Set(ast.equipment.map((equip) => equip.id));
  const pipeIds = new Set(connections.filter((c) => c.process).map((c) => c.key));

  // ── 1. Reserve one cell per equipment and one flag per off-page end ──
  const hosts = new Map(ast.instruments.map((inst) => [inst.tag, hostOf(inst, equipIds, pipeIds)]));
  const hosted = (kind: "above" | "below", equipId: string) =>
    ast.instruments.filter((inst) => {
      const host = hosts.get(inst.tag)!;
      return host.kind === kind && host.equipId === equipId;
    });
  const piped = new Map<string, Set<Side>>(ast.equipment.map((equip) => [equip.id, new Set()]));
  const wired = new Map<string, Set<Side>>(ast.equipment.map((equip) => [equip.id, new Set()]));
  for (const { process, from, to } of connections) {
    for (const end of [from, to]) {
      if (end.kind === "equip" && end.port) (process ? piped : wired).get(end.equip.id)!.add(end.port.side);
    }
  }
  const pipePorts = (id: string) => connections.filter((c) => c.process).flatMap(({ from, to }) =>
    [from, to].flatMap((end) => (end.kind === "equip" && end.equip.id === id ? [end.port!] : [])));
  const cells = new Map(ast.equipment.map((equip) => {
    const nozzle = pipePorts(equip.id).find((port) => port.side === "bottom");
    return [equip.id, buildCell(
      equip, piped.get(equip.id)!, wired.get(equip.id)!,
      hosted("above", equip.id), hosted("below", equip.id), nozzle?.x ?? 0
    )];
  }));

  const nodeKey = (end: Endpoint): string | undefined =>
    end.kind === "equip" ? end.equip.id : end.kind === "offpage" ? end.key : undefined;
  const flags = new Map<string, Flag>();
  for (const connection of connections) {
    for (const role of ["from", "to"] as const) {
      const end = connection[role];
      if (end.kind === "offpage") flags.set(end.key, buildFlag(connection, role, end));
    }
  }

  // ── 2. Place process nodes by topology ──────────────────────────────
  const edges: PlacementEdge[] = [];
  const flowFlags = new Set<string>();
  const nodePort = (end: Endpoint): PortRef | undefined =>
    end.kind === "equip" ? end.port!
      : end.kind === "offpage" ? flagPort(flags.get(end.key)!) : undefined;
  for (const { line, process, from, to } of connections) {
    const [a, b] = [nodeKey(from), nodeKey(to)];
    if (!process || !a || !b) continue;
    for (const end of [from, to]) if (end.kind === "offpage") flowFlags.add(end.key);
    const [fromPort, toPort] = [nodePort(from)!, nodePort(to)!];
    const cell = cells.get(a);
    const besideNozzle = cell && fromPort.side === "bottom" && cell.tag.box.top > 0 && cell.tag.box.right > fromPort.x;
    const drop = besideNozzle ? Math.max(ELBOW, cell.tag.box.bottom - fromPort.y + 12) : ELBOW;
    edges.push({ from: a, to: b, major: line.lineType === "process", offset: alignmentOffset(fromPort, toPort, drop, vertical) });
  }
  const nodeIds = [...ast.equipment.map((equip) => equip.id), ...flowFlags];
  const rank = rankNodes(nodeIds, edges);
  const flowing = rank.size > 0;
  ast.equipment.forEach((equip, index) => {
    if (rank.has(equip.id)) return;
    rank.set(equip.id, flowing ? rankFromInstruments(ast, equip.id, rank) ?? 0 : index);
  });
  const nodes = nodeIds.map((id): PlacementNode => {
    const flag = flags.get(id);
    const box = flag ? boxAround(0, 0, flag.width / 2, flag.height / 2) : cells.get(id)!.extent;
    const x: [number, number] = [box.left, box.right];
    const y: [number, number] = [box.top, box.bottom];
    return { id, main: vertical ? y : x, cross: vertical ? x : y };
  });
  const placed = new Map<string, PidPoint>(
    nodes.length
      ? [...placeNodes(nodes, rank, edges)].map(([id, at]) => [
        id,
        vertical ? { x: at.cross + PADDING, y: at.main + TITLE.bandH } : { x: at.main + PADDING, y: at.cross + TITLE.bandH },
      ])
      : []
  );

  const equipment = ast.equipment.map((equip) => {
    const { width, height } = GEOMETRY[equip.equipType];
    const { x, y } = placed.get(equip.id)!;
    return { equip, x: x - width / 2, y: y - height / 2, width, height };
  });
  applyPins(equipment, pins, { id: (item) => item.equip.id, position: () => "free" });
  const laidOut = equipment.map((item): PidLayoutEquipment => {
    const [cx, cy] = [item.x + item.width / 2, item.y + item.height / 2];
    const { tag } = cells.get(item.equip.id)!;
    return {
      ...item, cx, cy,
      splitCrown: pipePorts(item.equip.id).some((port) => onCrownNozzle(item.equip.equipType, port)),
      ports: Object.fromEntries(Object.entries(GEOMETRY[item.equip.equipType].ports)
        .map(([name, p]) => [name, { x: cx + p.x, y: cy + p.y }])),
      tag: {
        ...tag, x: tag.x + cx, y: tag.y + cy,
        box: { left: tag.box.left + cx, right: tag.box.right + cx, top: tag.box.top + cy, bottom: tag.box.bottom + cy },
      },
    };
  });
  const equipById = new Map(laidOut.map((item) => [item.equip.id, item]));

  const instruments = new Map<string, PidLayoutInstrument>();
  const pinnedBubble = (inst: PidInstrument, cx: number, cy: number): PidLayoutInstrument => {
    const corner = { x: cx - INST_RADIUS, y: cy - INST_RADIUS };
    applyPins([corner], pins, { id: () => inst.tag, position: () => "free" });
    return { inst, cx: corner.x + INST_RADIUS, cy: corner.y + INST_RADIUS, r: INST_RADIUS };
  };
  const addInstrument = (inst: PidInstrument, cx: number, cy: number) =>
    instruments.set(inst.tag, pinnedBubble(inst, cx, cy));
  for (const cell of cells.values()) {
    const { cx, cy } = equipById.get(cell.equip.id)!;
    for (const { inst, dx, dy } of cell.bubbles) addInstrument(inst, cx + dx, cy + dy);
  }
  const offPage = new Map<string, PidLayoutOffPage>();
  const addFlag = (flag: Flag, at: PidPoint) =>
    offPage.set(flag.key, { ...flag, cx: at.x, cy: at.y });
  for (const key of flowFlags) addFlag(flags.get(key)!, placed.get(key)!);

  // ── 3. Route the process pipes around everything placed so far ──────
  const flagBox = (f: PidLayoutOffPage) => boxAround(f.cx, f.cy, f.width / 2, f.height / 2);
  const bubbleBox = (i: PidLayoutInstrument) => boxAround(i.cx, i.cy, i.r);
  const equipObstacles = (item: PidLayoutEquipment): Obstacle[] => [
    { body: { left: item.x, right: item.x + item.width, top: item.y, bottom: item.y + item.height }, pad: EQUIP_CLEARANCE },
    { body: item.tag.box, pad: 4 },
    ...(item.equip.attrs.fail
      ? [{ body: { left: item.cx + 17, right: item.cx + 34, top: item.cy - 21, bottom: item.cy - 11 }, pad: 2 }]
      : []),
  ];
  const obstacles: Obstacle[] = [
    ...laidOut.flatMap(equipObstacles),
    ...[...instruments.values()].map((i) => ({ body: bubbleBox(i), pad: BUBBLE_CLEARANCE })),
    ...[...offPage.values()].map((f) => ({ body: flagBox(f), pad: BUBBLE_CLEARANCE })),
  ];
  const router = new Router(obstacles);
  const routed = new Map<string, PidPoint[]>();
  const nets = pipeNets(connections);

  const equipContact = (item: PidLayoutEquipment, ref: PortRef): Contact => {
    const inset = ref.side === "left" ? ref.x + item.width / 2
      : ref.side === "right" ? item.width / 2 - ref.x
        : ref.side === "top" ? ref.y + item.height / 2 : item.height / 2 - ref.y;
    // Turn past the tag as well, so pipes into stacked equipment line up.
    const overhang = ref.side === "left" ? item.x - item.tag.box.left
      : ref.side === "right" ? item.tag.box.right - item.x - item.width : 0;
    const reach = Math.max(EQUIP_CLEARANCE, overhang + 6);
    return { x: item.cx + ref.x, y: item.cy + ref.y, side: ref.side, escape: inset + reach };
  };
  const contactsOf = (end: Endpoint): Contact[] => {
    switch (end.kind) {
      case "equip": {
        const item = equipById.get(end.equip.id)!;
        const type = end.equip.equipType;
        if (end.port) return [equipContact(item, end.port)];
        const open = SIDES.filter((side) => !piped.get(end.equip.id)!.has(side) && !wired.get(end.equip.id)!.has(side));
        return (open.length ? open : SIDES).map((side) => equipContact(item, bodyContact(type, side)));
      }
      case "inst": return bubbleContacts(instruments.get(end.tag)!);
      case "pipe": return pipeContacts(routed.get(end.lineId) ?? []);
      case "offpage": {
        const flag = offPage.get(end.key)!;
        const port = flagPort(flags.get(end.key)!);
        return [{ x: flag.cx + port.x, y: flag.cy + port.y, side: port.side, escape: BUBBLE_CLEARANCE }];
      }
    }
  };
  const ready = (end: Endpoint): boolean =>
    end.kind === "equip" ||
    (end.kind === "inst" && instruments.has(end.tag)) ||
    (end.kind === "pipe" && routed.has(end.lineId)) ||
    (end.kind === "offpage" && offPage.has(end.key));
  const drawConnections = (pending: Connection[], net: (c: Connection) => string): Connection[] => {
    let waiting = pending;
    for (let progress = true; progress && waiting.length;) {
      const drawable = waiting.filter((c) => ready(c.from) && ready(c.to));
      for (const c of drawable) {
        const id = net(c);
        routed.set(c.key, router.route({ net: id, from: contactsOf(c.from), to: contactsOf(c.to), bus: busEnd(id) }));
      }
      waiting = waiting.filter((c) => !drawable.includes(c));
      progress = drawable.length > 0;
    }
    return waiting;
  };
  // Short direct pipes first, so long recycles are the ones that detour.
  const span = (c: Connection): number => {
    const [a, b] = [contactsOf(c.from)[0]!, contactsOf(c.to)[0]!];
    return runLength(a, b) + (c.process && b.x < a.x ? 400 : 0);
  };
  const shortestFirst = (list: Connection[]): Connection[] => {
    const direct = list.filter((c) => ready(c.from) && ready(c.to))
      .map((c) => ({ c, span: span(c) })).sort((a, b) => a.span - b.span).map(({ c }) => c);
    return [...direct, ...list.filter((c) => !direct.includes(c))];
  };
  const laterPipes = drawConnections(shortestFirst(connections.filter((c) => c.process)), (c) => nets.get(c.key)!);
  // Whatever tees off a pipe is already attached to it, so those stay put.
  const teed = new Set(connections.filter((c) => c.from.kind === "pipe" || c.to.kind === "pipe").map((c) => nets.get(c.key)));
  for (const net of new Set(nets.values())) if (!teed.has(net)) router.mergeRuns(net);

  // ── 4. Place what hangs off a pipe, a controller group or another bubble ──
  const isClear = (box: PidBox, crossing: PidBox[] = []): boolean =>
    obstacles.every((o) => !boxesOverlap(box, padBox(o.body, 5))) &&
    [...routed.values()].flatMap(segmentsOf).every(([a, b]) => {
      const stroke = segmentBox(a, b, 4);
      return !boxesOverlap(box, stroke) && crossing.every((c) => !boxesOverlap(c, stroke));
    }) &&
    crossing.every((c) => obstacles.every((o) => !boxesOverlap(c, o.body)));
  const settle = (inst: PidInstrument, spots: Array<{ at: PidPoint; stem?: PidBox }>) => {
    const spot = spots.find(({ at, stem }) => isClear(boxAround(at.x, at.y, INST_RADIUS + 3), stem ? [stem] : [])) ?? spots[0]!;
    addInstrument(inst, spot.at.x, spot.at.y);
    router.add({ body: bubbleBox(instruments.get(inst.tag)!), pad: BUBBLE_CLEARANCE });
  };
  const contentTop = () => Math.min(TITLE.bandH, ...obstacles.map((o) => o.body.top), ...[...routed.values()].flat().map((p) => p.y));

  for (const inst of ast.instruments) {
    const host = hosts.get(inst.tag)!;
    if (host.kind === "pipe" && routed.has(host.lineId)) settle(inst, spotsAlong(routed.get(host.lineId)!));
  }
  for (const inst of ast.instruments) {
    const host = hosts.get(inst.tag)!;
    if (host.kind !== "band") continue;
    const xs = host.equipIds.map((id) => equipById.get(id)!.cx);
    settle(inst, spotsBeside({ x: xs.reduce((sum, x) => sum + x, 0) / xs.length, y: contentTop() - CONTROL_OFFSET }));
  }
  const partnerOf = (tag: string): PidPoint | undefined => {
    for (const { from, to } of connections) {
      const other = from.kind === "inst" && from.tag === tag ? to : to.kind === "inst" && to.tag === tag ? from : undefined;
      if (other && ready(other)) return contactsOf(other)[0];
    }
    return undefined;
  };
  let unplaced = ast.instruments.filter((inst) => !instruments.has(inst.tag));
  while (unplaced.length) {
    const inst = unplaced.find((candidate) => partnerOf(candidate.tag)) ?? unplaced[0]!;
    const partner = partnerOf(inst.tag);
    settle(inst, partner ? spotsAround(partner) : spotsBeside({ x: PADDING + INST_RADIUS, y: contentTop() - CONTROL_OFFSET }));
    unplaced = unplaced.filter((other) => other !== inst);
  }
  for (const [key, flag] of flags) {
    if (offPage.has(key)) continue;
    const { from, to } = connections.find((c) => nodeKey(c[flag.role]) === key)!;
    const other = flag.role === "from" ? to : from;
    const near = ready(other) ? contactsOf(other)[0]! : { x: PADDING, y: contentTop() - CONTROL_OFFSET };
    const reach = flag.width / 2 + 44;
    const spots = [1, 2, 3, 4].flatMap((ring) => [0, -1, 1, -2, 2].map((row) => ({
      x: near.x + (flag.role === "from" ? -reach : reach) * ring, y: near.y + row * 40,
    })));
    addFlag(flag, spots.find((at) => isClear(boxAround(at.x, at.y, flag.width / 2 + 3, flag.height / 2 + 3))) ?? spots[0]!);
    router.add({ body: flagBox(offPage.get(key)!), pad: BUBBLE_CLEARANCE });
  }

  // ── 5. Route instrument taps, then signals, then implied control links ──
  const signals = connections.filter((c) => !c.process);
  const signalNet = signalNets(signals);
  drawConnections(laterPipes, (c) => nets.get(c.key)!);

  const linked = (tag: string, id: string) =>
    connections.some(({ line }) => (line.from.id === tag && line.to.id === id) || (line.from.id === id && line.to.id === tag));
  const links: PidLayoutLink[] = [];
  const link = (inst: PidInstrument, target: string, kind: PidLayoutLink["kind"], to: Contact[]) => {
    if (!to.length) return;
    // Several transmitters on one vessel may share its tapping point.
    const net = kind === "tap" ? `tap:${target}` : `link:${inst.tag}:${target}`;
    const points = router.route({ net, from: bubbleContacts(instruments.get(inst.tag)!), to });
    links.push({ tag: inst.tag, target, kind, points, path: toPath(points) });
  };
  const drawTaps = () => {
    for (const inst of ast.instruments) {
      const inControlRoom = inst.category.startsWith("cr_");
      for (const ref of new Set(inst.measures)) {
        const id = targetId(ref, equipIds);
        if (linked(inst.tag, id) || links.some((l) => l.tag === inst.tag && l.target === (equipIds.has(id) ? id : ref))) continue;
        const kind = inControlRoom ? "electric" : "tap";
        const equip = equipById.get(id)?.equip;
        if (equip) {
          const item = equipById.get(id)!;
          const underside = undersideContact(equip.equipType, instruments.get(inst.tag)!.cx - item.cx);
          link(inst, id, kind, [...(underside ? [equipContact(item, underside)] : []), ...contactsOf({ kind: "equip", equip })]);
        }
        else if (routed.has(ref)) link(inst, ref, kind, pipeContacts(routed.get(ref)!));
      }
    }
  };
  drawTaps();
  drawConnections(shortestFirst(signals), signalNet);
  drawTaps(); // for readings taken off a signal line
  for (const inst of ast.instruments) {
    for (const ref of new Set(inst.controls)) {
      const id = targetId(ref, equipIds);
      const equip = equipById.get(id)?.equip;
      if (!equip || linked(inst.tag, id)) continue;
      const valve = equip.equipType === "valve_control";
      const actuator = normalizePidActuator(equip.attrs.actuator) ?? "diaphragm";
      const kind = valve && (actuator === "diaphragm" || actuator === "piston") ? "pneumatic" : "electric";
      link(inst, id, kind, contactsOf({ kind: "equip", equip, port: valve ? portRef(equip.equipType, "signal") : undefined }));
    }
  }

  // ── 6. Annotate pipes and measure the canvas ────────────────────────
  const lines = connections.map((connection): PidLayoutLine => {
    const { line, key, process } = connection;
    const points = routed.get(key)!;
    const pathStart = !process && signalNet(connection).startsWith("in:") ? "to" as const : "from" as const;
    return { line, points, pathStart, path: toPath(pathStart === "to" ? [...points].reverse() : points) };
  });
  const flagList = [...offPage.values()];
  placeCallouts(
    lines,
    obstacles.map((o) => padBox(o.body, 3)),
    links.map((l) => l.points),
    new Set(flagList.filter((f) => GENERIC_REF.test(f.ref)).map((f) => f.lineId))
  );
  const content = unionBoxes([
    ...obstacles.map((o) => o.body),
    ...lines.flatMap((l) => [...segmentsOf(l.points).map(([a, b]) => segmentBox(a, b, 2)), ...(l.callout ? [l.callout.box] : [])]),
    ...links.flatMap((l) => segmentsOf(l.points).map(([a, b]) => segmentBox(a, b, 2))),
    ...(obstacles.length ? [] : [{ left: PADDING, right: PADDING, top: TITLE.bandH, bottom: TITLE.bandH }]),
  ]);
  const titleWidth = ast.title ? estimateTextWidth(ast.title, TITLE.size, { fontWeight: TITLE.weight }) : 0;
  const width = Math.max(content.right - content.left, titleWidth, 340) + PADDING * 2;
  const top = content.top - PADDING - (ast.title ? TITLE.bandH - 12 : 0);
  return {
    x: Math.floor((content.left + content.right - width) / 2),
    y: Math.floor(top),
    width: Math.ceil(width),
    height: Math.ceil(Math.max(content.bottom + PADDING - top, 180)),
    equipment: laidOut,
    instruments: ast.instruments.map((inst) => instruments.get(inst.tag)!),
    offPage: flagList,
    lines,
    links,
    junctions: findJunctions(connections.filter((c) => c.process).map((c) => ({ net: nets.get(c.key)!, points: routed.get(c.key)! }))),
    title: ast.title,
    titleSourceRange: ast.titleSourceRange,
  };
}

function bubbleContacts(i: PidLayoutInstrument): Contact[] {
  const shared = i.inst.category.endsWith("shared");
  return [0, -9, 9].flatMap((shift) => {
    const reach = shared ? i.r : Math.round(Math.sqrt(i.r ** 2 - shift ** 2) * 10) / 10;
    const escape = i.r + BUBBLE_CLEARANCE - reach;
    const bias = shift ? 12 : 0;
    return [
      { x: i.cx + shift, y: i.cy - reach, side: "top" as const, escape, bias },
      { x: i.cx + shift, y: i.cy + reach, side: "bottom" as const, escape, bias },
      { x: i.cx - reach, y: i.cy + shift, side: "left" as const, escape, bias },
      { x: i.cx + reach, y: i.cy + shift, side: "right" as const, escape, bias },
    ];
  });
}

/** Tapping points along a pipe, away from its ends and corners, facing either way. */
function pipeContacts(points: PidPoint[]): Contact[] {
  const facing = ([a, b]: [PidPoint, PidPoint], t: number): Contact[] =>
    (a.y === b.y ? ["top", "bottom"] as const : ["left", "right"] as const).map((side) => ({
      x: Math.round(a.x + (b.x - a.x) * t), y: Math.round(a.y + (b.y - a.y) * t), side, escape: 12,
    }));
  const contacts = segmentsOf(points).flatMap((segment) => {
    const steps = Math.floor((runLength(...segment) - 12) / 24);
    return Array.from({ length: Math.max(0, steps) }, (_, i) => (i + 1) / (steps + 1)).flatMap((t) => facing(segment, t));
  });
  return contacts.length ? contacts : facing(longestRun(points), 0.5);
}

function longestRun(points: PidPoint[]): [PidPoint, PidPoint] {
  return segmentsOf(points).reduce((best, s) => (runLength(...s) > runLength(...best) ? s : best), [points[0]!, points[0]!]);
}

/** Bubble positions on a short stem off the pipe, nearest the middle of its longest run first. */
function spotsAlong(points: PidPoint[]): Array<{ at: PidPoint; stem?: PidBox }> {
  const [a, b] = longestRun(points);
  const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  return pipeContacts(points)
    .flatMap((c) => [38, 52, 70, 92].map((distance) => {
      const out = OUTWARD[c.side];
      const at = { x: c.x + out.x * distance, y: c.y + out.y * distance };
      return {
        at,
        stem: segmentBox({ x: c.x + out.x * 6, y: c.y + out.y * 6 }, at, 2),
        cost: Math.abs(c.x - middle.x) + Math.abs(c.y - middle.y) + distance * 2,
      };
    }))
    .sort((p, q) => p.cost - q.cost);
}

function spotsBeside(centre: PidPoint): Array<{ at: PidPoint }> {
  return Array.from({ length: 24 }, (_, i) => ({
    at: { x: Math.round(centre.x + (i % 2 ? 1 : -1) * Math.ceil(i / 2) * INST_PITCH), y: centre.y },
  }));
}

function spotsAround(centre: PidPoint): Array<{ at: PidPoint }> {
  return [1, 2, 3, 4].flatMap((ring) => {
    const d = ring * 56;
    return [[d, 0], [0, -d], [0, d], [-d, 0], [d, -d], [d, d], [-d, -d], [-d, d]]
      .map(([dx, dy]) => ({ at: { x: centre.x + dx!, y: centre.y + dy! } }));
  });
}

/**
 * Pipes that meet at one nozzle are one hydraulic node: they may share a run
 * and join with a tee. Everything else has to stay visibly separate.
 */
function pipeNets(connections: Connection[]): Map<string, string> {
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    const up = parent.get(key);
    return up === undefined || up === key ? key : find(up);
  };
  const pipes = connections.filter((c) => c.process);
  for (const { key, from, to } of pipes) {
    for (const end of [from, to]) {
      let node: string | undefined;
      if (end.kind === "pipe") node = `line:${end.lineId}`;
      if (end.kind === "equip") {
        const { x, y } = end.port!;
        node = `${end.equip.id}@${x},${y}`;
      }
      if (node) parent.set(find(node), find(`line:${key}`));
    }
  }
  return new Map(pipes.map(({ key }) => [key, find(`line:${key}`)]));
}

/**
 * Three or more like signals into (or out of) one shared controller are drawn
 * as a bus with drops; any smaller number keeps its own conductor.
 */
function signalNets(signals: Connection[]): (c: Connection) => string {
  const count = new Map<string, number>();
  const keys = ({ line, from, to }: Connection) => [
    ...(from.kind === "inst" ? [`out:${from.tag}:${line.lineType}`] : []),
    ...(to.kind === "inst" ? [`in:${to.tag}:${line.lineType}`] : []),
  ];
  for (const signal of signals) for (const key of keys(signal)) count.set(key, (count.get(key) ?? 0) + 1);
  return (signal) => keys(signal).find((key) => count.get(key)! >= 3) ?? `signal:${signal.key}`;
}

function busEnd(net: string): "from" | "to" | undefined {
  return net.startsWith("in:") ? "to" : net.startsWith("out:") ? "from" : undefined;
}
