/**
 * Render compute budget.
 *
 * Rendering is synchronous, so nothing outside can interrupt a slow search.
 * A search loop asks `checkRenderBudget()` as it goes and, once time is up,
 * keeps the best result it has. `runWithRenderBudget()` reports what happened
 * so the caller can tell the user instead of passing the result off as final.
 */

/** Default time allowed for one render, in milliseconds. */
export const DEFAULT_RENDER_BUDGET_MS = 5000;

interface ActiveBudget {
  deadline: number;
  /** Searches that stopped early, in the order they stopped. */
  cutShort: Set<string>;
}

export interface RenderBudgetReport<T> {
  value: T;
  budgetMs: number;
  elapsedMs: number;
  /** The render took longer than its budget, or a search was cut short by it. */
  exceeded: boolean;
  /** Searches that returned their best result so far instead of finishing. */
  cutShort: string[];
}

let active: ActiveBudget | undefined;

/** Runs `fn` with a time budget. A nested run never outlives the outer one. */
export function runWithRenderBudget<T>(
  budgetMs: number | undefined,
  fn: () => T
): RenderBudgetReport<T> {
  const limit = budgetMs === undefined || Number.isNaN(budgetMs)
    ? DEFAULT_RENDER_BUDGET_MS
    : Math.max(0, budgetMs);
  const outer = active;
  const start = performance.now();
  const current: ActiveBudget = {
    deadline: Math.min(start + limit, outer?.deadline ?? Infinity),
    cutShort: new Set(),
  };
  active = current;
  try {
    const value = fn();
    const elapsedMs = performance.now() - start;
    return {
      value,
      budgetMs: limit,
      elapsedMs,
      exceeded: current.cutShort.size > 0 || elapsedMs > limit,
      cutShort: [...current.cutShort],
    };
  } finally {
    active = outer;
    for (const step of current.cutShort) outer?.cutShort.add(step);
  }
}

/** Whether the current render is out of time. Always false outside a budget. */
export function isRenderBudgetExceeded(): boolean {
  return active !== undefined && performance.now() >= active.deadline;
}

/**
 * Call inside a search loop. Returns `true` while there is time to continue.
 * `false` means stop and use the best result so far; the step is then reported.
 */
export function checkRenderBudget(step = "layout search"): boolean {
  if (!isRenderBudgetExceeded()) return true;
  active?.cutShort.add(step);
  return false;
}
