export interface SchematexToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Model-visible tool contracts shared by AI SDK, stdio MCP, and hosted MCP. */
export const SCHEMATEX_TOOL_DEFINITIONS = {
  listDiagrams: {
    name: "listDiagrams",
    title: "List Schematex diagrams",
    description: "Find the diagram type for a request. Pass `query` when you know the domain (\"electrical\", \"family\", \"plc\") to get only the closest matches. Omit it to browse all types, or if a query returns [].",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        cluster: { type: "string", description: "A `cluster` value from a result." },
        detail: { type: "string", enum: ["compact", "full"], description: "full adds when-to-use notes." },
      },
      additionalProperties: false,
    },
  },
  getSyntax: {
    name: "getSyntax",
    title: "Get diagram syntax",
    description: "Get the syntax card for a diagram type. Call before writing DSL; `examples: 1` adds a worked example.",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string" },
        detail: { type: "string", enum: ["canonical", "reference"], description: "reference is the long manual, for forms the card lacks." },
        examples: { type: "integer", minimum: 0, maximum: 3 },
      },
      required: ["type"],
      additionalProperties: false,
    },
  },
  getExamples: {
    name: "getExamples",
    title: "Get curated examples",
    description: "Get more worked DSL examples. `query` puts the closest scenario first, e.g. \"solar backup\".",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string" },
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 10, default: 2 },
        preferFeatured: { type: "boolean" },
        maxComplexity: { type: "integer", minimum: 1, maximum: 5 },
      },
      required: ["type"],
      additionalProperties: false,
    },
  },
  validateDsl: {
    name: "validateDsl",
    title: "Validate Schematex DSL",
    description: "Check DSL before returning it. Reports line and repair hint; fix and repeat until ok.",
    inputSchema: {
      type: "object",
      properties: { type: { type: "string" }, dsl: { type: "string" } },
      required: ["dsl"],
      additionalProperties: false,
    },
  },
  renderDsl: {
    name: "renderDsl",
    title: "Render DSL to SVG",
    description: "Render DSL to SVG when the client needs the image. Apps that render Schematex themselves need only validated DSL.",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string" },
        dsl: { type: "string" },
        theme: { type: "string", description: "default, monochrome, or dark." },
        padding: { type: "number" },
      },
      required: ["dsl"],
      additionalProperties: false,
    },
  },
  getDiagramCapabilities: {
    name: "getDiagramCapabilities",
    title: "Get diagram editing capabilities",
    description: "Get which label and position edits a diagram type supports.",
    inputSchema: {
      type: "object",
      properties: { type: { type: "string" } },
      required: ["type"],
      additionalProperties: false,
    },
  },
  inspectDiagram: {
    name: "inspectDiagram",
    title: "Inspect editable diagram items",
    description: "List the editable items in existing DSL (target keys, labels, bounds, allowed edits) and its revision.",
    inputSchema: {
      type: "object",
      properties: { type: { type: "string" }, dsl: { type: "string" } },
      required: ["dsl"],
      additionalProperties: false,
    },
  },
  applyDiagramEdits: {
    name: "applyDiagramEdits",
    title: "Apply atomic diagram edits",
    description: "Apply label or position edits to an inspected revision, all or nothing. Returns the new DSL.",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string" },
        dsl: { type: "string" },
        revision: { type: "integer", minimum: 0, description: "From inspectDiagram." },
        edits: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: {
            type: "object",
            properties: {
              target: { type: "string", description: "Key from inspectDiagram." },
              op: { type: "string", enum: ["setLabel", "setPosition"] },
              value: { type: "string", description: "setLabel only." },
              x: { type: "number", description: "setPosition only: bbox left." },
              y: { type: "number", description: "setPosition only: bbox top." },
            },
            required: ["target", "op"],
            additionalProperties: false,
          },
        },
      },
      required: ["dsl", "revision", "edits"],
      additionalProperties: false,
    },
  },
} as const satisfies Record<string, SchematexToolDefinition>;

export type SchematexToolName = keyof typeof SCHEMATEX_TOOL_DEFINITIONS;
