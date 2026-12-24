/**
 * Example library — runtime lookup over the bundled MDX examples.
 */
import { EXAMPLES, type GeneratedExample } from "./_generated";
import { matchesTerm, searchTerms } from "./search";

const EXAMPLES_BY_SLUG = new Map(EXAMPLES.map((example) => [example.slug, example]));

export type Example = GeneratedExample;

/** What a model learns from: the DSL and what it depicts, without gallery metadata. */
export type CompactExample = Pick<Example, "slug" | "title" | "description" | "dsl">;

export interface GetExamplesOptions {
  /** Maximum number of examples to return. Default 2. */
  limit?: number;
  /** Prefer examples marked `featured: true` when set. */
  preferFeatured?: boolean;
  /** Maximum complexity (1–5). */
  maxComplexity?: number;
  /** Rank examples that match these intent/scenario tags ahead of generic featured examples. */
  intentTags?: readonly string[];
  /** Free-text scenario, e.g. `"solar backup"`; the closest examples come first. */
  query?: string;
  /** `full` (default) keeps gallery metadata and notes. */
  detail?: "compact" | "full";
}

/**
 * Normalise a diagram-registry type to the diagram key used in example
 * frontmatter. Most are identical; a few legacy keys differ.
 */
function normaliseDiagramKey(type: string): string[] {
  // The frontmatter uses short keys like "block" while the plugin type is
  // "blockdiagram". Return all aliases to match on.
  switch (type) {
    case "blockdiagram":
      return ["block", "blockdiagram"];
    default:
      return [type];
  }
}

export function getExamplesForType(
  type: string,
  opts: GetExamplesOptions = {}
): Example[] {
  const keys = normaliseDiagramKey(type);
  const all = EXAMPLES.filter((e) => keys.includes(e.diagram));
  let filtered = all;
  const maxComplexity = opts.maxComplexity;
  if (typeof maxComplexity === "number") {
    filtered = filtered.filter((e) => e.complexity <= maxComplexity);
  }
  const intentTags = (opts.intentTags ?? []).map((tag) => tag.toLowerCase());
  const terms = searchTerms(opts.query ?? "");
  const relevance = (example: Example): number => {
    const text = [example.slug, example.title, example.description, ...example.tags]
      .join(" ")
      .toLowerCase();
    return (
      intentTags.filter((tag) => text.includes(tag)).length +
      terms.filter((term) => matchesTerm(text, term)).length
    );
  };
  // Closest to the request, then featured when asked for, then simplest.
  const sorted = [...filtered].sort(
    (a, b) =>
      relevance(b) - relevance(a) ||
      (opts.preferFeatured ? Number(b.featured) - Number(a.featured) : 0) ||
      a.complexity - b.complexity
  );
  const limit = opts.limit ?? 2;
  return sorted.slice(0, limit);
}

export function listAllExampleSlugs(): string[] {
  return EXAMPLES.map((e) => e.slug);
}

/** Return one bundled example by its stable gallery slug. */
export function getExampleBySlug(slug: string): Example | undefined {
  return EXAMPLES_BY_SLUG.get(slug);
}
