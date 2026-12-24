import type { PidAST, PidEquipment, PidLine } from "./types";
import { crownNozzle, portRef, type PortRef } from "./geometry";
import { GEOMETRY } from "./symbols";

/** What a line end refers to. `offpage` is any name not declared on this sheet. */
export type Endpoint =
  | { kind: "equip"; equip: PidEquipment; port?: PortRef }
  | { kind: "inst"; tag: string }
  | { kind: "pipe"; lineId: string }
  | { kind: "offpage"; key: string; ref: string };

export interface Connection {
  line: PidLine;
  /** Unique even when two lines were given the same id. */
  key: string;
  /** Carries process fluid, as opposed to a signal. */
  process: boolean;
  from: Endpoint;
  to: Endpoint;
}

function isProcessLine(line: PidLine): boolean {
  return line.lineType === "process" || line.lineType === "process_minor";
}

function defaultPort(
  role: "from" | "to",
  equip: PidEquipment,
  direction: PidAST["direction"]
): string {
  const type = equip.equipType;
  const { ports } = GEOMETRY[type];
  const vertical =
    type === "tank_atm" || type === "tank_cone_roof" || type === "vessel_v" ||
    type === "column_tray" || type === "column_packed" || direction === "TB";
  const candidates = role === "from"
    ? [vertical ? "bottom" : "out", "out", "bottom"]
    : [vertical ? "top" : "in", "in", "top"];
  return candidates.find((name) => name in ports)!;
}

export function resolveConnections(ast: PidAST): Connection[] {
  const equipById = new Map(ast.equipment.map((equip) => [equip.id, equip]));
  const tags = new Set(ast.instruments.map((inst) => inst.tag));
  const lineById = new Map(ast.lines.map((line) => [line.id, line]));
  /** A pipe may tee off another line, unless that line hangs off this one. */
  const canTee = (target: string, line: PidLine): boolean => {
    const seen = new Set<string>();
    const queue = [target];
    for (const id of queue) {
      if (id === line.id) return false;
      const next = lineById.get(id);
      if (!next || seen.has(id)) continue;
      seen.add(id);
      queue.push(next.from.id, next.to.id);
    }
    return true;
  };

  const connections = ast.lines.map((line, index): Connection => {
    const key = lineById.get(line.id) === line ? line.id : `${line.id}#${index}`;
    const process = isProcessLine(line);
    const resolve = (role: "from" | "to"): Endpoint => {
      const { id, port: named } = line[role];
      const equip = equipById.get(id);
      if (equip) {
        const known = named !== undefined && named in GEOMETRY[equip.equipType].ports ? named : undefined;
        // A signal without a named port lands on the actuator, or on whichever
        // side of the body is free — never on a process nozzle.
        const fallback = process
          ? defaultPort(role, equip, ast.direction)
          : equip.equipType === "valve_control" ? "signal" : undefined;
        const port = known ?? fallback;
        return { kind: "equip", equip, port: port === undefined ? undefined : portRef(equip.equipType, port) };
      }
      if (tags.has(id)) return { kind: "inst", tag: id };
      if (lineById.has(id) && canTee(id, line)) return { kind: "pipe", lineId: id };
      return { kind: "offpage", key: `offpage:${key}:${role}`, ref: id };
    };
    return { line, key, process, from: resolve("from"), to: resolve("to") };
  });
  separateCrownFlows(connections);
  return connections;
}

/** Split a `top` port that carries both an outgoing and a returning pipe. */
function separateCrownFlows(connections: Connection[]): void {
  const users = new Map<string, Array<{ end: Extract<Endpoint, { kind: "equip" }>; role: "from" | "to" }>>();
  for (const connection of connections) {
    if (!connection.process) continue;
    for (const role of ["from", "to"] as const) {
      const end = connection[role];
      if (end.kind !== "equip" || end.port?.side !== "top" || end.port.x !== 0) continue;
      users.set(end.equip.id, [...(users.get(end.equip.id) ?? []), { end, role }]);
    }
  }
  for (const ends of users.values()) {
    if (new Set(ends.map(({ role }) => role)).size < 2) continue;
    for (const { end, role } of ends) end.port = crownNozzle(end.equip.equipType, role) ?? end.port;
  }
}

