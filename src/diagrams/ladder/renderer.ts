import type { LadderFBType, RenderConfig, SourceRange } from "../../core/types";
import {
  svgRoot,
  group,
  el,
  path as pathEl,
  text,
  title as titleEl,
  desc,
  escapeXml,
} from "../../core/svg";
import { resolveIndustrialTheme, type IndustrialTokens, type ResolvedTheme } from "../../core/theme";
import { BLOCK_HEADER, layoutLadder, type LadderLayoutNode, type LadderLayoutRung, type LadderText } from "./layout";
import type { LadderTree } from "./model";
import { TEXT_STYLES, typographyCss } from "./typography";
import { createSourceLocator } from "../../core/source-range";

type IT = ResolvedTheme<IndustrialTokens>;

function buildCss(t: IT): string {
  return `
.lt-ladder-bg { fill: ${t.bg}; }
.lt-ladder-rail { stroke: ${t.strokeHeavy}; stroke-width: 4; stroke-linecap: square; }
.lt-ladder-wire { stroke: ${t.stroke}; stroke-width: 1.5; fill: none; }
.lt-ladder-bus { stroke-linecap: square; }
.lt-ladder-element { stroke: ${t.stroke}; stroke-width: 2; fill: none; }
.lt-ladder-coil { stroke: ${t.stroke}; stroke-width: 2; fill: none; }
.lt-ladder-fb { fill: ${t.fill}; stroke: ${t.stroke}; stroke-width: 1.75; }
.lt-ladder-fb-header { fill: ${t.fillMuted}; }
.lt-ladder-fb-rule { stroke: ${t.stroke}; stroke-width: 1; }
.lt-ladder-comment-band { fill: ${t.fillMuted}; }
.lt-ladder-symbol-label { font: 700 10px system-ui, -apple-system, sans-serif; fill: ${t.stroke}; text-anchor: middle; }
.lt-ladder-rung-handle { fill: ${t.bg}; stroke: ${t.accent}; stroke-width: 1.5; rx: 3; }
.lt-ladder-rung-grip { fill: ${t.accent}; }
${typographyCss(t)}
`.trim();
}

function paintText(label: LadderText): string {
  return text({ x: label.x, y: label.y, class: TEXT_STYLES[label.role].className }, label.text);
}

/** Lines of one wrapped sentence stay one `<text>`, so it reads and copies whole. */
function paintParagraph(lines: LadderText[]): string {
  const [first] = lines;
  if (!first) return "";
  if (lines.length === 1) return paintText(first);
  return el(
    "text",
    { class: TEXT_STYLES[first.role].className },
    lines.map((line) => el("tspan", { x: line.x, y: line.y }, escapeXml(line.text))).join(" "),
  );
}

function rungSourceBlocks(source: string | undefined): SourceRange[] {
  if (!source) return [];
  const locator = createSourceLocator(source);
  const starts: number[] = [];
  let offset = 0;
  for (const rawLine of source.split(/\n/)) {
    if (/^\s*rung\s+\S+/i.test(rawLine.replace(/\r$/, ""))) starts.push(offset);
    offset += rawLine.length + 1;
  }
  return starts.map((start, index) => locator.range(start, starts[index + 1] ?? source.length));
}

/** The instruction shares contact/coil anchors; only the strokes inside change. */
function inlineInstruction(node: LadderLayoutNode, mnemonic: string): string[] {
  const { x, y, width: w, height: h } = node;
  const cy = y + h / 2;
  return [
    el("line", { x1: x, y1: cy, x2: x + 1, y2: cy, class: "lt-ladder-wire" }),
    el("line", { x1: x + w - 1, y1: cy, x2: x + w, y2: cy, class: "lt-ladder-wire" }),
    pathEl({ d: `M ${x + 5} ${y} H ${x + 1} V ${y + h} H ${x + 5}`, class: "lt-ladder-element lt-ladder-inline-bracket" }),
    pathEl({ d: `M ${x + w - 5} ${y} H ${x + w - 1} V ${y + h} H ${x + w - 5}`, class: "lt-ladder-element lt-ladder-inline-bracket" }),
    text({ x: x + w / 2, y: cy + 3, class: "lt-ladder-symbol-label" }, mnemonic),
  ];
}

