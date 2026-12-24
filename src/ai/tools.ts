/**
 * AI-facing tool functions — discovery, generation, validation, rendering, and safe editing.
 *
 * Pure TypeScript, zero framework deps. Both the Vercel AI SDK adapter
 * (ai-sdk.ts) and the MCP server wrap these functions.
 */
import {
  parseResult,
  renderResult,
  type SchematexConfig,
} from "../core/api";
import { setLabel, setPosition } from "../core/editing";
import {
  getInteractiveCapabilities as getCoreInteractiveCapabilities,
  type InteractiveCapabilities,
} from "../core/interactive-capabilities";
import { sourceRevision } from "../core/revision";
import type { SceneItem } from "../core/types";
import type { SchematexDiagnostic } from "../core/diagnostics";
import {
  DIAGRAM_REGISTRY,
  getDiagramMeta,
  resolveDiagramType,
  type DiagramCluster,
  type DiagramMeta,
} from "./registry";
import type { SchematexValidationError } from "./errors";
import {
  getExamplesForType,
  type CompactExample,
  type Example,
  type GetExamplesOptions,
} from "./examples";
import { getGenerationProfile } from "./profiles";
import { matchesTerm, searchTerms } from "./search";
import {
  getSyntaxForType,
  type SyntaxDetail,
  type SyntaxDoc,
} from "./syntax";

// ─── listDiagrams ───────────────────────────────────────────────

export interface DiagramListItem {
  type: string;
  name: string;
  tagline: string;
  useWhen: string;
  cluster: DiagramMeta["cluster"];
  /** Primary published standard — a short, single-line citation. */
  standard: string;
  /** Secondary standards and lineage; render on hover/detail, not inline. */
  standardAlso?: readonly string[];
  /** Other names the same diagram goes by — helps map a user request to a type. */
  aliases?: readonly string[];
  /** Use-case / industry / standard search terms (not names). */
  keywords?: readonly string[];
  interactive: Pick<InteractiveCapabilities, "text" | "position" | "reason">;
}

/** The fields a model needs to choose a type, and nothing else. */
export type CompactDiagramListItem = Pick<
  DiagramListItem,
  "type" | "name" | "tagline" | "cluster" | "standard"
>;

export interface ListDiagramsOptions {
  /** Domain or diagram name, e.g. `"plc"`. Returns the closest matches (at most 8), best first. */
  query?: string;
  cluster?: DiagramCluster;
  /** `full` (default) adds selection guidance, aliases, and editing capabilities. */
  detail?: "compact" | "full";
}

export function listDiagrams(
  options?: ListDiagramsOptions & { detail?: "full" }
): DiagramListItem[];
export function listDiagrams(
  options: ListDiagramsOptions & { detail: "compact" }
): CompactDiagramListItem[];
export function listDiagrams(
  options?: ListDiagramsOptions
): DiagramListItem[] | CompactDiagramListItem[];
export function listDiagrams(
  { query, cluster, detail = "full" }: ListDiagramsOptions = {}
): DiagramListItem[] | CompactDiagramListItem[] {
  const matches = searchRegistry(query, cluster);
  if (detail === "compact") {
    return matches.map(({ type, name, tagline, cluster, standard }) => ({
      type,
      name,
      // Taglines read "headline — elaboration"; the headline is enough to choose by.
      tagline: tagline.split(" — ")[0]!,
      cluster,
      standard,
    }));
  }
  return matches.map((d) => ({
    type: d.type,
    name: d.name,
    tagline: d.tagline,
    useWhen: d.useWhen,
    cluster: d.cluster,
    standard: d.standard,
    ...(d.standardAlso ? { standardAlso: d.standardAlso } : {}),
    ...(d.aliases ? { aliases: d.aliases } : {}),
    ...(d.keywords ? { keywords: d.keywords } : {}),
    interactive: getCoreInteractiveCapabilities(d.type),
  }));
}

const MAX_MATCHES = 8;

