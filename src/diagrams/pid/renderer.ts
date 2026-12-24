import { defs, el, escapeXml, group, line as lineEl, path as pathEl, polygon, rect, svgRoot, text as textEl } from "../../core/svg";
import type { RenderConfig, SceneItem } from "../../core/types";
import { TITLE } from "../../core/theme";
import { resolveSceneTitle } from "../../core/title-scene";
import { segmentsOf } from "./geometry";
import { TAG_LINE } from "./labels";
import { layoutPid } from "./layout";
import { parsePid } from "./parser";
import { renderEquip, renderInstrument } from "./symbols";
import { PID_LIGHT_TOKENS, resolvePidTokens, type PidTokens } from "./tokens";
import type { PidAST, PidLayoutLine, PidLayoutLink, PidLayoutOffPage, PidLayoutResult, PidPoint } from "./types";

export function pidStylesheet(t: PidTokens = PID_LIGHT_TOKENS): string {
  return `
.lt-pid-bg { fill: ${t.bg}; }
.lt-pid-equip { fill: ${t.paper}; stroke: ${t.ink}; stroke-width: 1.6; }
.lt-pid-equip-tag { font: 600 11px system-ui, sans-serif; fill: ${t.ink}; }
.lt-pid-tray-line { stroke: ${t.detail}; stroke-width: 1; fill: none; }
.lt-pid-actuator-letter { font: 700 11px ui-monospace, monospace; fill: ${t.ink}; }
.lt-pid-fail-position { font: 700 8px ui-monospace, monospace; fill: ${t.ink}; }

.lt-pid-process { stroke: ${t.ink}; stroke-width: 2.6; fill: none; }
.lt-pid-process-min { stroke: ${t.ink}; stroke-width: 1.5; fill: none; }
.lt-pid-pneumatic { stroke: ${t.ink}; stroke-width: 1.4; fill: none; }
.lt-pid-electric { stroke: ${t.ink}; stroke-width: 1.4; fill: none; stroke-dasharray: 6 4; }
.lt-pid-hydraulic { stroke: ${t.ink}; stroke-width: 1.4; fill: none; stroke-dasharray: 10 4; }
.lt-pid-capillary { stroke: ${t.ink}; stroke-width: 1.4; fill: none; stroke-dasharray: 1 5; stroke-linecap: round; }
.lt-pid-software { stroke: ${t.muted}; stroke-width: 1.3; fill: none; stroke-dasharray: 2 4; }
.lt-pid-mechanical { stroke: ${t.ink}; stroke-width: 1.4; fill: none; stroke-dasharray: 3 2 1 2; }
.lt-pid-tap { stroke: ${t.ink}; stroke-width: 1; fill: none; }

.lt-pid-pneumatic-tick { stroke: ${t.ink}; stroke-width: 1.2; }
.lt-pid-arrow { fill: ${t.ink}; stroke: none; }

.lt-inst-body { fill: ${t.paper}; stroke: ${t.ink}; stroke-width: 1.4; }
.lt-inst-tag { font: 600 9.5px system-ui, sans-serif; fill: ${t.ink}; }
.lt-inst-cr-line { stroke: ${t.ink}; stroke-width: 1; }
.lt-inst-local-line { stroke: ${t.ink}; stroke-width: 1; stroke-dasharray: 2 2; }
.lt-pid-valve-body { fill: ${t.paper}; stroke: ${t.ink}; stroke-width: 1.4; }

.lt-pid-line-path { fill: none; stroke-linejoin: round; }
.lt-pid-junction { fill: ${t.ink}; stroke: ${t.bg}; stroke-width: 0.8; }
.lt-pid-line-tag-bg { fill: ${t.bg}; stroke: ${t.ink}; stroke-width: 0.6; }
.lt-pid-line-tag-text { font: 9px ui-monospace, monospace; fill: ${t.ink}; }
.lt-pid-line-note { font: 9.5px system-ui, sans-serif; fill: ${t.muted}; }
.lt-pid-offpage { fill: ${t.paper}; stroke: ${t.ink}; stroke-width: 1.2; }
.lt-pid-offpage-label { font: 600 10px system-ui, sans-serif; fill: ${t.ink}; }

.lt-pid-title { font: 700 16px system-ui, sans-serif; fill: ${t.ink}; }

.lt-pid-unknown-box { fill: none; stroke: ${t.error}; stroke-width: 1.6; stroke-dasharray: 5 3; }
.lt-pid-unknown-mark { font: 700 18px system-ui, sans-serif; fill: ${t.error}; }
.lt-pid-unknown-type { font: 9px ui-monospace, monospace; fill: ${t.muted}; }
`;
}