function renderContact(node: LadderLayoutNode): string {
  const c = node.element;
  if (c.elementType !== "contact") return "";
  const { x, y, width: w, height: h } = node;
  const cy = y + h / 2;
  const cx = x + w / 2;
  const leftBarX = cx - h / 4;
  const rightBarX = cx + h / 4;
  const pieces: string[] = [];
  if (c.contactType === "ONS") {
    pieces.push(...inlineInstruction(node, "ONS"));
  } else {
    pieces.push(el("line", { x1: x, y1: cy, x2: leftBarX, y2: cy, class: "lt-ladder-wire" }));
    pieces.push(el("line", { x1: rightBarX, y1: cy, x2: x + w, y2: cy, class: "lt-ladder-wire" }));
    pieces.push(el("line", { x1: leftBarX, y1: y, x2: leftBarX, y2: y + h, class: "lt-ladder-element lt-ladder-contact-blade" }));
    pieces.push(el("line", { x1: rightBarX, y1: y, x2: rightBarX, y2: y + h, class: "lt-ladder-element lt-ladder-contact-blade" }));

    if (c.contactType === "XIO") {
      pieces.push(
        el("line", {
          x1: leftBarX,
          y1: y + h - 2,
          x2: rightBarX,
          y2: y + 2,
          class: "lt-ladder-element lt-ladder-negation",
        })
      );
    } else if (c.contactType === "OSF") {
      pieces.push(text({ x: cx, y: cy + 3, class: "lt-ladder-symbol-label" }, "N"));
    }
  }

  pieces.push(...node.texts.map(paintText));
  return group({ "data-element": "contact", "data-tag": c.tag }, pieces);
}

function renderCoil(node: LadderLayoutNode): string {
  const c = node.element;
  if (c.elementType !== "coil") return "";
  const { x, y, width: w, height: h } = node;
  const cy = y + h / 2;
  const cx = x + w / 2;
  const pieces: string[] = [];
  if (c.coilType === "RES") {
    pieces.push(...inlineInstruction(node, "RES"));
  } else {
    // Half-ellipse crowns sit two units inside the unchanged connection box.
    // Bake the 1:2 arc aspect ratio into coordinates; never scale strokes/text.
    const rx = h / 4;
    const leftCrown = x + 2;
    const rightCrown = x + w - 2;
    const leftArc = `M ${leftCrown + rx} ${y} A ${rx} ${h / 2} 0 0 0 ${leftCrown + rx} ${y + h}`;
    const rightArc = `M ${rightCrown - rx} ${y} A ${rx} ${h / 2} 0 0 1 ${rightCrown - rx} ${y + h}`;
    pieces.push(pathEl({ d: leftArc, class: "lt-ladder-coil" }));
    pieces.push(pathEl({ d: rightArc, class: "lt-ladder-coil" }));
    pieces.push(el("line", { x1: x, y1: cy, x2: leftCrown, y2: cy, class: "lt-ladder-wire" }));
    pieces.push(el("line", { x1: rightCrown, y1: cy, x2: x + w, y2: cy, class: "lt-ladder-wire" }));

    let inner = "";
    if (c.coilType === "OTL") inner = "L";
    else if (c.coilType === "OTU") inner = "U";
    else if (c.coilType === "OTN") {
      pieces.push(el("line", {
        x1: cx - h / 4, y1: y + h - 2, x2: cx + h / 4, y2: y + 2,
        class: "lt-ladder-element lt-ladder-negation",
      }));
    }
    if (inner) {
      pieces.push(text({ x: cx, y: cy + 3, class: "lt-ladder-symbol-label" }, inner));
    }
  }

  pieces.push(...node.texts.map(paintText));
  return group({ "data-element": "coil", "data-tag": c.tag }, pieces);
}

const COMPARE_OPERATORS: Partial<Record<LadderFBType, string>> = {
  EQU: "=", NEQ: "≠", GRT: ">", LES: "<", GEQ: "≥", LEQ: "≤",
};

function renderCompare(node: LadderLayoutNode): string {
  const fb = node.element;
  if (fb.elementType !== "function_block") return "";
  const { x, y, width: w, height: h, rungY: cy } = node;
  const cx = x + w / 2;
  const leftBarX = cx - 10;
  const rightBarX = cx + 10;
  return group({ "data-element": "compare", "data-tag": fb.tag }, [
    el("line", { x1: x, y1: cy, x2: leftBarX, y2: cy, class: "lt-ladder-wire" }),
    el("line", { x1: rightBarX, y1: cy, x2: x + w, y2: cy, class: "lt-ladder-wire" }),
    ...[leftBarX, rightBarX].map((bx) =>
      el("line", { x1: bx, y1: y, x2: bx, y2: y + h, class: "lt-ladder-element lt-ladder-contact-blade" })
    ),
    text({ x: cx, y: cy + 3.5, class: "lt-ladder-symbol-label" }, COMPARE_OPERATORS[fb.fbType] ?? ""),
    ...node.texts.map(paintText),
  ]);
}

