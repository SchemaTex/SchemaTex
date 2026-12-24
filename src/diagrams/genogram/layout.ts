import type {
  DiagramAST,
  Individual,
  Relationship,
  RelationshipType,
  LayoutConfig,
  LayoutResult,
  LayoutNode,
  LayoutEdge,
} from "../../core/types";

import { estimateTextWidth } from "../../core/text-metrics";
import { captionLineHeight, individualCaptions } from "./captions";
import { assignGenerations, buildGraph, type FamilyUnit, type LayoutGraph } from "./graph";
import { placeFamily } from "./placement";
import { individualPerimeter } from "./symbols";
import { twinPaths } from "./line-forms";
import { EMOTIONAL_REL_TYPES, routeEmotionalEdges } from "./routing";

interface GenogramLayoutConfig extends LayoutConfig {
  fontSize?: number;
}

// ─── Public API ─────────────────────────────────────────────

export function layoutGenogram(
  ast: DiagramAST,
  config: GenogramLayoutConfig,
  pins?: Map<string, { x: number; y: number }>
): LayoutResult {
  const graph = buildGraph(ast);
  // Contacts connected only by emotional ties have no ancestral generation.
  // Keep actual family relationships authoritative even if marked external.
  const contacts = ast.individuals.filter(ind => ind.external && !ind.siblingOf &&
    !ast.individuals.some(other => other.siblingOf === ind.id) &&
    !ast.relationships.some(r => (r.from === ind.id || r.to === ind.id) && !EMOTIONAL_REL_TYPES.has(r.type)) &&
    ast.relationships.some(r => (r.from === ind.id || r.to === ind.id) &&
      ast.individuals.some(other => other.id === (r.from === ind.id ? r.to : r.from) && !other.external)));
  for (const contact of contacts) graph.individuals.delete(contact.id);
  assignGenerations(graph, ast.relationships);
  const pinned = new Map([...(pins ?? [])].map(([id, pin]) => [id, pin.x + config.nodeWidth / 2 - PADDING]));
  const positions = assignPositions(graph, config, pinned);
  for (const contact of contacts) {
    // Only family members determine the supported generation. Other contacts
    // may already be placed, but must not change this semantic anchor.
    const peerIds = new Set(ast.relationships.filter(r => r.from === contact.id || r.to === contact.id)
      .map(r => r.from === contact.id ? r.to : r.from));
    const peers = [...peerIds].filter(id => !graph.individuals.get(id)?.external)
      .map(id => positions.get(id))
      .filter((p): p is NodePosition => p !== undefined);
    const anchor = [...peers].sort((a, b) => a.y - b.y || a.x - b.x)[Math.floor(peers.length / 2)];
    const row = [...positions.values()].filter(p => p.generation === anchor.generation);
    const half = captionWidth(contact, config) / 2;
    const left = Math.min(...row.map(p => p.x - p.half)) - config.nodeSpacingX - half;
    const right = Math.max(...row.map(p => p.x + p.half)) + config.nodeSpacingX + half;
    const cost = (x: number) => peers.reduce((sum, p) => sum + Math.abs(x - p.x), 0);
    const pin = pinned.get(contact.id);
    const clear = pin !== undefined && row.every(p => Math.abs(pin - p.x) >= half + p.half + LABEL_GAP);
    positions.set(contact.id, { id: contact.id, x: clear ? pin : cost(left) < cost(right) ? left : right,
      y: anchor.y, generation: anchor.generation, half });
    graph.individuals.set(contact.id, contact);
  }
  // Reserve bracket bands before secondary placements allocate their tracks.
  const brackets = nonAdjacentUnions(graph, positions);
  for (const generation of [...new Set(brackets.map(route => route.left.generation))].sort((a, b) => a - b)) {
    const extra = Math.max(...brackets.filter(route => route.left.generation === generation)
      .map(route => 32 + route.level * 24));
    for (const position of positions.values()) if (position.generation >= generation) position.y += extra;
  }
  const descentLevels = new Map<FamilyUnit, number>();
  for (const generation of [...new Set([...positions.values()].map(p => p.generation))].sort((a, b) => a - b)) {
    const bands: Array<{ left: number; right: number; level: number }> = [];
    for (const fu of graph.familyUnits.filter(fu => fu.children.length && positions.get(fu.partners[0])?.generation === generation)) {
      const xs = [unionDescentX(fu, positions), ...fu.children.map(id => positions.get(id)!.x)];
      const left = Math.min(...xs), right = Math.max(...xs);
      let level = 0;
      while (bands.some(band => band.level === level && left <= band.right + 10 && right >= band.left - 10)) level++;
      bands.push({ left, right, level });
      descentLevels.set(fu, level);
    }
    const extra = Math.max(0, ...bands.map(band => band.level)) * 20;
    for (const position of positions.values()) if (position.generation > generation) position.y += extra;
  }
  const secondaryEdges = computeSecondaryParentEdges(
    ast.relationships,
    graph,
    positions,
    config
  );
  const edges = computeEdges(graph, positions, config, ast.relationships, descentLevels);
  const result = packageResult(
    positions,
    [...edges, ...secondaryEdges],
    graph,
    config
  );
  routeEmotionalEdges(result, ast.relationships, config.fontSize ?? DEFAULT_FONT_SIZE);
  return result;
}

