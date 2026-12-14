/**
 * Tech radar renderer — layout → semantic SVG. Ring bands are tinted with the
 * ring colour and blips are filled with it; the blip shape shows the change
 * since the last release (circle / triangle up / triangle down / star). The
 * numbered legend lists blips per quadrant, grouped by ring, and a key under
 * the radar explains the shapes.
 */

import type { BaseTheme } from "../../core/theme";
import type { RenderConfig, SourceRange } from "../../core/types";
import {
  circle,
  desc as svgDesc,
  el,
  group,
  line as svgLine,
  path as svgPath,
  polygon,
  rect,
  svgRoot,
  text as svgText,
  title as svgTitle,
} from "../../core/svg";
import { resolveSceneTitle } from "../../core/title-scene";
import { estimateTextWidth } from "../../core/text-metrics";
import { DEFAULT_FONT_FAMILY, FONT_SIZE, STROKE_WIDTH, TITLE, resolveBaseTheme } from "../../core/theme";
import { fillPaint, opaqueHex, readableOn, tintPaint, tooltipOpacity } from "./color";
import { parseTechRadar } from "./parser";
import { MOVEMENT_LABEL, RADAR, cellItems, layoutTechRadar } from "./layout";
import type { BlipTooltip, LegendBlock, PlacedBlip, RadarItem, RadarMovement, TechRadarLayout } from "./types";

export function renderTechRadar(text: string, config?: RenderConfig): string {
  return renderTechRadarLayout(layoutTechRadar(parseTechRadar(text)), config);
}