function renderFunctionBlock(node: LadderLayoutNode): string {
  const fb = node.element;
  if (fb.elementType !== "function_block") return "";
  const { x, y, width: w, height: h } = node;
  const ruleY = y + BLOCK_HEADER;
  return group({ "data-element": "function_block", "data-tag": fb.tag }, [
    el("rect", { x, y, width: w, height: h, class: "lt-ladder-fb" }),
    el("rect", { x: x + 1, y: y + 1, width: w - 2, height: BLOCK_HEADER - 1, class: "lt-ladder-fb-header" }),
    el("line", { x1: x, y1: ruleY, x2: x + w, y2: ruleY, class: "lt-ladder-fb-rule" }),
    ...node.texts.map(paintText),
  ]);
}

function renderNode(node: LadderLayoutNode): string {
  switch (node.kind) {
    case "contact":
      return renderContact(node);
    case "coil":
      return renderCoil(node);
    case "compare":
      return renderCompare(node);
    case "function_block":
      return renderFunctionBlock(node);
  }
}

/** Drag handle for reordering, drawn under the rung number in the left margin. */
function renderRungHandle(
  r: LadderLayoutRung,
  leftRailX: number,
  rungBlocks: SourceRange[],
  config: RenderConfig | undefined,
): string[] {
  const block = rungBlocks[r.index];
  if (!config?.__scene || !block) return [];
  const key = `ladder:rung:${r.rung.number}:order`;
  const handleX = leftRailX - 31;
  const handleY = r.y + 9;
  config.__scene.push({
    key,
    kind: "handle",
    semanticId: `rung:${r.rung.number}`,
    label: r.rung.comment ?? `Rung ${r.rung.number}`,
    bbox: { x: handleX, y: handleY, width: 18, height: 18 },
    positionSource: {
      kind: "source-block",
      range: block,
      blocks: rungBlocks,
      index: r.index,
      step: r.height,
    },
    editable: { label: false, position: "move-y" },
  });
  return [
    group({ "data-sx-key": key, "aria-label": `Reorder rung ${r.rung.number}` }, [
      el("rect", { x: handleX, y: handleY, width: 18, height: 18, class: "lt-ladder-rung-handle" }),
      ...[0, 1, 2].flatMap((row) => [0, 1].map((col) => el("circle", {
        cx: handleX + 6 + col * 6,
        cy: handleY + 5 + row * 4,
        r: 1.25,
        class: "lt-ladder-rung-grip",
      }))),
    ]),
  ];
}

export function renderLadder(ast: LadderTree, config?: RenderConfig): string {
  const layout = layoutLadder(ast);
  const t = resolveIndustrialTheme(config?.theme ?? "default");
  const { width, height, leftRailX, rightRailX, railTop, railBottom } = layout;
  const rungBlocks = rungSourceBlocks(config?.__source);

  const children: string[] = [
    titleEl(ast.title ?? "Ladder Logic"),
    desc(`PLC ladder logic diagram with ${ast.rungs.length} rung${ast.rungs.length === 1 ? "" : "s"}`),
    el("style", {}, buildCss(t)),
    el("rect", { x: 0, y: 0, width, height, class: "lt-ladder-bg" }),
    paintParagraph(layout.title),
  ];

  for (const { comment } of layout.rungs) {
    if (!comment) continue;
    children.push(
      el("rect", { x: leftRailX, y: comment.y, width: rightRailX - leftRailX, height: comment.height, class: "lt-ladder-comment-band" }),
      paintParagraph(comment.lines),
    );
  }
  for (const w of layout.wires) {
    // Only the vertical branch buses extend past their ends, to square the corners.
    children.push(el("line", { ...w, class: w.x1 === w.x2 ? "lt-ladder-wire lt-ladder-bus" : "lt-ladder-wire" }));
  }
  for (const x of [leftRailX, rightRailX]) {
    children.push(el("line", { x1: x, y1: railTop, x2: x, y2: railBottom, class: "lt-ladder-rail" }));
  }
  for (const r of layout.rungs) {
    children.push(paintText(r.number), ...renderRungHandle(r, leftRailX, rungBlocks, config));
  }
  for (const n of layout.nodes) children.push(renderNode(n));

  return svgRoot(
    {
      class: "lt-ladder",
      role: "img",
      "aria-labelledby": "lt-ladder-title lt-ladder-desc",
      width,
      height,
      viewBox: `0 0 ${width} ${height}`,
    },
    children
  );
}
