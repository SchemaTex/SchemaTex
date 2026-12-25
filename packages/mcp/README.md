# @schematex/mcp

MCP (Model Context Protocol) server for [Schematex](https://schematex.js.org) — gives AI agents eight tools to discover, generate, validate, render, inspect, and safely edit diagrams.

## Two ways to use it

### 1. Hosted (recommended) — zero install

Claude Desktop, ChatGPT, Cursor, Windsurf, and any MCP client that speaks Streamable HTTP can connect to the hosted endpoint:

```
https://schematex.js.org/mcp
```

No setup, no local process, auto-updates with the schematex package.

### 2. Local stdio — for offline / custom hosts

```bash
npx @schematex/mcp
```

Example Claude Desktop config (`~/Library/Application Support/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "schematex": {
      "command": "npx",
      "args": ["-y", "@schematex/mcp"]
    }
  }
}
```

## Tools

| Tool | What it does |
|---|---|
| `listDiagrams` | Search diagram types by `query` / `cluster` (ranked, max 8 matches) or browse the compact index (`detail: "compact"` by default; pass `detail: "full"` for use-when notes) |
| `getSyntax` | Canonical generation syntax by default; pass `examples: 1` to include a worked example in the same call, or `detail: "reference"` for the fuller manual |
| `getExamples` | Curated real-world DSL examples (defaults to 2, ranked by optional `query`, compact output without gallery metadata) |
| `validateDsl` | Parse-only check; returns structured errors with line numbers and deduplicated repair hints |
| `renderDsl` | Render DSL → SVG; failed renders return errors plus a visible diagnostic SVG |
| `getDiagramCapabilities` | Return safe text / position editing modes for one diagram type |
| `inspectDiagram` | Return a revision and stable editable targets without exposing source offsets |
| `applyDiagramEdits` | Atomically apply revision-guarded label or position edits |

## Recommended agent prompt

> You write and edit Schematex DSL. If the diagram type is unknown, find it with `listDiagrams({ query })`; otherwise start with `getSyntax({ type, examples: 1 })`. Call `getExamples({ type, query })` only when you need more scenario-specific examples. Before returning DSL, call `validateDsl` and repair every blocking error. For edits, call `inspectDiagram`, use only returned targets and operations, then pass its exact revision to `applyDiagramEdits`.

## License

AGPL-3.0-only. See the root [Schematex repo](https://github.com/SchemaTex/SchemaTex) for commercial licensing.