/** Line-type → CSS class. `process_minor` → `lt-pid-process-min` (matches pidStylesheet). */
const LINE_CLASS: Record<string, string> = {
  process: "lt-pid-process",
  process_minor: "lt-pid-process-min",
  pneumatic: "lt-pid-pneumatic",
  electric: "lt-pid-electric",
  hydraulic: "lt-pid-hydraulic",
  capillary: "lt-pid-capillary",
  software: "lt-pid-software",
  mechanical: "lt-pid-mechanical",
};

/** Signal (instrument) line types — rendered above equipment in z-order. */
const SIGNAL_LINE_TYPES = new Set([
  "pneumatic", "electric", "hydraulic", "capillary", "software", "mechanical",
]);

function lineClass(t: PidLayoutLine["line"]["lineType"]): string {
  return LINE_CLASS[t] ?? `lt-pid-${String(t).replace(/_/g, "-")}`;
}

function isSignalLine(l: PidLayoutLine): boolean {
  return SIGNAL_LINE_TYPES.has(l.line.lineType);
}

function renderLine(l: PidLayoutLine, scene?: SceneItem[], index = 0): string {
  const { line, callout, points } = l;
  const summary = [line.id, line.tag, line.size, line.service].filter(Boolean).join(" · ");
  const parts: string[] = [
    el("title", {}, escapeXml(summary)),
    pathEl({
      d: l.path,
      // Type class + a shared no-fill guard class on every line path.
      class: `${lineClass(line.lineType)} lt-pid-line-path`,
      "data-line-id": line.id,
      "data-service": line.service ?? "",
      "data-sx-live-edge": scene ? "true" : undefined,
    }),
  ];

  if (line.lineType === "pneumatic") parts.push(...pneumaticTicks(points));
  if (!isSignalLine(l)) parts.push(flowArrow(points, line.lineType === "process" ? 4.6 : 3.4));

  if (callout) {
    const { box } = callout;
    if (callout.boxed) {
      parts.push(rect({
        x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top,
        rx: 2, ry: 2, class: "lt-pid-line-tag-bg",
      }));
    }
    parts.push(...callout.lines.map((value, i) => textEl({
      x: callout.x, y: callout.y + i * 11, "text-anchor": callout.anchor,
      class: callout.boxed ? "lt-pid-line-tag-text" : "lt-pid-line-note",
    }, value)));
  }

  scene?.push({
    key: `edge:${index}`, kind: "edge", path: l.path,
    editable: { label: false, position: "none" },
  });
  return group({
    class: "lt-pid-line", "data-id": line.id,
    ...(scene ? (l.pathStart === "from" ? liveEdge(line.from.id, line.to.id) : liveEdge(line.to.id, line.from.id)) : {}),
  }, parts);
}

function renderLink(l: PidLayoutLink, scene?: SceneItem[]): string {
  return group({
    class: "lt-pid-link", "data-tag": l.tag, "data-target": l.target,
    ...(scene ? liveEdge(l.tag, l.target) : {}),
  }, [
    pathEl({
      d: l.path,
      class: `lt-pid-${l.kind} lt-pid-line-path`,
      "data-sx-live-edge": scene ? "true" : undefined,
    }),
    ...(l.kind === "pneumatic" ? pneumaticTicks(l.points) : []),
  ]);
}

