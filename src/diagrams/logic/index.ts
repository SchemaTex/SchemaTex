import { routedPlugin } from "../../core/layout/routed-plugin";
import { layoutLogic } from "./layout";
import { firstContentLine } from "../../core/dsl-preprocess";
import type { DiagramPlugin } from "../../core/types";
import { parseLogic } from "./parser";
import { renderLogic } from "./renderer";
import { lintLogicAst } from "./lint";

export const logic: DiagramPlugin = {
  type: "logic",
  detect(text: string): boolean {
    const first = firstContentLine(text)?.toLowerCase() ?? "";
    return first.startsWith("logic");
  },
  parse: parseLogic,
  ...routedPlugin(
    "LOGIC_ROUTING_DEGRADED", parseLogic, lintLogicAst,
    layoutLogic, renderLogic,
  ),
};

export { parseLogic } from "./parser";
export { renderLogic } from "./renderer";
export { layoutLogic } from "./layout";
export { lintLogic, lintLogicAst } from "./lint";