export function renderTechRadarLayout(layout: TechRadarLayout, config?: RenderConfig): string {
  const theme = resolveBaseTheme(config?.theme ?? "default");
  const fontFamily = config?.fontFamily ?? DEFAULT_FONT_FAMILY;
  const pad = config?.padding ?? 0;
  const { ast } = layout;
  const width = layout.width + pad * 2;
  const height = layout.height + pad * 2;
  const a11y = ast.title ?? "Technology radar";
  const quadrantColors = ast.quadrants.map((_, i) => paletteColor(theme, i));
  const ringColors = ast.rings.map((r, i) => r.color ?? paletteColor(theme, i));

  const blipColors = layout.blips.map((b) => ringColors[b.ringIndex] ?? theme.accent);

  const body: string[] = [];
  if (ast.title) {
    const resolved = resolveSceneTitle(ast.title, ast.titleSourceRange, layout.width / 2, RADAR.PAD / 2 + TITLE.y, config, "delimited");
    body.push(svgText({ x: resolved.x, y: resolved.y, ...resolved.attrs, class: "sx-tr-title", "text-anchor": "middle" }, ast.title));
  }
  body.push(...renderRings(layout, ringColors, config));
  body.push(
    group(
      { class: "sx-tr-blips" },
      layout.blips.map((b, i) => renderBlip(b, blipColors[i]!, theme.bg, tooltipLabel(layout.tooltips[i]))),
    ),
  );
  const itemByNumber = new Map(ast.items.map((item) => [item.number, item]));
  for (const block of layout.legend) {
    const quadrantRanges = ast.quadrants.find((q) => q.id === block.quadrantId)?.sourceRanges;
    body.push(renderLegendBlock(block, quadrantColors[block.quadrantIndex] ?? theme.accent, ringColors, itemByNumber, quadrantRanges, config));
  }

  body.push(...renderShapeKey(layout, theme.neutral));
  body.push(group({ class: "sx-tr-tips" }, layout.tooltips.map((tip, i) => renderTooltip(tip, blipColors[i]!))));

  return svgRoot(
    { width, height, viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": a11y, "data-diagram-type": "techradar" },
    [
      svgTitle(a11y),
      svgDesc(summarise(layout)),
      el("style", {}, styleSheet(theme, layout.blips.length)),
      rect({ x: 0, y: 0, width, height, class: "sx-tr-bg" }),
      group({ transform: pad ? `translate(${pad}, ${pad})` : undefined, "font-family": fontFamily }, body),
    ],
  );
}

function styleSheet(theme: BaseTheme, blipCount: number): string {
  return `
.sx-tr-bg { fill: ${theme.bg}; }
.sx-tr-title { fill: ${theme.text}; font-size: ${TITLE.size}px; font-weight: ${TITLE.weight}; }
.sx-tr-ring { stroke: ${theme.stroke}; stroke-width: ${STROKE_WIDTH.thin}; fill-opacity: 0.12; }
.sx-tr-axis { stroke: ${theme.stroke}; stroke-width: ${STROKE_WIDTH.thin}; }
.sx-tr-ring-label { fill: ${theme.text}; opacity: 0.85; font-size: ${FONT_SIZE.label}px; font-weight: 800; text-transform: uppercase; }
.sx-tr-blip-num { font-size: ${FONT_SIZE.small + 1}px; font-weight: 700; }
.sx-tr-legend-head { fill: ${theme.text}; font-size: ${RADAR.LEGEND_HEAD_FONT}px; font-weight: 700; }
.sx-tr-legend-ring { fill: ${theme.text}; opacity: 0.75; font-size: ${FONT_SIZE.label}px; font-weight: 700; }
.sx-tr-tip { display: none; pointer-events: none; }
.sx-tr-tip-base { fill: ${theme.bg}; }
.sx-tr-tip-box { fill-opacity: 0.12; stroke-width: ${STROKE_WIDTH.thin}; }
.sx-tr-tip-title { fill: ${theme.text}; font-size: ${FONT_SIZE.label}px; font-weight: 700; }
.sx-tr-tip-text { fill: ${theme.text}; font-size: ${FONT_SIZE.label}px; }
${tooltipRules(blipCount)}
.sx-tr-key-label { fill: ${theme.text}; font-size: ${FONT_SIZE.label}px; }
.sx-tr-legend-item { fill: ${theme.text}; font-size: ${FONT_SIZE.label}px; }
`.trim();
}

/**
 * Registers one editable label scene item and returns its SVG hook attributes.
 * Nothing is registered or hooked unless the caller asked for a scene.
 */
function labelHooks(
  config: RenderConfig | undefined,
  key: string,
  label: string,
  ranges: SourceRange[] | undefined,
  bbox: { x: number; y: number; width: number; height: number },
): { "data-sx-key"?: string; "data-sx-role"?: string } {
  const scene = config?.__scene;
  if (!scene) return {};
  const editable = ranges !== undefined && ranges.length > 0;
  scene.push({
    key,
    kind: "label",
    label,
    labelWrite: "delimited",
    bbox,
    ...(editable ? { sourceRange: ranges[0], labelSourceRanges: ranges } : {}),
    editable: { label: editable, position: "none" },
  });
  return editable ? { "data-sx-key": key, "data-sx-role": "label" } : {};
}

function renderRings(layout: TechRadarLayout, ringColors: string[], config?: RenderConfig): string[] {
  const { ast, cx, cy, radius, ringRadii } = layout;
  const out: string[] = [];
  for (const [ri, ring] of ast.rings.entries()) {
    const d = circlePath(cx, cy, ringRadii[ri]!) + (ri > 0 ? circlePath(cx, cy, ringRadii[ri - 1]!) : "");
    out.push(svgPath({ d, class: "sx-tr-ring", "fill-rule": "evenodd", ...tintPaint(ringColors[ri]!), "data-ring": ring.id }));
  }
  for (const angle of layout.dividers) {
    out.push(svgLine({
      x1: cx, y1: cy, x2: round2(cx + radius * Math.cos(angle)), y2: round2(cy + radius * Math.sin(angle)), class: "sx-tr-axis",
    }));
  }
  for (const [ri, ring] of ast.rings.entries()) {
    const bandMiddle = ((ringRadii[ri - 1] ?? 0) + ringRadii[ri]!) / 2;
    const baseline = round2(cy - bandMiddle + RADAR.RING_LABEL_DY);
    // The CSS uppercases ring labels, so the box is measured in capitals.
    const width = estimateTextWidth(ring.label.toUpperCase(), FONT_SIZE.label, { fontWeight: 800 });
    const bbox = { x: round2(cx - width / 2), y: round2(baseline - FONT_SIZE.label), width: round2(width), height: FONT_SIZE.label };
    const hooks = labelHooks(config, `ring:${ri}`, ring.label, ring.labelSourceRange ? [ring.labelSourceRange] : undefined, bbox);
    out.push(svgText({ x: cx, y: baseline, class: "sx-tr-ring-label", "text-anchor": "middle", ...hooks }, ring.label));
  }
  return out;
}

/** Show tip N while blip N is hovered; tips live in a later layer so no blip can cover them. */
function tooltipRules(blipCount: number): string {
  return Array.from({ length: blipCount }, (_, i) => {
    const n = i + 1;
    return `.sx-tr-blips:has(> :nth-child(${n}):hover) ~ .sx-tr-tips > :nth-child(${n}) { display: inline; }`;
  }).join("\n");
}

function tooltipLabel(tip: BlipTooltip | undefined): string {
  return tip?.lines.map((line) => line.text).join(". ") ?? "";
}

function circlePath(cx: number, cy: number, r: number): string {
  const [left, radius, diameter] = [round2(cx - r), round2(r), round2(2 * r)];
  return `M ${left} ${round2(cy)} a ${radius} ${radius} 0 1 0 ${diameter} 0 a ${radius} ${radius} 0 1 0 ${-diameter} 0 Z `;
}

function renderLegendBlock(
  block: LegendBlock,
  color: string,
  ringColors: string[],
  itemByNumber: Map<number, RadarItem>,
  quadrantRanges: SourceRange[] | undefined,
  config?: RenderConfig,
): string {
  const headWidth = estimateTextWidth(block.label, RADAR.LEGEND_HEAD_FONT, { fontWeight: 700 });
  const headBox = { x: block.x, y: block.headingY - RADAR.LEGEND_HEAD_FONT, width: round2(headWidth), height: RADAR.LEGEND_HEAD_FONT };
  const headHooks = labelHooks(config, `quadrant:${block.quadrantIndex}`, block.label, quadrantRanges, headBox);
  const children = [
    svgText({ x: block.x, y: block.headingY, class: "sx-tr-legend-head", ...headHooks }, block.label),
    rect({ x: block.x, y: block.ruleY, width: RADAR.LEGEND_RULE_W, height: STROKE_WIDTH.thick, ...fillPaint(color) }),
  ];
  for (const ring of block.rings) {
    children.push(circle({
      cx: ring.x + RADAR.LEGEND_RING_DOT_R,
      cy: ring.labelY - RADAR.LEGEND_RING_DOT_R,
      r: RADAR.LEGEND_RING_DOT_R,
      ...fillPaint(ringColors[ring.ringIndex]!),
    }));
    children.push(svgText({ x: ring.x + RADAR.LEGEND_RING_TEXT_INDENT, y: ring.labelY, class: "sx-tr-legend-ring" }, ring.label));
    for (const row of ring.rows) {
      const item = itemByNumber.get(row.number);
      const rowWidth = estimateTextWidth(row.text, FONT_SIZE.label);
      const rowBox = { x: ring.x + RADAR.LEGEND_ROW_INDENT, y: row.textY - FONT_SIZE.label, width: round2(rowWidth), height: FONT_SIZE.label };
      const hooks = item ? labelHooks(config, `item:${item.number}`, item.name, item.sourceRange ? [item.sourceRange] : undefined, rowBox) : {};
      const label = svgText(
        { x: ring.x + RADAR.LEGEND_ROW_INDENT, y: row.textY, class: "sx-tr-legend-item", "data-blip": String(row.number), ...hooks },
        row.text,
      );
      children.push(row.link ? link(row.link, label) : label);
    }
  }
  return group({ class: "sx-tr-legend", "data-quadrant": block.quadrantId }, children);
}

const SHAPE_TEXT_DY: Record<RadarMovement, number> = { none: 3.5, up: 5.5, down: 1.5, new: 3.5 };
const TRIANGLE_APEX = 1.2;
const TRIANGLE_HALF_WIDTH = 1.0;
const TRIANGLE_BASE = 0.8;
const STAR_POINTS = 5;
const STAR_INNER_RATIO = 0.5;

/** Circle = unchanged, triangle up/down = moved in/out, star = new. */
function blipShape(movement: RadarMovement, x: number, y: number, color: string): string {
  const r = RADAR.BLIP_R;
  const polygonAt = (points: [number, number][]): string =>
    polygon({ points: points.map(([px, py]) => `${round2(x + px)},${round2(y + py)}`).join(" "), ...fillPaint(color) });
  const w = TRIANGLE_HALF_WIDTH * r;
  switch (movement) {
    case "up":
      return polygonAt([[0, -TRIANGLE_APEX * r], [w, TRIANGLE_BASE * r], [-w, TRIANGLE_BASE * r]]);
    case "down":
      return polygonAt([[0, TRIANGLE_APEX * r], [w, -TRIANGLE_BASE * r], [-w, -TRIANGLE_BASE * r]]);
    case "new": {
      const points: [number, number][] = [];
      for (let k = 0; k < 2 * STAR_POINTS; k++) {
        const radius = RADAR.BLIP_EXTENT * (k % 2 === 0 ? 1 : STAR_INNER_RATIO);
        const angle = -Math.PI / 2 + (k * Math.PI) / STAR_POINTS;
        points.push([radius * Math.cos(angle), radius * Math.sin(angle)]);
      }
      return polygonAt(points);
    }
    default:
      return circle({ cx: round2(x), cy: round2(y), r, ...fillPaint(color) });
  }
}

function link(href: string, child: string): string {
  return el("a", { href, target: "_blank", rel: "noopener" }, child);
}

function renderBlip(b: PlacedBlip, color: string, background: string, label: string): string {
  const { item } = b;
  const blip = group(
    {
      class: "sx-tr-blip",
      "data-blip": String(item.number),
      "data-name": item.name,
      "data-quadrant": item.quadrant,
      "data-ring": item.ring,
      "data-movement": item.movement,
      "aria-label": label,
    },
    [
      blipShape(item.movement, b.x, b.y, color),
      svgText(
        { x: round2(b.x), y: round2(b.y + SHAPE_TEXT_DY[item.movement]), class: "sx-tr-blip-num", fill: readableOn(color, background), "text-anchor": "middle" },
        String(item.number),
      ),
    ],
  );
  return item.link ? link(item.link, blip) : blip;
}

function renderShapeKey(layout: TechRadarLayout, color: string): string[] {
  return layout.shapeKey.map((entry) =>
    group({ class: "sx-tr-key", "data-movement": entry.movement }, [
      blipShape(entry.movement, entry.shapeX, entry.y, color),
      svgText({ x: round2(entry.labelX), y: round2(entry.y + RADAR.KEY_LABEL_DY), class: "sx-tr-key-label" }, entry.label),
    ]),
  );
}

function renderTooltip(tip: BlipTooltip, color: string): string {
  const opacity = tooltipOpacity(color);
  const box = { x: round2(tip.x), y: round2(tip.y), width: tip.width, height: tip.height, rx: 4 };
  return group({ class: "sx-tr-tip" }, [
    rect({ ...box, class: "sx-tr-tip-base", opacity }),
    rect({ ...box, class: "sx-tr-tip-box", ...tintPaint(color, opacity), stroke: opaqueHex(color) }),
    ...tip.lines.map((line) =>
      svgText({ x: round2(tip.x + RADAR.TIP_PAD), y: round2(line.y), class: line.bold ? "sx-tr-tip-title" : "sx-tr-tip-text" }, line.text),
    ),
  ]);
}

function paletteColor(theme: BaseTheme, index: number): string {
  return theme.palette[index % theme.palette.length] ?? theme.accent;
}

function summarise(layout: TechRadarLayout): string {
  const { ast } = layout;
  const parts = [
    `Technology radar with ${ast.items.length} item${ast.items.length === 1 ? "" : "s"} ` +
      `across ${ast.quadrants.length} quadrant${ast.quadrants.length === 1 ? "" : "s"} ` +
      `and ${ast.rings.length} ring${ast.rings.length === 1 ? "" : "s"}.`,
  ];
  for (const q of ast.quadrants) {
    const byRing = ast.rings
      .map((r) => {
        const names = cellItems(ast, q.id, r.id).map((i) => i.name);
        return names.length ? `${r.label}: ${names.join(", ")}` : "";
      })
      .filter(Boolean);
    if (byRing.length) parts.push(`${q.label} — ${byRing.join("; ")}.`);
  }
  const moved = ast.items.filter((i) => i.movement !== "none");
  if (moved.length) parts.push(`Changes: ${moved.map((i) => `${i.name} (${MOVEMENT_LABEL[i.movement]})`).join(", ")}.`);
  for (const w of ast.warnings) parts.push(w);
  return parts.join(" ");
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
