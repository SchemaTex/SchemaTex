/**
 * Ring resolution. Rings come from the ring names the items use, so fewer
 * names mean fewer rings; a `rings:` section restyles them (label, colour) or
 * fixes their order. Eight defaults exist, by position: Adopt / Trial / Assess
 * / Hold, then Ring 5–8. Items using only default names get them in that
 * order with their default colours; as soon as any name is not a default, every
 * ring takes the colour of the position it ends up in, so colours never repeat.
 * Names are matched case-insensitively.
 */

import type { SourceRange } from "../../core/types";
import { TechRadarParseError } from "./errors";
import type { RadarRing } from "./types";

export const MAX_RINGS = 8;

export interface RingOverride {
  id: string;
  label?: string;
  /** Exact source span of the authored `label:` value, when there is one. */
  labelSourceRange?: SourceRange;
  color?: string;
}

const DEFAULT_RINGS: readonly Required<Omit<RadarRing, "labelSourceRange">>[] = [
  { id: "adopt", label: "Adopt", color: "#27ae60" },
  { id: "trial", label: "Trial", color: "#2980b9" },
  { id: "assess", label: "Assess", color: "#e69f00" },
  { id: "hold", label: "Hold", color: "#e74c3c" },
  { id: "ring5", label: "Ring 5", color: "#8e44ad" },
  { id: "ring6", label: "Ring 6", color: "#16a085" },
  { id: "ring7", label: "Ring 7", color: "#5d6d7e" },
  { id: "ring8", label: "Ring 8", color: "#c2185b" },
];
const DEFAULT_BY_KEY = new Map(DEFAULT_RINGS.map((r) => [r.id, r]));
const DEFAULT_ORDER = DEFAULT_RINGS.map((r) => r.id);

/** Legend label for a ring the user did not define in `rings:`. */
function capitalize(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export function ringKey(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Orders the rings (innermost first) and resolves each item's ring name to a
 * ring id. A `rings:` section sets the order only when it lists every ring in
 * use; a partial list just restyles the rings it names. Ring names are not
 * checked for typos: a misspelt name is a ring of its own.
 */
export function resolveRings(
  itemRings: { value: string }[],
  overrides: RingOverride[],
): { rings: RadarRing[]; idByKey: Map<string, string>; warnings: string[] } {
  const spelling = new Map<string, { value: string }>();
  for (const tok of itemRings) if (!spelling.has(ringKey(tok.value))) spelling.set(ringKey(tok.value), tok);
  const used = [...spelling.keys()];

  const overrideByKey = new Map<string, RingOverride>();
  for (const o of overrides) {
    if (overrideByKey.has(ringKey(o.id))) throw new TechRadarParseError(`duplicate ring "${o.id}"`);
    overrideByKey.set(ringKey(o.id), o);
  }

  const allDefault = used.every((k) => DEFAULT_BY_KEY.has(k));
  const baseKeys = allDefault ? DEFAULT_ORDER.filter((k) => used.includes(k)) : used;
  const overrideKeys = [...overrideByKey.keys()];
  const listsEveryRing = baseKeys.every((k) => overrideByKey.has(k));
  const order = listsEveryRing ? overrideKeys : [...baseKeys, ...overrideKeys.filter((k) => !baseKeys.includes(k))];
  const defaultColours = order.every((k) => DEFAULT_BY_KEY.has(k));
  if (order.length > MAX_RINGS) throw new TechRadarParseError(`a tech radar has at most ${MAX_RINGS} rings (got ${order.length})`);

  const rings = order.map((key, position): RadarRing => {
    const override = overrideByKey.get(key);
    const fallback = DEFAULT_BY_KEY.get(key);
    const name = spelling.get(key)?.value ?? override?.id ?? key;
    const labelSourceRange = override?.label !== undefined ? override.labelSourceRange : undefined;
    return {
      id: fallback?.id ?? override?.id ?? name,
      label: override ? (override.label ?? fallback?.label ?? override.id) : (fallback?.label ?? capitalize(name)),
      color: override?.color ?? (defaultColours ? fallback?.color : undefined) ?? DEFAULT_RINGS[position]!.color,
      ...(labelSourceRange ? { labelSourceRange } : {}),
    };
  });
  const idByKey = new Map(order.map((key, i) => [key, rings[i]!.id]));
  const warnings = overrides
    .filter((o) => !spelling.has(ringKey(o.id)))
    .map((o) => `ring "${o.id}" is listed in rings: but no item uses it, so it is an empty ring (typo?)`);
  return { rings, idByKey, warnings };
}
