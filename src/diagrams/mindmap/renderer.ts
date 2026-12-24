import type {
  InlineToken,
  MindmapAST,
  MindmapLayoutNode,
  MindmapLabelLine,
  SceneItem,
} from "../../core/types";
import { resolveMindmapTheme, type MindmapTokens } from "../../core/theme";
import type { ResolvedTheme } from "../../core/theme";
import { estimateTextWidth } from "../../core/text-metrics";
import {
  svgRoot,
  group,
  rect,
  path as svgPath,
  title as svgTitle,
  desc as svgDesc,
  el,
  escapeXml,
  sanitizeHref,
} from "../../core/svg";
import { parseMindmap } from "./parser";
import { layoutMindmap, lineHeightOf, UNDERLINE_GAP, underlineWidthFor } from "./layout";
import { tokensToPlainText, tokenWidth } from "./inline";
import { modeOf } from "./modes";
import { RING_GAP, wheelCenter, maxOrder } from "./futureswheel";
import { circle as svgCircle } from "../../core/svg";

type Theme = ResolvedTheme<MindmapTokens>;

// Monochrome theme halves all stroke widths so a pure-black line doesn't
// overpower the text. Applied uniformly via this scale factor.
function strokeScale(theme: Theme): number {
  return theme.branchPalette.length <= 1 ? 0.7 : 1;
}

function paletteColor(theme: Theme, branchIndex: number): string {
  if (branchIndex < 0) return theme.centralFill;
  return theme.branchPalette[branchIndex % theme.branchPalette.length];
}

// ─── Inline-token rendering ──────────────────────────────────────────────
//
// Each `MindmapLabelLine` becomes one `<text>` element positioned at its
// baseline y. Text and links flow inline. Code backgrounds and checkboxes
// are drawn separately and anchor the text at their estimated positions.

interface LineRenderResult {
  textElement: string;
  decorations: string[]; // rects/lines drawn under text (code bg, checkbox)
}

function renderLine(
  line: MindmapLabelLine,
  leftX: number,  // fixed left edge for all lines in this node (left-aligned)
  cy: number,     // vertical center of the line
  fontSize: number,
  fontFamily: string,
  fontWeight: number,
  theme: Theme,
  editableLabel = false
): LineRenderResult {
  // An explicit baseline keeps SVG rasterizers from carrying a fallback font
  // across spans with different styles, while x can still advance naturally.
  const baselineY = cy + fontSize * 0.35;

  const tspans: string[] = [];
  const decorations: string[] = [];
  let decorationX = leftX;
  let textX: number | undefined = leftX;

  const emit = (tok: InlineToken, inheritedHref?: string) => {
    switch (tok.kind) {
      case "text": {
        const weight = tok.bold ? 700 : fontWeight;
        tspans.push(
          el("tspan", {
            x: textX,
            y: baselineY,
            fill: inheritedHref ? theme.linkColor : theme.text,
            "font-weight": weight,
            "font-style": tok.italic ? "italic" : undefined,
            "text-decoration": inheritedHref ? "underline" : undefined,
          }, escapeXml(tok.value))
        );
        textX = undefined;
        decorationX += estimateTextWidth(tok.value, fontSize, { fontWeight: weight });
        break;
      }
      case "code": {
        const w = tokenWidth(tok, fontSize);
        // The code glyphs share the pill's anchor even if the preceding
        // proportional text advances by more or less than its estimate.
        decorations.push(rect({
          x: decorationX,
          y: cy - fontSize * 0.6,
          width: w,
          height: fontSize * 1.2,
          rx: 3,
          ry: 3,
          fill: theme.codeBg,
        }));
        tspans.push(
          el("tspan", {
            x: decorationX + 2,
            y: baselineY,
            fill: theme.codeFg,
            "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
            "font-size": fontSize * 0.92,
          }, escapeXml(tok.value))
        );
        decorationX += w;
        textX = decorationX;
        break;
      }
      case "link": {
        const innerStart = tspans.length;
        // An unsafe target keeps its text but is neither linked nor underlined.
        const href = sanitizeHref(tok.href) ?? undefined;
        for (const inner of tok.value) emit(inner, href);
        if (!href) break;
        const innerTspans = tspans.splice(innerStart).join("");
        tspans.push(el("a", { href, target: "_blank", rel: "noopener" }, innerTspans));
        break;
      }
      case "checkbox": {
        const size = fontSize * 0.85;
        const boxX = decorationX;
        const boxY = cy - size / 2;
        decorations.push(rect({
          x: boxX,
          y: boxY,
          width: size,
          height: size,
          rx: 2,
          ry: 2,
          fill: tok.checked ? theme.checkboxFill : "none",
          stroke: tok.checked ? theme.checkboxFill : theme.checkboxStroke,
          "stroke-width": 1.5,
        }));
        if (tok.checked) {
          // Check mark
          const p = `M ${(boxX + size * 0.2).toFixed(1)} ${(boxY + size * 0.5).toFixed(1)} L ${(boxX + size * 0.42).toFixed(1)} ${(boxY + size * 0.72).toFixed(1)} L ${(boxX + size * 0.82).toFixed(1)} ${(boxY + size * 0.28).toFixed(1)}`;
          decorations.push(svgPath({
            d: p,
            fill: "none",
            stroke: "#ffffff",
            "stroke-width": 2,
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
          }));
        }
        decorationX += size + fontSize * 0.25;
        textX = decorationX;
        break;
      }
    }
  };

  for (const tok of line.tokens) emit(tok);

  // Wrapping keeps the inter-word spaces in the token values.
  const textElement = el("text", {
    "font-family": fontFamily,
    "font-size": fontSize,
    "font-weight": fontWeight,
    "data-sx-role": editableLabel ? "label" : undefined,
  }, tspans.join(""));
  return { textElement, decorations };
}

