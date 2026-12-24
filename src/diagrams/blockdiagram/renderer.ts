import type { RenderConfig } from "../../core/types";
import { resolveBlockTheme, TITLE } from "../../core/theme";
import { layoutBlockDiagram, type LaidNode } from "./layout";
import type { BlockDiagramAST } from "./parser";
import {
  svgRoot,
  defs,
  group,
  el,
  circle,
  path as pathEl,
  text,
  multilineText,
  rect,
  title as titleEl,
  desc,
} from "../../core/svg";

export function renderBlockDiagram(ast: BlockDiagramAST, config?: RenderConfig): string {
  const t = resolveBlockTheme(config?.theme ?? "default");
  const layout = layoutBlockDiagram(ast);
  const titleOffset = ast.title ? TITLE.bandH : 0;
  const { width } = layout;
  const height = layout.height + titleOffset;

  const css = `
.schematex-bd { font-family: "Inter", "Helvetica Neue", Helvetica, sans-serif; }
.schematex-bd-block { stroke: ${t.blockStroke}; stroke-width: 1.5; }
.schematex-bd-tf { font-size: 14px; font-weight: 600; fill: ${t.blockText}; }
.schematex-bd-sum { fill: ${t.sumFill}; stroke: ${t.blockStroke}; stroke-width: 1.5; }
.schematex-bd-sum-sign { font-size: 14px; font-weight: 700; fill: ${t.signalStroke}; }
.schematex-bd-signal { stroke: ${t.signalStroke}; stroke-width: 1.5; fill: none; }
.schematex-bd-signal-discrete { stroke: ${t.signalStroke}; stroke-width: 1.5; fill: none; stroke-dasharray: 6 4; }
.schematex-bd-signal-label { font-size: 12px; font-style: italic; fill: ${t.blockName}; }
.schematex-bd-port-label { font-size: 13px; fill: ${t.blockText}; }
.schematex-bd-title { font-size: ${TITLE.size}px; font-weight: ${TITLE.weight}; fill: ${t.blockText}; }
.schematex-bd-branch { fill: ${t.signalStroke}; stroke: none; }
.schematex-bd-bg { fill: ${t.bg}; stroke: none; }
.schematex-bd-rail { fill: ${t.fillMuted}; stroke: ${t.blockName}; stroke-width: 1.2; }
.schematex-bd-rail-label { font-size: 13px; font-weight: 600; fill: ${t.blockText}; }
.schematex-bd-caption { font-size: 11px; fill: ${t.blockName}; }
.schematex-bd-return .schematex-bd-signal, .schematex-bd-return .schematex-bd-signal-discrete, .schematex-bd-return .schematex-bd-block { stroke: ${t.negative}; }
.schematex-bd-return .schematex-bd-branch, .schematex-bd-return .schematex-bd-sum-sign { fill: ${t.negative}; }
`.trim();

  const arrowDef = (id: string, fill: string): string =>
    el(
      "marker",
      {
        id,
        markerWidth: 9,
        markerUnits: "userSpaceOnUse",
        markerHeight: 7,
        refX: 9,
        refY: 3.5,
        orient: "auto",
      },
      [el("polygon", { points: "0 0, 9 3.5, 0 7", fill })]
    );
  const RETURN = "schematex-bd-return";
  const tinted = (svg: string, isReturn: boolean): string =>
    isReturn ? group({ class: RETURN }, [svg]) : svg;

  const nodeSvgs = layout.nodes.map(renderNode);
  function renderNode(n: LaidNode): string {
    switch (n.kind) {
      case "block":
        return group(
          {
            transform: `translate(${n.x}, ${n.y})`,
            class: n.isReturn ? RETURN : undefined,
            "data-block-id": n.id,
            "data-block-role": n.role,
          },
          [
            rect({
              width: n.width,
              height: n.height,
              fill: t.roleFills[n.role] ?? t.roleFills["generic"] ?? t.fill,
              class: "schematex-bd-block",
              rx: 4,
            }),
            multilineText(
              {
                x: n.width / 2,
                y: n.height / 2 + 5,
                "text-anchor": "middle",
                class: "schematex-bd-tf",
              },
              n.label,
              16
            ),
          ]
        );
      case "signal":
        return group({ "data-signal-id": n.id }, [
          rect({
            x: n.x,
            y: n.y,
            width: n.width,
            height: n.height,
            rx: Math.min(16, n.height / 2),
            class: "schematex-bd-rail",
          }),
          multilineText(
            {
              x: n.x + n.width / 2,
              y: n.y + n.height / 2 + 4.5,
              "text-anchor": "middle",
              class: "schematex-bd-rail-label",
            },
            n.label,
            15
          ),
        ]);
      case "sum":
        return group({ "data-sum-id": n.id }, [
          circle({ cx: n.cx, cy: n.cy, r: n.r, class: "schematex-bd-sum" }),
        ]);
      case "port":
        return group({ "data-port-id": n.id }, [
          multilineText(
            {
              x: n.isInput ? n.x - 5 : n.x + 5,
              y: n.y + 4.5,
              "text-anchor": n.isInput ? "end" : "start",
              class: "schematex-bd-port-label",
            },
            n.label,
            15
          ),
        ]);
    }
  }

  const edgeSvgs: string[] = [];
  const annotationSvgs: string[] = [];
  // Return paths go down first so a shared stretch reads as the main signal.
  for (const e of [...layout.edges].sort((a, b) => Number(b.isReturn) - Number(a.isReturn))) {
    edgeSvgs.push(
      tinted(
        pathEl({
          d: e.path,
          class: e.discrete ? "schematex-bd-signal-discrete" : "schematex-bd-signal",
          "marker-end": e.isReturn ? "url(#lt-bd-arrow-return)" : "url(#lt-bd-arrow)",
          "data-from": e.from,
          "data-to": e.to,
        }),
        e.isReturn
      )
    );
  }
  for (const e of layout.edges) {
    if (e.label) {
      annotationSvgs.push(
        multilineText(
          {
            x: e.midX,
            y: e.midY + 4,
            "text-anchor": "middle",
            class: "schematex-bd-signal-label",
          },
          e.label,
          14
        )
      );
    }
    if (e.polarity) {
      annotationSvgs.push(
        tinted(
          text(
            {
              x: e.polarity.x,
              y: e.polarity.y,
              "text-anchor": "middle",
              class: "schematex-bd-sum-sign",
            },
            e.polarity.sign === "-" ? "−" : "+"
          ),
          e.isReturn
        )
      );
    }
  }
  if (layout.unconnected) {
    annotationSvgs.push(
      text({ ...layout.unconnected, class: "schematex-bd-caption" }, "Declared but not connected")
    );
  }
  const branchSvgs = layout.junctions.map((j) =>
    tinted(circle({ cx: j.x, cy: j.y, r: 3.5, class: "schematex-bd-branch" }), j.isReturn)
  );

  const titleSvg = ast.title
    ? text(
        {
          x: 34,
          y: TITLE.y,
          "text-anchor": "start",
          class: "schematex-bd-title",
        },
        ast.title
      )
    : "";

  return svgRoot(
    {
      class: "schematex-bd",
      viewBox: `0 0 ${width} ${height}`,
      width,
      height,
      role: "img",
      "data-diagram-type": "blockdiagram",
    },
    [
      titleEl(ast.title ?? "Block Diagram"),
      desc(
        `Block diagram with ${ast.blocks.length} blocks, ${ast.sums.length} summing junctions, ${ast.connections.length} signals`
      ),
      defs([
        el("style", {}, css),
        arrowDef("lt-bd-arrow", t.signalStroke),
        arrowDef("lt-bd-arrow-return", t.negative),
      ]),
      // A light page is the host's own; pale ink needs its dark page with it.
      config?.theme === "dark" ? rect({ width, height, class: "schematex-bd-bg" }) : "",
      titleSvg,
      group({ transform: `translate(0, ${titleOffset})` }, [
        group({ class: "schematex-bd-signals" }, edgeSvgs),
        group({ class: "schematex-bd-nodes" }, nodeSvgs),
        group({ class: "schematex-bd-annotations" }, annotationSvgs),
        group({ class: "schematex-bd-branches" }, branchSvgs),
      ]),
    ]
  );
}