function liveEdge(start: string, end: string): Record<string, string> {
  return {
    "data-sx-live-explicit": "true",
    "data-sx-live-start": start,
    "data-sx-live-end": end,
    "data-sx-live-mode": "orthogonal",
  };
}

/** Solid head at the downstream end, tip on the nozzle. */
function flowArrow(points: PidPoint[], half: number): string {
  const [from, tip] = segmentsOf(points).pop()!;
  const length = Math.hypot(tip.x - from.x, tip.y - from.y) || 1;
  const ux = (tip.x - from.x) / length;
  const uy = (tip.y - from.y) / length;
  const back = half * 2;
  const corner = (side: number) =>
    `${round(tip.x - ux * back - uy * half * side)},${round(tip.y - uy * back + ux * half * side)}`;
  return polygon({ points: `${tip.x},${tip.y} ${corner(1)} ${corner(-1)}`, class: "lt-pid-arrow" });
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function renderOffPage(f: PidLayoutOffPage): string {
  const [w, h] = [f.width / 2, f.height / 2];
  return group({
    class: "lt-pid-offpage-wrap",
    "data-line": f.lineId,
    "data-role": f.role,
    "data-ref": f.ref,
    transform: `translate(${f.cx} ${f.cy})`,
  }, [
    polygon({ points: `${-w},${-h} ${w - 10},${-h} ${w},0 ${w - 10},${h} ${-w},${h}`, class: "lt-pid-offpage" }),
    ...f.label.map((value, i) => textEl({
      x: -4, y: (i - (f.label.length - 1) / 2) * 12 + 3.5, "text-anchor": "middle", class: "lt-pid-offpage-label",
    }, value)),
  ]);
}

function pneumaticTicks(points: PidPoint[]): string[] {
  const ticks: string[] = [];
  for (const [a, b] of segmentsOf(points)) {
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 12) continue;
    const ux = (b.x - a.x) / len;
    const uy = (b.y - a.y) / len;
    // Centre the marks so even a short command line carries one.
    const count = Math.max(1, Math.floor(len / 26));
    for (let i = 0; i < count; i++) {
      const s = len / 2 + (i - (count - 1) / 2) * 26;
      const cx = a.x + ux * s;
      const cy = a.y + uy * s;
      ticks.push(lineEl({
        x1: round(cx - uy * 4 - ux * 4), y1: round(cy + ux * 4 - uy * 4),
        x2: round(cx + uy * 4 + ux * 4), y2: round(cy - ux * 4 + uy * 4),
        class: "lt-pid-pneumatic-tick",
      }));
    }
  }
  return ticks;
}

export function renderPidAST(ast: PidAST, config?: RenderConfig): string {
  const layout = layoutPid(ast, config?.__pins);
  return renderLayout(layout, config);
}

export function renderPid(text: string, config?: RenderConfig): string {
  const ast = parsePid(text);
  return renderPidAST(ast, config);
}

