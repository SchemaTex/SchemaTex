import { routedPlugin } from "../../core/layout/routed-plugin";
import { layoutCircuitNetlist } from "./autolayout";
import { firstContentLine } from "../../core/dsl-preprocess";
import type { DiagramPlugin } from "../../core/types";
import { parseCircuit } from "./parser";
import { lintCircuitAst } from "./lint";
import { renderCircuit } from "./renderer";

export const circuit: DiagramPlugin = {
  type: "circuit",
  capabilities: { scene: true, editablePosition: true },
  detect(text: string): boolean {
    const first = firstContentLine(text)?.toLowerCase() ?? "";
    return first.startsWith("circuit");
  },
  parse: parseCircuit,
  ...routedPlugin(
    "CIRCUIT_ROUTING_DEGRADED", parseCircuit, lintCircuitAst,
    ast => ast.mode === "netlist" ? layoutCircuitNetlist(ast) : undefined, renderCircuit,
  ),
};

export { parseCircuit } from "./parser";
export { lintCircuit } from "./lint";
export { parseNetlist } from "./netlist";
export { renderCircuit } from "./renderer";
export { layoutCircuit } from "./layout";
export { layoutCircuitNetlist } from "./autolayout";
export {
  CIRCUIT_GENERATION_CAPABILITIES,
  getCircuitGenerationCapabilities,
  type CircuitGenerationCapabilities,
} from "./capabilities";