// ─── Step 4 & 5: Assign X/Y positions ──────────────────────

interface NodePosition {
  id: string;
  x: number;
  y: number;
  generation: number;
  /** Half the width of the symbol or its longest caption line, whichever is wider. */
  half: number;
}

const PADDING = 40;
const LABEL_HEIGHT = 20;
const LABEL_GAP = 6;
const DEFAULT_FONT_SIZE = 12;

/** Reserve every caption line below the name for generation and canvas bounds. */
function captionExtra(graph: LayoutGraph, config: GenogramLayoutConfig): number {
  const maxLines = Math.max(0, ...Array.from(graph.individuals.values(),
    (ind) => individualCaptions(ind).length - 1));
  return maxLines * captionLineHeight(config.fontSize ?? DEFAULT_FONT_SIZE);
}

function captionWidth(ind: Individual, config: GenogramLayoutConfig): number {
  return Math.max(config.nodeWidth, ...individualCaptions(ind).map((caption) =>
    estimateTextWidth(caption.text, Math.max(9, config.fontSize ?? DEFAULT_FONT_SIZE))));
}

function assignPositions(graph: LayoutGraph, config: GenogramLayoutConfig, pins: Map<string, number>): Map<string, NodePosition> {
  const { nodeWidth, nodeHeight, nodeSpacingX } = config;
  const widths = new Map([...graph.individuals].map(([id, ind]) => [id, captionWidth(ind, config)]));
  const captions = (a: string, b: string) => (widths.get(a)! + widths.get(b)!) / 2 + LABEL_GAP;
  const kin = familyTies(graph);
  const parents = new Set(graph.familyUnits.filter(fu => fu.children.length).flatMap(({ partners: [a, b] }) => [`${a}+${b}`, `${b}+${a}`]));
  // The descent line leaves midway between two parents and must miss the longer caption.
  const descent = (a: string, b: string) => parents.has(`${a}+${b}`) ? Math.max(widths.get(a)!, widths.get(b)!) + LABEL_GAP * 2 : 0;
  const x = placeFamily(graph, {
    separation: (a, b) => {
      const near = nodeWidth + nodeSpacingX;
      if (kin(a, b)) return Math.max(near, captions(a, b), descent(a, b));
      // Families stay visibly further apart than siblings, also when captions widen both.
      const widest = Math.max(near, widths.get(a)! + LABEL_GAP, widths.get(b)! + LABEL_GAP);
      return widest + Math.min(nodeSpacingX, widest * nodeSpacingX / 2 / near);
    },
    clearance: (a, b) => Math.max(nodeWidth * 1.5, captions(a, b)),
  }, id => Math.max(nodeWidth / 2, widths.get(id)! / 2 - PADDING), pins);
  const genStepY = nodeHeight + Math.max(LABEL_HEIGHT, config.fontSize ?? DEFAULT_FONT_SIZE) + LABEL_GAP + config.nodeSpacingY + captionExtra(graph, config);
  return new Map([...x].map(([id, centre]) => {
    const generation = graph.generations.get(id)!;
    return [id, { id, x: centre, y: generation * genStepY + nodeWidth / 2, generation, half: widths.get(id)! / 2 }];
  }));
}