// ─── Unified node renderer (markmap-style underline) ────────────────────
//
// All nodes — root included — use the same visual model: text sits above a
// horizontal underline that spans the label width. The incoming edge bezier
// terminates at one end of the underline and flows seamlessly into it; the
// outgoing bezier departs from the other end. No box, no pill, no border.
//
// Root uses `centralFill` (neutral) for its underline to distinguish it as
// the trunk; branch nodes inherit their branch's palette color. Underline
// stroke width tapers with depth — root & main branches are thickest,
// deeper leaves thinner — keeping the visual hierarchy legible.

function renderNode(
  n: MindmapLayoutNode,
  color: string,
  theme: Theme,
  fontFamily: string,
  orderClass: boolean,
  scene?: SceneItem[]
): string {
  const isRoot = n.node.depth === 0;
  const isMain = n.node.depth === 1;
  const fs = n.fontSize;
  const lh = lineHeightOf(fs);
  const lineCount = n.lines.length;

  // Label block: text block sits at TOP of labelHeight, underline at BOTTOM.
  // Text top is at (n.y - labelHeight/2); lines center at top + (i+0.5)*lh.
  const topY = n.y - n.labelHeight / 2;
  const underlineY = n.y + n.labelHeight / 2 - UNDERLINE_GAP / 2;

  const children: string[] = [];
  const decorations: string[] = [];
  const weight = isRoot ? 700 : isMain ? 600 : 400;

  // All lines start at the column's left edge (same as underline left).
  // Uses equalized labelWidth so all same-depth nodes are flush-left aligned.
  const textLeft = n.x - n.labelWidth / 2;

  for (let i = 0; i < lineCount; i++) {
    const line = n.lines[i];
    const cy = topY + (i + 0.5) * lh;
    const r = renderLine(
      line,
      textLeft,
      cy,
      fs,
      fontFamily,
      weight,
      theme,
      n.node.sourceRange !== undefined && scene !== undefined
    );
    decorations.push(...r.decorations);
    children.push(r.textElement);
  }

  // Underline — matches the incoming bezier's terminus Y, so edge+line
  // read as one continuous stroke.
  const ux1 = n.x - n.labelWidth / 2;
  const ux2 = n.x + n.labelWidth / 2;
  const sw = underlineWidthFor(n.node.depth) * strokeScale(theme);
  children.push(
    el("line", {
      x1: ux1,
      y1: underlineY,
      x2: ux2,
      y2: underlineY,
      stroke: color,
      "stroke-width": sw,
      "stroke-linecap": "round",
    })
  );

  const baseCls = isRoot
    ? "schematex-mindmap-central"
    : isMain
      ? "schematex-mindmap-main"
      : "schematex-mindmap-leaf";
  // Futures Wheel: add a semantic `mm-order-N` class so nodes can be themed by
  // consequence order (order 0 = central event, 1 = 1st-order ring, …).
  const cls = orderClass ? `${baseCls} mm-order-${n.node.depth}` : baseCls;
  const key = `node:${n.node.id}`;
  scene?.push({
    key,
    kind: "node",
    label: n.node.label,
    labelWrite: "verbatim",
    sourceRange: n.node.sourceRange,
    bbox: {
      x: n.x - n.labelWidth / 2,
      y: n.y - n.labelHeight / 2,
      width: n.labelWidth,
      height: n.labelHeight,
    },
    editable: {
      label: n.node.sourceRange !== undefined,
      position: "none",
    },
  });

  return group(
    {
      class: cls,
      "data-node-id": n.node.id,
      "data-sx-key": scene ? key : undefined,
      "data-depth": n.node.depth,
      "data-order": orderClass ? n.node.depth : undefined,
      "data-branch-idx": n.branchIndex,
    },
    [...decorations, ...children]
  );
}

