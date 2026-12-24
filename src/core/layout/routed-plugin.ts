import type { SchematexDiagnostic } from "../diagnostics";
import type { RenderConfig } from "../types";
import type { RouteDegradation } from "./orthogonal-router";

/**
 * The plugin API collects diagnostics before it asks for SVG. Hand the exact
 * inspected layout to the immediately following render, once only: renderers
 * may mutate it when applying interactive pins. A standalone lint/parse must
 * not retain the caller's drawing across turns.
 */
export function routedPlugin<Ast, Layout extends { degradation?: RouteDegradation }>(
  code: string,
  parse: (text: string) => Ast,
  lint: (ast: Ast) => SchematexDiagnostic[],
  layout: (ast: Ast) => Layout | undefined,
  render: (ast: Ast, config?: RenderConfig, drawing?: Layout) => string,
) {
  let pending: { text: string; ast: Ast; drawing?: Layout } | undefined;
  return {
    lint(text: string) {
      pending = undefined;
      const ast = parse(text);
      const diagnostics = lint(ast);
      const drawing = layout(ast);
      const prepared = { text, ast, drawing };
      pending = prepared;
      queueMicrotask(() => { if (pending === prepared) pending = undefined; });
      if (drawing?.degradation) {
        const reason = drawing.degradation === "budget"
          ? "The routing search reached its budget"
          : "No obstacle-free routing was found";
        diagnostics.push({
          code, severity: "warning", fatal: false,
          message: `${reason}. Best-effort wires may overlap or cross components.`,
          hint: "Check wire paths and junctions before relying on this drawing.",
        });
      }
      return diagnostics;
    },
    render(text: string, config?: RenderConfig) {
      const prepared = pending;
      pending = undefined;
      return prepared?.text === text
        ? render(prepared.ast, config, prepared.drawing)
        : render(parse(text), config);
    },
  };
}