/** Partners and siblings stand closer together than neighbours from different families. */
function familyTies(graph: LayoutGraph): (a: string, b: string) => boolean {
  const partners = new Set(graph.familyUnits.flatMap(({ partners: [a, b] }) => [`${a}+${b}`, `${b}+${a}`]));
  const family = (id: string) => graph.childOf.get(id) ?? graph.childOf.get(graph.individuals.get(id)!.siblingOf ?? "");
  const spouses = new Map<string, string[]>();
  for (const { partners: [a, b] } of graph.familyUnits) {
    spouses.set(a, [...(spouses.get(a) ?? []), b]);
    spouses.set(b, [...(spouses.get(b) ?? []), a]);
  }
  // Someone who married in belongs with their partner's siblings.
  const families = (id: string) => new Set(family(id) ? [family(id)] : (spouses.get(id) ?? []).map(family).filter(Boolean));
  return (a, b) => {
    if (partners.has(`${a}+${b}`)) return true;
    const siblings = graph.individuals.get(a)!.siblingOf === b || graph.individuals.get(b)!.siblingOf === a;
    const own = families(b);
    return siblings || [...families(a)].some(id => own.has(id));
  };
}

/** Midway across the reserved gap, or across an ordinary couple, unless a caption is in the way. */
function unionDescentX(fu: FamilyUnit, positions: Map<string, NodePosition>): number {
  const [left, end] = (fu.descentGap ?? fu.partners).map(id => positions.get(id)!).sort((a, b) => a.x - b.x);
  const right = fu.descentGap ? end : [...positions.values()]
    .filter(p => p.generation === left.generation && p.x > left.x && p.x <= end.x).sort((a, b) => a.x - b.x)[0];
  const middle = (left.x + right.x) / 2;
  const from = left.x + left.half + LABEL_GAP / 2, to = right.x - right.half - LABEL_GAP / 2;
  return from > to ? middle : Math.max(from, Math.min(to, middle));
}

// ─── Step 6: Compute edge paths ─────────────────────────────

function nonAdjacentUnions(graph: LayoutGraph, positions: Map<string, NodePosition>) {
  const routes = graph.familyUnits.map(fu => {
    const [left, right] = fu.partners.map(id => positions.get(id)!).sort((a, b) => a.x - b.x);
    const between = [...positions.values()].filter(p => p.generation === left.generation && p.x > left.x && p.x < right.x);
    return { fu, left, right, between, level: between.length - 1 };
  }).filter(route => route.between.length > 0).sort((a, b) => a.level - b.level);
  for (let i = 0; i < routes.length; i++) {
    const route = routes[i];
    while (routes.slice(0, i).some(other => other.left.generation === route.left.generation && other.level === route.level &&
      Math.max(other.left.x, route.left.x) < Math.min(other.right.x, route.right.x))) route.level++;
  }
  return routes;
}