interface RankEdge {
  from: string;
  to: string;
  major: boolean;
}

/**
 * Assign flow nodes to graph ranks instead of declaration slots.
 *
 * A P&ID commonly contains return and recycle lines, so the process graph is
 * not necessarily acyclic. A depth-first pass identifies only edges that close
 * a cycle; the remaining DAG is ranked by longest path, so a merge always
 * follows the longer of two unequal trains. The walk starts where the main
 * feed enters the sheet, which keeps a reboiler or recycle loop downstream of
 * the unit it serves. Declaration order is only the tie breaker.
 */
export function rankNodes(ids: string[], edges: RankEdge[]): Map<string, number> {
  const outgoing = new Map<string, string[]>(ids.map((id) => [id, []]));
  const incoming = new Map<string, string[]>(ids.map((id) => [id, []]));
  const feedsMain = new Set<string>();
  for (const { from, to, major } of edges) {
    if (from === to) continue;
    if (major) feedsMain.add(from);
    if (outgoing.get(from)!.includes(to)) continue;
    outgoing.get(from)!.push(to);
    incoming.get(to)!.push(from);
  }
  const connected = ids.filter((id) => outgoing.get(id)!.length + incoming.get(id)!.length > 0);

  const roots = connected.filter((id) => incoming.get(id)!.length === 0);
  const branching = [...connected].sort((a, b) => outgoing.get(b)!.length - outgoing.get(a)!.length);
  const starts = [
    ...roots.filter((id) => feedsMain.has(id)),
    ...roots.filter((id) => !feedsMain.has(id)),
    // A closed loop has no formal root; enter it at its strongest split.
    ...branching,
  ];

  const state = new Map<string, "active" | "done">();
  const forward = new Map<string, string[]>(ids.map((id) => [id, []]));
  const finished: string[] = [];
  const visit = (id: string): void => {
    state.set(id, "active");
    for (const child of outgoing.get(id)!) {
      if (state.get(child) === "active") continue; // closes a cycle
      forward.get(id)!.push(child);
      if (!state.has(child)) visit(child);
    }
    state.set(id, "done");
    finished.push(id);
  };
  for (const id of starts) if (!state.has(id)) visit(id);

  const topological = finished.reverse();
  const rank = new Map<string, number>(topological.map((id) => [id, 0]));
  const predecessors = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const id of topological) {
    for (const child of forward.get(id)!) {
      predecessors.get(child)!.push(id);
      rank.set(child, Math.max(rank.get(child)!, rank.get(id)! + 1));
    }
  }

  // Slide tributaries (a dosing tank and its pump, a steam supply) next to the
  // equipment they feed instead of leaving them at the far edge of the sheet.
  const tributary = new Set<string>();
  for (const id of topological) {
    if (forward.get(id)!.length === 1 && predecessors.get(id)!.every((p) => tributary.has(p))) tributary.add(id);
  }
  for (const id of [...topological].reverse()) {
    if (tributary.has(id)) rank.set(id, rank.get(forward.get(id)![0]!)! - 1);
  }
  return rank;
}

/**
 * Column for equipment that has no process piping of its own (a burner, a
 * pressure tap): beside the equipment its instruments relate it to.
 */
export function rankFromInstruments(ast: PidAST, id: string, rank: Map<string, number>): number | undefined {
  const links = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    links.set(a, [...(links.get(a) ?? []), b]);
    links.set(b, [...(links.get(b) ?? []), a]);
  };
  for (const line of ast.lines) if (!isProcessLine(line)) link(line.from.id, line.to.id);
  for (const inst of ast.instruments) {
    for (const target of [...inst.measures, ...inst.controls]) link(inst.tag, target);
  }
  const seen = new Set([id]);
  const queue = [id];
  for (const current of queue) {
    for (const next of links.get(current) ?? []) {
      if (seen.has(next)) continue;
      const found = rank.get(next);
      if (found !== undefined) return found;
      seen.add(next);
      queue.push(next);
    }
  }
  return undefined;
}