function searchRegistry(query?: string, cluster?: DiagramCluster): readonly DiagramMeta[] {
  if (cluster && !DIAGRAM_REGISTRY.some((d) => d.cluster === cluster)) {
    const known = [...new Set(DIAGRAM_REGISTRY.map((d) => d.cluster))];
    throw new Error(`Unknown cluster '${cluster}'. Use one of: ${known.join(", ")}.`);
  }
  const pool = cluster ? DIAGRAM_REGISTRY.filter((d) => d.cluster === cluster) : DIAGRAM_REGISTRY;
  const terms = searchTerms(query ?? "");
  if (terms.length === 0) return pool;
  return pool
    .map((meta) => ({ meta, score: relevance(meta, terms) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_MATCHES)
    .map(({ meta }) => meta);
}

/** Each term counts once, at the most telling field it appears in. */
function relevance(meta: DiagramMeta, terms: readonly string[]): number {
  const fields: [weight: number, text: string][] = [
    [8, [meta.type, meta.name, ...(meta.aliases ?? [])].join(" ")],
    [4, [meta.tagline, ...(meta.keywords ?? [])].join(" ")],
    [2, meta.useWhen],
    [1, `${meta.standard} ${meta.cluster}`],
  ];
  return terms.reduce(
    (total, term) => total + (fields.find(([, text]) => matchesTerm(text, term))?.[0] ?? 0),
    0
  );
}

// ─── getSyntax ──────────────────────────────────────────────────

export interface GetSyntaxResult {
  type: string;
  name: string;
  standard: string;
  syntax: SyntaxDoc;
  /** Present when `examples` was requested. */
  examples?: CompactExample[];
}

export interface GetSyntaxOptions {
  /** `canonical` is the compact first-shot generation surface. */
  detail?: SyntaxDetail;
  /** Worked examples to include, 0–3, featured first. Default 0. */
  examples?: number;
}

export function getSyntax(
  type: string,
  opts: GetSyntaxOptions = {}
): GetSyntaxResult {
  const meta = getDiagramMeta(type);
  if (!meta) {
    throw new Error(
      `Unknown diagram type '${type}'. Call listDiagrams() for valid types.`
    );
  }
  const syntax = getSyntaxForType(meta.syntaxKey, meta.type, opts.detail);
  if (!syntax) {
    throw new Error(`No syntax doc available for '${type}' (key: ${meta.syntaxKey}).`);
  }
  const limit = Math.min(opts.examples ?? 0, 3);
  return {
    type: meta.type,
    name: meta.name,
    standard: meta.standard,
    syntax,
    ...(limit > 0
      ? {
          examples: getExamples(meta.type, {
            limit, preferFeatured: true, detail: "compact",
          }).examples,
        }
      : {}),
  };
}

// ─── getExamples ────────────────────────────────────────────────

export interface GetExamplesResult<E = Example> {
  type: string;
  count: number;
  examples: E[];
}

export function getExamples(
  type: string,
  opts?: GetExamplesOptions & { detail?: "full" }
): GetExamplesResult;
export function getExamples(
  type: string,
  opts: GetExamplesOptions & { detail: "compact" }
): GetExamplesResult<CompactExample>;
export function getExamples(
  type: string,
  opts: GetExamplesOptions = {}
): GetExamplesResult | GetExamplesResult<CompactExample> {
  const meta = getDiagramMeta(type);
  if (!meta) {
    throw new Error(
      `Unknown diagram type '${type}'. Call listDiagrams() for valid types.`
    );
  }
  const examples = getExamplesForType(meta.type, opts);
  if (opts.detail === "compact") {
    return {
      type: meta.type,
      count: examples.length,
      examples: examples.map(({ slug, title, description, dsl }) => ({
        slug, title, description, dsl,
      })),
    };
  }
  return { type: meta.type, count: examples.length, examples };
}

// ─── validateDsl ────────────────────────────────────────────────

export type ValidateDslResult =
  | {
      ok: true;
      type: string | null;
      /**
       * `valid` = parsed cleanly; `partial` = parsed and renderable but the
       * engine recovered from incomplete input or found non-blocking warnings.
       * A `partial` result still renders — diagnostics with severity `error`
       * return the `invalid` branch instead.
       */
      status: "valid" | "partial";
      /** Non-fatal lint findings (empty when `status` is `valid`). */
      warnings: SchematexValidationError[];
    }
  | { ok: false; type: string | null; status: "invalid"; errors: SchematexValidationError[] };

export function validateDsl(type: string | undefined, dsl: string): ValidateDslResult {
  const resolvedType = type ? resolveDiagramType(type) : undefined;
  const config: SchematexConfig | undefined = type
    ? { type: (resolvedType ?? type) as SchematexConfig["type"] }
    : undefined;
  const result = parseResult(dsl, config);
  if (result.ok) {
    return {
      ok: true,
      type: result.type,
      status: result.status,
      warnings: toValidationErrors(result.diagnostics, result.type),
    };
  }
  return {
    ok: false,
    type: result.type ?? resolvedType ?? resolveTypeFromText(dsl),
    status: "invalid",
    errors: toValidationErrors(result.diagnostics, result.type ?? resolvedType),
  };
}

// ─── renderDsl ──────────────────────────────────────────────────

export type RenderDslResult =
  | {
      ok: true;
      status: "valid" | "partial";
      type: string | null;
      svg: string;
    }
  | {
      ok: false;
      status: "invalid";
      type: string | null;
      svg: string;
      errors: SchematexValidationError[];
    };

export function renderDsl(
  type: string | undefined,
  dsl: string,
  options: Omit<SchematexConfig, "type"> = {}
): RenderDslResult {
  const resolvedType = type ? resolveDiagramType(type) : undefined;
  const config: SchematexConfig = {
    ...options,
    ...(type ? { type: (resolvedType ?? type) as SchematexConfig["type"] } : {}),
  };
  const result = renderResult(dsl, config);
  if (result.ok) {
    return {
      ok: true,
      status: result.status,
      type: result.type,
      svg: result.svg,
    };
  }
  return {
    ok: false,
    status: result.status,
    type: result.type ?? resolvedType ?? resolveTypeFromText(dsl),
    svg: result.svg,
    errors: toValidationErrors(result.diagnostics, result.type ?? resolvedType),
  };
}

// ─── interactive inspection and atomic edits ───────────────────

export function getDiagramCapabilities(type: string): InteractiveCapabilities {
  const meta = getDiagramMeta(type);
  if (!meta) throw new Error(`Unknown diagram type '${type}'. Call listDiagrams() for valid types.`);
  return getCoreInteractiveCapabilities(meta.type);
}

export interface EditableDiagramItem {
  key: string;
  semanticId?: string;
  kind: SceneItem["kind"];
  label?: string;
  bbox?: SceneItem["bbox"];
  editable: SceneItem["editable"];
}

export type InspectDiagramResult =
  | {
      ok: true;
      type: string;
      revision: number;
      capabilities: InteractiveCapabilities;
      items: EditableDiagramItem[];
      warnings: SchematexValidationError[];
    }
  | {
      ok: false;
      type: string | null;
      revision: number;
      errors: SchematexValidationError[];
    };

function configFor(type: string | undefined): SchematexConfig {
  const resolved = type ? resolveDiagramType(type) : undefined;
  return {
    scene: true,
    ...(type ? { type: (resolved ?? type) as SchematexConfig["type"] } : {}),
  };
}

export function inspectDiagram(type: string | undefined, dsl: string): InspectDiagramResult {
  const result = renderResult(dsl, configFor(type));
  const revision = sourceRevision(dsl);
  if (!result.ok) {
    return {
      ok: false,
      type: result.type,
      revision,
      errors: toValidationErrors(result.diagnostics, result.type),
    };
  }
  return {
    ok: true,
    type: result.type,
    revision,
    capabilities: getCoreInteractiveCapabilities(result.type),
    items: (result.scene ?? [])
      .filter((item) => item.editable.label || item.editable.position !== "none")
      .map((item) => ({
        key: item.key,
        ...(item.semanticId ? { semanticId: item.semanticId } : {}),
        kind: item.kind,
        ...(item.label !== undefined ? { label: item.label } : {}),
        ...(item.bbox ? { bbox: item.bbox } : {}),
        editable: item.editable,
      })),
    warnings: toValidationErrors(result.diagnostics, result.type),
  };
}

export type DiagramEdit =
  | { target: string; op: "setLabel"; value: string }
  | { target: string; op: "setPosition"; x: number; y: number };

export type ApplyDiagramEditsResult =
  | {
      ok: true;
      type: string;
      dsl: string;
      revision: number;
      warnings: SchematexValidationError[];
    }
  | {
      ok: false;
      type: string | null;
      dsl: string;
      revision: number;
      code: "STALE_REVISION" | "TARGET_NOT_FOUND" | "EDIT_REJECTED" | "INVALID_RESULT";
      errors: SchematexValidationError[];
    };

function editError(message: string, hint?: string): SchematexValidationError {
  return { message, ...(hint !== undefined ? { hint } : {}) };
}

export function applyDiagramEdits(
  type: string | undefined,
  dsl: string,
  revision: number,
  edits: DiagramEdit[],
): ApplyDiagramEditsResult {
  const actualRevision = sourceRevision(dsl);
  if (actualRevision !== revision) {
    return {
      ok: false,
      type: type ? resolveDiagramType(type) ?? type : null,
      dsl,
      revision: actualRevision,
      code: "STALE_REVISION",
      errors: [editError("The diagram changed after inspection.", "Call inspectDiagram again and apply edits to the new revision.")],
    };
  }

  let next = dsl;
  for (const edit of edits) {
    const rendered = renderResult(next, configFor(type));
    if (!rendered.ok) {
      return {
        ok: false,
        type: rendered.type,
        dsl,
        revision,
        code: "INVALID_RESULT",
        errors: toValidationErrors(rendered.diagnostics, rendered.type),
      };
    }
    const item = (rendered.scene ?? []).find((entry) => entry.key === edit.target);
    if (!item) {
      return {
        ok: false,
        type: rendered.type,
        dsl,
        revision,
        code: "TARGET_NOT_FOUND",
        errors: [editError(`Editable target '${edit.target}' was not found.`, "Call inspectDiagram again and use an exact returned target key.")],
      };
    }
    const edited = edit.op === "setLabel"
      ? setLabel(next, item, edit.value)
      : setPosition(next, item, { x: edit.x, y: edit.y });
    if (edited.diagnostics.length > 0 || edited.source === next) {
      return {
        ok: false,
        type: rendered.type,
        dsl,
        revision,
        code: "EDIT_REJECTED",
        errors: edited.diagnostics.length > 0
          ? toValidationErrors(edited.diagnostics, rendered.type)
          : [editError(`Edit for '${edit.target}' did not change the source.`)],
      };
    }
    next = edited.source;
  }

  const final = renderResult(next, configFor(type));
  if (!final.ok) {
    return {
      ok: false,
      type: final.type,
      dsl,
      revision,
      code: "INVALID_RESULT",
      errors: toValidationErrors(final.diagnostics, final.type),
    };
  }
  return {
    ok: true,
    type: final.type,
    dsl: next,
    revision: sourceRevision(next),
    warnings: toValidationErrors(final.diagnostics, final.type),
  };
}

// ─── helpers ────────────────────────────────────────────────────

function resolveTypeFromText(text: string): string | null {
  const first = text.trim().split(/\s+|\n/)[0]?.toLowerCase() ?? "";
  return resolveDiagramType(first) ?? null;
}

const RETRY_HINT =
  "Fix the reported DSL error, then call validateDsl again before rendering or returning DSL.";

/**
 * Every hint is stated once: a repeated one is dropped from later entries. The
 * retry reminder goes on the first blocking error the parser gave no hint for;
 * warnings do not block, so they never carry it.
 */
function toValidationErrors(
  diagnostics: readonly SchematexDiagnostic[],
  type?: string | null
): SchematexValidationError[] {
  const resolved = type ? resolveDiagramType(type) : undefined;
  const repairs = resolved ? getGenerationProfile(resolved).repair : [];
  const reminded = diagnostics.find((d) => d.severity === "error" && d.hint === undefined);
  const seen = new Set<string>();
  return diagnostics.map((diagnostic) => {
    const specific = diagnostic.hint ?? matchRepair(repairs, diagnostic);
    const isNew = specific !== undefined && !seen.has(specific);
    if (isNew) seen.add(specific);
    const hint = [isNew ? specific : undefined, diagnostic === reminded ? RETRY_HINT : undefined]
      .filter(Boolean)
      .join(" ");
    return toValidationError(diagnostic, hint || undefined);
  });
}

function toValidationError(
  { code, line, column, source, token, message }: SchematexDiagnostic,
  hint?: string
): SchematexValidationError {
  return {
    ...(code !== undefined ? { code } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(token !== undefined ? { token } : {}),
    message,
    ...(hint !== undefined ? { hint } : {}),
  };
}

/**
 * Repair entries are authored as `'<diagnostic code or message>' -> <fix>`.
 * Only a genuine match is returned; any other entry targets a different error
 * and would mislead. The quoted part is dropped because the caller already
 * shows the code and message.
 */
function matchRepair(
  repairs: readonly string[],
  { code, message }: SchematexDiagnostic
): string | undefined {
  for (const repair of repairs) {
    const entry = repair.match(/^(['"])(.+?)\1.*?->\s*([\s\S]+)$/);
    if (!entry) continue;
    const quoted = entry[2]!;
    if (quoted === code) return entry[3];
    // Stable prefix before any ": X" / ": …" placeholder.
    const fragment = quoted.split(":")[0]!.trim();
    if (fragment.length >= 6 && message.includes(fragment)) return entry[3];
  }
  return undefined;
}