function computeEdges(
  graph: LayoutGraph,
  positions: Map<string, NodePosition>,
  config: GenogramLayoutConfig,
  relationships: Relationship[],
  descentLevels: Map<FamilyUnit, number>
): LayoutEdge[] {
  const edges: LayoutEdge[] = [];
  const dropY_offset = config.nodeHeight / 2 + Math.max(LABEL_HEIGHT, config.fontSize ?? DEFAULT_FONT_SIZE) + LABEL_GAP + config.nodeSpacingY * 0.35 + captionExtra(graph, config);
  const attachmentHalf = (id: string) => individualPerimeter(graph.individuals.get(id)!, config.nodeWidth).half;
  // Longer brackets sit above shorter ones, with descent in separate gaps.
  const brackets = nonAdjacentUnions(graph, positions);

  for (const fu of graph.familyUnits) {
    const posA = positions.get(fu.partners[0]);
    const posB = positions.get(fu.partners[1]);
    if (!posA || !posB) continue;

    const leftPos = posA.x < posB.x ? posA : posB;
    const rightPos = posA.x < posB.x ? posB : posA;
    const leftId = posA.x < posB.x ? fu.partners[0] : fu.partners[1];
    const rightId = posA.x < posB.x ? fu.partners[1] : fu.partners[0];

    // Couple line: edge-to-edge
    const coupleRel: Relationship = {
      type: fu.relationship,
      from: leftId,
      to: rightId,
      label: fu.label,
    };
    const bracket = brackets.find(route => route.fu === fu);
    const coupleY = bracket ? leftPos.y - Math.max(attachmentHalf(leftId), attachmentHalf(rightId),
      ...bracket.between.map(p => attachmentHalf(p.id))) - 32 - bracket.level * 24 : leftPos.y;
    const port = (pos: NodePosition, other: NodePosition) => {
      const incoming = brackets.filter(route => route.fu.partners.includes(pos.id));
      const index = incoming.findIndex(route => route.fu === fu);
      const side = other.x < pos.x ? -1 : 1;
      const half = attachmentHalf(pos.id);
      const dx = incoming.length > 1 || graph.childOf.has(pos.id)
        ? side * half * (0.35 + index * 0.5 / incoming.length) : 0;
      const shape = individualPerimeter(graph.individuals.get(pos.id)!, config.nodeWidth).shape;
      const dy = shape === "circle" ? -Math.sqrt(half ** 2 - dx ** 2)
        : shape === "diamond" ? -half + Math.abs(dx) : -half;
      return { x: pos.x + dx, y: pos.y + dy };
    };
    const start = bracket ? port(leftPos, rightPos) : { x: leftPos.x + attachmentHalf(leftId), y: leftPos.y };
    const end = bracket ? port(rightPos, leftPos) : { x: rightPos.x - attachmentHalf(rightId), y: rightPos.y };
    const couplePath = bracket
      ? `M ${start.x} ${start.y} L ${start.x} ${coupleY} L ${end.x} ${coupleY} L ${end.x} ${end.y}`
      : `M ${leftPos.x + attachmentHalf(leftId)} ${leftPos.y} L ${rightPos.x - attachmentHalf(rightId)} ${rightPos.y}`;
    const midX = unionDescentX(fu, positions);
    edges.push({
      from: leftId,
      to: rightId,
      relationship: coupleRel,
      path: couplePath,
      unionRoute: { kind: bracket ? "bracket" : "horizontal",
        left: bracket ? start.x : leftPos.x + attachmentHalf(leftId),
        right: bracket ? end.x : rightPos.x - attachmentHalf(rightId), y: coupleY,
        markX: fu.children.length ? midX + Math.min(28, (positions.get(fu.descentGap?.[1] ?? rightId)!.x - midX) / 3) : (leftPos.x + rightPos.x) / 2 },
    });

    // Parent-child connections
    if (fu.children.length > 0) {
      const dropY = posA.y + dropY_offset + (descentLevels.get(fu) ?? 0) * 20;

      const childPositions = fu.children
        .map((cid) => ({
          id: cid,
          pos: positions.get(cid),
        }))
        .filter(
          (c): c is { id: string; pos: NodePosition } => c.pos !== undefined
        );

      if (childPositions.length === 0) continue;

      childPositions.sort((a, b) => a.pos.x - b.pos.x);

      const twins = new Map<string, { type: RelationshipType; ids: Set<string> }>();
      for (const rel of relationships) {
        if ((rel.type !== "twin-identical" && rel.type !== "twin-fraternal") ||
          !fu.children.includes(rel.from) || !fu.children.includes(rel.to)) continue;
        const key = `${rel.type}:${graph.individuals.get(rel.from)?.birthYear ?? ""}`;
        const group = twins.get(key) ?? { type: rel.type, ids: new Set<string>() };
        group.ids.add(rel.from);
        group.ids.add(rel.to);
        twins.set(key, group);
      }
      const twinIds = new Set([...twins.values()].flatMap(group => [...group.ids]));
      const attachments = childPositions.filter(child => !twinIds.has(child.id)).map(child => child.pos.x);
      for (const twin of twins.values()) {
        const members = childPositions.filter(child => twin.ids.has(child.id));
        const apex = { x: (members[0].pos.x + members[members.length - 1].pos.x) / 2, y: dropY };
        attachments.push(apex.x);
        const path = twinPaths(apex, members.map(child => ({ x: child.pos.x, y: child.pos.y - attachmentHalf(child.id) })), twin.type === "twin-identical").join(" ");
        edges.push({ from: members[0].id, to: members[members.length - 1].id,
          relationship: { type: twin.type, from: members[0].id, to: members[members.length - 1].id }, path });
      }
      const leftX = Math.min(...attachments);
      const rightX = Math.max(...attachments);

      // Drop line from couple midpoint
      const trunkX = Math.max(leftX, Math.min(rightX, midX));
      const dropPath = Math.abs(trunkX - midX) < 0.5
        ? `M ${midX} ${coupleY} L ${midX} ${dropY}`
        : `M ${midX} ${coupleY} L ${midX} ${dropY - 12} L ${trunkX} ${dropY - 12} L ${trunkX} ${dropY}`;
      edges.push({
        from: fu.partners[0],
        to: fu.partners[1],
        relationship: { type: "parent-child", from: fu.id, to: "_drop" },
        path: dropPath,
      });

      // End the sibship at actual child attachments (a twin apex counts once).
      if (leftX < rightX) {
        edges.push({
          from: childPositions[0].id,
          to: childPositions[childPositions.length - 1].id,
          relationship: { type: "parent-child", from: fu.id, to: "_sibship" },
          path: `M ${leftX} ${dropY} L ${rightX} ${dropY}`,
        });
      }

      // Vertical lines from sibship to each child
      for (const child of childPositions) {
        if (twinIds.has(child.id)) continue;
        const childTop = child.pos.y - attachmentHalf(child.id);
        const childPath = `M ${child.pos.x} ${dropY} L ${child.pos.x} ${childTop}`;

        const pcRel = relationships.find((rel) =>
          rel.from === fu.id && rel.to === child.id && !rel.secondary
        );
        edges.push({
          from: fu.id,
          to: child.id,
          relationship: pcRel ?? {
            type: "parent-child",
            from: fu.id,
            to: child.id,
          },
          path: childPath,
        });
      }
    }
  }

  // Different unions may cross, but never form a junction. Split horizontal
  // descent runs at foreign verticals, including their endpoints.
  const owner = (edge: LayoutEdge) => graph.familyUnits.find(fu => fu.id === edge.relationship.from)?.id ??
    (edge.relationship.type.startsWith("twin-") ? graph.childOf.get(edge.from) : undefined);
  const segments = edges.flatMap(edge => {
    const points = (edge.path.match(/-?[\d.]+/g) ?? []).map(Number);
    return points.slice(2).filter((_, i) => i % 2 === 0).map((_, i) => ({
      owner: owner(edge), x1: points[i * 2], y1: points[i * 2 + 1], x2: points[i * 2 + 2], y2: points[i * 2 + 3],
    }));
  });
  for (const edge of edges) {
    const family = owner(edge);
    if (!family) continue;
    let previous: { x: number; y: number } | undefined;
    edge.path = edge.path.replace(/([ML]) (-?[\d.]+) (-?[\d.]+)/g, (run, command, bx, by) => {
      const x2 = Number(bx), y2 = Number(by);
      const start = previous;
      previous = { x: x2, y: y2 };
      if (command === "M" || !start || start.y !== y2 || start.x === x2) return run;
      const x1 = start.x;
      const crossings = [...new Set(segments.filter(s => s.owner && s.owner !== family && s.x1 === s.x2 &&
        s.x1 > Math.min(x1, x2) && s.x1 < Math.max(x1, x2) &&
        y2 >= Math.min(s.y1, s.y2) && y2 <= Math.max(s.y1, s.y2)).map(s => s.x1))]
        .sort((a, b) => x1 < x2 ? a - b : b - a);
      if (!crossings.length) return run;
      const direction = x1 < x2 ? 1 : -1;
      return crossings.map(x => `L ${x - direction * 5} ${y2} M ${x + direction * 5} ${y2}`).join(" ") + ` L ${x2} ${y2}`;
    });
  }

  for (const edge of edges) {
    const run = edge.unionRoute;
    if (run?.kind !== "bracket") continue;
    const crossings = new Set<number>();
    for (const other of edges) {
      if (other.relationship.from === `${edge.from}+${edge.to}` ||
          other.relationship.from === `${edge.to}+${edge.from}`) continue;
      const points = (other.path.match(/-?[\d.]+/g) ?? []).map(Number);
      for (let i = 2; i < points.length; i += 2) {
        const [x1, y1, x2, y2] = points.slice(i - 2, i + 2);
        if (x1 === x2 && x1 > run.left + 6 && x1 < run.right - 6 &&
            Math.min(y1, y2) < run.y && Math.max(y1, y2) > run.y) crossings.add(x1);
      }
    }
    let horizontal = `L ${run.right} ${run.y}`;
    if (crossings.size) {
      horizontal = [...crossings].sort((a, b) => a - b).map(x =>
        `L ${x - 5} ${run.y} M ${x + 5} ${run.y}`).join(" ") + ` L ${run.right} ${run.y}`;
      edge.path = edge.path.replace(`L ${run.right} ${run.y}`, horizontal);
    }
    // Marks and captions occupy a clear part of the horizontal run.
    const blocked = [...crossings, unionDescentX(graph.familyUnits.find(fu => fu.partners.includes(edge.from) && fu.partners.includes(edge.to))!, positions)];
    const width = Math.max(20, estimateTextWidth(edge.relationship.label ?? "", 10) + 12);
    const gaps = [run.left, ...blocked.sort((a, b) => a - b), run.right];
    const free = gaps.slice(1).map((right, i) => ({ left: gaps[i], right })).sort((a, b) => (b.right - b.left) - (a.right - a.left));
    if (blocked.some(x => Math.abs(x - run.markX) < width / 2 + 8)) run.markX = (free[0].left + free[0].right) / 2;
  }
  return edges;
}

