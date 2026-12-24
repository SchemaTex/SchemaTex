import type { LogicLayoutNode, LogicLayoutWire } from "./layout";
import {
  compactRoute,
  orthogonalRouteDetailed,
  routeBudget,
  type RouteDegradation,
  type RoutedNet,
} from "../../core/layout/orthogonal-router";

/** Route a signal's destinations together and reuse its existing fan-out trunk. */
export function routeLogicWires(
  nodes: LogicLayoutNode[],
  wires: LogicLayoutWire[],
): RouteDegradation | undefined {
  const budget = routeBudget();
  let degradation: RouteDegradation | undefined;
  const gateBoxes = nodes.flatMap(n => n.geometry ? [{
    left: n.x - 6, right: n.x + n.geometry.width + 6,
    top: n.y - 6, bottom: n.y + n.geometry.height + 24,
  }] : []);
  const routed: RoutedNet[] = [];
  const entries = wires.map((wire) => {
    const target = nodes.find((n) => n.id === wire.toNode);
    if (!target) throw new Error(`Missing logic wire target "${wire.toNode}"`);
    const bottom =
      target.geometry && wire.toY >= target.y + target.geometry.height;
    return {
      wire,
      x: bottom ? wire.toX : target.x - 18,
      y: bottom ? wire.toY + 32 : wire.toY,
    };
  });
  const ordered = [...entries].sort(
    ({ wire: a }, { wire: b }) =>
      a.fromX - b.fromX || a.fromY - b.fromY || a.toX - b.toX || a.toY - b.toY,
  );
  for (const end of ordered) {
    const { wire } = end;
    const boxes = [
      ...gateBoxes,
      ...entries
        .filter((e) => e.wire.fromNode !== wire.fromNode)
        .map((e) => ({
          left: e.x - 4,
          right: e.x + 4,
          top: e.y - 4,
          bottom: e.y + 4,
        })),
    ];
    let route;
    try {
      route = orthogonalRouteDetailed(
        { x: wire.fromX + 18, y: wire.fromY },
        end,
        boxes,
        routed,
        wire.fromNode, Infinity, budget,
      );
    } catch (error) {
      throw new Error(
        `Logic ${wire.fromNode} -> ${wire.toNode}: ${(error as Error).message}`,
      );
    }
    degradation ??= route.degradation;
    const points = compactRoute([
      { x: wire.fromX, y: wire.fromY },
      ...route.points,
      { x: wire.toX, y: wire.toY },
    ]);
    wire.path = points
      .map((p, i) => `${i ? "L" : "M"} ${p.x},${p.y}`)
      .join(" ");
    routed.push({ net: wire.fromNode, points });
  }
  return degradation;
}