// ─── Top-level render ────────────────────────────────────────────────────

export function renderMindmapAST(
  ast: MindmapAST,
  themeName = "default",
  fontFamily = "system-ui, -apple-system, sans-serif",
  scene?: SceneItem[]
): string {
  const theme = resolveMindmapTheme(ast.themeOverride ?? themeName);
  const mode = modeOf(ast);
  const isWheel = mode === "futureswheel";
  const layout = layoutMindmap(ast);
  const byId = new Map(layout.nodes.map((n) => [n.node.id, n]));

  // Futures Wheel: faint concentric guide circles, one per consequence order,
  // drawn under everything so the ring banding reads at a glance.
  const ringSvgs: string[] = [];
  if (isWheel) {
    const { cx, cy } = wheelCenter(layout);
    const rings = maxOrder(layout);
    for (let order = 1; order <= rings; order++) {
      ringSvgs.push(
        svgCircle({
          cx: cx.toFixed(1),
          cy: cy.toFixed(1),
          r: (order * RING_GAP).toFixed(1),
          fill: "none",
          stroke: theme.centralFill,
          "stroke-width": 1,
          "stroke-dasharray": "3 5",
          opacity: 0.25,
          class: `mm-ring mm-ring-${order}`,
        })
      );
    }
  }

  const edgeSvgs: string[] = [];
  for (const e of layout.edges) {
    const target = byId.get(e.to);
    if (!target) continue;
    const color = paletteColor(theme, target.branchIndex);
    edgeSvgs.push(
      svgPath({
        d: e.path,
        fill: "none",
        stroke: color,
        "stroke-width": e.width,
        "stroke-linecap": "round",
      })
    );
  }

  const nodeSvgs: string[] = [];
  for (const n of layout.nodes) {
    const color = n.node.depth === 0 ? theme.centralFill : paletteColor(theme, n.branchIndex);
    nodeSvgs.push(renderNode(n, color, theme, fontFamily, isWheel, scene));
  }

  const title = ast.title ?? tokensToPlainText(ast.root.tokens);
  const descLabel = isWheel
    ? `futures-wheel mindmap with ${layout.nodes.length} nodes`
    : `${layout.style} mindmap with ${layout.nodes.length} nodes`;

  return svgRoot(
    {
      viewBox: `0 0 ${layout.width.toFixed(1)} ${layout.height.toFixed(1)}`,
      width: layout.width.toFixed(1),
      height: layout.height.toFixed(1),
      role: "graphics-document",
      "aria-label": `Mindmap: ${escapeXml(title)}`,
    },
    [
      svgTitle(title),
      svgDesc(descLabel),
      group({ class: "schematex-mindmap-rings", "aria-hidden": "true" }, ringSvgs),
      group({ class: "schematex-mindmap-edges", "aria-hidden": "true" }, edgeSvgs),
      group({ class: "schematex-mindmap-nodes" }, nodeSvgs),
    ]
  );
}

export function renderMindmap(
  text: string,
  opts?: { theme?: string; fontFamily?: string; scene?: SceneItem[] }
): string {
  const ast = parseMindmap(text);
  return renderMindmapAST(ast, opts?.theme, opts?.fontFamily, opts?.scene);
}