// ─── Step 7: Package result ─────────────────────────────────

function packageResult(
  positions: Map<string, NodePosition>,
  edges: LayoutEdge[],
  graph: LayoutGraph,
  config: GenogramLayoutConfig
): LayoutResult {
  const padding = PADDING;
  const nodes: LayoutNode[] = [];

  for (const [id, pos] of positions) {
    const ind = graph.individuals.get(id);
    if (!ind) continue;

    nodes.push({
      id,
      x: pos.x - config.nodeWidth / 2 + padding,
      y: pos.y - config.nodeHeight / 2 + padding,
      width: config.nodeWidth,
      height: config.nodeHeight,
      generation: pos.generation,
      individual: ind,
    });
  }

  // Shift edges by padding
  const shiftedEdges = edges.map((e) => ({
    ...e,
    path: shiftPath(e.path, padding, padding),
    ...(e.unionRoute ? { unionRoute: { ...e.unionRoute, left: e.unionRoute.left + padding, right: e.unionRoute.right + padding, y: e.unionRoute.y + padding, markX: e.unionRoute.markX + padding } } : {}),
  }));

  let maxX = 0;
  let maxY = 0;
  let minX = Infinity;
  for (const node of nodes) {
    const cx = node.x + node.width / 2;
    const labelHalfWidth = captionWidth(node.individual, config) / 2;
    const right = Math.max(node.x + node.width, cx + labelHalfWidth);
    const left = Math.min(node.x, cx - labelHalfWidth);
    const bottom = node.y + node.height;
    if (right > maxX) maxX = right;
    if (bottom > maxY) maxY = bottom;
    if (left < minX) minX = left;
  }

  // If labels extend beyond left edge, shift everything right
  if (minX < 0) {
    const shift = -minX;
    for (const node of nodes) {
      node.x += shift;
    }
    for (const edge of shiftedEdges) {
      edge.path = shiftPath(edge.path, shift, 0);
      if (edge.unionRoute) { edge.unionRoute.left += shift; edge.unionRoute.right += shift; edge.unionRoute.markX += shift; }
    }
    maxX += shift;
  }

  return {
    width: maxX + padding,
    height: maxY + padding + LABEL_GAP + Math.max(LABEL_HEIGHT, config.fontSize ?? DEFAULT_FONT_SIZE) + 10 + captionExtra(graph, config),
    nodes,
    edges: shiftedEdges,
  };
}

