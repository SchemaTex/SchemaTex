import { firstContentLine } from "../../core/dsl-preprocess";
import type { DiagramPlugin, RenderConfig } from "../../core/types";
import { parseTechRadar } from "./parser";
import { renderTechRadar } from "./renderer";

export const techradar: DiagramPlugin = {
  type: "techradar",
  capabilities: { scene: true },
  detect(text) {
    return /^\s*techradar\b/i.test(firstContentLine(text) ?? "");
  },
  parse: parseTechRadar,
  render(text, config?: RenderConfig) {
    return renderTechRadar(text, config);
  },
};

export { parseTechRadar } from "./parser";
export { TechRadarParseError } from "./errors";
export { layoutTechRadar } from "./layout";
export { renderTechRadar, renderTechRadarLayout } from "./renderer";
export type * from "./types";
