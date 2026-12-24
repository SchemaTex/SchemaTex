import type { DiagramPlugin } from "../../core/types";
import { firstContentLine } from "../../core/dsl-preprocess";
import { parseSLDDSL } from "./parser";
import { renderSLD } from "./renderer";
import { lintSLDAst } from "./lint";
import { layoutSLD } from "./layout";
import { routedPlugin } from "../../core/layout/routed-plugin";

export const sld: DiagramPlugin = {
  type: "sld",
  detect(text: string): boolean {
    const first = firstContentLine(text)?.toLowerCase() ?? "";
    return first.startsWith("sld");
  },
  parse: parseSLDDSL,
  ...routedPlugin("SLD_ROUTING_DEGRADED", parseSLDDSL, lintSLDAst, layoutSLD, renderSLD),
};

export { lintSLD, lintSLDAst } from "./lint";
export { parseSLDDSL } from "./parser";
export { renderSLD } from "./renderer";
export { layoutSLD } from "./layout";