// ─── Secondary parent-child edges (foster/adopted "current caregiver") ──

function computeSecondaryParentEdges(
  relationships: Relationship[],
  graph: LayoutGraph,
  positions: Map<string, NodePosition>,
  config: GenogramLayoutConfig
): LayoutEdge[] {
  const links = relationships.filter(rel => rel.secondary &&
    ["parent-child", "foster", "adopted", "step"].includes(rel.type));
  const tracks: Array<{ y: number; left: number; right: number }> = [];
  const routes: Array<{ rel: Relationship; start: NodePosition; child: NodePosition; x: number; dx: number; y: number; dy: number }> = [];
  for (const rel of links) {
    const fu = graph.familyUnits.find(fu => fu.id === rel.from);
    if (!fu) continue;
    const a = positions.get(fu.partners[0]), b = positions.get(fu.partners[1]), child = positions.get(rel.to);
    if (!a || !b || !child) continue;
    const mid = (a.x + b.x) / 2;
    const side = child.x < mid ? -1 : 1;
    const x = mid + side * Math.min(12, Math.max(0, Math.abs(a.x - b.x) / 2 - config.nodeWidth / 2) / 2);
    const portIndex = links.filter(other => other.to === rel.to).indexOf(rel);
    const perimeter = individualPerimeter(graph.individuals.get(rel.to)!, config.nodeWidth);
    const dx = side * (portIndex % 2 ? -1 : 1) * perimeter.half * (0.4 + 0.4 / (1 + Math.floor(portIndex / 2)));
    const dy = perimeter.shape === "circle" ? -Math.sqrt(perimeter.half ** 2 - dx ** 2)
      : perimeter.shape === "diamond" ? -perimeter.half + Math.abs(dx)
      : perimeter.shape === "triangle" ? -perimeter.half + 2 * Math.abs(dx) : -perimeter.half;
    const left = Math.min(x, child.x + dx), right = Math.max(x, child.x + dx);
    let y = a.y + config.nodeHeight / 2 + Math.max(LABEL_HEIGHT, config.fontSize ?? DEFAULT_FONT_SIZE) + LABEL_GAP +
      config.nodeSpacingY * 0.35 + captionExtra(graph, config) + 12;
    while (tracks.some(track => Math.abs(track.y - y) < 12 && track.left < right + 4 && left < track.right + 4)) y += 12;
    tracks.push({ y, left, right });
    routes.push({ rel, start: a, child, x, dx, y, dy });
  }
  // Grow only bands that cannot fit their allocated placement tracks.
  for (const generation of [...new Set(routes.map(route => route.child.generation))].sort((a, b) => a - b)) {
    const group = routes.filter(route => route.child.generation === generation && route.start.generation < generation);
    const extra = Math.max(0, ...group.map(route => route.y + 12 - (route.child.y + route.dy)));
    if (!extra) continue;
    for (const position of positions.values()) if (position.generation >= generation) position.y += extra;
    for (const route of routes) if (route.start.generation >= generation) route.y += extra;
  }
  const edges: LayoutEdge[] = routes.map(({ rel, start, child, x, dx, y, dy }) => ({
    from: rel.from, to: rel.to, relationship: rel,
    path: `M ${x} ${start.y} L ${x} ${y} L ${child.x + dx} ${y} L ${child.x + dx} ${child.y + dy}`,
  }));
  return edges;
}

function shiftPath(pathData: string, dx: number, dy: number): string {
  // Shift all coordinate pairs in the path
  return pathData.replace(
    /([\d.-]+)\s+([\d.-]+)/g,
    (_match, xStr: string, yStr: string) => {
      const x = parseFloat(xStr) + dx;
      const y = parseFloat(yStr) + dy;
      return `${x} ${y}`;
    }
  );
}
