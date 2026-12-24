/** Adapt composite states, pseudo-states and transitions to the flowchart engine. */
import { layoutFlowchart } from "../diagrams/flowchart/layout";
import type {
  FlowchartAST,
  FlowchartDirection,
  FlowchartEdge,
  FlowchartNode,
  FlowchartShape,
  FlowchartSubgraph,
} from "../core/types";
import type { StateDiagramAST, StateNode, StateTransition } from "../diagrams/state/types";
import { wrapTextToWidth } from "../core/text-metrics";

// ── Pseudo-state symbol sizes (rendered geometry; layout reserves bbox) ──
const PSEUDO_BBOX = {
  initial: { w: 22, h: 22 },
  final: { w: 28, h: 28 },
  choice: { w: 32, h: 32 },
  junction: { w: 16, h: 16 },
  fork: { w: 100, h: 8 },     // horizontal bar — rotated for LR direction below
  join: { w: 100, h: 8 },
  history: { w: 26, h: 26 },
  dhistory: { w: 30, h: 30 },
  terminate: { w: 22, h: 22 },
  entry_point: { w: 18, h: 18 },
  exit_point: { w: 18, h: 18 },
} as const;

// ── State → Flowchart conversion ────────────────────────────

interface ConversionResult {
  ast: FlowchartAST;
  /** state-id → its size override (so we can later restore pseudo bboxes if needed) */
  pseudoSizes: Map<string, { w: number; h: number }>;
  /** State labels after deterministic wrapping; renderer consumes the same rows. */
  displayLabels: Map<string, string[]>;
}

function shapeForState(node: StateNode): FlowchartShape {
  if (node.kind === "simple") return "round";
  if (node.kind === "composite") return "round"; // becomes a subgraph; not actually drawn as node
  // pseudo
  switch (node.pseudoKind) {
    case "initial":
    case "final":
    case "junction":
    case "history":
    case "dhistory":
    case "terminate":
    case "entry_point":
    case "exit_point":
      return "circle";
    case "choice":
      return "diamond";
    case "fork":
    case "join":
      return "rect";
    default:
      return "round";
  }
}

export function buildLabel(t: StateTransition): string | undefined {
  const parts: string[] = [];
  if (t.trigger) parts.push(t.trigger);
  if (t.guard) parts.push(`[${t.guard}]`);
  let s = parts.join(" ");
  if (t.action) s = s ? `${s} / ${t.action}` : `/ ${t.action}`;
  return s.trim() || undefined;
}

function convertToFlowchart(ast: StateDiagramAST): ConversionResult {
  const fcNodes: FlowchartNode[] = [];
  const fcSubgraphs: FlowchartSubgraph[] = [];
  const pseudoSizes = new Map<string, { w: number; h: number }>();
  const displayLabels = new Map<string, string[]>();
  // composite-id → preferred entry/exit node id (for edges that target a composite)
  const compositeEntryFor = new Map<string, string>();
  const compositeExitFor = new Map<string, string>();

  const visit = (s: StateNode, parentId?: string): void => {
    if (s.kind === "composite") {
      // Composite → subgraph. Pick a representative entry/exit child:
      //   entry = a child `initial` pseudo-state, else first child
      //   exit  = a child `final`   pseudo-state, else last  child
      const childIds: string[] = [];
      const childSgIds: string[] = [];
      for (const child of s.children) {
        if (child.kind === "composite") childSgIds.push(child.id);
        else childIds.push(child.id);
      }
      let entryChild: string | undefined;
      let exitChild: string | undefined;
      for (const child of s.children) {
        if (child.kind === "pseudo" && child.pseudoKind === "initial" && !entryChild) {
          entryChild = child.id;
        }
        if (child.kind === "pseudo" && child.pseudoKind === "final") {
          exitChild = child.id;
        }
      }
      if (!entryChild) entryChild = s.children[0]?.id;
      if (!exitChild) exitChild = s.children[s.children.length - 1]?.id;
      if (entryChild) compositeEntryFor.set(s.id, entryChild);
      if (exitChild) compositeExitFor.set(s.id, exitChild);

      fcSubgraphs.push({
        id: s.id,
        label: s.label || s.id,
        direction: ast.direction,
        children: childIds,
        subgraphs: childSgIds,
      });
      for (const child of s.children) visit(child, s.id);
      return;
    }
    // Simple or pseudo
    const labelLines =
      s.kind === "pseudo"
        ? []
        : wrapTextToWidth(s.label || s.id, 12, 240, { fontWeight: 600 });
    if (labelLines.length) displayLabels.set(s.id, labelLines);
    const node: FlowchartNode = {
      id: s.id,
      label: labelForFlowchart(s, labelLines),
      shape: shapeForState(s),
      parent: parentId,
    };
    fcNodes.push(node);
    if (s.kind === "pseudo" && s.pseudoKind) {
      pseudoSizes.set(s.id, { ...PSEUDO_BBOX[s.pseudoKind] });
    }
  };

  for (const s of ast.states) visit(s, undefined);

  // Redirect transitions whose endpoint is a composite to the composite's
  // representative entry/exit child. Without this, flowchart's
  // auto-implicit-node creation would render a phantom box for the composite
  // (since the composite became a subgraph, not a node).
  const fcEdges: FlowchartEdge[] = ast.transitions.map((t) => {
    let from = t.from;
    let to = t.to;
    const fromExit = compositeExitFor.get(t.from);
    if (fromExit) from = fromExit;
    const toEntry = compositeEntryFor.get(t.to);
    if (toEntry) to = toEntry;
    return {
      id: t.id,
      from,
      to,
      kind: "solid",
      label: (() => {
        const label = buildLabel(t);
        return label
          ? wrapTextToWidth(label, 11, 220).join("\n")
          : undefined;
      })(),
      labelSourceRange: t.labelSourceRange,
    };
  });

  const fc: FlowchartAST = {
    type: "flowchart",
    title: ast.title,
    titleSourceRange: ast.titleSourceRange,
    direction: ast.direction === "LR" ? "LR" : ("TB" as FlowchartDirection),
    nodes: fcNodes,
    edges: fcEdges,
    subgraphs: fcSubgraphs,
    classDefs: [],
    linkStyles: new Map(),
  };
  return { ast: fc, pseudoSizes, displayLabels };
}