function renderLayout(layout: PidLayoutResult, config?: RenderConfig): string {
  const tokens = resolvePidTokens(config?.theme);
  const equipNodes = layout.equipment.map((eq) => {
    const { tag } = eq;
    const symbol = [
      renderEquip(eq.equip.equipType, "", eq.equip.rawType, eq.equip.attrs, tokens, eq.splitCrown),
      ...tag.lines.map((value, i) => textEl({
        x: round(tag.x - eq.cx), y: round(tag.y - eq.cy + i * TAG_LINE),
        "text-anchor": tag.anchor, class: "lt-pid-equip-tag",
      }, value)),
    ];
    const wrapAttrs: Record<string, string> = {
      class: "lt-pid-equip-wrap",
      "data-id": eq.equip.id,
      "data-type": eq.equip.equipType,
      transform: `translate(${eq.cx} ${eq.cy})`,
      ...(config?.__scene ? {
        "data-sx-key": `node:${eq.equip.id}`,
        "data-sx-owner": `node:${eq.equip.id}`,
      } : {}),
    };
    if (eq.equip.equipType === "unknown" && eq.equip.rawType) {
      wrapAttrs["data-raw-type"] = eq.equip.rawType;
    }
    config?.__scene?.push({
      key: `node:${eq.equip.id}`,
      kind: "node",
      semanticId: eq.equip.id,
      label: eq.equip.tag ?? eq.equip.id,
      bbox: { x: eq.x, y: eq.y, width: eq.width, height: eq.height },
      editable: { label: false, position: "free" },
    });
    return group(wrapAttrs, symbol);
  });

  const instNodes = layout.instruments.map((i) => {
    const { letter, number } = parseTag(i.inst.tag);
    return group(
      {
        class: "lt-inst",
        "data-tag": i.inst.tag,
        "data-category": i.inst.category,
        transform: `translate(${i.cx} ${i.cy})`,
        ...(config?.__scene ? {
          "data-sx-key": `node:${i.inst.tag}`,
          "data-sx-owner": `node:${i.inst.tag}`,
        } : {}),
      },
      [renderInstrument(i.inst.category, letter, number)]
    );
  });
  for (const item of layout.instruments) {
    config?.__scene?.push({
      key: `node:${item.inst.tag}`,
      kind: "node",
      semanticId: item.inst.tag,
      label: item.inst.tag,
      bbox: { x: item.cx - item.r, y: item.cy - item.r, width: item.r * 2, height: item.r * 2 },
      editable: { label: false, position: "free" },
    });
  }

  const title = layout.title
    ? resolveSceneTitle(layout.title, layout.titleSourceRange, layout.x + layout.width / 2, layout.y + TITLE.y, config)
    : undefined;
  const titleNode = title
    ? textEl({ x: title.x, y: title.y, class: "lt-pid-title", "text-anchor": "middle", ...title.attrs }, layout.title!)
    : "";

  return svgRoot(
    {
      width: layout.width,
      height: layout.height,
      viewBox: `${layout.x} ${layout.y} ${layout.width} ${layout.height}`,
      class: "lt-pid",
      "data-diagram-type": "pid",
    },
    [
      el("title", {}, escapeXml(`P&ID${layout.title ? " — " + layout.title : ""}`)),
      el("desc", {}, escapeXml("ISA-5.1 / ISO 10628 P&ID rendered by Schematex")),
      defs([
        el("style", {}, pidStylesheet(tokens)),
      ]),
      // Light sheets stay transparent; any other theme must bring its own canvas.
      tokens.bg === PID_LIGHT_TOKENS.bg
        ? ""
        : rect({ x: layout.x, y: layout.y, width: layout.width, height: layout.height, class: "lt-pid-bg" }),
      titleNode,
      // Z-order: process pipes behind equipment; signal lines + instruments above.
      group(
        { class: "lt-pid-lines lt-pid-process-lines" },
        layout.lines.filter((l) => !isSignalLine(l)).map((line) => renderLine(line, config?.__scene, layout.lines.indexOf(line)))
      ),
      group({ class: "lt-pid-junctions" }, layout.junctions.map((p) =>
        el("circle", { cx: p.x, cy: p.y, r: 3.6, class: "lt-pid-junction" }))),
      group({ class: "lt-pid-equipment" }, [...equipNodes, ...layout.offPage.map(renderOffPage)]),
      group(
        { class: "lt-pid-lines lt-pid-signal-lines" },
        [...layout.lines.filter(isSignalLine).map((line) => renderLine(line, config?.__scene, layout.lines.indexOf(line))), ...layout.links.map((l) => renderLink(l, config?.__scene))]
      ),
      group({ class: "lt-pid-instruments" }, instNodes),
    ]
  );
}

function parseTag(tag: string): { letter: string; number: string } {
  const idx = tag.indexOf("-");
  if (idx < 0) return { letter: tag, number: "" };
  return { letter: tag.slice(0, idx), number: tag.slice(idx + 1) };
}
