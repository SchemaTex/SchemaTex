/**
 * Transport-agnostic Schematex MCP server factory.
 *
 * Produces a fully-wired `McpServer` instance from the same model-visible
 * manifest used by the AI SDK and hosted HTTP transport.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  listDiagrams,
  getSyntax,
  getExamples,
  validateDsl,
  renderDsl,
  getDiagramCapabilities,
  inspectDiagram,
  applyDiagramEdits,
  SCHEMATEX_TOOL_DEFINITIONS as definitions,
  type DiagramCluster,
  type DiagramEdit,
} from "schematex/ai";
import { buildRenderDslContent } from "./render-content.js";

const NAME = "schematex";
const VERSION = "1.0.0";

/** Compact JSON: indentation would add about a fifth to every response. */
function jsonContent(value: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

export function createSchematexMcpServer(): McpServer {
  const server = new McpServer({
    name: NAME,
    version: VERSION,
  });

  server.registerTool(
    "listDiagrams",
    {
      title: definitions.listDiagrams.title,
      description: definitions.listDiagrams.description,
      inputSchema: {
        query: z.string().optional(),
        cluster: z.string().optional().describe("A `cluster` value from a result."),
        detail: z
          .enum(["compact", "full"])
          .default("compact")
          .describe("full adds when-to-use notes."),
      },
    },
    async ({ query, cluster, detail }) =>
      jsonContent(listDiagrams({ query, cluster: cluster as DiagramCluster | undefined, detail }))
  );

  server.registerTool(
    "getSyntax",
    {
      title: definitions.getSyntax.title,
      description: definitions.getSyntax.description,
      inputSchema: {
        type: z.string(),
        detail: z
          .enum(["canonical", "reference"])
          .optional()
          .describe("reference is the long manual, for forms the card lacks."),
        examples: z.number().int().min(0).max(3).optional(),
      },
    },
    async ({ type, detail, examples }) => jsonContent(getSyntax(type, { detail, examples }))
  );

  server.registerTool(
    "getExamples",
    {
      title: definitions.getExamples.title,
      description: definitions.getExamples.description,
      inputSchema: {
        type: z.string(),
        query: z.string().optional(),
        limit: z.number().int().min(1).max(10).default(2),
        preferFeatured: z.boolean().optional(),
        maxComplexity: z.number().int().min(1).max(5).optional(),
      },
    },
    async ({ type, query, limit, preferFeatured, maxComplexity }) =>
      jsonContent(
        getExamples(type, { query, limit, preferFeatured, maxComplexity, detail: "compact" })
      )
  );

  server.registerTool(
    "validateDsl",
    {
      title: definitions.validateDsl.title,
      description: definitions.validateDsl.description,
      inputSchema: {
        type: z.string().optional(),
        dsl: z.string(),
      },
    },
    async ({ type, dsl }) => jsonContent(validateDsl(type, dsl))
  );

  server.registerTool(
    "renderDsl",
    {
      title: definitions.renderDsl.title,
      description: definitions.renderDsl.description,
      inputSchema: {
        type: z.string().optional(),
        dsl: z.string(),
        theme: z.string().optional().describe("default, monochrome, or dark."),
        padding: z.number().optional(),
      },
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- SDK's CallToolResult content is a strict discriminated union; our helper returns the same shape but typed loosely so it can be shared with the HTTP route. Trust at the boundary.
    async ({ type, dsl, theme, padding }) =>
      buildRenderDslContent(renderDsl(type, dsl, { theme, padding })) as any
  );

  server.registerTool(
    "getDiagramCapabilities",
    {
      title: definitions.getDiagramCapabilities.title,
      description: definitions.getDiagramCapabilities.description,
      inputSchema: { type: z.string() },
    },
    async ({ type }) => jsonContent(getDiagramCapabilities(type))
  );

  server.registerTool(
    "inspectDiagram",
    {
      title: definitions.inspectDiagram.title,
      description: definitions.inspectDiagram.description,
      inputSchema: {
        type: z.string().optional(),
        dsl: z.string(),
      },
    },
    async ({ type, dsl }) => jsonContent(inspectDiagram(type, dsl))
  );

  server.registerTool(
    "applyDiagramEdits",
    {
      title: definitions.applyDiagramEdits.title,
      description: definitions.applyDiagramEdits.description,
      inputSchema: {
        type: z.string().optional(),
        dsl: z.string(),
        revision: z.number().int().nonnegative().describe("From inspectDiagram."),
        edits: z.array(z.discriminatedUnion("op", [
          z.object({ target: z.string(), op: z.literal("setLabel"), value: z.string() }),
          z.object({ target: z.string(), op: z.literal("setPosition"), x: z.number(), y: z.number() }),
        ])).min(1).max(50),
      },
    },
    async ({ type, dsl, revision, edits }) =>
      jsonContent(applyDiagramEdits(type, dsl, revision, edits as DiagramEdit[]))
  );

  return server;
}