/**
 * Flowchart auto-derives node bbox from label. For pseudo-states we want a
 * fixed small symbol. Trick: pass a single-character placeholder label so
 * minNodeWidth (72) still applies to keep the layout's spacing reasonable;
 * the renderer ignores the bbox and draws the appropriate symbol centered.
 *
 * For simple states with no activities we use the actual label so the
 * rounded-rect width hugs the text.
 */
function labelForFlowchart(s: StateNode, labelLines: string[]): string {
  if (s.kind === "pseudo") return ""; // becomes 0-width; flowchart clamps to minNodeWidth
  // Feed the exact label/activity rows to flowchart measurement so the state
  // renderer cannot outgrow a fixed 44px box after layout.
  return [
    ...labelLines,
    ...s.activities.map((activity) => activityText(activity)),
  ].join("\n");
}

function activityText(a: { kind: string; trigger?: string; guard?: string; action?: string }): string {
  if (a.kind === "entry" || a.kind === "exit" || a.kind === "do") {
    return `${a.kind} / ${a.action ?? ""}`;
  }
  const parts: string[] = [];
  if (a.trigger) parts.push(a.trigger);
  if (a.guard) parts.push(`[${a.guard}]`);
  let s = parts.join(" ");
  if (a.action) s = s ? `${s} / ${a.action}` : `/ ${a.action}`;
  return s;
}

export function layoutStateGraph(ast: StateDiagramAST, pins?: Map<string, { x: number; y: number }>) {
  const { ast: fcAst, pseudoSizes, displayLabels } = convertToFlowchart(ast);

  // Self-loops would confuse Sugiyama's layering (re-visiting a node creates
  // back-edges that get reversed). Strip them before running flowchart layout
  // and re-add after as decorations on top of the placed node.
  const selfLoops: StateTransition[] = [];
  fcAst.edges = fcAst.edges.filter((e) => {
    if (e.from === e.to) {
      const t = ast.transitions.find((tr) => tr.id === e.id);
      if (t) selfLoops.push(t);
      return false;
    }
    return true;
  });

  // Scene coordinates include the state renderer's title band. Flowchart
  // layout does not, so remove it from the only affected editable axis (LR).
  const layoutPins = ast.title && ast.direction === "LR" && pins
    ? new Map([...pins].map(([id, pin]) => [id, { x: pin.x, y: pin.y - 28 }]))
    : pins;
  const fcResult = layoutFlowchart(fcAst, layoutPins);

  return { fcResult, pseudoSizes, displayLabels, selfLoops };
}
